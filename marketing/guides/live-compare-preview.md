# Guide: Instant Live A/B Differential Runner (`compare`, `Preview · feat/team-technical @ bf505cc`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ bf505cc`):** The `compare` CLI subcommand, `--ref`, `--normalize`, and `--save` flags, `vibecode_compare` MCP tool (`11` MCP tools total), and `10` Cycle 4 SDK exports are part of `[SHIP-T2M-C4]` on `origin/feat/team-technical` (`bf505cc` / `0921c75`) and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical`.

```bash
# Run the self-contained Cycle 4 offline walkthrough on feat/team-technical (6.59s, zero .vibecode/ residue)
node examples/tech-live-compare/run.ts

# Instant zero-residue live A/B comparison across CLI, API, Web, or Image/Video targets
vibecode-anything compare --ref "node ./legacy-cli.mjs" --target "node ./candidate-cli.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty
```

![Instant Live A/B Differential Runner preview diagram](../../assets/live-compare-preview.svg)

---

## 1. Zero-Residue Live A/B Comparison (`compare` & `vibecode_compare`)

Before `[SHIP-T2M-C4]`, comparing an old implementation against a candidate rebuild required running `ingest` (writing `.vibecode/` and `~/.vibecode-vault/`), running `verify`, and cleaning up state afterward if you only wanted a quick check.

`vibecode-anything compare` (`src/core/compare.ts`) compresses that workflow into a single atomic command (`32` CLI subcommands on `feat/team-technical`, `11` stdio MCP tools with `vibecode_compare`):

1. **Live Ref + Target (`01`):** Accepts `--ref` (or `--source` / `config.source`), `--target`, repeatable `--target-map <domain=target>`, and optional `--serve` + `--wait-on` (enforcing pre-WHATWG IPv4 SSRF validation via `parseWaitOnTargetSyntax` / `rawAuthorityHost`, exiting `2` `CONFIG_INVALID` on hex/octal IPv4 before spawning any server).
2. **Ephemeral Isolation (`02`):** Runs in an `os.tmpdir()` scratch workspace and temporary vault (`skipWorkspaceHoldouts: true`) so existing `.vibecode/` contracts and workspace holdouts are never overwritten or leaked, while `--normalize crlf,ansi,timestamps,paths,trim` filters volatile runtime noise.
3. **Parity + Anti-Cheat (`03`):** Enforces hard schemas and `--strict` perceptual gates (`SSIM` + `XY-Cut` layout IoU), retains pre-redaction `candidateOutputHash` to detect `STUB_CONSTANT_OUTPUT`, synthesizes redacted holdouts (`HOLDOUT_OVERFIT_SUSPECTED`), and scrubs `--var` secrets.
4. **Graduate or Clean Exit (`04`):** Leaves **zero `.vibecode/` repo residue** by default; add `--save` (`--force`) when ready to persist `.vibecode/contract.json`, `.vibecode/SPEC.md`, external vault holdouts, `.vibecode/last-report.json`, and `.vibecode/report.html`.

---

## 2. Verified `compare` CLI & `vibecode_compare` MCP Workflows

```bash
# 1. Pair compare with --serve, --wait-on, --var secret scrubbing, and --strict perceptual gating
vibecode-anything compare --ref "http://127.0.0.1:4100" --target "http://127.0.0.1:4200" --serve "node ./candidate-server.mjs 4200" --wait-on "http://127.0.0.1:4200/health" --var "API_TOKEN=demo-secret" --normalize timestamps,trim --strict --pretty

# 2. Multi-target domain mapping via repeatable --target-map
vibecode-anything compare --ref "node ./legacy-cli.mjs" --target-map "cli=node ./candidate-cli.mjs" --target-map "api=http://127.0.0.1:4200" --normalize crlf,ansi,timestamps,paths,trim --pretty

# 3. Graduate an ephemeral A/B check into persisted .vibecode/contract.json + SPEC.md + vault holdouts
vibecode-anything compare --ref "node ./legacy-cli.mjs" --target "node ./candidate-cli.mjs" --normalize crlf,ansi,trim --save --force --pretty

# 4. Drive over stdio JSON-RPC 2.0 MCP (initialize + tools/call vibecode_compare)
vibecode-anything mcp
```

Supported `--normalize` modes (`VALID_COMPARE_NORMALIZE_MODES`): `crlf`, `ansi`, `timestamps`, `paths`, `trim`.

---

## 3. Verified `[SHIP-T2M-C4]` Proof Numbers (`feat/team-technical @ bf505cc`)

- **Full Test Suite (`npm test`):** **`1222/1223` passed (`0` failed, `1` skipped, `226.67s`)**, including `9/9` integration/SDK tests in `test/compare.test.ts` and `11/11` permanent adversarial red-team tests in `test/adversarial-cycle4-compare.test.ts`.
- **Benchmarks (`npm run bench`):** **`128/128` (`100.0%`)** Oracle caught vs **`0/128` (`0.0%`)** naive baseline, with **`2.74x`** `--cache` replay speedup (`104.62s`).
- **Offline Walkthroughs (zero `.vibecode/` residue):** `examples/tech-live-compare/run.ts` (`6.59s`), `examples/tech-cycle3-dogfood/run.ts` (`3.83s`), `examples/tech-v05-test-android/run.ts` (`7.34s`), `examples/tech-managed-serve/run.ts` (`6.86s`), and `examples/tech-record-proxy/run.ts` (`2.29s`) all exit `0`.
- **CLI / MCP / SDK / Skill / Footprint:** `32` CLI subcommands, `11` MCP tools (`+vibecode_compare`), **`10` new SDK exports** in `src/index.ts` & `docs/sdk.md` (`VALID_COMPARE_NORMALIZE_MODES`, `parseNormalizeModes`, `applyNormalizeModesToInvariants`, `compareLiveTargets`, `formatPrettyCompare`, `CompareOptions`, `CompareSummary`, `CompareResult`, `CompareDeps`, `FormatPrettyCompareOptions`), `skills/vibecode-anything/SKILL.md` strictly **`77` lines** (`< 80`), and **0 runtime dependencies** (`"dependencies": {}`).

See [Managed Serve Lifecycle Preview Guide](managed-serve-preview.md), [Cycle 3 Red-Team Hardening & Dogfood Preview](redteam-dogfood-preview.md), [Security & Redaction Policy](../../SECURITY.md), or the [Marketing & Distribution Index](../README.md).
