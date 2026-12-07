# Guide: Zero-Dep Async Polling, Loopback Webhooks, HMAC & Contract Diff (`Preview · feat/team-technical @ 0b830f7`)

> [!IMPORTANT]
> **Preview Notice (`Preview · feat/team-technical @ 0b830f7`):** Async job polling (`step.poll`), ephemeral loopback webhooks (`step.callback` + `{{callback.url}}`), HMAC signing/verification (`step.hmacSign` + `callback.hmac`), zero-source `ingest --domain api --flow`, `diff --with` (`[REQ-M2T-011]`), `verify --fs-diff` (`[REQ-M2T-012]`), and `examples/tech-async-webhook-poll/run.ts` are part of `[SHIP-T2M-C8]` on `origin/feat/team-technical` (`0b830f7`) and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`).

```bash
# Run the self-contained Cycle 8 offline walkthrough on feat/team-technical (2.99s, zero .vibecode/ residue)
node examples/tech-async-webhook-poll/run.ts

# Zero-source API workflow ingestion + structural contract diff
vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force
vibecode-anything diff --with ./candidate-contract.json --strict --pretty
```

![Async Poll, Loopback Webhooks, HMAC & Contract Diff preview diagram](../../assets/async-webhook-poll-preview.svg)

---

## 1. Four-Stage Async Workflow & Ergonomic DX Pipeline (`[SHIP-T2M-C8]`)

`[SHIP-T2M-C8]` (`0b830f7`, `+0` new CLI subcommands or flags across `33` CLI subcommands, `11` MCP tools, `10` core domains, and `0 runtime dependencies`) adds async workflow primitives and structural contract-diff ergonomics:

1. **Zero-Source `ingest --domain api --flow` (`01`):** Accepts a single `http_workflow` JSON object or a non-empty array of workflow objects via `--flow <file.json>` without requiring `--source` (and mirrors that on stdio MCP `vibecode_ingest` with `flow` object/array and omitted `source`). Writes `.vibecode/contract.json` and `.vibecode/SPEC.md` with `[poll]`, `[callback]`, and `[hmacSign]` step summaries while redacting secrets and isolating holdouts in `~/.vibecode-vault/`. Also ships `IngestOptions.force` and clarifies `SpecKind` (`10` file spec formats) vs `ingest` (`11` API formats, `+curl`) (`[REQ-M2T-011]`).
2. **Async Polling, Loopback Webhooks & Constant-Time HMAC (`02`):**
   - **`step.poll`:** Polls bounded job status endpoints (for example `GET /jobs/{{steps.create.extracted.jobId}}` until `status === "completed"`), handling transient retries and emitting `POLL_TIMEOUT` diagnostics when bounded attempts exhaust.
   - **`step.callback` + `{{callback.url}}`:** Stands up an ephemeral `127.0.0.1:0` loopback HTTP receiver per workflow run with `1 MiB` `413` deferred flush, `64`-queue `429` backpressure bounds, normalized `callback.path`, and guaranteed `finallySteps` / teardown cleanup.
   - **`step.hmacSign` + `callback.hmac`:** Signs outbound requests (`step.hmacSign`) and verifies inbound callback signatures (`callback.hmac`) using constant-time `crypto.timingSafeEqual` across `raw`, `github` (`X-Hub-Signature-256`), and `stripe` schemes without hardcoding secrets in contracts (`--var WEBHOOK_SECRET=...`).
3. **Poll-Ready `mock`, Standalone `export-tests` & `verify --fs-diff` (`03`):**
   - `mock --port 0 --strict-query --pretty` serves poll-ready multi-step `http_workflow` routes offline.
   - `export-tests --format node-test --target http://127.0.0.1:4000` (and `vitest`) exports standalone zero-dep regression suites with `VIBECODE_VAR_*` env lookup, `413` deferred flush, `Bearer {{vars.*}}` preservation, guaranteed callback teardown, and `0` literal secret leaks.
   - `verify --target "node ./cli.mjs" --fs-diff --strict` (`[REQ-M2T-012]`) enforces runtime filesystem side-effect checks (bypassing `--cache` when `fsDiff` is active) and pairs with optional `OracleContext.target?` / `VerifyOptions.target?` when `targets` is populated (plus MCP `vibecode_verify` `fsDiff` + `targets`).
4. **Zero-Report `diff --with`, Junction Guards & Proof (`04`):**
   - `diff --with ./candidate-contract.json --strict --pretty` (and `diff --baseline ./before.json --with ./after.json`) computes structural contract drift without needing `.vibecode/last-report.json`, stripping holdouts, scrubbing `--var`/`VIBECODE_VAR_*`, and blocking Windows junction/symlink directory traversal via `assertNoIntermediateSymlinks`.

---

## 2. Verified CLI & Stdio MCP Workflows (`feat/team-technical @ 0b830f7`)

```bash
# 1. Zero-source multi-workflow ingestion (single object or array, no --source required)
vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force

# 2. Verify async job polling, loopback callback HMAC, outbound hmacSign, and finallySteps
vibecode-anything verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=demo-secret --var GITHUB_SECRET=gh-demo --strict

# 3. Serve poll-ready offline mocks and export standalone zero-dep Node tests
vibecode-anything mock --port 0 --strict-query --pretty
vibecode-anything export-tests --format node-test --out ./workflow.test.mjs --target http://127.0.0.1:4000

# 4. Run CLI --fs-diff guard and structural contract diff (works without last-report.json)
vibecode-anything verify --target "node ./cli.mjs" --fs-diff --strict
vibecode-anything diff --with ./candidate-contract.json --strict --pretty
vibecode-anything diff --baseline ./before-contract.json --with ./after-contract.json

# 5. Drive over stdio JSON-RPC 2.0 MCP (vibecode_ingest with flow + vibecode_verify with targets & fsDiff)
vibecode-anything mcp
```

- **5-Step Offline Walkthrough (`examples/tech-async-webhook-poll/run.ts`, `2.99s`):**
  1. `ingest --domain api --flow` (without `--source`) writes `.vibecode/contract.json` + `.vibecode/SPEC.md`.
  2. `verify --var WEBHOOK_SECRET=... --strict` exits `0` (`pollAttempts=3`, `callbackHmac=stripe`, `hmacSign=github`, `finallyCleanup=true`).
  3. `mock --port 0 --strict-query` + `export-tests --format node-test` executes live `node --test` at `parity=1` with `0` secret leaks.
  4. `verify --fs-diff` catches an uncontracted file mutation (`exit 1`) vs clean run (`exit 0`), and `diff --with` passes non-breaking additions (`exit 0`) vs breaking removals (`exit 1`).
  5. Stdio MCP `vibecode_ingest` (`flow` array) + `vibecode_verify` (`targets` + `fsDiff: true`, omitted `target`) passes (`gate.passed=true`) with `0` `.vibecode/` residue.

---

## 3. Verified `[SHIP-T2M-C8]` Proof Numbers (`feat/team-technical @ 0b830f7`)

- **Full Test Suite (`npm test`):** **`1324/1325` passed (`0` failed, `0` cancelled, `1` skipped, `325.56s`)**, including **`15/15`** `test/adversarial-cycle8-webhook-poll.test.ts`, `4/4` `test/workflow-poll-callback.test.ts`, `30/30` `test/examples-docs.test.ts`, `12/12` `test/sdk-exports.test.ts`, `7/7` `test/mcp-oracles-regression.test.ts`, `8/8` `test/http-workflow-oracle.test.ts`, `7/7` `test/test-exporter.test.ts`, and `9/9` `test/mock-server.test.ts`.
- **Build & Typecheck Gates:** `npm run typecheck` (`1,808 ms`), `npm run typecheck:all` (`7,059 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`2,578 ms`) exit `0`.
- **Benchmarks (`npm run bench`):** **`128 / 128` (`100.0%`)** Oracle caught vs **`0 / 128` (`0.0%`)** Naive Baseline, with **`1.91x`** `--cache` replay speedup (`4280.2 ms -> 2237.1 ms`).
- **Offline Walkthroughs:** All **`9/9`** `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue (`examples/tech-async-webhook-poll/run.ts` in `2.99s`).
- **Surface, Gate 2 & Footprint:** **`10`** core domains, **`33`** CLI subcommands (`+0` new subcommands/flags), **`11`** MCP tools, `6/6` Gate 2 shards (`4` Reviewers + `2` Challengers) `PASS`, `skills/vibecode-anything/SKILL.md` at **`77` lines** (`< 80`), and **`0 runtime dependencies`** (`"dependencies": {}`, `Node.js >= 20`).

See [Async Poll, Loopback Webhooks & HMAC Launch Teaser](../launches/async-webhook-poll-teaser.md), [Stream & WebSocket Differential Preview Guide](stream-ws-differential-preview.md), [MCP Protocol Differential Preview Guide](mcp-differential-preview.md), [Cycle 6 Red-Team & Config Argv Preview Guide](cycle6-redteam-and-config-argv-preview.md), or the [Marketing & Distribution Index](../README.md).
