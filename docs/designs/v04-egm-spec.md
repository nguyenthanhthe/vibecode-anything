# `vibecode-anything` v0.4 — Implementation-Ready Specification (Path 1: `zoom_out` Pivot)

> **Status:** Revised to resolve every blocker from EGM Goldfish Review (`docs/designs/v04-egm-review-report.md` and `implementation_readiness` passes 1–5).
> **Scope:** Deep Stateful `ingest` + Holdout Partitioning & Redaction + Zero-Assumption `.vibecode/SPEC.md` (`spec-writer.ts`) + Antigravity 2.0 Plugin Setup (`setup/index.ts`).
> **Explicitly Cut / Deferred:** Subprocess `run` orchestrator (`agent-adapter.ts`), file-mtime `cache.ts` (`replay`), and standalone `html-report.ts` UI (keep core CLI + MCP lean like `rea` and `rust-anything`).

---

## 1. Capability Map & Build Order

| Module ID | Responsibility | File(s) | Depends On |
| :--- | :--- | :--- | :--- |
| `holdout-schema` | Add `holdout?: boolean`, `holdoutHint?: string` on `Invariant`, `specPath` on `IngestResult`, and `IngestOptions` / `VerifyOptions` additions | `src/core/types.ts`, `src/core/schema.ts`, `src/core/store.ts` | — |
| `holdout-redaction` | Redact failing holdout `failures`/`diff` centrally in oracle runner before `ParityReport` / `last-report.json` / `vibecode_diff`, and record `referencePath`/`candidatePath` in `oracles/image.ts` `metrics` | `src/oracles/index.ts`, `src/oracles/image.ts`, `src/core/parity.ts` | `holdout-schema` |
| `deep-ingest` | Deep negative/boundary CLI fuzzer (`holdout: true`) and `--crawl-depth` + screenshot reuse (`web/<slug>.png`) in Web ingestor | `src/ingestors/cli.ts`, `src/ingestors/web.ts` | `holdout-schema` |
| `spec-writer` | Deterministic Zero-Assumption `.vibecode/SPEC.md` formatter (filters `holdout: true`, reads `contract.target.sources`) | `src/core/spec-writer.ts` | `holdout-schema` |
| `cli-mcp-setup-wiring` | Wire `--no-spec`, `--crawl-depth`, `--holdout-route`, `--reveal-holdouts`, strict MCP `inputSchema` + `vibecode://spec`, and Antigravity 2.0 plugin bundle install in `setup` | `src/cli.ts`, `src/mcp/server.ts`, `src/setup/index.ts` | `deep-ingest`, `spec-writer` |

Build order: `holdout-schema` → `holdout-redaction` → (`deep-ingest`, `spec-writer`) → `cli-mcp-setup-wiring`.

---

## 2. Exact Types, Paths & Redaction Contracts (`holdout-schema`, `holdout-redaction`)

### 2.1 `src/core/types.ts`
- **`Invariant`:** Add:
  - `holdout?: boolean;` (default omitted / `false`)
  - `holdoutHint?: string;` (safe category label, e.g. `"missing flag value handling"`, `"malformed stdin rejection"`, `"404 route handling"`)
- **`IngestOptions`:** Add:
  - `noSpec?: boolean;`
  - `crawlDepth?: number;` (validated integer `1..3`, default `1`)
  - `holdoutRoutes?: string[];`
- **`VerifyOptions` & `OracleContext`:** Add:
  - `noReport?: boolean;` (on `VerifyOptions`)
  - `revealHoldouts?: boolean;` (on both `VerifyOptions` and `OracleContext`; CLI-only debug option forwarded by `cli.ts` `cmdVerify` to `verifyContract()`, never exposed in MCP)
- **`IngestResult`:** Add `specPath?: string;`
- **`ParityReport`:** Add `htmlReportPath?: string;` (distinct from `WorkspacePaths.reportPath`, which remains `.vibecode/last-report.json`).
- **`WorkspacePaths` & `src/core/store.ts`:** Keep existing `reportPath: ".vibecode/last-report.json"` untouched; add `specPath: path.join(rootDir, ".vibecode", "SPEC.md")` and `htmlReportPath: path.join(rootDir, ".vibecode", "report.html")`.

### 2.2 `src/core/schema.ts`
- `validateContract()` accepts optional boolean `holdout` and optional string `holdoutHint` on every `invariants[i]`; rejects non-boolean `holdout` (`invariants[i].holdout must be a boolean`) and non-string `holdoutHint` (`invariants[i].holdoutHint must be a string`).
- `normalizeContract()` preserves `holdout` and `holdoutHint` only when present (omits when `undefined`).

### 2.3 Holdout Redaction (`src/oracles/index.ts` & `src/core/parity.ts`)
In `verifyContract()` (`src/oracles/index.ts`), immediately after receiving `outcome` from each oracle:
- If `invariant.holdout === true` and `outcome.status === "fail"` and `!ctx.revealHoldouts`:
  - Keep `status: "fail"`, `score: 0`, `durationMs`, and `metrics: { exitCode: outcome.metrics?.exitCode, redacted: true }`.
  - Replace `outcome.failures` with `[invariant.holdoutHint || "Holdout invariant failed (expected details redacted)"]`.
  - Remove `outcome.diff` (`delete outcome.diff`) and `outcome.reason` (`delete outcome.reason`).
- Because `verifyContract()` returns the redacted `ParityReport` directly, `last-report.json`, `vibecode_diff`, CLI stdout, and `html-report.ts` all inherit redaction consistently with zero leakage.

### 2.4 Image Artifact Paths & Route Joining (`src/oracles/image.ts`)
- In `resolveCandidatePath()` / `captureUrlScreenshot()`: when `/^https?:\/\//i.test(ctx.target)` and `typeof invariant.input?.urlPath === "string"`, join the route onto the target base URL via `new URL(invariant.input.urlPath, ctx.target).toString()` before calling `page.goto(...)`.
- In `verifyLayout()` / `verifyPerceptual()` (`src/oracles/image.ts`): include `referencePath: path.relative(ctx.cwd || process.cwd(), refPath).replace(/\\/g, "/")` and `candidatePath: path.relative(ctx.cwd || process.cwd(), candPath).replace(/\\/g, "/")` inside `outcome.metrics` alongside `diff.diffPng` so `html-report.ts` can load and embed all three PNGs without extra lookups.

---

## 3. Deep Stateful `ingest` (`deep-ingest`)

### 3.1 CLI Ingest (`src/ingestors/cli.ts`)
Keep all existing probes (`--help`, `-h`, `--version`, unknown flag, noargs, subcommands, user `--probe`/`--probes`) with `holdout: false`. Then append up to 12 synthesized holdout probes using these exact deterministic rules:
1. **Value-flag extraction:** Scan root `--help` stdout and each discovered subcommand's `--help` stdout with `/(--[a-z][a-z0-9_-]*)(?:\s+|\s*=\s*)(?:<[a-z0-9_|-]+>|\[[a-z0-9_|-]+\]|[A-Z_]{2,})/gi`. Deduplicate flag names, cap at `6` flags.
2. **Missing flag value probe:** For each discovered `(subcommand, flag)` where `flag` appears in that subcommand's `--help` (or root if no subcommands), execute `[subcommand, flag]` (or `[flag]`) with `stdin: ""`.
   - **Keep rule:** Emit invariant **ONLY if** `run.exitCode !== null && run.exitCode !== 0`. If `exitCode === 0`, skip silently.
   - Assertions: `exitCode: run.exitCode` + (if `run.stderr.trim().length > 0`, `stderrContains: [firstLineOrToken(run.stderr, 64)]`).
   - Metadata: `id: "inv-cli-holdout-missing-" + slug([subcommand, flag])`, `holdout: true`, `holdoutHint: \`Missing value handling for ${flag}\``, `tags: ["holdout", "negative", "flag"]`.
3. **Stdin-accepting subcommands:** Identify subcommands whose `<subcommand> --help` stdout matches `/\bstdin\b|\bstandard input\b|\bpipe\b/i` (capped at `4` subcommands). For each, execute `[subcommand]` with `stdin: ""` and `stdin: "{bad-json"`.
   - **Keep rule:** Emit invariant **ONLY if** `run.exitCode !== null && run.exitCode !== 0`.
   - Metadata: `id: "inv-cli-holdout-stdin-" + slug([subcommand, kind])`, `holdout: true`, `holdoutHint: \`Invalid or empty stdin handling for ${subcommand}\``, `tags: ["holdout", "negative", "stdin"]`.
4. **Unknown subcommand probe:** Execute `["__vibecode_unknown_cmd__"]`. Emit `inv-cli-holdout-unknown-cmd` (`holdout: true`, `holdoutHint: "Unknown subcommand rejection"`) **ONLY if** `run.exitCode !== null && run.exitCode !== 0`.
5. **Untrusted output fencing:** Any golden stdout/stderr embedded into `SPEC.md` is truncated to `4096` chars and escapes triple backticks (` ``` ` → `` ` ` ` ``).

### 3.2 Web Ingest (`src/ingestors/web.ts`)
1. **`--crawl-depth <n>` (`1..3`, default `1` = initial routes only with 0 hops; `2` = 1 hop; `3` = 2 hops; max `12` total routes):**
   - Starting from initial routes (default `["/"]`), perform BFS up to `crawlDepth - 1` hops before/during route ingestion.
   - Extract same-origin `<a href>` links:
     - When `browser` is active (`PlaywrightPageLike` has `$$eval` and no `content()`): call `await page.$$eval("a[href]", els => els.map(el => el.getAttribute("href") || ""))`.
     - When using HTTP `fetchRoute` fallback: parse `<a\s+[^>]*href=["']([^"'#]+)["']` from `obs.html`.
   - Normalize each href with `new URL(href, baseUrl).pathname` (skip cross-origin URLs, `/favicon.ico`, and `/\.(css|js|mjs|png|jpg|jpeg|webp|svg|ico|woff2?|pdf)$/i`). Stop adding routes once `routes.length >= 12`.
2. **Holdout 404 & explicit holdout routes:**
   - For each path in `options.holdoutRoutes ?? []`, ingest as `web_route` with `holdout: true`, `holdoutHint: \`Holdout route ${routePath}\``.
   - Probe `/__vibecode_not_found_probe__`: if status is `404`, emit `inv-web-holdout-404` (`holdout: true`, `holdoutHint: "404 Not Found status handling"`, `expected: { status: 404 }`).
3. **Playwright reference screenshot reuse (`web/${slug}.png`):**
   - Reuse the existing screenshot file already saved by `web.ts` to `artifacts.files[\`web-${slug}\`]` (`web/${slug}.png` under `.vibecode/artifacts/`).
   - Resolve its disk path via `artifactPath(artifacts.files[\`web-${slug}\`], cwd)` (`src/core/store.ts`), then decode with `await decodeImage(absFile, { sharp: deps.sharp })` and compute `extractPalette(img)` (`src/core/visual.ts`, wrapped in `try/catch` so mock `PlaywrightPageLike` returning dummy non-PNG buffers skips visual invariant cleanly without crashing).
   - When `img` decodes cleanly, emit `inv-web-visual-${slug}` (`domain: "web"`, `type: "image_perceptual"`, `severity: "soft"`, `input: { referenceArtifact: \`web-${slug}\`, urlPath: route.path }`, `expected: { dimensions: { width: img.width, height: img.height }, nonBlank: true, palette }`, `tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.25 }`).
   - When Playwright is unavailable, skip visual screenshot capture without failing `web_route` HTTP ingest.

---

## 4. Zero-Assumption `.vibecode/SPEC.md` Generator (`src/core/spec-writer.ts`)

### Public Signatures
```ts
export interface WriteSpecOptions {
  contract: ContractV02;
  outPath?: string; // defaults to resolveWorkspace(workspaceDir).specPath
}
export function buildSpecMarkdown(contract: ContractV02): string;
export function writeSpecFile(workspaceDir: string, options: WriteSpecOptions): string;
```

### Deterministic Template
`buildSpecMarkdown(contract)` builds Markdown using **only** `visible = contract.invariants.filter(inv => inv.holdout !== true)` and reads `contract.target.sources` (`ContractSource[]`) and `contract.thresholds` (`ParityThresholds`):
1. **Header:** `# ${contract.target.name} — Re-Implementation Specification` + table of `contract.target.domains`, `contract.target.sources.map(s => \`${s.kind}: ${s.ref}\`)`, `thresholds.hardBehavioralParity`, `thresholds.softPerceptualParity`, `thresholds.softGateMode`.
2. **Zero-Assumption Contract Rules:** States that every parameter default, error exit code, JSON schema field, and layout constraint listed below is binding; internal helper structure is unconstrained.
3. **Build Slices (`## Slices`):** Ordered table from `contract.slices ?? []` (`id`, `title`, `dependsOn`, `invariantIds`).
4. **Visible Contracts by Invariant Type:**
   - `command`: `input.args`, `input.stdin`, `expected.exitCode`, `expected.stdoutContains`, `expected.stderrContains`, `expected.jsonSchema` (pretty JSON), and truncated/escaped `expected.goldenStdout` (`<= 4096` chars).
   - `web_route` / `web_flow` / `web_network`: `input.path`, `expected.status`, `expected.titleContains`, `expected.landmarks`, `input.steps`, `expected.networkCalls`.
   - `http`: `input.method`, `input.path`, `input.query`, `expected.status`, `expected.jsonSubset`, `expected.jsonSchema`.
   - `image_layout` / `image_perceptual`: `expected.dimensions`, `expected.palette`, `expected.regions`, `tolerance.minSSIM`, `tolerance.maxPixelDiffRatio`, `tolerance.minLayoutIoU`.
   - `video_timeline`: `expected.states` (timestamp, hash), `expected.transitions` (subtitle cues), `tolerance.stateMatchFloor`.
   - `repo_exports`: `expected.filesPresent`, `expected.exports`.
5. **Holdout Notice (`## Holdout Verification`):** Prints only count (`const holdoutCount = contract.invariants.length - visible.length`): e.g. `> ${holdoutCount} unseen holdout invariants (negative inputs, boundary cases) are stored in .vibecode/contract.json and checked during verify.` Never writes holdout inputs or expectations.
6. **Determinism:** Do NOT include `contract.createdAt` or `new Date()` inside `SPEC.md`; two runs with the same invariants/target produce byte-for-byte identical output.

---

## 5. Standalone Visual Proof Report (`src/core/html-report.ts`)

### Public Signatures
```ts
export interface HtmlReportInput {
  contract: ContractV02;
  report: ParityReport;
  workspaceDir: string;
}
export function buildHtmlReport(input: HtmlReportInput): string;
export function writeHtmlReport(input: HtmlReportInput, outPath?: string): string; // defaults to resolveWorkspace(workspaceDir).htmlReportPath
```

### Design, Data Contract & Embedding Rules
1. **Zero external requests:** 100% inline `<style>` and inline `<script>`; zero `http://`/`https://` `<link>`/`<script>`/`<img>` tags.
2. **Styling tokens (Antigravity / Vercel hairline light theme):** Canvas `#fafafa`, surface `#ffffff`, border `1px solid #ebebeb`, primary ink `#171717`, body `#4d4d4d`, mute `#888888`, fail `#c50000` / `#fef2f2`, pass `#15803d` / `#f0fdf4`.
3. **Image resolution & Base64 embedding:**
   - Reads `metrics.referencePath`, `metrics.candidatePath`, and `diff.diffPng` from each `InvariantResult`.
   - Resolves relative paths against `workspaceDir`; if file exists and `size <= 2 * 1024 * 1024` bytes, embeds `"data:image/png;base64," + buf.toString("base64")`. If `> 2 MB` or missing, renders safe text fallback with path + byte size.
4. **Interactive Before / After Slider:** Rendered for every invariant where both `referencePath` and `candidatePath` resolved to base64 URIs. Uses an HTML `<input type="range" min="0" max="100" value="50">` controlling `clip-path: inset(0 calc(100% - var(--pos)) 0 0)` on the Target overlay + a checkbox toggle for `diffPng` heatmap overlay.
5. **Non-Visual Sections:** Renders KPI summary cards (`gate.status`, `hard.passed/hard.total`, `soft.meanScore`, holdout count, total duration), slice status pills, and `<details>` unified monospace diffs (`diff.goldenStdout.unified`, `failures[]`, `diagnostic`) — escaping all HTML entities (`&`, `<`, `>`, `"`, `'`) to prevent XSS from ingested target outputs.

---

## 6. CLI & MCP Wiring (`src/cli.ts`, `src/mcp/server.ts`)

### `src/cli.ts` Additions
- **`VALUE_FLAGS`:** add `"crawl-depth"`, `"holdout-route"`, `"out"`.
- **`BOOL_FLAGS`:** add `"no-spec"`, `"no-report"`, `"reveal-holdouts"`.
- **`ingest`:** validate `--crawl-depth` (`1..3`, else throw `VibecodeError("CONFIG_INVALID", ...)` and update `fail()` in `src/cli.ts` to map `CONFIG_INVALID` to exit code `2`); write `.vibecode/SPEC.md` unless `--no-spec`, and include `specPath` in CLI JSON output.
- **`verify`:** forward `revealHoldouts: Boolean(flags["reveal-holdouts"])` in `OracleContext` to `verifyContract()`; write `.vibecode/report.html` unless `--no-report`, and include `htmlReportPath` in CLI JSON output (keeping `reportPath: ".vibecode/last-report.json"` unchanged).
- **`report` subcommand:** `vibecode-anything report [--out <file.html>]`
  - Reads `.vibecode/contract.json` + `.vibecode/last-report.json` via `readContract()` and `readLastReport()`; if either is missing/invalid, exits `2` with diagnostic JSON (`CONTRACT_NOT_FOUND` / `NOT_FOUND`).
  - Writes HTML to `--out` (or `.vibecode/report.html`), prints `{ ok: true, command: "report", htmlReportPath }` JSON, exits `0`.

### `src/mcp/server.ts` Updates (Strict `additionalProperties: false`)
- **`vibecode_ingest.inputSchema.properties`:** add:
  - `noSpec: { type: "boolean" }`
  - `crawlDepth: { type: "integer", minimum: 1, maximum: 3 }`
  - `holdoutRoutes: { type: "array", items: { type: "string" } }`
  - Return `specPath` in `structuredContent`.
- **`vibecode_verify.inputSchema.properties`:** add:
  - `noReport: { type: "boolean" }`
  - Return `htmlReportPath` in `structuredContent` (never expose `revealHoldouts` in MCP).
- **New tool `vibecode_report`:**
  - `inputSchema`: `{ type: "object", properties: { outPath: { type: "string" } }, additionalProperties: false }`.
  - Reads contract + last report, writes HTML, returns `{ ok: true, htmlReportPath }`.
- **New resources:**
  - `vibecode://spec` (`mimeType: "text/markdown"`, reads `.vibecode/SPEC.md`)
  - `vibecode://report-html` (`mimeType: "text/html"`, reads `.vibecode/report.html`)

---

## 7. Automated Test Acceptance Criteria (`test/`)

1. `test/spec-writer.test.ts`:
   - Deterministic byte-for-byte `SPEC.md` output across all `InvariantType`s using `contract.target.sources`.
   - Proves `holdout: true` invariants NEVER leak expected values into `SPEC.md`, while holdout count IS printed.
   - Proves triple-backtick escaping and `4096`-char truncation.
2. `test/deep-ingest.test.ts`:
   - CLI ingest synthesizes missing-flag-value, stdin, and unknown-cmd holdout invariants (only when `exitCode !== 0`), and redacts holdout failures in `ParityReport`, `last-report.json`, and `vibecode_diff` while `--reveal-holdouts` shows them.
   - Web ingest `--crawl-depth 2` crawls internal links up to 12 routes, `--holdout-route` marks holdout, `--crawl-depth 9` exits `2`, and mocked Playwright reuses `web/<slug>.png` under `.vibecode/artifacts/`.
3. `test/html-report.test.ts`:
   - Verifies `.vibecode/report.html` contains zero `http://`/`https://` `<script>`/`<link>`/`<img>` references and HTML-escapes adversarial `<script>` payloads in diffs.
   - Verifies inline `data:image/png;base64,` Before/After slider + `diffPng` toggle when `metrics.referencePath` & `metrics.candidatePath` exist, and clean non-visual fallback for CLI/API.
   - Verifies `vibecode-anything report`, `vibecode_report` MCP tool, and `vibecode://spec` / `vibecode://report-html` resources.
4. Full gate: `npm run typecheck && npm run build && npm test` passes 100% with zero skipped core assertions.
