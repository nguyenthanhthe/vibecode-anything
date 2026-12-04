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

export const BENCHMARK_CATEGORIES: BenchmarkCategory[] = [
  {
    id: "api",
    name: "api (OpenAPI / GraphQL / Postman / cURL / .http)",
    filter: "api",
    mutants: 25,
    oracleCaught: 25,
    naiveCaught: 0,
    description: "$ref/allOf drift, ignored query filters, HTTP 200 GraphQL errors, auth bypasses",
  },
  {
    id: "cli",
    name: "cli (Flags / Math / Exit Codes)",
    filter: "domains",
    mutants: 6,
    oracleCaught: 6,
    naiveCaught: 0,
    description: "Silent arithmetic drops on exit 0, missing stderr, subcommand help drift",
  },
  {
    id: "web",
    name: "web (Routes / DOM / Network)",
    filter: "domains",
    mutants: 6,
    oracleCaught: 6,
    naiveCaught: 0,
    description: "Missing landmarks on HTTP 200, broken holdout routes, pageerror regressions",
  },
  {
    id: "holdout",
    name: "holdout (~/.vibecode-vault/)",
    filter: "security",
    mutants: 6,
    oracleCaught: 6,
    naiveCaught: 0,
    description: "Hidden boundary/negative inputs stored outside the workspace & MCP reads",
  },
  {
    id: "image",
    name: "image (PNG / SSIM / XY-cut)",
    filter: "media",
    mutants: 5,
    oracleCaught: 5,
    naiveCaught: 0,
    description: "Exact-dimension layout shifts, palette regressions, clipped regions",
  },
  {
    id: "video",
    name: "video (Monotone DP / Keyframes)",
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
    id: "anticheat",
    name: "anticheat (Stub & Overfit Guard)",
    filter: "security",
    mutants: 3,
    oracleCaught: 3,
    naiveCaught: 0,
    description: "STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED, SHA-256 contract tamper",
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
  speedup: 2.48,
  coldMs: 1840,
  warmMs: 742,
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
    summary: "An AI agent hardcodes the visible golden stdout string instead of implementing actual computation.",
    naiveOutcome: "Passes 100% of visible prompt examples and self-written unit tests.",
    oracleMechanism: "Cross-probe entropy check + isolated ~/.vibecode-vault/ holdout inputs immediately flag constant responses.",
    sampleTrace: `FAIL anti-cheat [STUB_CONSTANT_OUTPUT]\n  4 distinct vault probes returned identical digest sha256:4a91f0...\n  Gate forced to FAIL (exit 1)`,
  },
  {
    id: "holdout-overfit",
    code: "HOLDOUT_OVERFIT_SUSPECTED",
    title: "Visible-Only Overfitting",
    category: "security",
    severity: "Critical",
    summary: "Candidate memorizes visible contract inputs with if/else branches while failing on unseen boundary values.",
    naiveOutcome: "Looks green in local repo tests because agents can read every test file in git.",
    oracleMechanism: "20% of traces + boundary probes stay sealed in ~/.vibecode-vault/, excluded from repo & MCP reads.",
    sampleTrace: `FAIL inv-vault-edge-03 [HOLDOUT_OVERFIT_SUSPECTED]\n  Visible pass rate: 100% (13/13) | Vault holdout rate: 25% (1/4)\n  Details redacted from agent; inspect locally via --reveal-holdouts`,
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
    id: "fs-mutation",
    code: "SANDBOX_FS_DIFF_DRIFT",
    title: "Undeclared Filesystem Side-Effects",
    category: "security",
    severity: "High",
    summary: "Rebuilt CLI leaves temporary cache files, modifies input fixtures in-place, or leaks files into cwd.",
    naiveOutcome: "stdout/stderr match golden text so naive test scripts miss the dirty workspace.",
    oracleMechanism: "Isolated os.tmpdir() sandbox hashes directory trees before & after execution under --fs-diff.",
    sampleTrace: `FAIL inv-cli-fs-diff [hard]\n  Unexpected file created: ./debug-trace.tmp (412 bytes)\n  Reference sandbox delta: 0 unexpected writes`,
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
