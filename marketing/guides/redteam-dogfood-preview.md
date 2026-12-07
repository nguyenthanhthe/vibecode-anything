# Guide: Cycle 3 Red-Team Hardening & Offline Dogfood (`Preview · feat/team-technical @ 6035893`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ 6035893`):** The SSRF redirect/DNS-pinning guards, bounded HTTP/WebSocket streams, `O_NOFOLLOW` atomic writes, SARIF/JUnit/URL scrubbing hardening, `examples/tech-cycle3-dogfood/run.ts`, and `20/20` red-team test suite are part of `[SHIP-T2M-C3]` on `origin/feat/team-technical` (`6035893` / `bc29edd`) and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical`.

```bash
# Run the self-contained Cycle 3 offline dogfood walkthrough on feat/team-technical (zero .vibecode/ residue)
node examples/tech-cycle3-dogfood/run.ts
```

![Cycle 3 Red-Team Hardening & Dogfood preview diagram](../../assets/redteam-hardening-preview.svg)

---

## 1. Security Hardening & `-214` Net Line Simplification (`[SHIP-T2M-C3]`)

Cycle 3 (`6035893`) consolidated duplicated HTTP, SSRF, DNS-pinning, XML/HTML escaping, and atomic write paths across `30` modified files—cutting **`-214` net lines** while closing `20/20` permanent adversarial red-team checks in `test/adversarial-cycle3-redteam.test.ts` (including `redteam 8a`–`8d`):

| Stage | Shared Module(s) | Hardening & Simplification Invariants | Red-Team Locks |
| :--- | :--- | :--- | :--- |
| **`01` SSRF & DNS Pinning** | `src/core/net-security.ts`, `ws_protocol` | `validateHttpUrlNoSsrf()` blocks IPv6 zone IDs (`%eth0`), NAT64 (`64:ff9b::`), IPv4-mapped (`::ffff:`), and octal/hex/decimal IPv4; `301`–`308` redirects validate pre-hop and strip sensitive headers cross-origin; `createPinnedDnsLookup()` pins the validated IP at socket connect; `ws_protocol` blocks metadata/link-local SSRF without hanging. | `redteam 1a`–`1c`, `2` |
| **`02` Bounded I/O & Symlink Locks** | `src/core/http-client.ts`, `src/core/store.ts` | `safeFetchBounded()` / `readBoundedResponseText()` enforce `DEFAULT_HTTP_MAX_BODY_BYTES` (`8 MiB`) across HTTP and WebSocket streams; `writeTextFileAtomically()` uses `O_NOFOLLOW` temp-file swaps; `store.ts`, `config.ts`, `html-report.ts`, and CLI `report --out` reject symlinks, directory junctions, vault/traversal PNG paths, and Windows trailing-dot state paths (`.vibecode/contract.json.`). | `redteam 3`, `4a`–`4c`, `8d` |
| **`03` Scrubbing & Proto Guards** | `src/core/security.ts`, `src/cli.ts`, `src/mcp/server.ts` | `isForbiddenObjectKey()` rejects `__proto__` and `constructor` across CLI `--env`/`--header`/`--__proto__`, `config.ts` probes, and MCP `prompts/get` / `tools/call`; SARIF and JUnit XML strip lone UTF-16 surrogates, `U+FFFE`/`U+FFFF`, and C0 controls; `redactSensitiveText()` scrubs `passphrase`, `xsrf_token`, URL userinfo, `Bearer` tokens, vault paths, and `--var` secrets. | `redteam 5a`–`5c`, `6a`–`6d`, `8a`–`8c` |
| **`04` Offline Dogfood & Parity** | `examples/tech-cycle3-dogfood/run.ts`, `src/core/serve.ts` | Full CLI + `--serve` + `--wait-on` + `export-tests` + `report` + stdio MCP pipeline verified offline with zero secret leaks and zero `.vibecode/` residue; `resolveWin32ShimOnPosixHost` preserves Windows `.cmd` shim resolution on POSIX CI. | `redteam 7`, Cycle 3 dogfood |

---

## 2. Step-by-Step Offline Dogfood Walkthrough (`examples/tech-cycle3-dogfood/run.ts`)

`examples/tech-cycle3-dogfood/run.ts` exercises the complete `vibecode-anything` lifecycle against an ephemeral zero-dependency HTTP server managed by `--serve` and `--wait-on`:

```bash
# 1. Record 3 live requests with --serve, --wait-on, header redaction, and --var secret scrubbing
vibecode-anything record --upstream http://127.0.0.1:4000 --serve "node ./server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --port 0 --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3

# 2. Verify strict behavioral + holdout parity against the managed server
vibecode-anything verify --target http://127.0.0.1:4000 --serve "node ./server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --var API_TOKEN=dogfood-secret --strict

# 3. Audit contract strength, inspect diagnostics, and check multi-run flake stability
vibecode-anything lint --strength
vibecode-anything diagnose
vibecode-anything flake --runs 2 --target http://127.0.0.1:4000 --serve "node ./server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --var API_TOKEN=dogfood-secret --strict

# 4. Export standalone Node tests (executes `node --test` exit 0) and emit all 5 report artifacts
vibecode-anything export-tests --format node-test --out ./reports/dogfood.test.mjs --target http://127.0.0.1:4000
vibecode-anything report --sarif ./reports/report.sarif --junit ./reports/report.xml --badge ./reports/badge.svg --markdown ./reports/pr-summary.md --out ./reports/report.html

# 5. Drive over stdio JSON-RPC 2.0 MCP (`initialize`, `vibecode_status`, `vibecode_verify`, `vibecode_diagnose`)
vibecode-anything mcp
```

Every `flake` invocation above includes `--target http://127.0.0.1:4000` (or `--config` on `feat/team-technical`). Observed dogfood metrics from `examples/tech-cycle3-dogfood/run.ts`:
- **Recording & redaction:** `3` recorded (`2` visible + `1` vault holdout), `0` secret leaks across `recorded.har`, `contract.json`, `SPEC.md`, stdout/stderr, and vault.
- **Verification & quality:** `verify --strict` -> `gate=pass`, `hard=3/3`, `parity=1`; `lint --strength` -> `90/100`; `diagnose` -> `totalDiagnosed=0`; `flake --runs 2` -> `ok=true`.
- **Exports, reports & MCP:** `export-tests --format node-test` executes cleanly (`exit 0`, zero holdouts/secrets); `report` writes all `5` artifacts (`report.sarif`, `report.xml`, `badge.svg`, `pr-summary.md`, `report.html`); stdio MCP `initialize`, `vibecode_status`, `vibecode_verify` (`hard=3/3`, `parity=1`), and `vibecode_diagnose` all exit `0`.

---

## 3. Verified `[SHIP-T2M-C3]` Proof Numbers (`feat/team-technical @ 6035893`)

- **Full test suite (`npm test`):** **`1201/1202` passed (`0` failed, `1` skipped, `188.21s`)**, including **`20/20`** permanent tests in `test/adversarial-cycle3-redteam.test.ts`.
- **Typecheck & build:** `npm run typecheck` (`1,183 ms`), `npm run typecheck:all` (`3,514 ms`), and `npm run build` (`1,718 ms`) exit `0`.
- **Benchmarks (`npm run bench`):** **`128/128` (`100.0%`)** Oracle caught vs **`0/128` (`0.0%`)** naive baseline, with **`2.53x`** `--cache` replay speedup (`50.57s`).
- **Simplification, SDK & Skill parity:** **`-214` net lines** across `30` modified files, **`379/379`** `src/index.ts` exports documented in `docs/sdk.md`, `skills/vibecode-anything/SKILL.md` untouched at **`77` lines** (`< 80`), and **`0` runtime dependencies** (`"dependencies": {}`).

See [Managed Serve Lifecycle Preview Guide](managed-serve-preview.md), [Security & Redaction Policy](../../SECURITY.md), or the [Marketing & Distribution Index](../README.md).
