# Launch Teaser: Live Traffic Recording Proxy (`Preview — feat/team-technical @ a9b6364`)

> [!NOTE]
> **Preview Notice (`feat/team-technical @ a9b6364`):** The `record` command (`[SHIP-T2M-C1]`) is live on `origin/feat/team-technical` and is **not yet merged** into `master`. Try it directly on the `feat/team-technical` branch (`node dist/cli.js record ...`).

![record to mock symmetry diagram](../../assets/record-mock-symmetry.svg)

---

## Changelog Spotlight (`[SHIP-T2M-C1]`)

> **No OpenAPI spec? Record real traffic, seal holdouts in `~/.vibecode-vault/`, verify rebuilds, and replay with `mock`.**

Most API verification tools assume you already maintain an OpenAPI schema or a curated Postman collection. On brownfield services and legacy backends, you usually just have a running server and client traffic.

`vibecode-anything record` (preview on `feat/team-technical @ a9b6364`, `0` runtime dependencies) closes that gap in one command:

```bash
vibecode-anything record --upstream http://127.0.0.1:4000 --port 0 --max-requests 3 --route /api --redact-header x-api-key --pretty
```

1. **Forwards live HTTP traffic intact** while enforcing SSRF / DNS-rebinding guards, `x-vibecode-record-hop` loop detection, and automatic scrubbing of `Authorization`, `Cookie`, `Set-Cookie`, `--redact-header`, query tokens, and `--var` secrets.
2. **Writes a redacted W3C HAR 1.2** (`.vibecode/recorded.har`) and immediately auto-ingests `.vibecode/contract.json`, `.vibecode/SPEC.md`, and out-of-repo `~/.vibecode-vault/` holdouts.
3. **Completes the `record` <-> `mock` symmetry loop:** Run `vibecode-anything verify --strict` against any rebuild (`3/3` in the `examples/tech-record-proxy/run.ts` walkthrough), compile standalone tests with `vibecode-anything export-tests --format node-test`, or replay the contract offline via `vibecode-anything mock`.

### Verified Proof (`feat/team-technical @ a9b6364`)

- `22 / 22` Cycle 1 tests pass (`3 / 3` `test/record-proxy.test.ts` + `19 / 19` `test/adversarial-cycle1-record.test.ts`)
- `3 / 3` offline proxy walkthrough (`2` visible + `1` redacted vault holdout -> `verify --strict` `3/3` -> `export-tests` `exit 0` -> MCP `vibecode_verify` `3/3`)
- `18 / 18` benchmark tasks (`128 / 128` caught vs `0 / 128` baseline) with `0` runtime dependencies.

---

## Ready-to-Post Social Snippet

No OpenAPI spec? Point your app or `curl` at `vibecode-anything record --upstream <url>` (preview on `feat/team-technical @ a9b6364`, not yet merged to `master`):

- Captures live HTTP into redacted W3C HAR 1.2 (SSRF/DNS-rebinding guard + `x-vibecode-record-hop` loop check + header/query/`--var` scrubbing)
- Auto-compiles `.vibecode/contract.json`, `SPEC.md` & `~/.vibecode-vault/` holdouts
- Verifies rebuilds (`verify --strict`) and replays offline (`mock`)

22/22 unit & adversarial tests pass with 0 runtime deps. Full walkthrough: see [Record Proxy Preview Guide](../guides/record-proxy-preview.md).
