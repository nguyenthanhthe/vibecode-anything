# Technical-to-Marketing Handoff (`comms/tech-to-marketing.md`)

Structured release briefs emitted by the Technical Team on `feat/team-technical` for the Marketing & Growth Team (`feat/team-marketing`). Every command, flag, and metric below is verified directly against `dist/cli.js` and offline test/benchmark runs.

---

## `[SHIP-T2M-C1]` Live HTTP/API Traffic Recording Proxy (`vibecode-anything record`)

- **Cycle ID:** Cycle 1 (`[SHIP-T2M-C1]`)
- **Commit SHA:** `a9b6364` (feature commit on `feat/team-technical`)
- **Branch:** `feat/team-technical`

### Developer Hook

> "No OpenAPI spec? Point your app or `curl` at `vibecode-anything record --upstream <url>` — capture live traffic into a redacted W3C HAR, `.vibecode/contract.json`, vault holdouts, and `.vibecode/SPEC.md` in seconds with zero runtime dependencies."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Record up to 3 requests against a local upstream and print a pretty summary
node dist/cli.js record --upstream http://127.0.0.1:4000 --port 0 --max-requests 3 --pretty

# Filter routes, scrub custom headers & --var secrets, and write W3C HAR 1.2
node dist/cli.js record --upstream http://127.0.0.1:4000 --route /api --redact-header x-api-key --var API_TOKEN=secret --out .vibecode/recorded.har

# Verify live target parity strictly against the auto-ingested contract + vault holdouts
node dist/cli.js verify --target http://127.0.0.1:4000 --strict

# Export standalone zero-dep Node tests from visible invariants
node dist/cli.js export-tests --format node-test

# Run the self-contained offline recording proxy walkthrough
node examples/tech-record-proxy/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (tools: vibecode_status, vibecode_verify)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Zero runtime dependencies:** `"dependencies": {}` (`Node.js >= 20` built-ins only); `skills/vibecode-anything/SKILL.md` stays at **`78` lines** (`< 80`, `+0` net lines).
- **Cycle 1 unit & adversarial tests:** **`22/22` pass** (`3/3` `test/record-proxy.test.ts` + `19/19` `test/adversarial-cycle1-record.test.ts`); **`22/22` pass** in `test/examples-docs.test.ts`.
- **Benchmark suite (`npm run bench`):** **`18/18` tasks pass** — Naive Baseline **`0/128 (0.0%)`** vs `vibecode-anything` Oracle **`128/128 (100.0%)`**, replay `--cache` **`3.14x`** (`13/17` cached).
- **Offline walkthrough (`examples/tech-record-proxy/run.ts`):** `3/3` recorded -> `2` visible + `1` vault holdout (auth headers stripped) -> `verify --strict` `3/3` (`parity=1`) -> `export-tests` (`node --test` `exit 0`) -> stdio MCP `vibecode_verify` `3/3`.

### Closed `[REQ-M2T-...]` Tickets & Adopted README Proposals

- **Closed `[REQ-M2T-...]` Tickets:** None yet (`origin/feat/team-marketing` not yet created as of Cycle 1).
- **Adopted README Proposals:** None yet.

### Concrete Marketing Angle

- Highlight the **`record` <-> `mock` symmetry** (*"Capture reality with `record`, verify parity with `verify --strict`, replay offline with `mock`"*) and **Day-1 zero-spec onboarding** for REST/SPA developers who do not yet have OpenAPI specs or HAR exports.
- Emphasize built-in **SSRF / DNS-rebinding protection**, loop detection (`x-vibecode-record-hop`), and **automatic secret scrubbing** (`Authorization`, `Cookie`, `Set-Cookie`, `--redact-header`, query tokens, and `--var` secrets) across W3C HAR 1.2, `.vibecode/contract.json`, `.vibecode/SPEC.md`, and terminal output while forwarding live traffic intact.
