# Programmatic TypeScript / ESM SDK Guide

`vibecode-anything` exports a zero-dependency ESM + TypeScript SDK alongside its CLI so you can embed deterministic ingestion, differential verification, closed-loop agent automation, visual HTML proof reports, parity badges, watch mode, diagnostics, and custom oracle injection directly into Node.js tools, test suites, and CI scripts.

---

## Installation & Package Entry Points

Requirements: **Node.js `>=20.0.0`** and ESM (`"type": "module"`). Zero runtime dependencies.

```bash
npm install vibecode-anything
```

`package.json` exposes two entry points:

| Subpath | Target | Purpose |
| --- | --- | --- |
| `"vibecode-anything"` (`"."`) | `./dist/index.js` + `./dist/index.d.ts` | Full programmatic ESM + TypeScript SDK |
| `"vibecode-anything/cli"` (`"./cli"`) | `./dist/cli.js` | Compiled CLI entrypoint for programmatic spawning |

```ts
// Main SDK import
import {
  parseYaml,
  detectDomain,
  ingest,
  verifyContract,
  writeHtmlReport,
  renderParityBadgeSvg,
  renderPrCommentMarkdown
} from "vibecode-anything";

// Optional: resolve the bundled CLI path when spawning child processes
import { fileURLToPath } from "node:url";
const cliPath = fileURLToPath(import.meta.resolve("vibecode-anything/cli"));
```

---

## End-to-End Pipeline Example

The following offline-capable pipeline parses an OpenAPI YAML spec with the built-in zero-dependency YAML parser, ingests it into a validated v0.2 contract and `SPEC.md`, verifies a candidate server, and emits `.vibecode/report.html`, a flat-square parity SVG badge, a PR Markdown summary, and a pretty terminal summary:

```ts
import fs from "node:fs";
import path from "node:path";
import {
  parseYaml,
  detectDomain,
  ingest,
  makeDefaultContract,
  validateContract,
  writeContract,
  readContract,
  writeSpecFile,
  verifyContract,
  writeLastReport,
  writeHtmlReport,
  renderParityBadgeSvg,
  writeParityBadgeSvg,
  renderPrCommentMarkdown,
  writePrCommentMarkdown,
  formatPrettyReport,
  type BadgeOptions,
  type ContractV02,
  type IngestOptions,
  type OracleContext,
  type ParityReport,
  type PrSummaryOptions,
  type WriteHtmlReportOptions
} from "vibecode-anything";

const workspaceDir = path.resolve("./my-service");
const openapiPath = path.join(workspaceDir, "openapi.yaml");
const baseUrl = "http://127.0.0.1:4000";

// 1. Parse YAML directly (zero external YAML deps)
const rawYaml = fs.readFileSync(openapiPath, "utf8");
const parsedSpec = parseYaml(rawYaml) as { openapi?: string; paths?: Record<string, unknown> };
console.log("OpenAPI version:", parsedSpec.openapi);

// 2. Auto-detect domain and ingest reference into invariants
const domain = detectDomain(openapiPath); // "api"
const ingestOpts: IngestOptions = {
  domain,
  source: openapiPath,
  cwd: workspaceDir,
  baseUrl
};
const ingested = await ingest(ingestOpts);

// 3. Assemble, validate, and persist .vibecode/contract.json + .vibecode/SPEC.md
const contract: ContractV02 = makeDefaultContract({
  name: "my-service-api",
  domain: ingested.domain,
  source: openapiPath
});
contract.target.sources = ingested.sources;
contract.artifacts = ingested.artifacts;
contract.invariants = ingested.invariants;

const validation = validateContract(contract);
if (!validation.ok) {
  throw new Error(`Invalid contract: ${JSON.stringify(validation.errors)}`);
}

writeContract(contract, workspaceDir, { force: true, replaceHoldouts: true });
const loaded = readContract(workspaceDir);
const specPath = writeSpecFile(workspaceDir, { contract: loaded });

// 4. Run differential verification against the candidate target
const ctx: OracleContext = {
  target: baseUrl,
  cwd: workspaceDir,
  contract: loaded,
  wcagLevel: "AA",
  strict: true,
  useCache: true
};
const report: ParityReport = await verifyContract(loaded, ctx);
writeLastReport(report, workspaceDir);

// 5. Generate self-contained visual HTML proof report
const htmlOpts: WriteHtmlReportOptions = {
  contract: loaded,
  report,
  workspaceDir
};
const reportHtmlPath = writeHtmlReport(workspaceDir, htmlOpts);

// 6. Render & write parity SVG badge + PR Markdown summary
const badgeOpts: BadgeOptions = { label: "api parity" };
const badgeSvg = renderParityBadgeSvg(report, badgeOpts);
writeParityBadgeSvg(path.join(workspaceDir, ".vibecode", "parity.svg"), report, badgeOpts);

const prOpts: PrSummaryOptions = {
  contractName: loaded.target.name,
  target: baseUrl,
  reportHtmlPath
};
const prMarkdown = renderPrCommentMarkdown(report, prOpts);
writePrCommentMarkdown(path.join(workspaceDir, ".vibecode", "pr-summary.md"), report, prOpts);

// 7. Format terminal summary
console.log(formatPrettyReport(report, { contractName: loaded.target.name, target: baseUrl, reportHtmlPath }));
console.log({ specPath, badgeBytes: badgeSvg.length, markdownChars: prMarkdown.length });
```

---

## Closed-Loop Automation (`runClosedLoop`, `parseAgentSpec`)

Run the stateless Goldfish loop programmatically: each iteration verifies the target, detects contract/spec tampering or parity plateaus, and invokes a fresh coding-agent context with `SPEC.md` and redacted failing diffs.

```ts
import {
  parseAgentSpec,
  detectAvailableAgent,
  runClosedLoop,
  readRunHistory,
  formatPrettyRun,
  type ParsedAgentSpec,
  type RunLoopDeps,
  type RunLoopOptions,
  type RunLoopResult
} from "vibecode-anything";

// Parse an agent spec: "auto" | "claude" | "codex" | "agy" | "opencode" | "mock:<script>"
const spec: ParsedAgentSpec = parseAgentSpec("mock:./scripts/mock-fixer.mjs");
console.log("Parsed agent:", spec.kind, spec.mockScript);

// Or detect the first available CLI agent on PATH (order: CLI_AGENT_ORDER)
const detected = detectAvailableAgent();
console.log("Detected local agent:", detected);

const runOptions: RunLoopOptions = {
  target: "node ./dist/app.js",
  targetArgv: ["node", "./dist/app.js", "--port", "4000"], // optional argv array (no shell re-splitting)
  source: "node ./dist/reference.js",
  sourceArgv: ["node", "./dist/reference.js"], // optional reference argv array for auto-ingest
  cwd: process.cwd(),
  agent: "auto",
  maxIterations: 8,
  maxMinutes: 20,
  plateauLimit: 3,
  strict: false,
  useCache: true,
  dryRun: false
};

// Optional dependency injection for offline testing or custom agent runners
const runDeps: RunLoopDeps = {};

const result: RunLoopResult = await runClosedLoop(runOptions, runDeps);
console.log(formatPrettyRun(result));

if (!result.ok) {
  // RunStopReason: "passed" | "dry_run" | "max_iterations" | "max_minutes"
  // | "plateau" | "quota_exceeded" | "contract_tampered" | "adapter_missing" | "agent_error"
  console.error("Stopped early:", result.stoppedReason, result.tamperedFiles ?? []);
}

// Inspect persisted convergence history (.vibecode/history.json)
const history = readRunHistory(process.cwd());
console.log("Recorded iterations:", history.length);
```

Additional closed-loop and adapter utilities exported by `vibecode-anything`:
- `CLI_AGENT_ORDER` — default detection priority (`["claude", "codex", "agy", "opencode"]`).
- `QUOTA_EXCEEDED_RE` — regex used to detect rate-limit / quota exhaustion errors.
- `buildGoldfishPrompt`, `buildAgentCliArgs`, `invokeAgent`, `defaultAgentCommandRunner`, `findExecutableInPath`.
- `sortSlicesTopologically`, `writeRunHistory`, `resolveHistoryPath`.

---

## Watch, Doctor & Setup (`startWatch`, `runDoctor`, `runSetup`)

### Continuous Watch Mode (`startWatch`)

Re-run differential verification automatically on file changes with debouncing and `newlyFixed` / `newlyBroken` tracking:

```ts
import {
  startWatch,
  formatWatchEvent,
  type WatchHandle,
  type WatchOptions
} from "vibecode-anything";

const controller = new AbortController();

const watchOpts: WatchOptions = {
  target: "node ./dist/app.js",
  cwd: process.cwd(),
  watchPaths: ["src"],
  debounceMs: 250,
  strict: false,
  sliceIds: ["cli-core"],
  runOnStart: true,
  signal: controller.signal,
  onRun: (event) => {
    console.log(formatWatchEvent(event));
    if (event.report.gate.passed) {
      console.log("All invariants passing!");
    }
  },
  onError: (err) => {
    console.error("Watch verification error:", err);
  }
};

const handle: WatchHandle = await startWatch(watchOpts);

// Trigger an on-demand verification cycle or stop cleanly
handle.trigger(["src/index.ts"]);
setTimeout(() => controller.abort(), 60_000);
await handle.done;
```

### Environment Diagnostics (`runDoctor`)

Inspect Node.js version, optional adapters (`playwright`, `ffmpeg`, `sharp`), external bridge CLIs (`rea`, `cli-anything`), and MCP client registrations:

```ts
import {
  runDoctor,
  type DoctorOptions,
  type DoctorReport
} from "vibecode-anything";

const doctorOpts: DoctorOptions = {
  cwd: process.cwd(),
  scope: "project",
  strict: false
};

const doctor: DoctorReport = await runDoctor(doctorOpts);
console.log("Doctor OK:", doctor.ok, "Summary:", doctor.summary);
for (const check of doctor.checks) {
  console.log(`[${check.status}] ${check.id}: ${check.message}`);
}
```

### Client MCP & Skill Registration (`runSetup`)

Register the stdio MCP server (`createMcpServer`) and `SKILL.md` across supported coding agents (`SUPPORTED_CLIENTS`: `"claude-code"`, `"cursor"`, `"antigravity"`, `"codex"`, `"opencode"`, `"windsurf"`, `"cline"`):

```ts
import {
  SUPPORTED_CLIENTS,
  runSetup,
  type SetupOptions,
  type SetupReport
} from "vibecode-anything";

const setupOpts: SetupOptions = {
  clients: ["claude-code", "cursor", "antigravity"],
  scope: "project",
  dryRun: true,
  cwd: process.cwd()
};

const plan: SetupReport = await runSetup(setupOpts);
console.log("Supported clients:", SUPPORTED_CLIENTS);
console.log("Planned changes:", plan.summary, plan.changes);
```

---

## Custom Oracle Injection (`VerifyDeps`)

Both `verifyContract(contract, ctx, deps)` and `verifyInvariant(invariant, ctx, deps)` accept a `VerifyDeps` object so you can mock or inject network, browser, image, or video backends without spawning external processes or opening sockets:

```ts
export interface VerifyDeps {
  sharp?: SharpLike | null;
  playwright?: PlaywrightLike | null;
  ffmpegAdapter?: FfmpegAdapter | null;
  fetchRoute?: (
    url: string,
    timeoutMs?: number,
    headers?: Record<string, string>
  ) => Promise<FetchRouteObservation>;
  fetchWithTimeout?: (
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
      timeoutMs?: number;
    }
  ) => Promise<HttpResponseObservation>;
}
```

Example: running an HTTP API contract completely in-memory by injecting `fetchWithTimeout`:

```ts
import {
  readContract,
  verifyContract,
  type OracleContext,
  type VerifyDeps
} from "vibecode-anything";

const contract = readContract(process.cwd());

const deps: VerifyDeps = {
  fetchWithTimeout: async (url, options) => {
    const pathname = new URL(url).pathname;
    if ((options?.method ?? "GET") === "GET" && pathname === "/health") {
      const payload = { status: "ok", version: "1.0.0" };
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify(payload),
        json: payload
      };
    }
    return {
      status: 404,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ error: "not_found" }),
      json: { error: "not_found" }
    };
  }
};

const ctx: OracleContext = {
  target: "http://mock.local",
  cwd: process.cwd(),
  contract
};

const report = await verifyContract(contract, ctx, deps);
console.log("In-memory gate:", report.gate.status, "Hard parity:", report.hard.parity);
```

You can also inspect or compose lower-level oracle primitives directly:
- `getOracle(type)` — resolves the built-in `OracleFn` for any invariant type (`command`, `http`, `repo_exports`, `web_route`, `web_flow`, `web_network`, `image_layout`, `image_perceptual`, `video_timeline`).
- `verifyInvariant(invariant, ctx, deps)` — executes a single invariant with automatic holdout redaction.
- `scoreReport(contract, results, options)` and `redactHoldoutResult(invariant, outcome, revealHoldouts)`.

---

## Error Handling (`VibecodeError`, `ERROR_CODES`)

Every SDK module throws structured `VibecodeError` instances that serialize to the shared `Diagnostic` envelope (`{ code, message, adapter?, installHint?, fallbackHint?, details? }`).

### Standard `ERROR_CODES`

| Constant | Value | Typical Cause |
| --- | --- | --- |
| `ERROR_CODES.CONTRACT_INVALID` | `"CONTRACT_INVALID"` | Malformed contract JSON, invalid flags, or schema violation |
| `ERROR_CODES.CONTRACT_NOT_FOUND` | `"CONTRACT_NOT_FOUND"` | Missing `.vibecode/contract.json` or `.vibecode/last-report.json` |
| `ERROR_CODES.ADAPTER_MISSING` | `"ADAPTER_MISSING"` | Optional runtime (`playwright`, `ffmpeg`, agent CLI) unavailable |
| `ERROR_CODES.ADAPTER_DEGRADED` | `"ADAPTER_DEGRADED"` | Adapter present but running in degraded fallback mode |
| `ERROR_CODES.TARGET_MISSING` | `"TARGET_MISSING"` | Required `--target` or `--source` argument missing or empty |
| `ERROR_CODES.EXEC_TIMEOUT` | `"EXEC_TIMEOUT"` | Candidate command or probe exceeded timeout budget |
| `ERROR_CODES.UNSUPPORTED_FORMAT` | `"UNSUPPORTED_FORMAT"` | Unsupported media, OpenAPI, or trace file format |
| `ERROR_CODES.BRIDGE_FORMAT_ERROR` | `"BRIDGE_FORMAT_ERROR"` | Invalid `rea` or `cli-anything` bridge manifest |

### Catching & Serializing Diagnostics

```ts
import {
  ERROR_CODES,
  VibecodeError,
  errorCode,
  errorMessage,
  toDiagnostic,
  readContract,
  type Diagnostic
} from "vibecode-anything";

try {
  const contract = readContract("./missing-workspace");
  console.log(contract.target.name);
} catch (err: unknown) {
  if (err instanceof VibecodeError && err.code === ERROR_CODES.CONTRACT_NOT_FOUND) {
    const diag: Diagnostic = err.toJSON();
    console.error("Contract missing:", diag.message);
  } else {
    // Works safely on any unknown thrown value
    console.error(errorCode(err) ?? "INTERNAL_ERROR", errorMessage(err));
    console.error(JSON.stringify(toDiagnostic(err), null, 2));
  }
}
```

---

### Reverse OpenAPI 3.0.3 & Playwright `.spec.ts` Export (`exportOpenApiSpec`, `exportPlaywrightTests`)

Compile captured HTTP traffic cleanly back into an OpenAPI 3.0.3 YAML/JSON spec, or generate a standalone `@playwright/test` suite (`web_route`, `web_flow`, `web_network`, `http`):

```ts
import {
  exportContractTests,
  exportOpenApiSpec,
  exportPlaywrightTests,
  readContract,
  serializeYaml,
  writeOpenApiSpec,
  writePlaywrightTests
} from "vibecode-anything";

const contract = readContract(process.cwd());

// 1. Reverse-compile HTTP invariants into lossless OpenAPI 3.0.3 YAML (or format: "json")
const specResult = exportOpenApiSpec(contract, { format: "yaml", serverUrl: "http://127.0.0.1:3000" });
writeOpenApiSpec(contract, { format: "yaml", outPath: "./openapi.yaml" });
const roundtripYaml = serializeYaml(specResult.spec);

// 2. Generate standalone @playwright/test .spec.ts suite (via format: "playwright" or direct helper)
const pwViaGeneric = exportContractTests(contract, { format: "playwright", target: "http://127.0.0.1:3000" });
const pwDirect = exportPlaywrightTests(contract, { target: "http://127.0.0.1:3000" });
writePlaywrightTests(contract, { outPath: "./tests/vibecode-contract.spec.ts" });
console.log({ yamlBytes: roundtripYaml.length, pwGeneric: pwViaGeneric.exportedCount, pwDirect: pwDirect.exportedCount });
```

---

### Deterministic Contract Mock Server & HTTP Collection Export (`startContractMockServer`, `exportHttpCollection`)

Spin up an offline contract mock server (synthesizing schema-valid JSON & HTML landmarks while keeping holdouts invisible) or export visible HTTP invariants as `.http`, Copy-as-cURL, or Postman v2.1 collections:

```ts
import {
  exportHttpCollection,
  formatPrettyMockServer,
  readContract,
  startContractMockServer,
  verifyContract,
  writeHttpCollection
} from "vibecode-anything";

const contract = readContract(process.cwd());

// 1. Export lossless .http, curl, or postman collections (secrets & holdouts stripped)
const curlBundle = exportHttpCollection(contract, { format: "curl", baseUrl: "http://127.0.0.1:8080" });
writeHttpCollection(contract, { format: "postman", outPath: "./postman.collection.json" });

// 2. Start a deterministic HTTP/web mock server directly from the contract
const mock = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
try {
  console.log(formatPrettyMockServer(mock));
  const selfVerify = await verifyContract(contract, { target: mock.url, cwd: process.cwd() });
  console.log({ curlCount: curlBundle.exportedCount, mockSelfParity: selfVerify.hard.parity });
} finally {
  await mock.close();
}
```

---

### Typed Client Codegen & W3C HAR 1.2 Archive Export (`exportClientCode`, `exportHarArchive`)

Generate zero-dependency typed API clients (`ts-fetch`, `python`, `go`) or W3C HAR 1.2 archives cleanly with holdout exclusion and secret redaction:

```ts
import {
  exportClientCode,
  exportHarArchive,
  formatPrettyClientExport,
  readContract,
  writeClientCode,
  writeHarArchive
} from "vibecode-anything";

const contract = readContract(process.cwd());

const tsClient = exportClientCode(contract, { format: "ts-fetch", baseUrl: "http://127.0.0.1:8080" });
writeClientCode(contract, "./generated/client.py", { format: "python", baseUrl: "http://127.0.0.1:8080" });
console.log(formatPrettyClientExport(tsClient));

const har = exportHarArchive(contract, { baseUrl: "http://127.0.0.1:8080" });
const harWritten = writeHarArchive(contract, "./artifacts/replay.har", { baseUrl: "http://127.0.0.1:8080", pretty: true });
console.log({ harEntries: har.exportedCount, outPath: harWritten.outPath });
```

---

### Reverse GraphQL SDL & Standalone MCP Server Codegen (`exportGraphqlSchema`, `exportMcpServer`)

Export visible HTTP & REST routes into lossless GraphQL SDL/Introspection or compile visible HTTP & CLI invariants into a standalone runnable zero-dependency stdio MCP server:

```ts
import {
  exportGraphqlSchema,
  exportMcpServer,
  formatPrettyMcpExport,
  readContract,
  writeGraphqlSchema,
  writeMcpServer
} from "vibecode-anything";

const contract = readContract(process.cwd());

const sdl = exportGraphqlSchema(contract, { format: "sdl", includeRestFallback: true });
writeGraphqlSchema(contract, "./generated/schema.graphql", { format: "sdl" });

const mcp = exportMcpServer(contract, { format: "node-mjs", baseUrl: "http://127.0.0.1:8080" });
writeMcpServer(contract, "./generated/mcp-server.mjs", { format: "node-mjs" });
console.log(formatPrettyMcpExport(mcp));
console.log({ graphqlOps: sdl.exportedCount, mcpTools: mcp.toolNames });
```

---

### Contract Schema Codegen & Load Benchmarks (`exportContractSchemas`, `exportLoadSuite`)

Compile visible HTTP & CLI contract schemas into Zod, Draft 2020-12 JSON Schema, or strict TypeScript runtime type guards (`is<Name>()`), and generate secret-free k6, Artillery, or zero-dep Node load benchmarks:

```ts
import {
  exportContractSchemas,
  exportLoadSuite,
  readContract,
  writeContractSchemas,
  writeLoadSuite
} from "vibecode-anything";

const contract = readContract(process.cwd());

const schemas = exportContractSchemas(contract, { format: "typescript", strict: true });
writeContractSchemas(contract, "./generated/contract-schemas.ts", { format: "typescript", strict: true });

const bench = exportLoadSuite(contract, { format: "node-bench", baseUrl: "http://127.0.0.1:8080", strict: true });
const benchWritten = writeLoadSuite(contract, "./generated/load-bench.mjs", { format: "node-bench", strict: true });
console.log({ schemas: schemas.schemaCount, loadScenarios: bench.scenarioCount, outPath: benchWritten.outPath });
```

---

### Interactive Docs Portal & `llms.txt` + AsyncAPI 2.x/3.x Ingest (`exportContractDocs`, `ingestAsyncApi`)

Generate Markdown API/CLI documentation, zero-CDN interactive HTML explorers, and AI-agent `llms.txt` manifests directly from visible contracts, or ingest AsyncAPI 2.x/3.x channel specifications:

```ts
import {
  exportContractDocs,
  ingestAsyncApi,
  readContract,
  writeContractDocs
} from "vibecode-anything";

await ingestAsyncApi({ source: "./asyncapi.yaml", domain: "asyncapi" });
const contract = readContract(process.cwd());

const md = exportContractDocs(contract, { format: "markdown", baseUrl: "https://api.example.com" });
writeContractDocs(contract, "./generated/api-explorer.html", { format: "html", strict: true });
writeContractDocs(contract, "./generated/llms.txt", { format: "llms-txt", strict: true });
console.log({ documented: md.documentedCount, warnings: md.warnings });
```

---

### Protobuf `.proto` Service Ingest & CI/CD Parity Pipeline Export (`ingestProto`, `exportCiPipeline`)

Ingest Protocol Buffers (`.proto`, `proto2`/`proto3` with `google.api.http` or ConnectRPC endpoints) and compile visible contracts into GitHub Actions, GitLab CI, or POSIX Makefile parity pipelines:

```ts
import {
  exportCiPipeline,
  ingestProto,
  readContract,
  writeCiPipeline
} from "vibecode-anything";

await ingestProto({ source: "./orders.proto", domain: "proto" });
const contract = readContract(process.cwd());

const gh = exportCiPipeline(contract, { format: "github-actions", strict: true, cache: true });
writeCiPipeline(contract, "./.github/workflows/vibecode-parity.yml", { format: "github-actions", strict: true });
writeCiPipeline(contract, "./Makefile.vibecode", { format: "makefile", strict: true });
console.log({ invariants: gh.invariantCount, slices: gh.sliceIds });
```

---

### OpenRPC 1.x JSON-RPC 2.0 Ingest & Server Scaffold Codegen (`ingestOpenRpc`, `exportServerScaffold`)

Ingest OpenRPC 1.x JSON/YAML specs (`$ref`/`allOf`/paramStructure) into JSON-RPC 2.0 `http` invariants, and compile visible HTTP/web contracts into runnable `node-http`, `express-ts`, or `python-http` starter server scaffolds:

```ts
import {
  exportServerScaffold,
  formatPrettyServerExport,
  ingestOpenRpc,
  readContract,
  writeServerScaffold
} from "vibecode-anything";

await ingestOpenRpc({ source: "./petstore.openrpc.json", domain: "openrpc" });
const contract = readContract(process.cwd());

const scaffold = exportServerScaffold(contract, { format: "node-http", port: 3000, strict: true });
writeServerScaffold(contract, "./generated/server.mjs", { format: "node-http", port: 3000, strict: true });
console.log(formatPrettyServerExport(scaffold));
```

---

### Diff-Driven Impact Analysis, Smart Watch & Oracle Strength Audit (`analyzeImpact`, `startWatch`, `auditContractStrength`)

Map changed files (from git or live file edits) to the minimal affected invariant subset with fail-closed fallbacks, run `startWatch` in `smart: true` mode with native multi-domain `targets`/`vars`/`mode`/`concurrency`, and score contract resistance to stub-bypass mutants:

```ts
import {
  analyzeImpact,
  auditContractStrength,
  formatPrettyImpact,
  formatPrettyMutationAudit,
  getGitChangedFiles,
  readContract,
  readHoldouts,
  startWatch
} from "vibecode-anything";

const contract = readContract(process.cwd());

// 1. Diff-driven impact selection (fail-closed on config, contract, or shared-hub edits)
const changedFiles = getGitChangedFiles(process.cwd());
const impact = analyzeImpact(contract, changedFiles, { cwd: process.cwd(), selectAllOnEmpty: false });
console.log(formatPrettyImpact(impact));

// 2. Smart selective watch with native multi-target map + concurrency
const watcher = await startWatch({
  targets: { api: "http://127.0.0.1:3000", cli: "node ./dist/cli.js" },
  concurrency: 4,
  smart: true,
  cwd: process.cwd(),
  onRun: (event) => console.log(event.impact?.summary, event.report.gate.status)
});
await watcher.close();

// 3. Static oracle strength & stub-bypass mutation self-audit
const strength = auditContractStrength(contract, {
  strict: true,
  holdoutCount: readHoldouts(process.cwd()).length
});
console.log(formatPrettyMutationAudit(strength));
```

---

### Latency/Payload Budgets & Persistent Verification Trends (`verifyPerfBudget`, `appendTrendEntry`, `analyzeTrends`)

Enforce live HTTP/CLI latency percentile (`p50`/`p95`/`p99`/`mean`/`max`) and UTF-8 payload byte ceilings (`perf_budget`, never served from replay cache), and track holdout-opaque verification history, Unicode sparklines, latency drift, and flaky hotspots in `.vibecode/trends.ndjson`:

```ts
import {
  analyzeTrends,
  appendTrendEntry,
  computeLatencyPercentiles,
  evaluatePerfBudget,
  formatPrettyTrends,
  readTrendEntries,
  verifyPerfBudget,
  type LatencyPercentiles,
  type TrendReport
} from "vibecode-anything";

// 1. Live HTTP or CLI performance budget verification
const outcome = await verifyPerfBudget(
  {
    id: "perf-health",
    domain: "api",
    type: "perf_budget",
    severity: "hard",
    description: "Health endpoint stays fast and compact",
    tags: ["perf"],
    input: { kind: "http", method: "GET", path: "/health", runs: 5, warmupRuns: 1 },
    expected: { status: 200, maxP95Ms: 100, maxBytes: 4096 },
    tolerance: {}
  },
  { target: "http://127.0.0.1:3000" }
);
const pct: LatencyPercentiles = computeLatencyPercentiles([12, 18, 25, 40, 52]);
const evalRes = evaluatePerfBudget([{ run: 1, durationMs: 12, bytes: 128, ok: true, status: 200 }], { maxP95Ms: 50 });
console.log({ perfStatus: outcome.status, p95: pct.p95Ms, evalPassed: evalRes.passed });

// 2. Append holdout-opaque run summary and analyze trends
appendTrendEntry(process.cwd(), report, { mode: "exact" });
const trends: TrendReport = analyzeTrends(readTrendEntries(process.cwd()), { window: 20 });
console.log(formatPrettyTrends(trends));
```

---

### Static Test-Suite Importer & Stateful Fixtures with Guaranteed Rollback (`ingestFromTests`, `runWithFixtures`)

Statically import existing JS/TS (`node:test`, Jest, Vitest, Supertest) and Python (`pytest`) test suites into contracts and isolated vault holdouts without executing untrusted test files, and declare workspace file seeds, snapshots, HTTP setup/teardown hooks, and opt-in shell-free command hooks that roll back after verification:

```ts
import {
  formatPrettyFixtureSummary,
  formatPrettyTestImport,
  ingestFromTests,
  runWithFixtures,
  validateContractFixtures,
  type ContractFixtures
} from "vibecode-anything";

// 1. Static zero-execution test-suite import into .vibecode/contract.json + SPEC.md + vault holdouts
const imported = await ingestFromTests("./tests", { cwd: process.cwd(), force: true });
console.log(formatPrettyTestImport(imported));

// 2. Validate & execute declarative fixtures with guaranteed teardown and disk rollback
const fixtures: ContractFixtures = {
  seedFiles: [{ path: "data/state.json", content: JSON.stringify({ seeded: true }) }],
  snapshotPaths: ["data"],
  httpSetup: [{ method: "POST", path: "/__test/reset", expectStatus: 200 }],
  httpTeardown: [{ method: "POST", path: "/__test/cleanup", expectStatus: 200 }]
};
const check = validateContractFixtures(fixtures);
if (!check.valid) throw new Error(check.errors.join("; "));

const { fixtureSummary } = await runWithFixtures(fixtures, { cwd: process.cwd(), target: "http://127.0.0.1:3000" }, async () => "ok");
console.log(formatPrettyFixtureSummary(fixtureSummary));
```

---

### Live HTTP Recording Proxy (`startRecordingProxy`, `buildHarFromRecorded`, `formatPrettyRecordProxy`)

Capture live HTTP/API traffic through a zero-dependency reverse proxy with SSRF/DNS-rebinding guards, loop detection (`x-vibecode-record-hop`), gzip/deflate/br capture decompression, and header/query/`--var` secret redaction, emitting a W3C HAR 1.2 archive and auto-ingesting `.vibecode/contract.json` + `.vibecode/SPEC.md` + vault holdouts:

```ts
import {
  buildHarFromRecorded,
  formatPrettyRecordProxy,
  startRecordingProxy,
  type RecordProxyOptions,
  type RecordProxySummary,
  type RunningRecordingProxy
} from "vibecode-anything";

const opts: RecordProxyOptions = {
  upstream: "http://127.0.0.1:4000/v1",
  port: 0,
  cwd: process.cwd(),
  outPath: ".vibecode/recorded.har",
  maxRequests: 25,
  routePrefixes: ["/users", "/orders"],
  redactHeaders: ["x-internal-secret"],
  vars: { API_TOKEN: "secret-runtime-token" }
};

const proxy: RunningRecordingProxy = await startRecordingProxy(opts);
console.log("Recording proxy listening at:", proxy.url);

// Send traffic to proxy.url, then stop cleanly (or let maxRequests / maxMinutes auto-stop)
const summary: RecordProxySummary = await proxy.close();
console.log(formatPrettyRecordProxy(summary));

// Optionally rebuild a redacted W3C HAR 1.2 document from recorded exchanges in memory
const har = buildHarFromRecorded(proxy.getExchanges(), {
  title: "my-service-capture",
  upstream: summary.upstream,
  redactHeaders: opts.redactHeaders,
  vars: opts.vars,
  pretty: true
});
console.log({ harEntries: har.entryCount });
```

---

### Managed Candidate Server Lifecycle (`startManagedServe`, `withManagedServe`, `VibecodeConfig`)

Boot an ephemeral candidate or reference server cleanly around verification/ingestion without leaking orphan processes, shell-injection risks, or secret tails. `validateServeCommand` rejects unquoted shell chaining operators, control characters, and unsafe Windows `.cmd`/`.bat` shims, while `validateWaitOnTarget` enforces loopback-only `http:`/`https:`/`tcp:` readiness probes with DNS-rebinding pinning and non-canonical IP rejection (`CONFIG_INVALID`):

```ts
import {
  DEFAULT_SERVE_POLL_INTERVAL_MS,
  DEFAULT_SERVE_TIMEOUT_MS,
  MAX_SERVE_OUTPUT_TAIL_BYTES,
  MAX_SERVE_TIMEOUT_MS,
  MIN_SERVE_TIMEOUT_MS,
  loadProjectConfig,
  startManagedServe,
  validateServeCommand,
  validateWaitOnTarget,
  verifyContract,
  withManagedServe,
  type ManagedServeHandle,
  type ManagedServeOptions,
  type VibecodeConfig,
  type WaitOnTarget
} from "vibecode-anything";

// 1. Optional: load .vibecode/config.json (supports serve, waitOn, serveTimeoutMs)
const loaded = loadProjectConfig(process.cwd());
const cfg: VibecodeConfig = loaded?.config ?? {};

// 2. Validate command and readiness target up front
const argv = validateServeCommand(cfg.serve ?? ["node", "./dist/server.js"]);
const waitOnTarget: WaitOnTarget = await validateWaitOnTarget(cfg.waitOn ?? "http://127.0.0.1:4000/health");
console.log({ argv, waitOn: waitOnTarget.normalized, defaultTimeout: DEFAULT_SERVE_TIMEOUT_MS });

// 3. Scoped lifecycle helper: starts server, polls waitOn, guarantees process-tree stop() in finally
const serveOpts: ManagedServeOptions = {
  command: argv,
  waitOn: waitOnTarget.normalized,
  timeoutMs: cfg.serveTimeoutMs ?? DEFAULT_SERVE_TIMEOUT_MS,
  pollIntervalMs: DEFAULT_SERVE_POLL_INTERVAL_MS,
  cwd: process.cwd(),
  vars: { API_TOKEN: "secret-runtime-token" }
};

const report = await withManagedServe(serveOpts, async (handle: ManagedServeHandle) => {
  console.log({ pid: handle.pid, readyMs: handle.readyDurationMs, tailLimit: MAX_SERVE_OUTPUT_TAIL_BYTES });
  return verifyContract(contract, { target: "http://127.0.0.1:4000", cwd: process.cwd() });
});
console.log(report.gate.status);

// 4. Or control start/stop manually when orchestrating custom phases
const handle = await startManagedServe(serveOpts);
try {
  console.log("Tail:", handle.getOutputTail());
} finally {
  await handle.stop(); // idempotent process-tree teardown (bounds: MIN_SERVE_TIMEOUT_MS..MAX_SERVE_TIMEOUT_MS)
}
```

---

### Instant Live A/B Differential Comparison (`compareLiveTargets`, `parseNormalizeModes`, `applyNormalizeModesToInvariants`, `formatPrettyCompare`)

Compare a live reference (`ref`) and candidate (`target` or `targets`) side-by-side in one zero-residue call (`save: false` by default, using isolated `os.tmpdir()` scratch artifacts/cache so `.vibecode/` is untouched unless `save: true` is passed):

```ts
import {
  VALID_COMPARE_NORMALIZE_MODES,
  applyNormalizeModesToInvariants,
  compareLiveTargets,
  formatPrettyCompare,
  parseNormalizeModes,
  type CompareDeps,
  type CompareOptions,
  type CompareResult,
  type CompareSummary,
  type FormatPrettyCompareOptions
} from "vibecode-anything";

// 1. Validate & deduplicate normalization modes ("crlf" | "ansi" | "timestamps" | "paths" | "trim")
const normalize = parseNormalizeModes(["crlf", "ansi", "timestamps", "trim"]);
console.log("Supported modes:", [...VALID_COMPARE_NORMALIZE_MODES]);

// 2. Optionally normalize an existing invariant array immutably
const normalizedInvariants = applyNormalizeModesToInvariants([], normalize);
console.log("Normalized count:", normalizedInvariants.length);

// 3. Run ephemeral live A/B comparison (zero .vibecode/ residue unless save: true)
const compareOpts: CompareOptions = {
  ref: "node ./legacy-cli.mjs",
  target: "node ./candidate-cli.mjs",
  cwd: process.cwd(),
  normalize,
  mode: "exact",
  wcagLevel: "AA",
  strict: true,
  save: false
};
const compareDeps: CompareDeps = {};

const cmpResult: CompareResult = await compareLiveTargets(compareOpts, compareDeps);
const cmpSummary: CompareSummary = cmpResult.summary;
const prettyOpts: FormatPrettyCompareOptions = { color: false, maxDiffLines: 12 };

console.log(formatPrettyCompare(cmpResult, prettyOpts));
console.log({ ok: cmpResult.ok, parity: cmpSummary.parity, saved: cmpResult.saved });
```

---

### Stdio MCP Protocol Differential (`connectMcpClient`, `ingestMcp`, `verifyMcpProtocol`)

Ingest, inspect, and differentially verify stdio JSON-RPC 2.0 MCP servers using pure Node.js built-ins (dual NDJSON & `Content-Length` framing, stdout pollution detection, prototype-safe depth-bounded JSON parsing, non-destructive read-only auto-probing, and isolated negative protocol holdouts):

```ts
import {
  DEFAULT_MCP_TIMEOUT_MS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  connectMcpClient,
  ingestMcp,
  sanitizeMcpJsonValue,
  validateMcpCmdShimTokens,
  verifyMcpProtocol,
  type IngestResult,
  type McpClient,
  type McpClientOptions,
  type McpInitializeResult,
  type McpProtocolExpected,
  type McpProtocolInput,
  type McpStdoutHygiene
} from "vibecode-anything";

// 1. Validate Windows .cmd/.bat tokens and open a stdio MCP session
const clientOpts: McpClientOptions = {
  command: ["node", "./dist/mcp-server.js"],
  cwd: process.cwd(),
  timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
  framing: "auto",
  protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0]
};
validateMcpCmdShimTokens(["node", "./dist/mcp-server.js"]);

const client: McpClient = await connectMcpClient(clientOpts);
try {
  const init: McpInitializeResult = await client.initialize();
  const tools = await client.listTools();
  const hygiene: McpStdoutHygiene = client.getStdoutHygiene();
  const safeSanitized = sanitizeMcpJsonValue(init.raw);
  console.log({ protocolVersion: init.protocolVersion, tools: tools.tools.length, cleanStdout: hygiene.clean, polluted: safeSanitized.prototypePollutionAttempted });
} finally {
  await client.close();
}

// 2. Or ingest & verify mcp_protocol invariants directly
const ingested: IngestResult = await ingestMcp({
  domain: "mcp",
  source: "node ./reference-mcp.js",
  cwd: process.cwd(),
  probes: ["tool:ping", { method: "tools/call", params: { name: "status", arguments: {} } }]
});
const input: McpProtocolInput = { op: "handshake" };
const expected: McpProtocolExpected = { protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0], requireCleanStdout: true };
const outcome = await verifyMcpProtocol(
  { id: "mcp-hs", domain: "mcp", type: "mcp_protocol", severity: "hard", description: "Handshake", tags: ["mcp"], input, expected, tolerance: {} },
  { target: "node ./candidate-mcp.js", cwd: process.cwd() }
);
console.log({ ingestedInvariants: ingested.invariants.length, status: outcome.status });
```

---

### Live Streaming & WebSocket Differential (`ingestStream`, `parseStreamProbeSpec`, `extractStreamHintsFromSource`)

Ingest, normalize, mock, and A/B-compare live SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and RFC 6455 WebSocket (`ws://`, `wss://`) endpoints using pure Node.js built-ins (`--domain stream`):

```ts
import {
  DEFAULT_STREAM_MAX_BYTES,
  DEFAULT_STREAM_MAX_EVENTS,
  DEFAULT_STREAM_TIMEOUT_MS,
  DEFAULT_WS_MAX_MESSAGE_BYTES,
  extractStreamHintsFromSource,
  ingestStream,
  parseStreamProbeSpec,
  startContractMockServer,
  type DiscoveredStreamHint,
  type MockWsRouteSpec,
  type MockWsStepSpec,
  type ParsedStreamProbeSpec,
  type StreamHintKind
} from "vibecode-anything";

const probe: ParsedStreamProbeSpec = parseStreamProbeSpec('send:{"type":"ping"}');
const ingestedStream = await ingestStream({
  domain: "stream",
  source: "ws://127.0.0.1:4000/ws",
  probes: [probe],
  maxFrames: DEFAULT_STREAM_MAX_EVENTS
});

const hints: DiscoveredStreamHint[] = extractStreamHintsFromSource(
  'import { WebSocketServer } from "ws"; const wss = new WebSocketServer({ path: "/ws" });',
  "src/server.ts"
);
const kind: StreamHintKind = hints[0]?.kind ?? "websocket";
console.log({
  limits: { DEFAULT_STREAM_TIMEOUT_MS, DEFAULT_STREAM_MAX_BYTES, DEFAULT_WS_MAX_MESSAGE_BYTES },
  invariants: ingestedStream.invariants.length,
  kind
});
```

---

### Async Polling, Loopback Webhooks & HMAC Workflows (`verifyHttpWorkflow`, `IngestOptions`, `VerifyOptions`)

Model multi-step asynchronous HTTP APIs with bounded retry polling (`HttpWorkflowPollSpec`), an ephemeral `127.0.0.1:0` loopback webhook receiver (`HttpWorkflowCallbackSpec`, `callbackServer: true`, `{{callback.url}}`, `{{callback.<stepId>.url}}`, `{{callback.baseUrl}}`), and constant-time HMAC signing/verification (`HttpWorkflowHmacSpec` in `raw`, `github`, and `stripe` formats via `step.hmacSign` and `step.callback.hmac`):

```ts
import {
  ingest,
  verifyContract,
  verifyHttpWorkflow,
  type HttpWorkflowCallbackSpec,
  type HttpWorkflowHmacSpec,
  type HttpWorkflowInput,
  type HttpWorkflowPollSpec,
  type IngestOptions,
  type OracleContext,
  type VerifyOptions
} from "vibecode-anything";

const hmacSign: HttpWorkflowHmacSpec = {
  header: "x-signature-256",
  secretVar: "WEBHOOK_SECRET",
  format: "github"
};

const poll: HttpWorkflowPollSpec = {
  intervalMs: 50,
  maxAttempts: 20,
  maxDurationMs: 5000,
  untilStatus: 200,
  untilJsonPath: [{ path: "$.status", equals: "completed" }]
};

const callback: HttpWorkflowCallbackSpec = {
  method: "POST",
  path: "/webhook",
  timeoutMs: 5000,
  hmac: { header: "stripe-signature", secretVar: "WEBHOOK_SECRET", format: "stripe", toleranceSec: 300 }
};

const workflow: HttpWorkflowInput = {
  callbackServer: true,
  steps: [
    { id: "create", method: "POST", path: "/jobs", hmacSign, body: { callbackUrl: "{{callback.url}}" }, extract: { jobId: "$.id" }, expected: { status: 202 } },
    { id: "status", method: "GET", path: "/jobs/{{steps.create.extracted.jobId}}", poll },
    { id: "hook", callback }
  ]
};

// Omitting `source` works for API workflow ingest; `force` aliases `forceManifest`.
const ingestOpts: IngestOptions = { domain: "api", flow: [workflow], baseUrl: "http://127.0.0.1:4000", force: true };
const ingested = await ingest(ingestOpts);

// `target` is optional in VerifyOptions & OracleContext when `targets` or callback-only steps cover domains; `fsDiff` enables CLI FS diffing and bypasses replay cache.
// `wcagLevel` ("AA" | "AAA") is also supported on VerifyOptions, OracleContext, RunLoopOptions, WatchOptions, and CompareOptions.
const verifyOpts: VerifyOptions = { fsDiff: true, strict: true, wcagLevel: "AA" };
const ctx: OracleContext = { targets: { api: "http://127.0.0.1:4000" }, vars: { WEBHOOK_SECRET: "demo-secret" }, fsDiff: verifyOpts.fsDiff, wcagLevel: verifyOpts.wcagLevel };
console.log({ invariants: ingested.invariants.length, verifyHttpWorkflow: typeof verifyHttpWorkflow, hasTarget: Boolean(ctx.target) });
```

> **Note (`SpecKind` vs `ingest` formats):** `SpecKind` in `discoverProject()` enumerates **10** file-based spec formats (`openapi`, `asyncapi`, `openrpc`, `proto`, `graphql`, `postman`, `insomnia`, `bruno`, `http-file`, `har`), whereas `ingest()` / `detectDomain()` supports **11** API formats (**+`curl`** for `.curl` files and inline `curl ...` command capture).

---

## MCP Server Tools & `structuredContent` Schemas (`createMcpServer`)

Start the stdio MCP server programmatically via `createMcpServer({ cwd })` (or `vibecode-anything mcp`). All 11 MCP tools return standard MCP `content: [{ type: "text", text }]` JSON along with a stable `structuredContent` object (with holdout details and `vars` secrets always redacted):

```ts
import { createMcpServer } from "vibecode-anything";

const server = createMcpServer({ cwd: process.cwd() });
const res = await server.callTool("vibecode_compare", {
  ref: "node ./reference-mcp.mjs",
  target: "node ./candidate-mcp.mjs",
  domain: "mcp",
  normalize: ["crlf", "trim"],
  strict: true,
  save: false
});
console.log(res.structuredContent);
```

### `vibecode_compare` Tool Arguments & Usage

`vibecode_compare` performs an instant, zero-residue (`save: false` by default) live A/B comparison between `ref` and `target` / `targets` across all domains (including `cli`, `web`, `api`, `mcp`, and `stream`), mirroring `compareLiveTargets`:
- **Required:** `ref` (`string`) plus `target` (`string`) and/or `targets` (`Record<Domain, string>`).
- **Optional:** `domain`, `name`, `probes`, `noDefaultProbes`, `routes`, `crawlDepth` (`1..3`), `holdoutRoutes`, `endpoints`, `baseUrl`, `normalize` (`("crlf" | "ansi" | "timestamps" | "paths" | "trim")[]`), `mode` (`"exact" | "structural" | "functional" | "reskin"`), `wcagLevel` (`"AA" | "AAA"`, case-insensitive), `concurrency` (`1..8`), `strict`, `save`, `force`, `noSpec`, `noReport`, `headers`, `storageState`, `vars`, `device`, `fsDiff`.

### `structuredContent` Field Schemas for All 11 MCP Tools

| Tool | `structuredContent` Fields |
| --- | --- |
| `vibecode_discover` | `tool` (`"vibecode_discover"`), `rootDir`, `frameworks`, `manifests`, `specs`, `routes`, `streamHints?`, `entrypoints`, `slices`, `commands`, `stats`, `warnings` (`string[]`) |
| `vibecode_lock` | Check mode (`check: true`): `ok`, `tool` (`"vibecode_lock"`), `mode` (`"check"`), `exists`, `valid`, `contractTampered`, `sourceChanged`, `currentContractSha256?`, `lockedContractSha256?`, `currentSourceFingerprint?`, `lockedSourceFingerprint?`, `manifest?`, `issues` (`string[]`). Lock mode (supports `cli`, `web`, `api`, `mcp`, `stream`, `test`, `android`, `repo`): `ok`, `tool` (`"vibecode_lock"`), `mode` (`"lock"`), `manifest`, `contractPath`, `lockPath`, `specPath?`, `baselineReport?`, `warnings` (`string[]`), `nextSteps` (`string[]`) |
| `vibecode_ingest` | `ok` (`true`), `command` (`"ingest"`), `domain` (`cli \| web \| api \| stream \| mcp \| test \| android \| repo \| ...`), `contractPath`, `specPath?`, `invariants` (`number`), `holdouts` (`number`), `warnings` (`Array<string \| Diagnostic>`) — `flow` accepts an object or non-empty workflow array (with `source` optional for API workflows) |
| `vibecode_verify` | `schemaVersion`, `timestamp`, `passed`, `total`, `parity`, `compositeScore`, `hard` (`{ passed, failed, skipped, evaluated, total, parity }`), `soft` (`{ passed, warned, failed, skipped, evaluated, total, meanScore, parity }`), `gate` (`GateStatus`), `nextAction`, `antiCheat?`, `fixtureSummary?`, `results` (`Array<{ id, type, severity, status, score, failures?, reason?, repro?, durationMs }>`), `cacheBypassedReason?`, `note?`, `impact?`, `slices?`, `reportHtmlPath?` — accepts optional `fsDiff` (`boolean`) and `wcagLevel` (`"AA" \| "AAA"`, case-insensitive) |
| `vibecode_compare` | `ok`, `command` (`"compare"`), `domain`, `ref`, `target`, `saved`, `contractPath?`, `specPath?`, `reportHtmlPath?`, `normalize` (`NormalizeMode[]`), `durationMs`, `summary` (`{ total, visible, holdouts, passed, failed, warned, skipped, parity, compositeScore }`), `gate` (`GateStatus`), `nextAction`, `antiCheat?`, `warnings` (`Diagnostic[]`), `results` (`InvariantResult[]`) |
| `vibecode_status` | `ok` (`true`), `command` (`"status"`), `contract` (`{ exists: false, error? }` or `{ exists: true, schemaVersion, name, domains, sources, invariants, holdouts, hard, soft, thresholds, slices? }`), `adapters`, `lastReport` (`null` or `{ timestamp, gate, hard, soft, compositeScore, parity, nextAction }`), `trends?` |
| `vibecode_diff` | Single invariant (`invariantId`): sanitized `InvariantResult` (`id`, `type`, `severity`, `status`, `score`, `failures?`, `reason?`, `diff?`, `repro?`, `metrics?`, `durationMs`). Baseline diff (`baselinePath`): `ok`, `tool` (`"vibecode_diff"`), `mode` (`"baseline"`), `strict`, `baselineTimestamp`, `currentTimestamp`, `baselineParity`, `currentParity`, `parityDelta`, `baselineGate`, `currentGate`, `regressed`, `regressions`, `fixes`, `unchangedFailures`, `added`, `removed`, `markdownSummary` |
| `vibecode_doctor` | `ok`, `command` (`"doctor"`), `scope` (`"project" \| "global"`), `strict`, `exitCode`, `summary` (`{ total, ok, warn, fail, requiredFailed }`), `checks` (`DoctorCheck[]`), `agents` (`DoctorAgentsSummary`) |
| `vibecode_diagnose` | `ok`, `tool` (`"vibecode_diagnose"`), `contractName`, `gate` (`string`), `totalDiagnosed`, `categoryCounts`, `items?` (`DiagnosisItem[]`), `repairBrief` (`string`), `strength?` (`MutationAuditReport`), `generatedAt` |
| `vibecode_flake` | `tool` (`"vibecode_flake"`), `ok`, `contractName`, `runs`, `evaluated`, `deterministicPass`, `deterministicFail`, `flakyIntermittent`, `nondeterministicOutput`, `skipped`, `hasFlakes`, `invariants` (`InvariantFlakeReport[]`), `suggestedNormalizeModes`, `generatedAt` |
| `vibecode_report` | `ok` (`true`), `tool` (`"vibecode_report"`), `gate` (`GateStatus`), `reportHtmlPath?`, `badgePath?`, `markdownPath?`, `sarifPath?`, `junitPath?`, `markdownSummary` (`string`) |

---

## Complete Exports Reference (`src/index.ts`)

All symbols below are exported from the public `"vibecode-anything"` entry point (`src/index.ts`). Internal core modules (such as `src/core/net-security.ts` and `src/core/http-client.ts`) are internal engine primitives and are not exported from `"vibecode-anything"`. Notable Cycle 9 field additions: `ExportLoadResult.outPath?: string`, `ExportHarResult.outPath?: string`, `JsonPathQueryResult.blocked?: boolean` (set when prototype-pollution paths are rejected), and `wcagLevel?: WcagLevel` on `VerifyOptions`, `OracleContext`, `RunLoopOptions`, `WatchOptions`, and `CompareOptions`.

| Category | Exported Functions & Constants | Key Exported Types |
| --- | --- | --- |
| **Ingestors** | `detectDomain`, `getIngestor`, `ingest`, `listDomains`, `importPostmanCollection`, `isPostmanCollectionDoc`, `importRea`, `importCliAnything`, `ingestCurl`, `isCurlCommandText`, `parseCurlCommands`, `ingestGraphql`, `isGraphqlIntrospectionDoc`, `isGraphqlSchemaText`, `parseGraphqlSchema`, `ingestHttpFile`, `isHttpFileText`, `parseHttpFile`, `importInsomniaExport`, `ingestBrunoCollection`, `ingestAsyncApi`, `ingestProto`, `ingestOpenRpc`, `ingestTestRunner`, `extractTestSummary`, `ingestAndroid`, `ingestMcp`, `parseMcpProbeSpec`, `DEFAULT_STREAM_MAX_BYTES`, `DEFAULT_STREAM_MAX_EVENTS`, `DEFAULT_STREAM_TIMEOUT_MS`, `DEFAULT_WS_MAX_MESSAGE_BYTES`, `ingestStream`, `parseStreamProbeSpec`, `isInsomniaExportDoc`, `isBrunoFileText`, `isBrunoCollectionDir`, `parseBrunoFile`, `isAsyncApiDoc`, `isAsyncApiText`, `parseAsyncApiSpec`, `isProtoSchemaText`, `parseProtoSpec`, `isOpenRpcDoc`, `isOpenRpcText`, `parseOpenRpcSpec` | `Domain`, `IngestDomain`, `IngestOptions`, `IngestDeps`, `IngestResult`, `IngestorFn`, `ProbeSpec`, `McpProbeSpec`, `ParsedMcpProbeSpec`, `ParsedStreamProbeSpec`, `ParsedCurlRequest`, `GraphqlArgSpec`, `GraphqlFieldSpec`, `GraphqlInputFieldSpec`, `GraphqlTypeDef`, `GraphqlTypeRef`, `ParsedGraphqlSchema`, `ParsedHttpFileRequest`, `ParsedBrunoRequest`, `ParsedAsyncApiChannel`, `ParsedAsyncApiSpec`, `ParsedProtoField`, `ParsedProtoMessage`, `ParsedProtoRpc`, `ParsedProtoSpec`, `ParsedOpenRpcParam`, `ParsedOpenRpcMethod`, `ParsedOpenRpcSpec`, `TestSummaryExtraction` |
| **Oracles & Scoring** | `getOracle`, `verifyContract`, `verifyInvariant`, `redactRuntimeVarsDeep`, `verifyUiStates`, `evaluateStaticUiStates`, `CookieJar`, `interpolateWorkflowValue`, `verifyHttpWorkflow`, `decodeWsFrames`, `encodeWsClientFrame`, `parseNdjsonText`, `parseSseText`, `verifyHttpStream`, `verifyWsProtocol`, `verifyAndroidApp`, `verifyAndroidVisual`, `verifyAndroidInvariant`, `verifyMcpProtocol`, `verifyMcpInvariant`, `DEFAULT_PERF_RUNS`, `MAX_PERF_RUNS`, `DEFAULT_PERF_WARMUP`, `MAX_PERF_WARMUP`, `DEFAULT_PERF_TIMEOUT_MS`, `MAX_PERF_TIMEOUT_MS`, `MAX_PERF_BODY_BYTES`, `computeLatencyPercentiles`, `evaluatePerfBudget`, `verifyPerfBudget`, `scoreReport`, `redactHoldoutResult`, `compareReports`, `formatPrettyRegression`, `renderRegressionMarkdown` | `OracleContext`, `VerifyOptions`, `VerifyDeps`, `OracleFn`, `ParityReport`, `InvariantResult`, `GateStatus`, `AntiCheatReport`, `CompareReportsOptions`, `FormatPrettyRegressionOptions`, `RegressionInvariantChange`, `ReportRegressionResult`, `UiStateCheck`, `UiStateCheckKind`, `UiStateCheckOutcome`, `UiStateTrigger`, `StaticUiStatesResult`, `HttpWorkflowInput`, `HttpWorkflowStep`, `HttpWorkflowStepExpected`, `HttpWorkflowPollSpec`, `HttpWorkflowHmacSpec`, `HttpWorkflowCallbackSpec`, `WorkflowScope`, `WorkflowStepRecord`, `WorkflowStepSummary`, `DecodeWsFramesResult`, `HttpStreamExpected`, `HttpStreamInput`, `NdjsonParseError`, `NdjsonParseResult`, `SseEvent`, `StreamEventExpectation`, `WsFrame`, `WsProtocolExpected`, `WsProtocolInput`, `WsProtocolStep`, `PerfBudgetKind`, `PerfSample`, `LatencyPercentiles`, `PerfBudgetSpec`, `PerfBudgetEvaluation`, `PerfBudgetInput`, `McpProtocolOp`, `McpFramingMode`, `McpToolExpectation`, `McpResourceExpectation`, `McpPromptExpectation`, `McpProtocolInput`, `McpProtocolExpected` |
| **Multi-Domain Targets & Runtime Vars** | `MAX_RUNTIME_VARS`, `MAX_RUNTIME_VAR_VALUE_CHARS`, `RUNTIME_VAR_ENV_PREFIX`, `inferDomainForInvariant`, `validateTargetMapObject`, `parseTargetMapEntries`, `resolveTargetForInvariant`, `validateRuntimeVarsObject`, `parseRuntimeVarEntries`, `mergeRuntimeVars`, `collectRuntimeSecretValues`, `redactRuntimeVars` | `TargetMap` |
| **Closed-Loop Runner** | `runClosedLoop`, `readRunHistory`, `writeRunHistory`, `resolveHistoryPath`, `sortSlicesTopologically` | `RunLoopOptions`, `RunLoopDeps`, `RunLoopResult`, `RunHistoryEntry`, `RunStopReason`, `PlannedSliceInfo` |
| **Agent Adapters** | `CLI_AGENT_ORDER`, `QUOTA_EXCEEDED_RE`, `parseAgentSpec`, `detectAvailableAgent`, `invokeAgent`, `buildGoldfishPrompt`, `buildAgentCliArgs`, `defaultAgentCommandRunner`, `findExecutableInPath` | `AgentKind`, `CliAgentKind`, `ParsedAgentSpec`, `AgentInvokeContext`, `AgentInvokeResult`, `AgentCommandRunInput`, `AgentCommandRunner`, `AgentFailingSummaryItem`, `DetectAgentOptions`, `InvokeAgentOptions` |
| **Reports, Badges & Formatters** | `buildHtmlReport`, `writeHtmlReport`, `escapeHtml`, `renderParityBadgeSvg`, `writeParityBadgeSvg`, `renderPrCommentMarkdown`, `writePrCommentMarkdown`, `formatPrettyReport`, `formatPrettyRun`, `formatPrettyStatus`, `formatPrettyDiff` | `BuildHtmlReportOptions`, `WriteHtmlReportOptions`, `BadgeOptions`, `PrSummaryOptions`, `FormatPrettyReportOptions`, `FormatPrettyRunOptions`, `FormatPrettyStatusOptions`, `PrettyStatusInput`, `FormatPrettyDiffOptions` |
| **CI Standards & Test Export** | `renderSarifReport`, `writeSarifReport`, `renderJunitXml`, `writeJunitXml`, `exportContractTests`, `writeExportedTests`, `exportPlaywrightTests`, `writePlaywrightTests`, `exportOpenApiSpec`, `writeOpenApiSpec`, `exportHttpCollection`, `writeHttpCollection`, `exportClientCode`, `writeClientCode`, `formatPrettyClientExport`, `exportHarArchive`, `writeHarArchive`, `formatPrettyHarExport`, `exportGraphqlSchema`, `writeGraphqlSchema`, `formatPrettyGraphqlExport`, `exportMcpServer`, `writeMcpServer`, `formatPrettyMcpExport`, `exportContractSchemas`, `writeContractSchemas`, `formatPrettySchemaExport`, `exportLoadSuite`, `writeLoadSuite`, `formatPrettyLoadExport`, `exportContractDocs`, `writeContractDocs`, `formatPrettyDocsExport`, `exportCiPipeline`, `writeCiPipeline`, `formatPrettyCiExport`, `exportServerScaffold`, `writeServerScaffold`, `formatPrettyServerExport`, `compileMockRoutes`, `createContractMockServer`, `startContractMockServer`, `formatPrettyMockServer` | `SarifReportOptions`, `JunitXmlOptions`, `TestExportFormat`, `ExportTestsOptions`, `ExportTestsResult`, `WriteExportedTestsOptions`, `WriteExportedTestsResult`, `ExportPlaywrightOptions`, `ExportPlaywrightResult`, `WritePlaywrightOptions`, `WritePlaywrightResult`, `OpenApiExportFormat`, `ExportOpenApiOptions`, `ExportOpenApiResult`, `WriteOpenApiOptions`, `WriteOpenApiResult`, `HttpExportFormat`, `ExportHttpOptions`, `ExportHttpResult`, `WriteHttpExportOptions`, `WriteHttpExportResult`, `ClientExportFormat`, `ExportClientOptions`, `ExportClientResult`, `ExportHarOptions`, `ExportHarResult`, `GraphqlExportFormat`, `ExportGraphqlOptions`, `ExportGraphqlResult`, `McpExportFormat`, `ExportMcpOptions`, `ExportMcpResult`, `SchemaExportFormat`, `ExportSchemaOptions`, `ExportSchemaResult`, `LoadExportFormat`, `ExportLoadOptions`, `ExportLoadResult`, `DocsExportFormat`, `ExportDocsOptions`, `ExportDocsResult`, `CiExportFormat`, `ExportCiOptions`, `ExportCiResult`, `ServerExportFormat`, `ExportServerOptions`, `ExportServerResult`, `MockServerOptions`, `MockRouteSpec`, `MockWsRouteSpec`, `MockWsStepSpec`, `MockServerHandle`, `CompiledMockRoutes`, `CreatedMockServer`, `FormatPrettyMockServerOptions` |
| **YAML & Spec Writer** | `parseYaml`, `serializeYaml`, `MAX_GOLDEN_CHARS`, `buildSpecMarkdown`, `writeSpecFile` | `SerializeYamlOptions`, `WriteSpecOptions` |
| **Workspace & Store** | `CONTRACT_DIR`, `CONTRACT_FILE`, `SPEC_FILE`, `HOLDOUTS_FILE`, `LAST_REPORT_FILE`, `REPORT_HTML_FILE`, `HISTORY_FILE`, `ARTIFACTS_DIR`, `CACHE_DIR`, `resolveWorkspace`, `resolveHoldoutVaultPath`, `ensureDir`, `artifactPath`, `saveArtifact`, `readContract`, `readContractWithHoldouts`, `readRawContract`, `readHoldouts`, `writeContract`, `readLastReport`, `writeLastReport` | `WorkspacePaths`, `ContractV02`, `Invariant` |
| **Schema, Lint & Compose** | `SCHEMA_VERSION`, `VALID_DOMAINS`, `VALID_SEVERITIES`, `VALID_SLICE_STATUSES`, `VALID_TYPES`, `VALID_INVARIANT_TYPES`, `VALID_UI_STATE_CHECK_KINDS`, `makeDefaultContract`, `normalizeContract`, `validateContract`, `assertValidContract`, `queryJsonPath`, `validateJsonSchema`, `lintContract`, `formatPrettyLint`, `mergeContracts`, `diffContracts`, `formatPrettyContractDiff`, `renderContractDiffMarkdown` | `ValidationResult`, `ValidationError`, `JsonSchema`, `JsonPathAssertion`, `JsonPathQueryResult`, `ContractLintIssue`, `ContractLintOptions`, `ContractLintReport`, `FormatPrettyLintOptions`, `LintSeverity`, `MergeContractsOptions`, `MergeContractsResult`, `ContractInvariantModification`, `ContractDiffResult`, `FormatPrettyContractDiffOptions` |
| **Incremental Slices & Scheduler** | `deriveDefaultSlices`, `getContractSlices`, `addOrUpdateSlice`, `resolveSliceInvariants`, `summarizeSlices`, `updateSliceProgress`, `DEFAULT_VERIFY_CONCURRENCY`, `MAX_VERIFY_CONCURRENCY`, `normalizeConcurrency`, `runBoundedParallel` | `ContractSlice`, `SliceStatus`, `SliceSummary`, `BoundedParallelOptions` |
| **Semantic Visual & Responsive** | `VALID_VERIFY_MODES`, `VALID_WCAG_LEVELS`, `applyVerifyModeToInvariant`, `auditWcagContrast`, `computeContrastRatio`, `computeRelativeLuminance`, `extractDesignTokens`, `formatPrettyWcagAudit`, `normalizeWcagLevel`, `parseHexColor`, `rgbToHex`, `DEFAULT_RESPONSIVE_VIEWPORTS`, `auditResponsiveViewport`, `auditResponsiveViewports`, `detectClippedOrTinyTargets`, `detectElementOverlaps`, `detectHorizontalOverflow`, `extractResponsiveSnapshotFromHtml`, `formatPrettyResponsive` | `DesignTokenReport`, `RgbColor`, `SemanticModeDecision`, `VerifyMode`, `WcagContrastAuditReport`, `WcagContrastViolation`, `WcagLevel`, `ResponsiveAuditOptions`, `ResponsiveAuditReport`, `ResponsiveElementBox`, `ResponsiveIssue`, `ResponsiveIssueKind`, `ResponsiveViewportName`, `ResponsiveViewportSnapshot`, `ResponsiveViewportSpec`, `ViewportAuditResult` |
| **Plugin SDK** | `DEFAULT_PLUGIN_TIMEOUT_MS`, `MAX_PLUGIN_TIMEOUT_MS`, `MIN_PLUGIN_TIMEOUT_MS`, `PluginRegistry`, `RESERVED_CORE_DOMAINS`, `RESERVED_CORE_INVARIANT_TYPES`, `loadLocalPlugins`, `runWithPluginTimeout`, `createDefaultPluginRegistry`, `ndjsonSummaryReporterPlugin`, `stateFileDiffOraclePlugin`, `svgA11yOraclePlugin` | `IngestorPlugin`, `LoadLocalPluginsOptions`, `LoadLocalPluginsResult`, `OraclePlugin`, `PluginKind`, `PluginSummary`, `RegisterPluginOptions`, `ReporterPlugin`, `VibecodePlugin` |
| **Watch, Impact, Discovery, Lock, Doctor, Setup & MCP** | `startWatch`, `formatWatchEvent`, `formatPrettyWatchEvent`, `MAX_IMPACT_GRAPH_FILES`, `MAX_IMPACT_FILE_BYTES`, `MAX_IMPACT_FILES_INPUT`, `getGitChangedFiles`, `extractLocalImportSpecifiers`, `isImportGraphTruncated`, `buildLocalImportGraph`, `collectTransitiveImporters`, `analyzeImpact`, `formatPrettyImpact`, `MAX_ROUTE_FILE_BYTES`, `extractFileSystemRoutes`, `extractRoutesFromSource`, `extractStreamHintsFromSource`, `safeReadTextFile`, `DEFAULT_MAX_DEPTH`, `DEFAULT_MAX_FILES`, `IGNORED_DISCOVERY_DIRS`, `MAX_ALLOWED_DEPTH`, `MAX_ALLOWED_FILE_BYTES`, `MAX_ALLOWED_FILES`, `discoverProject`, `formatPrettyDiscovery`, `LOCK_FILE`, `autoInferLockTarget`, `checkLockStatus`, `computeCanonicalContractSha256`, `computeFileSha256`, `computeWorkspaceFingerprint`, `formatPrettyLock`, `formatPrettyLockCheck`, `lockProject`, `readLockManifest`, `redactLockValue`, `resolveLockPath`, `runDoctor`, `formatPrettyDoctor`, `extractSkillVersion`, `isSkillVersionStale`, `SUPPORTED_CLIENTS`, `runSetup`, `createMcpServer`, `PACKAGE_VERSION` | `WatchOptions`, `WatchDeps`, `WatchHandle`, `WatchRunEvent`, `WatchRunReason`, `WatchFsWatcher`, `FormatPrettyWatchOptions`, `ImpactFallbackReason`, `InvariantImpactMatch`, `ImpactAnalysisOptions`, `ImpactAnalysisReport`, `GitChangedFilesOptions`, `DiscoveredRoute`, `DiscoveredStreamHint`, `RouteKind`, `StreamHintKind`, `DiscoverProjectOptions`, `DiscoveredEntrypoint`, `DiscoveredFramework`, `DiscoveredManifest`, `DiscoveredSliceSuggestion`, `DiscoveredSpec`, `DiscoveryCommandSuggestion`, `DiscoveryScanStats`, `EntrypointKind`, `FormatPrettyDiscoveryOptions`, `FrameworkCategory`, `FrameworkEcosystem`, `ManifestKind`, `ProjectDiscoveryReport`, `SpecKind`, `FormatPrettyLockOptions`, `LockBaselineGate`, `LockCheckResult`, `LockDeps`, `LockDiscoverHint`, `LockManifest`, `LockProjectOptions`, `LockProjectResult`, `DoctorOptions`, `DoctorDeps`, `DoctorReport`, `DoctorCheck`, `DoctorCheckStatus`, `DoctorAgentEntry`, `DoctorAgentsSummary`, `FormatPrettyDoctorOptions`, `BinaryProbeResult`, `SetupOptions`, `SetupReport`, `McpServerOptions`, `McpServerDeps`, `McpServerInstance` |
| **Diagnostics, Strength Audit & Trends** | `computeSpatialQuadrantHeatmap`, `computeSpatialHeatmapFromFiles`, `computeBBoxShiftVectors`, `classifyFailure`, `buildRepairBrief`, `diagnoseReport`, `formatPrettyDiagnosis`, `detectNondeterminismKinds`, `synthesizeNormalizeRules`, `analyzeFlakes`, `formatPrettyFlake`, `DEFAULT_MAX_HARDENING_BRIEF_CHARS`, `DEFAULT_MIN_STRENGTH_SCORE`, `scoreToGrade`, `auditContractStrength`, `formatPrettyMutationAudit`, `TRENDS_FILE`, `MAX_TREND_ENTRIES`, `MAX_TRENDS_FILE_BYTES`, `DEFAULT_TREND_WINDOW`, `DEFAULT_MAX_TREND_BRIEF_CHARS`, `renderSparkline`, `buildTrendEntry`, `readTrendEntries`, `appendTrendEntry`, `analyzeTrends`, `formatPrettyTrends` | `SpatialCell`, `SpatialHeatmapOptions`, `SpatialHeatmapResult`, `SpatialQuadrantId`, `BBoxShiftVector`, `DiagnoseReportOptions`, `DiagnosisConfidence`, `DiagnosisItem`, `DiagnosisReport`, `FailureCategory`, `FailureClassification`, `FormatPrettyDiagnosisOptions`, `AnalyzeFlakesOptions`, `FlakeAnalysisReport`, `FlakeClassification`, `FormatPrettyFlakeOptions`, `InvariantFlakeReport`, `NondeterminismKind`, `SuggestedNormalizeRule`, `StrengthGrade`, `MutationRiskSeverity`, `MutationRisk`, `InvariantStrengthScore`, `MutationAuditOptions`, `MutationAuditReport`, `TrendInvariantSample`, `TrendEntry`, `HotspotEntry`, `LatencyDriftSummary`, `TrendDirection`, `TrendReport`, `RecordTrendOptions`, `AnalyzeTrendsOptions`, `FormatPrettyTrendsOptions` |
| **Test-Suite Importer** | `MAX_IMPORT_TEST_FILES`, `MAX_IMPORT_TEST_FILE_BYTES`, `MAX_IMPORT_INVARIANTS`, `MAX_IMPORT_SCAN_DEPTH`, `detectTestFramework`, `parseTestSuiteText`, `scanTestSuitePath`, `buildContractFromTests`, `ingestFromTests`, `formatPrettyTestImport` | `TestFramework`, `ImportedTestCase`, `ParsedTestFile`, `ImportTestsOptions`, `ImportTestsResult` |
| **Stateful Fixtures & Rollback** | `MAX_FIXTURE_SEED_FILES`, `MAX_FIXTURE_SEED_BYTES`, `MAX_FIXTURE_SNAPSHOT_PATHS`, `MAX_FIXTURE_SNAPSHOT_FILES`, `MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES`, `MAX_FIXTURE_HOOKS`, `DEFAULT_FIXTURE_HOOK_TIMEOUT_MS`, `MAX_FIXTURE_HOOK_TIMEOUT_MS`, `isSensitiveHeaderName`, `validateContractFixtures`, `captureWorkspaceSnapshots`, `restoreWorkspaceSnapshots`, `runWithFixtures`, `formatPrettyFixtureSummary` | `FixtureSeedFile`, `FixtureHttpHook`, `FixtureCommandHook`, `ContractFixtures`, `FixturePhaseKind`, `FixturePhaseRecord`, `FixtureRunSummary`, `FixtureExecutionOptions`, `FixtureValidationResult`, `WorkspaceSnapshotFileEntry`, `WorkspaceSnapshotDirEntry`, `WorkspaceSnapshotEntry`, `WorkspaceSnapshot`, `RestoreWorkspaceSnapshotsResult`, `FormatPrettyFixtureSummaryOptions` |
| **Recording Proxy (`record-proxy`)** | `DEFAULT_RECORD_OUT_PATH`, `DEFAULT_RECORD_HOST`, `DEFAULT_RECORD_UPSTREAM_TIMEOUT_MS`, `MAX_RECORD_BODY_BYTES`, `MAX_RECORD_REQUESTS`, `RECORD_LOOP_GUARD_HEADER`, `isBlockedUpstreamIp`, `validateUpstreamUrl`, `resolveSafeRecordOutPath`, `normalizeRoutePrefixes`, `createRecordingProxy`, `startRecordingProxy`, `buildHarFromRecorded`, `formatPrettyRecordProxy` | `RecordProxyStopReason`, `RecordProxyOptions`, `RecordedExchange`, `RecordProxySummary`, `CreatedRecordingProxy`, `RunningRecordingProxy`, `BuildRecordedHarOptions`, `BuildRecordedHarResult`, `FormatPrettyRecordProxyOptions` |
| **Managed Candidate Server (`serve`) & Project Config** | `DEFAULT_SERVE_TIMEOUT_MS`, `MIN_SERVE_TIMEOUT_MS`, `MAX_SERVE_TIMEOUT_MS`, `DEFAULT_SERVE_POLL_INTERVAL_MS`, `MAX_SERVE_OUTPUT_TAIL_BYTES`, `validateServeCommand`, `validateWaitOnTarget`, `startManagedServe`, `withManagedServe`, `DEFAULT_CONFIG_FILE`, `loadProjectConfig`, `resolveCommandTokens`, `formatCommandSpecForDisplay` | `ManagedServeOptions`, `ManagedServeHandle`, `WaitOnTarget`, `VibecodeConfig`, `LoadedProjectConfig` |
| **Live A/B Comparison (`compare`)** | `VALID_COMPARE_NORMALIZE_MODES`, `parseNormalizeModes`, `applyNormalizeModesToInvariants`, `compareLiveTargets`, `formatPrettyCompare` | `CompareOptions`, `CompareSummary`, `CompareResult`, `CompareDeps`, `FormatPrettyCompareOptions` |
| **MCP Differential Client (`mcp-client`)** | `DEFAULT_MCP_TIMEOUT_MS`, `MIN_MCP_TIMEOUT_MS`, `MAX_MCP_TIMEOUT_MS`, `MAX_MCP_FRAME_BYTES`, `MAX_MCP_STDOUT_BUFFER_BYTES`, `MAX_MCP_HEADER_BYTES`, `MAX_MCP_STDERR_BYTES`, `MAX_MCP_GARBAGE_BYTES`, `MAX_MCP_PAGINATION_PAGES`, `MAX_MCP_CATALOG_ITEMS`, `MAX_MCP_JSON_DEPTH`, `SUPPORTED_MCP_PROTOCOL_VERSIONS`, `validateMcpCmdShimTokens`, `sanitizeMcpJsonValue`, `connectMcpClient` | `McpClientOptions`, `McpStdoutHygiene`, `McpJsonRpcError`, `McpJsonRpcResponse`, `McpRpcResponse`, `McpRawFrameResult`, `McpToolDescriptor`, `McpResourceDescriptor`, `McpPromptDescriptor`, `McpInitializeResult`, `McpPingResult`, `McpListToolsResult`, `McpListResourcesResult`, `McpListPromptsResult`, `McpClient`, `McpClientFactory` |
| **Android ADB Helpers** | `ANDROID_REMOTE_SCREENCAP`, `ANDROID_REMOTE_UI_XML`, `captureAndroidScreenshot`, `captureAndroidUiXml`, `createDefaultAdbExec`, `hasFatalAndroidCrash`, `parseAdbDevices`, `parseAndroidSourceSpec`, `parseUiAutomatorXml`, `resolveAndroidDevice` | `AdbDeviceEntry`, `AndroidCrashCheckResult`, `AndroidSourceSpec`, `UiAutomatorSummary` |
| **Security Helpers** | `FORBIDDEN_OBJECT_KEYS`, `isForbiddenObjectKey`, `asciiLower`, `stripTerminalEscapes`, `redactSensitiveText`, `hasCrossPlatformPathEscape` | — |
| **Errors & Diagnostics** | `ERROR_CODES`, `VibecodeError`, `errorCode`, `errorMessage`, `toDiagnostic` | `ErrorCode`, `VibecodeErrorOptions`, `Diagnostic` |
