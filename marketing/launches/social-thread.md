# Social Launch Thread (X / Mastodon / Bluesky)

## Post 1 — The Hook (Attach `assets/caught-cheating-ab.png` or `site/public/og-image.png`)

Stop letting AI coding agents grade their own homework.

When tests live inside the workspace, models stub constant outputs, memorize visible fixtures, or rewrite assertions to force green.

`vibecode-anything` `v0.5.0` (MIT, 0 runtime deps) puts holdouts *outside* the repo in `~/.vibecode-vault/` and catches 128/128 subtle bugs vs 0/128 for a naive baseline.

Thread on how the A/B proof works and what shipped in v0.5.0:

---

## Post 2 — The 4-Candidate A/B Proof (`examples/14-caught-ai-cheating/`)

We tested 4 builds of `rate-cli` against a 4-check workspace smoke suite vs `vibecode-anything`:

- `cheat-stub.ts` -> naive: `4/4 PASS` -> oracle: **CAUGHT** `STUB_CONSTANT_OUTPUT` (`0/19`, exit `1`)
- `cheat-overfit.ts` -> naive: `4/4 PASS` -> oracle: **CAUGHT** `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` vault, exit `1`)
- `tamper-agent.mjs` -> naive: `4/4 PASS` -> oracle: **STOPPED** `CONTRACT_TAMPERED` (SHA-256 mismatch, exit `1`)
- `honest-cli.ts` -> oracle: **PASS** `19/19` (`antiCheat=clean`, exit `0`)

Reproduce offline:
```bash
node examples/14-caught-ai-cheating/run.ts --pretty
```

---

## Post 3 — Architecture (`assets/architecture-v05.svg`)

Instead of one giant degrading context window:
1. `ingest` or `lock` turns a live reference into `.vibecode/contract.json`, deterministic `.vibecode/SPEC.md`, and `~/.vibecode-vault/` holdouts.
2. `run` spawns a fresh Goldfish context per iteration with only `SPEC.md` + redacted diffs.
3. `verify` enforces a 100% hard gate + soft/`--strict` perceptual gate + SHA-256 `--cache` replay (`2.20x` CI speedup, `2.66x` measured locally, while keeping vault holdouts live).

---

## Post 4 — What Shipped in `v0.5.0` (`assets/v05-capabilities-card.svg`)

`v0.5.0` adds brownfield and mobile parity workflows:
- `--domain test` + `--no-default-probes`: wrap strict test runners cleanly without injecting `--help`/`-h` probes
- `--domain android --device <serial>`: ADB APK install, launch/`pidof`, `logcat` fatal exception checks, `uiautomator` XML UI, and `screencap` visual parity
- `.vibecode/config.json` (`--config`): `string[]` argv arrays (`CommandSpec`) for Windows PowerShell reliability
- `setup --update` + `doctor` `SKILL.md` version-drift detection + native `--version`/`-v`

---

## Post 5 — Surfaces & Links

Built on Node.js `>=20` with `0` runtime dependencies:
- `31` CLI subcommands + `12` zero-dep exporters (`tests`, `openapi`, `client`, `mcp`, `schema`, `load`, `docs`, `ci`, `server`)
- `10` stdio MCP tools (`discover`, `lock`, `ingest`, `verify`, `status`, `diff`, `doctor`, `diagnose`, `flake`, `report`) across `7` coding agents
- Self-contained `.vibecode/report.html` visual proof report

Repo: https://github.com/nguyenthanhthe/vibecode-anything
Live Showcase: https://nguyenthanhthe.github.io/vibecode-anything/

Refs:
- [Example 14](../../examples/14-caught-ai-cheating/README.md)
- [Architecture Diagram](../../assets/architecture-v05.svg)
- [Capabilities Card](../../assets/v05-capabilities-card.svg)
