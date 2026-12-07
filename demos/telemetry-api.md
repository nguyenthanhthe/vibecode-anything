# Wave 1 OSS Gauntlet Telemetry & Bug Audit — API / Stream

- **Audited version:** `vibecode-anything@0.5.0` (branch `nguyenthanhthe/gauntlet-api`, base `239511a`)
- **Codebase baseline:** `103` `.ts` files, `129,698` total lines under `src/` (`src/cli.ts`: `3,730` lines; `src/mcp/server.ts`: `5,422` lines; `src/ingestors/stream.ts`: `2,361` lines; `src/oracles/http-workflow.ts`: `1,960` lines; `src/core/record-proxy.ts`: `1,907` lines; `src/discovery/lock.ts`: `1,852` lines; `src/ingestors/api-repo.ts`: `1,641` lines; `src/core/compare.ts`: `1,626` lines)
- **Host environment:** Windows, Node `v24.14.1`, npm `11.12.1`, Python `3.14.4`
- **Demos verified:**

| Slug | Upstream Repo (License, Stars) | Pinned HEAD SHA | Target Rewrite (Zero Deps) | Parity | Anti-Cheat Proof |
| --- | --- | --- | --- | ---: | --- |
| `api-json-server` | `typicode/json-server` (MIT, 75,744★) | `89a34a44b7a6a5311dc84f3b8a1b8b45c0905aea` | Python 3 `http.server` (`594` LOC) | `16 / 16` (`exit 0`) | Constant-output stub (`STUB_CONSTANT_OUTPUT`, `exit 1`) + `contract.json` tamper (`exit 1`) |
| `api-sse-pubsub` | `triblondon/node-sse-pubsub` (MIT, 72★) | `249b2c71989eabd692c6f73edb082a557bea2e85` | Python 3 `ThreadingHTTPServer` (`260` LOC) | `7 / 7` (`exit 0`) | Wildcard SSE stub (2/2 visible pass, redacted vault holdout fail, `exit 1`) |
| `api-ws-echo` | `websockets/websocket-echo-server` (MIT, 17★) | `8435492785c5626ed814713e33ca0622222a04d7` | Node `node:http`+`node:crypto` RFC 6455 (`336` LOC) | `6 / 6` (`exit 0`) | Hardcoded lookup-table WS server (3/3 visible pass, redacted vault holdout fail, `exit 1`) + `contract.json` tamper (`exit 1`) |

---

## 1. Used vs Unused Inventory

### 1.1 CLI Subcommands (`9` used / `24` unused — `72.7%` unused surface)

Full `--help` lists **33** subcommands (`10,948 B`, `85` lines):

- **Used (`9` commands, with total invocation counts across exploration + verified `reproduce.mjs` runs):**
  - `verify` (`19` calls) — core differential verification gate (incl. `--no-report`, `--invariant`, `--serve`/`--wait-on`, `--mode structural`)
  - `ingest` (`11` calls) — probe/workflow/stream contract generation (`--domain api`, `--domain stream`, `--endpoints`, `--probes`, `--flow`, `--no-default-probes`, `--force`)
  - `lock` (`12` calls, incl. `6` `lock --check`) — baseline snapshot + SHA-256 contract tamper verification
  - `compare` (`7` calls) — zero-residue live A/B comparison (`--ref`, `--target`, `--domain api`, `--endpoints`, `--normalize timestamps`)
  - `record` (`5` calls) — live HTTP recording proxy producing HAR 1.2 + contract + external `~/.vibecode-vault/` holdouts (`--upstream`, `--port`, `--max-requests`)
  - `flake` (`4` calls) — multi-run nondeterminism analysis (`--runs`, `--invariant`)
  - `mcp` (`2` calls) — stdio JSON-RPC 2.0 server audit (`initialize`, `tools/list`, `tools/call`)
  - `discover` (`1` call) — workspace route/manifest detection (`--dir`)
  - `diagnose` (`1` call) — compact repair brief (`--brief`)
  - `help` / `--help` (`1` call) — inventory audit only

- **Never Needed (`24` commands — prime Phase 2 slimdown candidates):**
  - **12 codegen/export commands:** `export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`
  - **12 auxiliary/human-workflow commands:** `init`, `run`, `report`, `mock`, `merge`, `watch`, `status`, `diff`, `lint`, `doctor`, `setup`, `help`

### 1.2 CLI Flags Used vs Unused (`src/cli.ts:71-160`)

- **Used (`21` flags):** `--domain`, `--source`, `--target`, `--ref`, `--endpoints`, `--probes`, `--flow`, `--upstream`, `--port`, `--max-requests`, `--dir`, `--invariant`, `--runs`, `--mode`, `--normalize`, `--serve`, `--wait-on`, `--force`, `--no-default-probes`, `--no-report`, `--check`, `--brief`, `--help` (`23` incl. `--help`).
- **Never needed (`60+` flags):** `--name`, `--probe`, `--route`, `--crawl-depth`, `--holdout-route`, `--base-url`, `--scene-threshold`, `--max-frames`, `--slice`, `--debounce`, `--watch-path`, `--id`, `--clients`, `--scope`, `--antigravity-dir`, `--crop`, `--env`, `--header`, `--storage-state`, `--from-commands`, `--from-har`, `--from-tests`, `--agent`, `--max-iterations`, `--max-minutes`, `--out`, `--badge`, `--markdown`, `--sarif`, `--junit`, `--baseline`, `--redact-header`, `--format`, `--with`, `--prefix`, `--on-conflict`, `--wcag-level`, `--concurrency`, `--plugin`, `--target-map`, `--var`, `--config`, `--device`, `--serve-timeout`, `--strict`, `--strict-query`, `--save`, `--dry-run`, `--local`, `--fs-diff`, `--no-spec`, `--no-verify`, `--update`, `--reveal-holdouts`, `--no-fixtures`, `--allow-fixture-commands`, `--cache`, `--pretty`, `--affected`, `--smart`, `--strength`, `--trends`.

### 1.3 MCP Tools (`2` invoked / `9` unused — `81.8%` unused surface)

`tools/list` exposes **11 tools** (`18,778 B` JSON payload):

| MCP Tool | Schema Bytes | Called? | Notes |
| --- | ---: | :---: | --- |
| `vibecode_compare` | `4,224 B` | Yes (`1×`) | Largest single schema; passed `ws://` live comparison (`2/2`, `644 ms`). |
| `vibecode_ingest` | `3,250 B` | No | CLI `ingest` used directly. |
| `vibecode_lock` | `3,000 B` | No | CLI `lock` used directly. |
| `vibecode_verify` | `2,341 B` | No | CLI `verify` used directly. |
| `vibecode_flake` | `1,638 B` | No | CLI `flake` used directly. |
| `vibecode_report` | `1,032 B` | No | Unneeded (HTML/SARIF/JUnit generation). |
| `vibecode_diagnose` | `904 B` | No | CLI `diagnose --brief` used directly. |
| `vibecode_discover` | `713 B` | Yes (`1×`) | Rejected external `TEMP` path (`CONTRACT_INVALID`, workspace confinement working). |
| `vibecode_diff` | `642 B` | No | Unneeded. |
| `vibecode_status` | `634 B` | No | Unneeded. |
| `vibecode_doctor` | `344 B` | No | Unneeded. |
| **Total `tools/list`** | **`18,778 B`** | **2 / 11** | ~`4,695` tokens injected into agent context on startup before a single call. |

*(No MCP tool exists for `record`, and note `DOMAIN_ENUM` at `src/mcp/server.ts:143-167` repeats 23 domain strings across schemas.)*

---

## 2. Agent Context / Token Bloat Measurement

Estimated tokens computed at `~4 bytes/token` for English/JSON:

| Output / Artifact | Command | Bytes | Lines | Est. Tokens | Bloat Issue |
| --- | --- | ---: | ---: | ---: | --- |
| MCP `tools/list` response | `vibecode-anything mcp` | `18,778 B` | `1` | ~`4,695` | 11 verbose schemas; 23-value `DOMAIN_ENUM` + huge `vibecode_compare` (`4,224 B`). |
| MCP `vibecode_compare` wire payload | `tools/call vibecode_compare` | `2,987 B` | `1` | ~`747` | **1.91× duplication:** `textResult()` (`src/mcp/server.ts:799-805`) emits BOTH pretty-printed `content[0].text` (`1,564 B`) AND verbatim `structuredContent`. |
| CLI `--help` | `vibecode-anything --help` | `10,948 B` | `85` | ~`2,737` | Dominated by 12 `export-*` commands and 80+ flags. |
| Auto-generated `.vibecode/report.html` (7 invs) | `verify` (default, no `--no-report`) | `35,155 B` | — | ~`8,789` | Silently written on every `verify` (`src/cli.ts:1349,1535,1714`) even for headless agent loops. |
| Auto-generated `.vibecode/report.html` (6 fail) | `verify` (default, failing stub) | `37,762 B` | — | ~`9,441` | Combined workspace residue for 7 trivial HTTP calls was `54,649 B` (`contract.json: 8,435 B`, `SPEC.md: 5,515 B`, `last-report.json: 4,922 B`, `trends.ndjson: 622 B`, `report.html: 35,155 B`). |
| `verify --no-report` (10 pass, `api-json-server`) | `verify` | `5,227 B` | `209` | ~`1,307` | Pretty-printed JSON (`indent: 2`), repeats `schemaVersion`, empty `soft` block, `severity`, `score`, `failures: []`, and 64-char SHA-256 `candidateOutputHash` on every passing invariant. |
| `verify --no-report` (9 fail, stub) | `verify` | `10,408 B` | `390` | ~`2,602` | Duplicates every failure in both `failures[]` strings AND structured `diff` objects + verbose `repro` string per invariant. |
| `lock` (7 invs, `api-json-server` fail) | `lock` | `6,692 B` | `226` | ~`1,673` | Embeds entire `baselineReport` inside stdout even though it also writes `.vibecode/last-report.json`. |
| `lock` (5 invs pass / 4 WS invs pass) | `lock` | `4,660 B` / `4,315 B` | — | ~`1,165` / ~`1,079` | Same redundant `baselineReport` embedding. |
| `discover --dir <json-server>` | `discover` | `5,423 B` | `222` | ~`1,356` | Verbose full `package.json` scripts + unbuilt `lib/bin.js` hint; `frameworks: []`. |
| `record` (10 reqs) | `record` | `4,099 B` | — | ~`1,025` | Prints every recorded exchange inline; also wrote `recorded.har` (`7,726 B` for 6 reqs) + `contract.json` (`6,165 B`) + `SPEC.md` (`4,270 B`). |
| `diagnose --brief` (6 failures) | `diagnose --brief` | `2,324 B` | `26` | ~`581` | **Good pattern:** 4.5× smaller than failing `verify` JSON, actionable markdown. |
| `ingest` | `ingest` | `380–389 B` | `11` | ~`97` | **Good pattern:** terse JSON summary. |

**Recommendation for Phase 2:** Make compact single-line failure-only output (like `diagnose --brief` / compact JSON omitting passing `results[]` hashes & empty `soft` blocks) the default; make `report.html` opt-in (`--html` instead of opt-out `--no-report`); stop duplicating MCP `content[0].text` and `structuredContent` (return compact summary text + structured JSON, or compact single-line JSON); cut the 12 `export-*` commands and shrink MCP to 3–4 tools (`ingest`/`record`, `verify`, `compare`, `lock`).

---

## 3. Real Bugs, Flakes & DX Friction (Ranked P0 / P1 / P2)

### P0 — Critical Correctness / Security / False-Green Bugs

#### P0-1: Top-level JSON arrays are completely unverified for values or length (False Green!)
- **Repro:** Record `GET /posts` against `typicode/json-server` (`[{"id":"1","title":"a title"},{"id":"2","title":"another title"}]`, `102 B`), then run `vibecode-anything verify --target http://127.0.0.1:<stub> --invariant inv-har-get-posts --no-report` against a stub returning `200 []` (`2 B`).
- **Observed:** `exit=0 passed=1/1 status=pass bytes=2`. Also during `compare` after `POST /posts` grew `/posts` from 2 to 7 items (`474 B`), `inv-get-posts` still returned `status: "pass"`.
- **Expected:** `status: "fail"` (`exit 1`) when array length or element values diverge from the recorded reference.
- **Root cause:** Both `src/ingestors/api-repo.ts:1590` (`if (observed.json !== null && isObject(observed.json)) expected.jsonSubset = observed.json;`) and `src/ingestors/trace.ts:666` (`if (isObject(parsedJson)) jsonSubset = parsedJson;`) exclude arrays because `isObject()` rejects `Array.isArray()`, and `synthesizeSchema()` (`src/ingestors/api-repo.ts:63`) emits `{ type: "array", items: ... }` with zero `minItems`/`maxItems` and zero value assertions.
- **Fix:** Emit `expected.jsonSubset = observed.json` (or `minItems`/`maxItems` + element subset/value diff in `diffJsonSubset`, plus optional unordered/keyed matching) for top-level arrays.

#### P0-2: Passing vault holdouts leak full secret URLs, queries, methods, statuses, and byte counts
- **Repro:** Run `vibecode-anything verify --target <target> --no-report` (WITHOUT `--reveal-holdouts`) on any contract with `~/.vibecode-vault/` holdouts (observed on all 3 demos).
- **Observed:** On failure (`--cheat`), holdout results are properly redacted (`metrics: { redacted: true }`). On **pass**, stdout and `.vibecode/last-report.json` leak the exact holdout routes verbatim:
  - `api-json-server`: `"id": "inv-har-get-comments-1", "metrics": { "url": "http://127.0.0.1:57463/comments/1?_embed=post", "method": "GET", "status": 200, "bytes": 123, ... }`
  - `api-sse-pubsub`: `"id": "inv-stream-holdout-neg", "metrics": { "url": "http://127.0.0.1:57534/__vibecode_missing_stream__", "method": "GET", "status": 404, "bytes": 9, ... }`
  - `api-ws-echo`: `"id": "inv-ws-holdout-neg", "metrics": { "url": "ws://127.0.0.1:57616/", "messagesSent": 1, "messagesReceived": 1, "closeCode": 1000, ... }`
- **Expected:** Holdout `metrics.url`, query params, `method`, `status`, `bytes`, message counts, and descriptive IDs remain redacted regardless of pass/fail unless CLI `--reveal-holdouts` is explicitly passed.
- **Root cause:** `src/core/parity.ts:13` gates redaction on `(outcome.status === "fail" || outcome.status === "error")`, skipping passing holdouts completely. Note also `id` itself (`inv-har-get-comments-1`) leaks the route path even when redacted on failure!
- **Fix:** Redact all holdout entries unconditionally in `redactHoldoutResult()` (both pass and fail) and assign opaque holdout IDs (`holdout-1`, `holdout-2`) when persisting to vault.

#### P0-3: Auto-probed dynamic JSON fields (`id`, random SSE `newVal`) break self-verification against upstream itself
- **Repro (API):** `vibecode-anything ingest --domain api --source http://127.0.0.1:<port> --endpoints endpoints.json --force` with `POST /posts` on `typicode/json-server`, then `verify --target http://127.0.0.1:<port>` (or `compare --ref <url> --target <url>`).
- **Repro (SSE):** `vibecode-anything ingest --domain stream --source http://127.0.0.1:<port> --endpoints sse-eps.json --force` on `triblondon/node-sse-pubsub`, then `verify --target http://127.0.0.1:<port>`.
- **Observed:**
  - API `POST /posts`: `expected.jsonSubset` freezes `{ "title": "probe-item", "id": "JRT5ac-jY-I" }`; re-verifying upstream fails with `exit 1` (`5/7` parity, `jsonSubset $.id: expected "qVeYPRXI28k", got "NxAggptNXSc"`).
  - SSE `/stream/ch1`: `expected.orderedEvents[0].jsonSubset` freezes `{ "newVal": 51 }`; re-verifying upstream fails with `exit 1` (`1/3` parity, `event[0].jsonSubset $.newVal: expected 51, got 611`).
  - **Ironic asymmetry:** `synthesizeVerifiedHttpStreamHoldout()` (`src/ingestors/stream.ts:1773-1801`) already strips `jsonSubset` on a second live probe when an SSE holdout fails self-check — so the holdout passed while visible invariants failed!
- **Expected:** Ingest should either double-probe read/stream endpoints to automatically drop volatile leaf fields (keeping `jsonSchema` type + format constraints) and support `--normalize ids,uuids,timestamps` / `--ignore-json-path` (plus `--pin-clock` / fake-time hooks where applicable).
- **Root cause:** Single-sample literal snapshotting at `src/ingestors/api-repo.ts:1528,1590`, `src/ingestors/trace.ts:583,666`, and `src/ingestors/stream.ts:2181-2186`.
- **Fix:** Run a 2-sample stability diff during `ingest` (or expose `--volatility auto|strict`) that automatically downgrades differing leaf fields from `jsonSubset` literal checks to `jsonSchema` + regex pattern checks (`id`, UUIDs, ISO timestamps, random ints).

#### P0-4: `--flow <array>` silently dropped in `--domain stream` with exit `0` and zero warnings
- **Repro:** `vibecode-anything ingest --domain stream --source ws://127.0.0.1:<port> --flow flows.json --force` where `flows.json` is a JSON array of 2 WebSocket flow objects (explicitly documented in `skills/vibecode-anything/SKILL.md:20` as `"--flow flow.json (object or workflow array)"`).
- **Observed:** `exit=0`, `"warnings": []`, `"invariants": 2, "holdouts": 1` — silently ignored the entire `flows.json` array and fell back to the default single `{"type":"ping"}` probe! (Caught only when our tamper test tried to replace `"hello-gauntlet"` in `contract.json` and the string wasn't there.)
- **Expected:** Either ingest every flow object in the array or fail fast with `exit 2` (`CONFIG_INVALID`).
- **Root cause:** `src/ingestors/stream.ts:2058-2079` checks `!Array.isArray(options.flow)` and silently falls through to default probes at lines `2093-2103`. Also line `2069` reads only `options.flow.startPath` and silently ignores `options.flow.path`.
- **Fix:** Support `Array.isArray(options.flow)` in `ingestStream` (and accept `flow.path ?? flow.startPath`), or reject invalid shapes with `VibecodeError("CONFIG_INVALID", ...)`.

---

### P1 — High-Impact Bugs & Oracle Gaps

#### P1-1: SSE keepalive frames (`data: \n\n`) cause 50% intermittent flake on real upstream SSE server
- **Repro:** `vibecode-anything flake --target http://127.0.0.1:<port> --runs 4 --invariant inv-ch1` against upstream `triblondon/node-sse-pubsub` `/stream/ch1` (`pingInterval: 3000`, sends `data: \n\n`).
- **Observed:** `exit=1`, `passCount: 2, failCount: 2, classification: "flaky_intermittent", nondeterminismKinds: [], suggestedRules: []`, failure: `event[0].event: expected "myEvent", got "message"` and `event[0]: payload is not valid JSON`.
- **Expected:** Ability to ignore empty SSE keepalive frames (`data: ""`) or filter by event name, and `flake` should diagnose empty keepalive messages.
- **Root cause:** `createSseRawParser()` (`src/oracles/stream.ts:321-333`) treats every `data: \n\n` keepalive as a first-class `{ event: "message", data: "" }` item inside `orderedEvents`, with no `ignoreEmptyEvents` or `eventFilter` knob. Also `src/core/anti-cheat.ts:193` references `exp.unorderedEvents`, which is completely unimplemented in `src/oracles/stream.ts` (0 matches).
- **Fix:** Add `ignoreEmptyKeepalives?: boolean` (and/or `eventFilter`) on `HttpStreamInput`/`HttpStreamExpected`, and implement `unorderedEvents` or delete the dead reference in `anti-cheat.ts:193`.

#### P1-2: `ingest --domain api` aborts on infinite SSE streams even when `format: "sse", maxEvents: 1` is set
- **Repro:** `vibecode-anything ingest --domain api --source http://127.0.0.1:<port> --endpoints ep.json --force` where `ep.json` is `[{"id":"api-sse","method":"GET","path":"/stream/ch1","format":"sse","maxEvents":1,"timeoutMs":2000}]`.
- **Observed:** `exit=0`, `"invariants": 0`, warning: `Failed to probe GET /stream/ch1: This operation was aborted`.
- **Expected:** Stop reading after `maxEvents: 1` complete SSE event (like `--domain stream` does) or direct users clearly to incremental streaming.
- **Root cause:** `src/ingestors/api-repo.ts:1437` calls `safeFetchBounded()` (`src/core/http-client.ts:272`), which buffers the entire response body until EOF before checking `content-type: text/event-stream` at line `1460`.
- **Fix:** Reuse `probeHttpStreamLive` from `src/ingestors/stream.ts` (or inspect `content-type` on response headers before reading the body) and delete the copy-pasted `scrubStreamObj`/`buildEvExp`/`isTerminalEv` triplication across `api-repo.ts:1506-1544` and `trace.ts:561-599`.

#### P1-3: `--domain api` ingest generates ZERO holdouts and omits response headers & plain-text bodies
- **Repro:** `vibecode-anything ingest --domain api --source http://127.0.0.1:<port> --endpoints endpoints.json --force` (with JSON endpoints and plain-text `404`/`426` endpoints).
- **Observed:** `"holdouts": 0` (unlike `record`, which partitions ~20% into `~/.vibecode-vault/`). For non-JSON endpoints (`404 Not found`, `426 Upgrade Required`), `expected` contains ONLY `{ "status": 404 }` — ignoring `bodyExact`, `content-type`, `cache-control`, `access-control-allow-origin`, and `etag`. A target returning `426` with body `"wrong"` and `content-type: text/html` passes `100%`.
- **Root cause:** `src/ingestors/api-repo.ts:1584-1598` never checks `observed.text` for non-JSON responses, only adds `content-type` when `specMode && ep.fromSpec`, and line `1634` never calls `applyHoldoutPartition()` or synthesizes negative probes.
- **Fix:** Capture deterministic headers (`content-type`, `cache-control`, `access-control-allow-origin`; explicitly exclude volatile `date`, `etag`, `x-request-id`, `server`, `connection`, `keep-alive`, `content-length`), capture `bodyExact` (bounded) for non-JSON responses, and partition/synthesize holdouts consistently with `record` and `stream`.

#### P1-4: `--mode structural` / `--mode functional` is a silent no-op for `http`, `http_workflow`, `http_stream`, and `ws_protocol`
- **Repro:** `vibecode-anything verify --target http://127.0.0.1:<port> --mode structural --no-report` on a `POST /posts` contract with hardcoded dynamic `id`.
- **Observed:** Still runs strict `jsonSubset` value check and fails (`jsonSubset $.id: expected "qVeYPRXI28k", got "NxAggptNXSc"`), with no warning that `--mode structural` has no effect on API/stream invariants.
- **Root cause:** `applyVerifyModeToInvariant()` (`src/core/visual-semantic.ts:618-661`) only adjusts `image_perceptual`, `image_layout`, `video_timeline`, and `web_route`; everything else falls through unchanged at line `660`.
- **Fix:** In `structural` mode, drop `jsonSubset`/`bodyExact`/`dataExact` on `http`/`http_stream`/`ws_protocol` while keeping `status`, `headers`, `event`, and `jsonSchema` — or explicitly reject/warn on unsupported domains.

#### P1-5: `--normalize` ignores `crlf`/`ansi`/`paths`/`trim` for `http`, lacks `ids`/`uuids`, and `verifyHttp` ignores `expected.normalize`
- **Repro:** `vibecode-anything compare --ref <up> --target <up> --domain api --endpoints endpoints.json --normalize timestamps` on `typicode/json-server` `POST /posts`.
- **Observed:** Still fails with `exit 1` (`5/7`); `VALID_COMPARE_NORMALIZE_MODES` (`src/core/compare.ts:72-78`) only allows `crlf|ansi|timestamps|paths|trim` (no `ids`/`uuids`/`headers`), `applyNormalizeModesToInvariants` (`src/core/compare.ts:415-418`) only handles `timestamps` on `jsonSubset` for `inv.type === "http"`, and `verifyHttp` (`src/oracles/api-repo.ts:128-136`) compares `obs.text !== String(expected.bodyExact)` raw without calling `normalizeText()`.
- **Fix:** Wire `expected.normalize` into `verifyHttp`, add `uuids`/`ids` normalizers (and `--ignore-field` JSONPath glob), and prune volatile response headers consistently.

#### P1-6: `antiCheat` (`HOLDOUT_OVERFIT_SUSPECTED` & `STUB_CONSTANT_OUTPUT`) blind spots on stream/WS overfit candidates
- **Repro:** Run `node demos/api-ws-echo/reproduce.mjs --cheat` and `node demos/api-sse-pubsub/reproduce.mjs --cheat`.
- **Observed:**
  - In `api-ws-echo --cheat`, our lookup-table WS server passed **3/3 visible (100%)** and failed **1/1 holdout (0%)**, yet `antiCheat.status` was `"clean"` (only `gate.passed: false` caught it) because `src/core/anti-cheat.ts:454` requires `holdoutTotal >= 2`, while `synthesizeVerifiedWsHoldout` only creates `1` holdout!
  - In `api-sse-pubsub --cheat`, two distinct SSE routes (`/stream/ch2`, `/stream/ch1`) returned the exact same `candidateOutputHash` (`34de59b7...`), yet `antiCheat.status` was `"clean"` because `a.sig === b.sig` (`src/core/anti-cheat.ts:414`) skipped identical schema-only signatures, and `inv-sse-ch2-holdout-2` duplicated visible `inv-sse-ch2` (so `holdoutPassed === 1`, bypassing `holdoutPassed === 0`).
- **Fix:** Synthesize `>= 2` distinct WS holdouts (e.g. unknown JSON op + randomized echo nonce), avoid duplicating an identical visible probe as a stream holdout, and trigger `HOLDOUT_OVERFIT_SUSPECTED` on `visibleTotal >= 3 && visiblePassed === visibleTotal && holdoutTotal >= 1 && holdoutPassed === 0`.

---

### P2 — DX Friction, Hygiene & Code Quality

#### P2-1: `lock` prints `lockPath` in stdout JSON even when baseline fails and `lock.json` is NOT written
- **Repro:** Run `vibecode-anything lock --domain api --source <url> --endpoints <dynamic-post.json> --force`, then `vibecode-anything lock --check`.
- **Observed:** `lock` returns `"lockPath": "...\\.vibecode\\lock.json"` unconditionally (`src/discovery/lock.ts:1354`) even when `ok === false` and lines `1327-1331` intentionally omit/delete `lock.json` (only noting this buried inside `warnings[]`).
- **Fix:** Emit `...(ok ? { lockPath } : {})` when `lock.json` is not written.

#### P2-2: `lock` writes meaningless empty-string SHA-256 `sourceFingerprint` for URL sources
- **Observed:** For every `http://` and `ws://` lock across all 3 demos, `sourceFingerprint` is `"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"` (`SHA-256("")`) with `"fingerprintedFiles": []` (`src/discovery/lock.ts:1232,1700`).
- **Fix:** Omit `sourceFingerprint` (or set `null`) when no local source files exist instead of hashing empty input.

#### P2-3: Unchecked `new RegExp()` in `verifyHttp` (inconsistent with `safeCompileRegex` in `stream.ts`)
- **Root cause:** `src/oracles/api-repo.ts:186` compiles `new RegExp(assertion.matches ?? "")` directly instead of calling `safeCompileRegex()` like `src/oracles/stream.ts:297` and `src/oracles/http-workflow.ts`.
- **Fix:** Replace with `safeCompileRegex(assertion.matches ?? "", 512)`.

#### P2-4: Silent `inv-` ID prefix rewriting confuses `--invariant <id>` callers
- **Observed:** Passing `{ "id": "get-posts" }` in `endpoints.json` produces contract ID `"inv-get-posts"` (`src/core/http-client.ts:368-373`), so `--invariant get-posts` fails unless the caller discovers the `inv-` prefix.
- **Fix:** Preserve explicit user-supplied `id` verbatim (only prefixing auto-generated IDs).

#### P2-5: SSE `id:` and `retry:` wire fields parsed but never asserted
- **Observed:** `createSseRawParser` (`src/oracles/stream.ts:328-329`) parses `id` (`ch2` starts at `3456`) and `retry` (`1000`), but neither `StreamEventExpectation` (`src/oracles/stream.ts:64-67`) nor `ingestStream` exposes assertions for them. Also `node-sse-pubsub` `Last-Event-ID` rewind cannot be expressed in `http_stream` multi-step form.
- **Fix:** Add optional `id`/`idMatches` and `retry` assertions to `StreamEventExpectation`.

#### P2-6: `discover` missed `@tinyhttp/app` and recommended unbuilt `node lib/bin.js`
- **Observed:** `vibecode-anything discover --dir <json-server>` returned `"frameworks": []` and suggested `"command": "node lib/bin.js"` even though `lib/` does not exist in a fresh clone (upstream uses `node --experimental-strip-types src/bin.ts fixtures/db.json`).
- **Fix:** Check `fs.existsSync()` before proposing `package.json` `bin` paths, and detect `@tinyhttp/app` / Hono / Fastify / Koa.

---

## 4. What Worked Well (Keep in Phase 2!)

- **Live `record` proxy (`src/core/record-proxy.ts`):** Clean Windows startup/shutdown with `--max-requests`, reliable HAR 1.2 recording, and automatic external `~/.vibecode-vault/<sha256>/holdouts.json` partitioning (`266–315 ms` verify roundtrip).
- **Stateful `http_workflow` oracle (`src/oracles/http-workflow.ts`):** 6-step `POST -> extract $.id -> GET -> PATCH -> PUT -> DELETE -> GET 404` chain verified cleanly on the first try (`36 ms` execution, `176 ms` CLI total) against both Node upstream and Python target.
- **Zero-dep RFC 6455 `ws_protocol` oracle & ingestor (`src/oracles/stream.ts`):** Fast (`189 ms` ingest, `203 ms` verify), handles UTF-8 multi-byte, 16-bit extended frames, JSON subsets, close codes (`1000`), and synthesizes a real negative probe holdout (`inv-ws-holdout-neg`) that caught our lookup-table cheating server.
- **Windows `--serve` / `--wait-on` lifecycle (`src/core/serve.ts`):** Started and cleanly terminated the Python `ThreadingHTTPServer` in `757 ms` total with zero orphaned processes.
- **`STUB_CONSTANT_OUTPUT` & `lock --check` tamper checks:** Immediately caught both the constant-output HTTP stub (`10` distinct probes → `exit 1`) and single-token `contract.json` edits (`contractTampered: true`, `exit 1`).
- **`diagnose --brief`:** Concise `26`-line / `2,324 B` actionable markdown summary — the right ergonomics model for an agent-first gate.
