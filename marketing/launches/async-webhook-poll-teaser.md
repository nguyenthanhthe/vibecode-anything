# Launch Teaser: Zero-Dep Async Polling, Loopback Webhooks & HMAC (`Preview · feat/team-technical @ 0b830f7`)

> [!IMPORTANT]
> **Preview Notice (`Preview · feat/team-technical @ 0b830f7`):** Async job polling (`step.poll`), ephemeral loopback callbacks (`step.callback` + `{{callback.url}}`), HMAC signing/verification (`step.hmacSign` + `callback.hmac`), zero-source `ingest --domain api --flow`, `diff --with` (`[REQ-M2T-011]`), and `verify --fs-diff` (`[REQ-M2T-012]`) are live on `origin/feat/team-technical` (`0b830f7`) and are **not yet merged** into `master`. Try them directly on `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/tech-async-webhook-poll/run.ts
vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force
vibecode-anything diff --with ./candidate-contract.json --strict --pretty
```

![Async Poll, Loopback Webhooks, HMAC & Contract Diff preview diagram](../../assets/async-webhook-poll-preview.svg)

---

## Changelog Spotlight (`[SHIP-T2M-C8]`)

> **Differential verification for async polling, ephemeral `127.0.0.1:0` webhook receivers, and constant-time HMAC signatures — plus `diff --with` and `verify --fs-diff`, with zero runtime dependencies.**

Asynchronous job queues and webhook callbacks fail in ways single-request HTTP tests miss: flaky polling retries, `POLL_TIMEOUT` hangs, unverified `X-Hub-Signature-256` or Stripe HMAC headers, oversized webhook payloads, leaked `finallySteps` cleanup, and undetected breaking contract changes.

`[SHIP-T2M-C8]` (`Preview · feat/team-technical @ 0b830f7`, `0 runtime dependencies`) handles the full async lifecycle offline and in CI:

```bash
vibecode-anything verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=demo-secret --fs-diff --strict
vibecode-anything mock --port 0 --strict-query --pretty
vibecode-anything export-tests --format node-test --target http://127.0.0.1:4000
```

1. **Zero-Source `ingest --domain api --flow` & `diff --with` (`[REQ-M2T-011]`):** Ingest single or multi-workflow `http_workflow` JSON files without `--source` (or via MCP `vibecode_ingest` `flow`), and run `diff --with` / `diff --baseline ... --with` without needing `last-report.json` (holdouts stripped, `--var`/`VIBECODE_VAR_*` scrubbed, Windows junction/symlink traversal blocked by `assertNoIntermediateSymlinks`).
2. **Bounded `step.poll`, `127.0.0.1:0` `step.callback` & Constant-Time HMAC:** Polls bounded job routes (`step.poll`), receives callbacks on ephemeral `127.0.0.1:0` (`{{callback.url}}`, `1 MiB` `413` deferred flush / `64`-queue `429`), verifies `raw` / `github` (`X-Hub-Signature-256`) / `stripe` signatures via `crypto.timingSafeEqual` (`step.hmacSign` + `callback.hmac`), and runs `finallySteps` cleanup even on failure.
3. **Poll-Ready `mock`, `export-tests` & `verify --fs-diff` (`[REQ-M2T-012]`):** Serves poll-ready `http_workflow` mocks (`mock --port 0 --strict-query`), exports zero-dep `node-test` / `vitest` suites with `VIBECODE_VAR_*` env lookup (`0` literal secret leaks), adds CLI `verify --fs-diff` (bypassing `--cache` when active), and makes `OracleContext.target?` / `VerifyOptions.target?` optional when `targets` is provided (including MCP `vibecode_verify` `targets` + `fsDiff`).

### Verified Proof (`feat/team-technical @ 0b830f7`)

- **`1324/1325` `npm test` (`0` failed, `0` cancelled, `1` skipped)**, including **`15/15`** `test/adversarial-cycle8-webhook-poll.test.ts`, `4/4` `test/workflow-poll-callback.test.ts`, and **`6/6`** Gate 2 shards (`4` Reviewers + `2` Challengers) green.
- **`128 / 128` (`100.0%`)** benchmark mutants caught vs **`0 / 128` (`0.0%`)** Naive Baseline, with **`1.91x`** `--cache` replay speedup.
- **Offline walkthroughs:** All **`9/9`** `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue (`examples/tech-async-webhook-poll/run.ts` in `2.99s`).
- **Surface & footprint:** `10` core domains, `33` CLI subcommands (`+0` new flags), `11` MCP tools, `77`-line `SKILL.md`, and `0 runtime dependencies` (`Node.js >= 20`).

---

## Ready-to-Post Social Snippet

Testing an async job API, webhook callback, or HMAC signature flow? `[SHIP-T2M-C8]` (`Preview · feat/team-technical @ 0b830f7`, not yet merged to `master`) verifies the whole loop with `0 runtime dependencies`:

- `ingest --domain api --flow` (no `--source` needed) + `step.poll` + ephemeral `127.0.0.1:0` `step.callback` (`{{callback.url}}`, `1 MiB` `413` / `64`-queue `429`)
- Constant-time `raw` / `github` (`X-Hub-Signature-256`) / `stripe` HMAC via `crypto.timingSafeEqual` + `finallySteps` cleanup
- Poll-ready `mock --port 0 --strict-query`, `export-tests --format node-test` (`VIBECODE_VAR_*`, `0` secret leaks), `verify --fs-diff` (`[REQ-M2T-012]`), and `diff --with` (`[REQ-M2T-011]`)
- `1324/1325` `npm test` (`0` failed), `15/15` adversarial red-team locks, `9/9` `examples/tech-*` (`2.99s`), and `128 / 128` vs `0 / 128` (`1.91x` `--cache`)

Full walkthrough: see [Async Poll, Loopback Webhooks & HMAC Preview Guide](../guides/async-webhook-poll-preview.md) and [Marketing & Distribution Index](../README.md).
