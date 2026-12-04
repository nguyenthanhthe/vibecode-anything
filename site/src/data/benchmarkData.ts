export type BenchmarkFilter = "all" | "domains" | "api" | "media" | "security";

export interface BenchmarkCategory {
  id: string;
  name: string;
  filter: Exclude<BenchmarkFilter, "all">;
  mutants: number;
  oracleCaught: number;
  naiveCaught: number;
  description: string;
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
  },
  {
    id: "anticheat",
    name: "anticheat (Stub, Overfit, Tamper & Red-Team Guards)",
    filter: "security",
    mutants: 19,
    oracleCaught: 19,
    naiveCaught: 0,
    description: "STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED, CONTRACT_TAMPERED, lint & proto/CRLF/webhook injection guards",
  },
  {
    id: "web",
    name: "web (Routes / DOM / Interactive Flows / Network)",
    filter: "domains",
    mutants: 12,
    oracleCaught: 12,
    naiveCaught: 0,
    description: "Missing landmarks on HTTP 200, broken holdout routes, Playwright & mock parity drift, pageerror regressions",
  },
  {
    id: "cli",
    name: "cli (Flags / Arithmetic / Exit Codes / Codegen)",
    filter: "domains",
    mutants: 15,
    oracleCaught: 15,
    naiveCaught: 0,
    description: "Silent arithmetic drops on exit 0, missing stderr, subcommand help drift, MCP, schema, docs & CI codegen drift",
  },
  {
    id: "holdout",
    name: "holdout (~/.vibecode-vault/ External Probes)",
    filter: "security",
    mutants: 6,
    oracleCaught: 6,
    naiveCaught: 0,
    description: "Hidden boundary and negative inputs sealed outside the workspace & MCP read scope",
  },
  {
    id: "image",
    name: "image (Pure-Node PNG / SSIM / XY-Cut IoU)",
    filter: "media",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Exact-dimension layout shifts, palette regressions, clipped visual regions",
  },
  {
    id: "video",
    name: "video (Monotone DP / Keyframes / Motion IoU)",
    filter: "media",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Dropped scene transitions, out-of-order UI states, frame motion IoU loss",
  },
  {
    id: "repo",
    name: "repo (Export Surface / Signatures)",
    filter: "domains",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Missing named ESM exports, changed default behaviors across ports",
  },
  {
    id: "sandbox",
    name: "sandbox (--fs-diff & Env Isolation)",
    filter: "security",
    mutants: 3,
    oracleCaught: 3,
    naiveCaught: 0,
    description: "Silent stray file writes, cwd pollution, undeclared environment drift",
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
