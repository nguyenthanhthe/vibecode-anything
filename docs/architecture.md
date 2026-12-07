# Architecture — `vibecode-anything`

`vibecode-anything` brings the **Differential Verification Oracle** pattern (popularized by `rust-anything` for Rust ports and `rea` for binary reverse engineering) to **general-purpose vibecoding across any target domain**.

## Core Loop

```
  [Reference Input]
  (URL | CLI | Video | Binary via rea | App via CLI-Anything)
          │
          ▼
  ┌───────────────┐
  │   1. INGEST   │  Captures golden behavioral traces & invariants
  └───────┬───────┘
          │ writes
          ▼
  .vibecode/contract.json                       ◄── Visible Interchange Contract (agent + MCP)
  ~/.vibecode-vault/<sha256-16>/holdouts.json   ◄── Isolated unseen holdouts (verify-only)
  .vibecode/SPEC.md                             ◄── Deterministic zero-assumption spec
          │
          ▼
  ┌───────────────┐
  │   2. BUILD    │  Your coding agent (Claude Code / Cursor / Antigravity / Codex)
  └───────┬───────┘  implements piece-by-piece using SPEC.md & contract.json
          │
          ▼
  ┌───────────────┐
  │   3. ORACLE   │  Replays visible + partitioned holdout traces against build
  └───────┬───────┘
          │ writes .vibecode/last-report.json
          ▼
    Parity Report (e.g. 14/15 checks pass · 93.3% behavioral parity)
          │
          ├── < 100% ──► Exact diff (redacted for holdouts) fed back ──► Loop to Build
          └── = 100% ──► Parity Gate Passed (Ship)
```

### Workspace Files (`.vibecode/`) & External Holdout Vault

- `.vibecode/contract.json` — Universal Interchange Format containing visible invariants, target metadata, artifacts, thresholds, and build slices (shared with coding agents and MCP `vibecode://contract`).
- `~/.vibecode-vault/<sha256-16>/holdouts.json` — External unseen holdout vault (`holdout: true`, keyed by the first 16 hex chars of the SHA-256 hash of the canonical workspace path; overridable via `VIBECODE_VAULT_DIR`). Kept outside the workspace and out of `.vibecode/contract.json`, `.vibecode/SPEC.md`, and MCP tools/resources, and merged transparently during `verify` with redacted failure diffs. Any legacy `.vibecode/holdouts.json` file is automatically migrated to the external vault and unlinked by `writeContract()`.
- `.vibecode/SPEC.md` — Deterministic zero-assumption re-implementation specification generated from visible invariants (never includes holdout inputs or expected outputs).
- `.vibecode/last-report.json` — Latest parity report emitted by the differential oracle.
- `.vibecode/report.html` — Self-contained offline visual proof report (rendered with Before/After splits, pixel heatmaps, convergence curves, and redacted holdout cards).
- `.vibecode/lock.json` — Refactor safety lock manifest created by `vibecode-anything lock` to track golden baseline hashes and source drift.

### Live HTTP Recording Proxy (`vibecode-anything record`)

When capturing behavioral contracts from a running API or web app rather than a static spec file, `vibecode-anything record --upstream <url>` inserts a zero-dependency reverse-proxy recorder in front of the upstream service:

```
  [Client / App / Test Traffic]
                 │
                 ▼
  ┌──────────────────────────────────────────────────────┐
  │  vibecode-anything record (127.0.0.1:<port>)         │
  │  • SSRF & DNS-rebinding IP guard + x-vibecode-record-hop loop check │
  │  • Hop-by-hop strip, Host rewrite, gzip/br decode for capture       │
  │  • Masks/strips auth headers, query secrets & --var values           │
  └──────────────┬───────────────────────────────────────┘
                 │ forwards live traffic intact          │ writes on close / max-requests
                 ▼                                       ▼
         [Upstream Service]                .vibecode/recorded.har (W3C HAR 1.2)
                                                         │
                                                         ▼  auto-ingest (ingestFromHar)
                                           .vibecode/contract.json + .vibecode/SPEC.md
                                           + ~/.vibecode-vault/<sha256-16>/holdouts.json
```

Live requests and responses pass through intact to the client and upstream (preserving status codes, headers including `Set-Cookie` arrays, and full body bytes), while stored exchanges and `.vibecode/recorded.har` scrub sensitive headers, query parameters, and `--var` secrets before feeding `ingestFromHar()` to generate `.vibecode/contract.json`, `.vibecode/SPEC.md`, and isolated vault holdouts.

### Managed Candidate Server Lifecycle (`--serve`, `--wait-on`, `--serve-timeout`)

Across `verify`, `flake`, `lock`, `ingest`, `record`, and `run`, `vibecode-anything` can manage the full process lifecycle of a candidate or reference server via `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, or `.vibecode/config.json` (`serve`, `waitOn`, `serveTimeoutMs`):

1. **Pre-flight validation & ordering:** All synchronous CLI/config checks (`loadProjectConfig`, `validateServeCommand`, `validateWaitOnTarget`, `--dry-run` / `--check` short-circuits, static `--from-tests`/`--from-commands`/`--from-har` imports, and `verify --affected` 0-impact early exit) run *before* spawning any child process, failing fast with exit `2` (`CONFIG_INVALID`) and zero orphan processes.
2. **Shell-free spawn & Windows `.cmd` shim resolution:** `validateServeCommand` rejects unquoted shell chaining/substitution operators, control characters, and unsafe Windows `.cmd`/`.bat` metacharacters, resolves `PATH`/`PATHEXT` shims cleanly, and spawns with `shell: false` (and `detached: true` on POSIX) while attaching `error`/`exit`/`close` listeners synchronously.
3. **Loopback-only SSRF & anti-DNS-rebinding readiness probes:** `validateWaitOnTarget` allows only `http:`, `https:`, and `tcp:` targets whose addresses resolve exclusively to loopback (`127.0.0.0/8` / `::1`, normalizing `0.0.0.0` / `[::]`), blocking cloud metadata, link-local, RFC1918, and non-canonical numeric IP encodings, and pinning validated loopback IPs during polling (ignoring HTTP `3xx` redirects).
4. **Secret-redacted tails & idempotent process-tree teardown:** Bounded `stdout`/`stderr` tails (`MAX_SERVE_OUTPUT_TAIL_BYTES = 16 KiB`) and `waitOn` URLs are scrubbed via `redactSensitiveText` + `redactRuntimeVars` on `SERVE_EXITED` / `SERVE_TIMEOUT`. Temporary `SIGINT`/`SIGTERM` handlers and `withManagedServe`'s `finally` hook invoke idempotent `stop()`, terminating the entire process tree (`taskkill /PID <pid> /T /F` on Windows; process-group `SIGTERM` -> `SIGKILL` on POSIX) and destroying pipe streams so the event loop never hangs.

### Instant Live A/B Differential Runner (`src/core/compare.ts` & `vibecode_compare`)

For one-shot comparisons without writing `.vibecode/` workspace state, `vibecode-anything compare` (and MCP `vibecode_compare`) executes `compareLiveTargets()` in `src/core/compare.ts`:

1. **Pre-flight validation & SSRF protection:** Validates `--ref`, `--target` / `--target-map`, `--normalize` (`crlf`, `ansi`, `timestamps`, `paths`, `trim`), `--mode`, `--concurrency`, `--vars`, and HTTP(S)/WS(S) URLs via `validateHttpUrlNoSsrf` before spawning `--serve`. When `--save` is set without `--force`, existing `.vibecode/contract.json` conflicts fail fast before probing or server startup.
2. **Ephemeral scratch isolation (`save !== true`):** Creates a temporary `os.tmpdir()` scratch directory (always removed in `finally`), routes artifact/cache-emitting domains (`web`, `image`, `video`, `android`) to `scratchDir` during `ingest()`, and passes `artifactsDir`, `cacheDir`, `useCache: false`, `skipFixtures: true`, and `skipWorkspaceHoldouts: true` to `verifyContract()`. Image, video, and Android oracles honor `ctx.artifactsDir` and `ctx.cacheDir` with `isPathWithinDir` / `isInsideVaultDirectory` / `realpathSync` containment checks, ensuring zero `.vibecode/` or `.vibecode/cache/` residue in the real workspace while still executing and redacting synthesized `--ref` holdouts.
3. **Immutable normalization & optional `--save` graduation:** `applyNormalizeModesToInvariants()` deep-clones invariants to merge `--normalize` modes onto command expectations and recursively prune ISO-8601 / epoch-ms timestamp fields from `http` `jsonSubset` (synthesizing a `required` `jsonSchema` first when absent). Passing `--save` graduates the ephemeral comparison atomically to `.vibecode/contract.json`, external vault holdouts, `.vibecode/SPEC.md`, `.vibecode/last-report.json`, and `.vibecode/report.html`. MCP `vibecode_compare` normalizes API sub-domains during SSRF checks, scrubs `--var` secrets in both payloads and thrown errors, and forbids CLI-only `revealHoldouts`, `plugin`, and `allowFixtureCommands`.

### Zero-Dep MCP Protocol Differential Engine (`--domain mcp` / `mcp_protocol`)

For rebuilding, hardening, or A/B-comparing stdio JSON-RPC 2.0 MCP servers without external dependencies, `vibecode-anything` provides a dedicated `--domain mcp` pipeline (`src/core/mcp-client.ts`, `src/ingestors/mcp.ts`, `src/oracles/mcp.ts`):

1. **Dual-framed stdio transport & hygiene (`src/core/mcp-client.ts`):** Validates commands shell-free (`shell: false`, Windows `.cmd`/`.bat` shim token checks, vault containment, `VIBECODE_VAULT_DIR`/`VIBECODE_VAR_*` stripping), parses both NDJSON and UTF-8 byte-accurate `Content-Length` frames (rejecting duplicate/malformed/oversized headers within bounded `8 MiB` stdout / `4 MiB` frame / `32`-depth limits), strips/flags `__proto__`/`constructor`/`prototype` keys, records non-JSON-RPC stdout garbage lines (`getStdoutHygiene()`), and guarantees process-tree teardown on `close()` or timeout.
2. **Non-destructive ingest & negative holdouts (`src/ingestors/mcp.ts`):** Runs `initialize`, `notifications/initialized`, `ping`, and paginated `tools/list`, `resources/list`, and `prompts/list`, executes user `--probe`/`--probes` (`tool:<name>=<json>`, `resource:<uri>`, `prompt:<name>=<json>`, or JSON-RPC/`raw` specs) plus up to 3 safe `readOnlyHint` auto-probes, and emits verified negative holdouts (unknown method `-32601`, unknown tool, missing tool `name` `-32602`, and malformed frame `-32700` + `mustSurviveAfter` survival check) when satisfied by the reference server.
3. **Mode-aware differential verification & redaction (`src/oracles/mcp.ts`):** Enforces clean stdout (`requireCleanStdout`), prototype-safety, handshake/capabilities parity, order-insensitive catalog & `inputSchema` parity (`exact` vs `structural`/`functional`), JSON Schema/subset/path/text assertions, `--var` interpolation/redaction, and `mustSurviveAfter` liveness across `verify`, `compare`, `lock`, `lint`, `diagnose`, and `impact`.

### Zero-Dep Live Streaming & WebSocket Differential Engine (`--domain stream`)

For rebuilding or A/B-comparing live SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and RFC 6455 WebSocket (`ws://`, `wss://`) endpoints without external runtime dependencies, `vibecode-anything` provides a unified `--domain stream` pipeline:

1. **Bounded stream & RFC 6455 WebSocket ingestor (`src/ingestors/stream.ts`):** Probes `http(s)://` streams (`safeFetchResponse` + `abortEarly()`) and `ws(s)://` endpoints (`node:net` / `node:tls` / `node:crypto` + pinned DNS) with strict SSRF, prototype-pollution, 64 KiB handshake, and `maxBytes`/`maxEvents`/`timeoutMs` bounds, plus live-verified vault holdouts and cap-truncation guards; `ingestApi` (`api-repo.ts`) and `ingestFromHar` (`trace.ts`) auto-promote streaming responses into `http_stream` invariants.
2. **Normalized live `compare`, streaming `record`, & `mock --strict-query`:** `src/oracles/stream.ts` applies `expected.normalize` across both `http_stream` and `ws_protocol`; `compareLiveTargets` (`src/core/compare.ts`) validates `ws(s)://`/`http(s)://` targets and prunes volatile timestamps; `record-proxy.ts` tees streaming responses with `flushActiveStreams()` on cap/shutdown without hanging; `mock-server.ts` serves synthesized SSE/NDJSON and unmasked RFC 6455 WebSocket upgrades (`--strict-query` enforced on both HTTP and WS), while `test-exporter.ts` exports runnable zero-dep `http_stream` tests for `node-test`/`vitest` and `routes.ts`/`discover.ts` detect genuine SSE/NDJSON/WebSocket hints.

### Async Polling, Loopback Webhook Callback & HMAC Engine (`http_workflow`)

To verify asynchronous job lifecycles and signed webhook deliveries without external dependencies, `src/oracles/http-workflow.ts` extends `http_workflow` with three composable primitives:

1. **Bounded Async Polling (`step.poll`):** Re-interpolates and re-signs each attempt up to clamped bounds (`intervalMs` `10..5000`, `maxAttempts` `1..100`, `maxDurationMs` `50..60000`), checking combined `untilStatus`, `untilJsonPath`, and `untilBodyContains` predicates (pre-validating regexes and prototype-pollution guards before attempt 1 so invalid specs fail fast instead of exhausting `POLL_TIMEOUT`).
2. **Ephemeral Loopback Callback Server (`step.callback` & `callbackServer: true`):** Binds a hardened `node:http` listener strictly to `127.0.0.1:0` with `requestTimeout`/`headersTimeout` bounds, assigns collision-free per-step nonce-scoped routes (`/_cb/<nonce>/<idx>-<slug>...`) exposed via `{{callback.url}}`, `{{callback.<stepId>.url}}`, and `{{callback.baseUrl}}`, enforces `1 MiB` body (`413`) and `64`-item FIFO queue (`429`) caps (`404` for unknown routes/methods), and guarantees socket/connection teardown in `finally` (emitting `CALLBACK_TIMEOUT` on expiry).
3. **Constant-Time HMAC Signing & Verification (`step.hmacSign` & `step.callback.hmac`):** Signs exact serialized UTF-8 request bodies and verifies exact raw callback `Buffer` bytes using `node:crypto` `createHmac` + length-safe `timingSafeEqual` across `raw`, `github` (`sha256=...`), and `stripe` (`t=<ts>,v1=<sig>` with `toleranceSec` timestamp checks), resolving `secretVar`/`{{vars.*}}` into the redaction set and deduplicating case-insensitive signature headers.

### Shared Security, SSRF & Atomic I/O Architecture (Internal Core)

Internal core modules harden network boundaries, atomic disk writes, and report rendering without adding runtime dependencies or expanding the public SDK surface:

- **SSRF, IP Parsing & Pinned DNS (`src/core/net-security.ts`):** Centralizes canonical IPv4/IPv6 parsing (`parseDottedIpv4`, `parseIpv6Words`, `stripIpZoneAndBrackets`), metadata and link-local blocking (`169.254.0.0/16`, `100.100.100.200`, `fe80::/10`, `fd00:ec2::254`, IPv4-mapped/translated/compat forms, NAT64 `64:ff9b::/96` & `64:ff9b:1::/48`, non-canonical numeric IPv4 encodings, and `metadata` / `metadata.google.internal` / `metadata.goog` / `instance-data`), `validateHttpUrlNoSsrf`, and `createPinnedDnsLookup` (`"loopback-only"` for `record-proxy.ts` and `serve.ts`; `"block-metadata"` for `ws_protocol` in `oracles/stream.ts`).
- **Bounded Redirect-Safe HTTP Client (`src/core/http-client.ts`):** Provides `safeFetchBounded`, `safeFetchResponse`, `readBoundedResponseText`, `sanitizeHttpBaseUrl`, `buildSafeProbeUrl`, `slugifyId`, and `allocateUniqueId` across all HTTP/Web oracles and ingestors (`oracles/web.ts`, `oracles/ui-states.ts`, `oracles/api-repo.ts`, `oracles/http-workflow.ts`, `oracles/stream.ts`, `oracles/perf-budget.ts`, `ingestors/api-collections.ts`, `ingestors/curl.ts`, `ingestors/http-file.ts`, `ingestors/graphql.ts`, `ingestors/api-repo.ts`, `ingestors/web.ts`). Every request validates URLs via `validateHttpUrlNoSsrf`, uses `redirect: "manual"` with per-hop same-origin & SSRF validation (stripping sensitive headers on explicit cross-origin redirects), preserves `Set-Cookie` headers, and bounds response bodies (8 MiB default throw, 512 KiB truncate in `ui-states.ts`, 10 MiB streaming SHA-256 in `perf-budget.ts`, and `abortEarly()` in `http_stream`).
- **Atomic Symlink-Safe Writes (`src/core/store.ts`):** `writeTextFileAtomically` (with optional `beforeRename` TOCTOU hook) and `writeExportOutputFile` (shared across all 13 exporters, `record-proxy.ts`, `trends.ts`, `lock.ts`, and CLI `merge --out`) reject symlink or non-regular targets (`lstatSync`), verify ancestor chains via `resolvePathViaExistingAncestor` / `isInsideVaultDirectory` (unless `allowVaultTarget: true` for isolated holdouts), write to unpredictable `PID + randomBytes(6)` temp files opened with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (where supported), clean up on failure, and commit via `fs.renameSync`.
- **Unified Sanitization, Regex & Path Guards (`src/core/security.ts`, `src/core/schema.ts`):** Consolidates `escapeHtml`, `escapeHtmlText`, `stripXmlControlChars` (removing C0 controls, DEL, lone UTF-16 surrogates, `\uFFFE`, and `\uFFFF`), `escapeXml`, `normalizeReportSingleLine`, `styleAnsi`, `isSensitiveHeaderName`, `isSensitiveQueryParamName`, `redactVaultPaths`, `safeCompileRegex`, `interpolateRuntimeVars(..., { encode })`, `isHoldoutResultRecord`, `getSafeHoldoutHint`, `summarizeVisibleIssue`, `redactDeepValue`, and prototype-pollution guards (`queryJsonPath` `blocked: true` pre-traversal check) shared across oracles, exporters, `badge.ts`, `ci-formats.ts`, `html-report.ts`, `mock-server.ts`, `spec-writer.ts`, and `doctor.ts`.
- **Shared WebSocket Codec & WCAG Contrast Override (`--wcag-level`):** `src/oracles/stream.ts` exports `encodeWsFrame`, `normalizeWireCloseCode` (RFC 6455 §7.4.1), and fatal UTF-8 `decodeWsTextUtf8` shared by `src/ingestors/stream.ts` and `src/core/mock-server.ts`; `--wcag-level <aa|aaa>` (`normalizeWcagLevel`) drives `reskin` and `exact` image contrast audits in `src/oracles/image.ts` with isolated `wcagLevel` cache keys in `src/core/cache.ts`.

## Contract Schema (`.vibecode/contract.json`)

The contract (`schemaVersion: "0.2.0"`, default `generator.version: "0.2.0"` emitted by `makeDefaultContract()` across package `v0.2`–`v0.4+`) is the single source of truth shared between Ingestors, Coding Agents, and Oracles:

```json
{
  "schemaVersion": "0.2.0",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "generator": {
    "name": "vibecode-anything",
    "version": "0.2.0",
    "adapter": "cli"
  },
  "target": {
    "name": "example-app",
    "domains": ["cli"],
    "sources": [
      {
        "id": "src-1",
        "kind": "cli",
        "ref": "./legacy-cli",
        "meta": {}
      }
    ]
  },
  "artifacts": {
    "root": ".vibecode/artifacts",
    "files": {}
  },
  "thresholds": {
    "hardBehavioralParity": 1.0,
    "softPerceptualParity": 0.85,
    "softGateMode": "warn",
    "defaults": {
      "minSSIM": 0.85,
      "maxPixelDiffRatio": 0.1,
      "colorDelta": 0.1,
      "minLayoutIoU": 0.75,
      "minPaletteSimilarity": 0.8,
      "stateMatchFloor": 0.7,
      "minMotionRegionIoU": 0.55
    }
  },
  "invariants": [
    {
      "id": "inv-cli-help",
      "domain": "cli",
      "type": "command",
      "severity": "hard",
      "description": "Help command exits 0 and lists subcommands",
      "tags": ["cli", "help"],
      "sourceId": "src-1",
      "input": { "args": ["--help"] },
      "expected": { "exitCode": 0, "stdoutContains": ["Usage:"] },
      "tolerance": {}
    }
  ],
  "slices": [
    {
      "id": "slice-cli-core",
      "title": "CLI core help and flags",
      "invariantIds": ["inv-cli-help"],
      "dependsOn": [],
      "status": "pending"
    }
  ]
}
```

When an invariant carries `holdout: true` (with optional safe `holdoutHint`), `writeContract()` partitions it out of the workspace into `~/.vibecode-vault/<sha256-16>/holdouts.json` (or `$VIBECODE_VAULT_DIR/<sha256-16>/holdouts.json`), automatically migrates and unlinks any legacy `.vibecode/holdouts.json`, and keeps `.vibecode/contract.json` restricted to visible invariants while `.vibecode/SPEC.md` provides a deterministic zero-assumption specification generated strictly from visible invariants.

## Ecosystem Interoperability

Instead of reimplementing specialized tools, `vibecode-anything` acts as a thin, composable protocol layer:

| External Tool | Role in `vibecode-anything` |
| :--- | :--- |
| `morluto/rea` | **Ingestor** for compiled binaries / Electron apps → emits `.vibecode/contract.json` |
| `HKUDS/CLI-Anything` | **Ingestor / Oracle** for GUI desktop software wrapped as deterministic CLIs |
| `erkamyaman/rust-anything` | **Specialized Oracle** when the target language is Rust |
| `superpowers` / `SKILL.md` | **Execution Discipline** driving the agent during the Build phase |
