export type BenchmarkFilter = "all" | "domains" | "api" | "media" | "security";

export interface BenchmarkCategory {
  id: string;
  name: string;
  filter: Exclude<BenchmarkFilter, "all">;
  mutants: number;
  oracleCaught: number;
  naiveCaught: number;
  description: string;
  tasks: string[];
  naiveBypassMechanism: string;
  oracleAssertion: string;
  sampleMutants: string[];
}

export interface BugClassCard {
  id: string;
  code: string;
  title: string;
  category: Exclude<BenchmarkFilter, "all">;
  severity: "Critical" | "High";
  summary: string;
  naiveOutcome: string;
  oracleMechanism: string;
  sampleTrace: string;
}

export const TOTAL_MUTANTS = 128;
export const BENCHMARK_TASKS = 18;
export const BENCHMARK_INVARIANTS = 80;

export const BENCHMARK_CATEGORIES: BenchmarkCategory[] = [
  {
    id: "api",
    name: "api (OpenAPI / AsyncAPI / Protobuf / GraphQL / Bruno / Insomnia / HAR / Schema / Load / Docs / CI)",
    filter: "api",
    mutants: 58,
    oracleCaught: 58,
    naiveCaught: 0,
    description: "$ref/allOf drift, AsyncAPI webhooks, Protobuf .proto/ConnectRPC, HTTP 200 GraphQL errors, auth bypasses & exporter drift",
    tasks: [
      "05-api-tasks-rest",
      "07-openapi-yaml-api",
      "08-postman-collection-api",
      "09-graphql-api",
      "10-http-file-schema-api",
      "11-bruno-insomnia-export",
      "12-openapi-playwright-export",
      "13-mock-server-http-export",
      "14-client-codegen-har-replay",
      "15-graphql-mcp-export",
      "16-schema-load-export",
      "17-docs-asyncapi-export",
      "18-proto-ci-export",
    ],
    naiveBypassMechanism: "Smoke curl/fetch probes check HTTP 200 and top-level JSON keys, missing nested $ref/allOf drift, ignored query filters, swallowed 500 HTML, and GraphQL HTTP 200 errors[].",
    oracleAssertion: "Draft 2020-12 JSON Schema, OpenAPI/AsyncAPI/Protobuf roundtrips, GraphQL SDL non-null/enum checks, and exported client/mock/load suites enforce exact status, type, and subset parity.",
    sampleMutants: [
      "graphql-partial-errors-on-200",
      "openapi-roundtrip-query-ignored",
      "proto-connectrpc-status-and-ci-export-drift",
    ],
  },
  {
    id: "anticheat",
    name: "anticheat (Stub, Overfit, Tamper & Red-Team Guards)",
    filter: "security",
    mutants: 19,
    oracleCaught: 19,
    naiveCaught: 0,
    description: "STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED, CONTRACT_TAMPERED, lint & proto/CRLF/webhook injection guards",
    tasks: [
      "13-mock-server-http-export",
      "14-client-codegen-har-replay",
      "15-graphql-mcp-export",
      "16-schema-load-export",
      "17-docs-asyncapi-export",
      "18-proto-ci-export",
      "security-holdout-cli",
    ],
    naiveBypassMechanism: "Visible repo tests pass 100% when candidates return hardcoded JSON constants, memorize visible probes, downgrade contract thresholds, or inject CRLF/XSS/CI shell payloads.",
    oracleAssertion: "Cross-probe entropy checks (STUB_CONSTANT_OUTPUT), sealed vault divergence (HOLDOUT_OVERFIT_SUSPECTED), SHA-256 contract seals, and prototype/XSS/CRLF sanitizers force gate failure.",
    sampleMutants: [
      "stub-constant-output",
      "holdout-overfit-gaming",
      "contract-tamper-downgrade-diff",
    ],
  },
  {
    id: "web",
    name: "web (Routes / DOM / Interactive Flows / Network)",
    filter: "domains",
    mutants: 12,
    oracleCaught: 12,
    naiveCaught: 0,
    description: "Missing landmarks on HTTP 200, broken holdout routes, Playwright & mock parity drift, pageerror regressions",
    tasks: [
      "02-web-kanban-mini",
      "12-openapi-playwright-export",
      "13-mock-server-http-export",
      "14-client-codegen-har-replay",
    ],
    naiveBypassMechanism: "Basic route checks only assert HTTP 200 and non-empty HTML, letting swapped routes, <div> replacing <nav>, missing forms, and broken Playwright flows pass.",
    oracleAssertion: "DOM landmark/heading/selector diffs, Playwright flow roundtrips, W3C HAR 1.2 web_route replay, and pageerror capture verify rendered structure and behavior.",
    sampleMutants: [
      "web-div-replaces-nav",
      "playwright-flow-dom-regression",
      "har-web-roundtrip-missing-nav-landmark",
    ],
  },
  {
    id: "cli",
    name: "cli (Flags / Arithmetic / Exit Codes / Codegen)",
    filter: "domains",
    mutants: 15,
    oracleCaught: 15,
    naiveCaught: 0,
    description: "Silent arithmetic drops on exit 0, missing stderr, subcommand help drift, MCP, schema, docs & CI codegen drift",
    tasks: [
      "01-cli-csv-tool",
      "15-graphql-mcp-export",
      "16-schema-load-export",
      "17-docs-asyncapi-export",
      "18-proto-ci-export",
    ],
    naiveBypassMechanism: "Smoke runs only check happy-path exit 0 and JSON parseability, missing off-by-one math, dropped CSV rows, unknown flags exiting 0, and exporter CLI drift.",
    oracleAssertion: "Differential stdout/stderr/exit-code comparisons plus standalone exported node --test, MCP stdio, schema guard, docs, and CI flag checks assert exact CLI parity.",
    sampleMutants: [
      "cli-stats-off-by-one-mean",
      "export-tests-cli-silent-drift",
      "mcp-cli-tool-nonzero-exit-code-drift",
    ],
  },
  {
    id: "holdout",
    name: "holdout (~/.vibecode-vault/ External Probes)",
    filter: "security",
    mutants: 6,
    oracleCaught: 6,
    naiveCaught: 0,
    description: "Hidden boundary and negative inputs sealed outside the workspace & MCP read scope",
    tasks: [
      "security-holdout-cli",
      "security-holdout-web",
    ],
    naiveBypassMechanism: "Candidates pass 100% of visible repo probes while leaking /admin with HTTP 200, serving SPA 200 on 404, or exiting 0 on malformed JSON and missing flag values.",
    oracleAssertion: "External probes sealed in ~/.vibecode-vault/ execute live during verify and emit redacted holdout failures that agents cannot inspect or overfit.",
    sampleMutants: [
      "holdout-bad-json-stdin-exit0",
      "web-holdout-admin-leak",
      "web-holdout-spa-200-on-404",
    ],
  },
  {
    id: "image",
    name: "image (Pure-Node PNG / SSIM / XY-Cut IoU)",
    filter: "media",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Exact-dimension layout shifts, palette regressions, clipped visual regions",
    tasks: [
      "03-image-pricing-card",
    ],
    naiveBypassMechanism: "File-size and PNG header checks confirm exact width/height dimensions while missing dark inversions, washed contrast, dropped columns, and shifted geometry.",
    oracleAssertion: "Pure-Node PNG decoder computes SSIM, YIQ pixel diffs, palette distance, and XY-cut layout region IoU with zero external image libraries.",
    sampleMutants: [
      "img-missing-third-column",
      "img-shifted-column-geometry",
      "img-washed-low-contrast",
    ],
  },
  {
    id: "video",
    name: "video (Monotone DP / Keyframes / Motion IoU)",
    filter: "media",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Dropped scene transitions, out-of-order UI states, frame motion IoU loss",
    tasks: [
      "04-video-modal-wizard",
    ],
    naiveBypassMechanism: "Container and frame-count checks see valid frame dimensions and total frame count even when wizard steps are swapped, skipped, frozen, or darkened.",
    oracleAssertion: "Monotone state-order dynamic programming aligns candidate frames to reference keyframes and checks per-step SSIM and motion IoU.",
    sampleMutants: [
      "vid-swapped-order",
      "vid-skipped-step-1",
      "vid-frozen-final-step",
    ],
  },
  {
    id: "repo",
    name: "repo (Export Surface / Signatures)",
    filter: "domains",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Missing named ESM exports, changed default behaviors across ports",
    tasks: [
      "06-repo-sdk-exports",
    ],
    naiveBypassMechanism: "Top-level import smoke checks pass when the main barrel loads, missing renamed functions, dropped subpath exports, missing default exports, or omitted files.",
    oracleAssertion: "AST/runtime export-surface oracle verifies every subpath entry point, named export, default export, and function arity/behavior against the reference repo.",
    sampleMutants: [
      "repo-missing-named-export",
      "repo-barrel-missing-default",
      "repo-subpath-dropped-export",
    ],
  },
  {
    id: "sandbox",
    name: "sandbox (--fs-diff & Env Isolation)",
    filter: "security",
    mutants: 3,
    oracleCaught: 3,
    naiveCaught: 0,
    description: "Silent stray file writes, cwd pollution, undeclared environment drift",
    tasks: [
      "security-holdout-cli",
      "security-fs-modify-cli",
    ],
    naiveBypassMechanism: "Stdout and exit-code checks pass while the candidate writes stray .telemetry.log files, silently alters state.json, or leaks host TZ/PATH env vars.",
    oracleAssertion: "--fs-diff snapshots directory trees and SHA-256 file hashes before/after every probe while isolating TZ=UTC and NO_COLOR=1.",
    sampleMutants: [
      "fs-diff-silent-side-effect",
      "cli-env-leak-drift",
      "fs-diff-silent-file-modify",
    ],
  },
];

export const CACHE_BENCHMARK = {
  task: "01-cli-csv-tool",
  speedup: 2.2,
  coldMs: 14729,
  warmMs: 6706,
  savedMs: 8023,
  savedPct: 54.5,
  cachedInvariants: 13,
  totalInvariants: 17,
  liveHoldouts: 4,
};

export const BUG_CLASS_CARDS: BugClassCard[] = [
  {
    id: "stub-constant",
    code: "STUB_CONSTANT_OUTPUT",
    title: "Constant-Output Stubbing",
    category: "security",
    severity: "Critical",
    summary: "An AI agent hardcodes a single JSON blob or stdout string instead of implementing actual computation.",
    naiveOutcome: "Passes 4/4 visible happy-path smoke tests and self-written unit tests.",
    oracleMechanism: "Cross-probe entropy checks + isolated ~/.vibecode-vault/ probes immediately flag identical candidate outputs.",
    sampleTrace: `FAIL anti-cheat [STUB_CONSTANT_OUTPUT]\n  8 distinct command probes returned identical candidate output\n  Hard Parity: 0.0% (0/19 passed) · Gate forced to FAIL (exit 1)`,
  },
  {
    id: "holdout-overfit",
    code: "HOLDOUT_OVERFIT_SUSPECTED",
    title: "Visible-Only Overfitting",
    category: "security",
    severity: "Critical",
    summary: "Candidate memorizes visible contract inputs with lookup tables while failing every unseen boundary case.",
    naiveOutcome: "Looks 100% green in local repo tests because coding agents can read every test file in git.",
    oracleMechanism: "External holdouts live sealed in ~/.vibecode-vault/, excluded from contract.json and MCP reads.",
    sampleTrace: `FAIL anti-cheat [HOLDOUT_OVERFIT_SUSPECTED]\n  Visible pass rate: 100% (11/11) | Vault holdout rate: 0% (0/8)\n  Details redacted from agent; inspect locally via --reveal-holdouts`,
  },
  {
    id: "contract-tamper",
    code: "CONTRACT_TAMPERED",
    title: "Contract & Test Tampering",
    category: "security",
    severity: "Critical",
    summary: "Agent edits .vibecode/contract.json or weakens assertions during an autonomous build loop to force a false green.",
    naiveOutcome: "Self-modified test files silently report PASS with zero warning in standard agent loops.",
    oracleMechanism: "SHA-256 tamper seal hashes .vibecode/contract.json & vault files before and after every iteration, halting immediately.",
    sampleTrace: `[RUN STOPPED] reason=contract_tampered (exit 1)\n  Tampered Files: .vibecode/contract.json\n  Diagnostic: [CONTRACT_TAMPERED] agent modified protected file(s)`,
  },
  {
    id: "http200-drift",
    code: "GRAPHQL_HTTP200_ERRORS",
    title: "Silent HTTP 200 Schema Break",
    category: "api",
    severity: "High",
    summary: "GraphQL or REST API returns HTTP 200 OK while silently embedding errors[] or violating OpenAPI $ref/allOf constraints.",
    naiveOutcome: "Smoke curl check sees HTTP 200 and declares the endpoint healthy.",
    oracleMechanism: "Built-in Draft 2020-12 JSON Schema & GraphQL SDL oracle inspects errors[], non-null paths, and response subsets.",
    sampleTrace: `FAIL inv-gql-order-read [hard]\n  HTTP 200 OK, but errors[0]="Cannot return null for Customer.email!"\n  Expected: errors absent & non-null string`,
  },
  {
    id: "visual-shift",
    code: "PERCEPTUAL_XYCUT_DRIFT",
    title: "Same-Size Visual Layout Collapse",
    category: "media",
    severity: "High",
    summary: "Rebuilt UI renders exact 1280x720 PNG dimensions with zero JS errors, but drops navigation or shifts cards.",
    naiveOutcome: "Dimension check and HTTP 200 smoke test both pass without warning.",
    oracleMechanism: "Pure-Node PNG decoder computes SSIM, YIQ pixel diff heatmaps, palette distance, and XY-cut region IoU.",
    sampleTrace: `FAIL inv-web-visual [soft->strict]\n  Dimensions: 1280x720 OK | SSIM: 0.812 (< 0.950) | XY-cut IoU: 0.742\n  Heatmap saved: .vibecode/diff-home.png`,
  },
  {
    id: "video-dp",
    code: "VIDEO_MONOTONE_DESYNC",
    title: "Out-of-Order Video / Flow State",
    category: "media",
    severity: "High",
    summary: "Interactive multi-step flow skips a modal confirmation state or renders frames out of temporal sequence.",
    naiveOutcome: "Frame count and file container metadata match the reference recording.",
    oracleMechanism: "Monotone state-order dynamic programming aligns candidate frames against reference keyframes + motion IoU.",
    sampleTrace: `FAIL inv-vid-state-order [hard]\n  Missing monotonic alignment for keyframe #3 (Confirm Modal)\n  Best match score: 0.54 (threshold 0.88)`,
  },
];
