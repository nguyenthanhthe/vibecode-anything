# Guide: Live HTTP Traffic Recording Proxy (`Preview — feat/team-technical @ a9b6364`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ a9b6364`):** The `record` subcommand and its `--upstream`, `--max-requests`, and `--redact-header` flags are part of `[SHIP-T2M-C1]` on `origin/feat/team-technical` and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical` (`node dist/cli.js record ...` / `vibecode-anything record ...`).

![record to mock symmetry architecture diagram](../../assets/record-mock-symmetry.svg)

---

## 1. Day-1 Zero-Spec API Onboarding (`record` <-> `mock` Symmetry)

Most teams do not have an up-to-date OpenAPI 3.0 YAML or Postman export on Day 1 of a service rewrite or migration. `vibecode-anything record` eliminates manual spec authoring by acting as a local reverse proxy in front of your live service:

1. **Capture reality (`record`):** Point your app, integration test, or `curl` at `vibecode-anything record --upstream <url>`. Live traffic is forwarded intact while exchanges are scrubbed and written to `.vibecode/recorded.har` (W3C HAR 1.2), auto-ingested into `.vibecode/contract.json`, compiled into `.vibecode/SPEC.md`, and partitioned into `~/.vibecode-vault/` holdouts.
2. **Verify rebuilds (`verify --strict`):** Point the differential oracle at your rewritten or refactored server to verify status codes, JSON structure/subsets, and headers against both visible invariants and hidden vault holdouts.
3. **Replay offline (`mock`):** Serve the exact same recorded contract offline with `vibecode-anything mock` for frontend development and CI runs without needing the original upstream running.

---

## 2. Exact `record` Command Signature & Flags

Verified against `origin/feat/team-technical:src/cli.ts`:

```bash
vibecode-anything record --upstream <url> [--port <n>] [--out <file.har>] [--max-requests <n>] [--max-minutes <m>] [--route <prefix>] [--redact-header <name>] [--var <KEY=VAL>] [--name <id>] [--no-spec] [--dry-run] [--pretty] [--strict]
```

### Common Workflows

```bash
# 1. Capture up to 3 requests against a local upstream and print a pretty summary
vibecode-anything record --upstream http://127.0.0.1:4000 --port 0 --max-requests 3 --pretty

# 2. Scope capture to /api, scrub custom secret headers & --var values, and save HAR 1.2
vibecode-anything record --upstream http://127.0.0.1:4000 --route /api --redact-header x-api-key --var API_TOKEN=redacted-demo --out .vibecode/recorded.har

# 3. Validate proxy config & upstream SSRF checks without starting the listener
vibecode-anything record --upstream http://127.0.0.1:4000 --dry-run --pretty

# 4. Enforce strict mode and skip SPEC.md generation if only contract.json + HAR are needed
vibecode-anything record --upstream http://127.0.0.1:4000 --max-minutes 5 --name orders-api --no-spec --strict
```

### Completing the Symmetry Loop (`verify`, `export-tests`, `mock`, `mcp`)

```bash
# Verify a candidate rebuild strictly against visible + vault holdout invariants
vibecode-anything verify --target http://127.0.0.1:4000 --strict

# Export standalone zero-dependency node:test regressions (secrets & holdouts stripped)
vibecode-anything export-tests --format node-test

# Replay the visible contract offline as a deterministic mock server
vibecode-anything mock --port 4010 --pretty
```

---

## 3. Built-In Security & Safety Guards (`src/core/record-proxy.ts`)

Recording live HTTP traffic requires hard boundaries so proxies cannot become SSRF pivots, infinite loops, or credential leaks:

- **SSRF & DNS-Rebinding Protection:** Validates `--upstream <url>` before binding, rejects cloud metadata hostnames (`metadata`, `metadata.google.internal`, `metadata.goog`, `instance-data`), and guards against DNS rebinding while forwarding traffic.
- **Proxy Loop Guard (`x-vibecode-record-hop`):** Tags forwarded requests with `x-vibecode-record-hop` and aborts recursive self-proxying loops immediately.
- **Automatic Secret Scrubbing:** Strips `Authorization`, `Cookie`, `Set-Cookie`, any headers listed via `--redact-header`, sensitive query parameters, and `--var` runtime secrets before writing `.vibecode/recorded.har`, `.vibecode/contract.json`, `.vibecode/SPEC.md`, or terminal output—while forwarding live upstream traffic untouched.
- **Protected State-File Guard:** Prevents `--out` from overwriting protected `.vibecode/` artifacts (`.vibecode/contract.json`, `.vibecode/SPEC.md`, `.vibecode/lock.json`, `.vibecode/last-report.json`, etc.).
- **Bounded Capture Caps:** Enforces explicit ceilings (`MAX_RECORD_REQUESTS = 10,000`, `MAX_RECORD_MINUTES = 1,440`, `MAX_RECORD_BODY_BYTES = 1 MiB`) and clean shutdown on signal, `--max-requests`, or `--max-minutes`.

---

## 4. Verified Metrics on `feat/team-technical @ a9b6364`

- **Runtime footprint:** `0` runtime dependencies (`"dependencies": {}`, Node.js `>=20` built-ins); `SKILL.md` stays at `78` lines (`< 80`).
- **Cycle 1 test verification:** `22 / 22` unit & adversarial tests pass (`3 / 3` in `test/record-proxy.test.ts` + `19 / 19` in `test/adversarial-cycle1-record.test.ts`), alongside `22 / 22` in `test/examples-docs.test.ts`.
- **Offline walkthrough (`examples/tech-record-proxy/run.ts` on `feat/team-technical`):**
  - Captures `3 / 3` requests -> partitions into `2` visible invariants + `1` external vault holdout (auth headers stripped)
  - `verify --strict` passes `3 / 3` (`parity=1`)
  - `export-tests --format node-test` executes cleanly (`exit 0`)
  - Stdio MCP `vibecode_verify` returns `3 / 3` with holdouts redacted.

See [Security & Redaction Policy](../../SECURITY.md) for the full vault isolation and redaction threat model, or return to the [Marketing & Distribution Index](../README.md).
