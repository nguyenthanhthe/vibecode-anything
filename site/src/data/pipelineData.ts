export interface PipelineStage {
  id: string;
  number: string;
  title: string;
  headline: string;
  description: string;
  command: string;
  artifacts: string[];
  accent: "cyan" | "emerald" | "amber";
  detailCode: string;
}

export interface ArchNode {
  id: string;
  label: string;
  group: "ingestor" | "reporter";
  subtitle: string;
  command: string;
  detail: string;
  fallbackNote: string;
}

export interface KpiMetric {
  id: string;
  target: number;
  decimals?: number;
  prefix?: string;
  suffix: string;
  comparison?: string;
  label: string;
  sublabel: string;
  accent: "emerald" | "cyan" | "slate";
}

export const KPI_METRICS: KpiMetric[] = [
  {
    id: "bugs-caught",
    target: 64,
    suffix: " / 64",
    comparison: "vs 0 / 64 naive baseline",
    label: "Subtle Bugs Caught",
    sublabel: "100% mutant recall across 6 domains + holdouts",
    accent: "emerald",
  },
  {
    id: "cache-speedup",
    target: 2.48,
    decimals: 2,
    suffix: "x",
    comparison: "SHA-256 replay cache",
    label: "Warm Cache Speedup",
    sublabel: "Deterministic probes cached; vault holdouts stay live",
    accent: "cyan",
  },
  {
    id: "zero-deps",
    target: 0,
    suffix: " deps",
    comparison: "Pure Node.js >=20",
    label: "Runtime Dependencies",
    sublabel: "PNG codec, SSIM, YAML, GraphQL, MCP built in",
    accent: "slate",
  },
  {
    id: "test-suite",
    target: 315,
    suffix: "+",
    comparison: "Strict TypeScript",
    label: "Automated Tests",
    sublabel: "Adversarial hardening, fuzzing & cross-OS CI",
    accent: "emerald",
  },
];

export const PIPELINE_STAGES: PipelineStage[] = [
  {
    id: "ingest",
    number: "01",
    title: "Ingest",
    headline: "Probe any live reference into executable golden traces",
    description:
      "Point vibecode-anything at a binary, URL, OpenAPI spec, GraphQL SDL, Postman collection, cURL command, .http file, video frames, or Git repo. Probes run locally inside an isolated sandbox with automatic secret scrubbing.",
    command: "vibecode-anything ingest --source \"node ./ref-cli.ts\" --fs-diff --force",
    artifacts: [".vibecode/contract.json", ".vibecode/SPEC.md", "~/.vibecode-vault/<hash>/holdouts.json"],
    accent: "cyan",
    detailCode: `$ vibecode-anything ingest --source ./petstore.yaml --force
  [auto-detect] OpenAPI 3.0.3 YAML ($ref + allOf resolved)
  [probes]      14 visible endpoints + 4 boundary holdouts
  [redaction]   Authorization & X-Api-Key stripped before write
  [vault]       Holdouts sealed in ~/.vibecode-vault/9f4c12a8/holdouts.json`,
  },
  {
    id: "contract",
    number: "02",
    title: "Contract",
    headline: "Zero-assumption spec + external holdout vault",
    description:
      "Every visible invariant, JSON schema, DOM landmark, and perceptual threshold is compiled into deterministic SPEC.md. Hidden negative probes and 20% trace partitions live outside the workspace so coding agents cannot inspect or game them.",
    command: "vibecode-anything lint --strict --pretty",
    artifacts: ["SPEC.md (deterministic)", "SHA-256 tamper seal", "Dependency-ordered slices"],
    accent: "cyan",
    detailCode: `{
  "schemaVersion": "0.4.0",
  "slices": ["cli-help", "cli-calc", "cli-fs-effects"],
  "invariants": [
    { "id": "inv-cli-exit", "tier": "hard", "type": "exit_code", "expected": 0 },
    { "id": "inv-layout-ssim", "tier": "soft", "type": "ssim", "min": 0.96 }
  ],
  "vaultHash": "sha256:9f4c12a8e01b..."
}`,
  },
  {
    id: "build",
    number: "03",
    title: "Build",
    headline: "Goldfish fresh-context loop drives any coding agent",
    description:
      "Instead of letting a single degraded context window hallucinate fixes, vibecode-anything run launches a clean agent context per slice iteration—feeding only SPEC.md and the exact minimal diff—with plateau and quota guards.",
    command: "vibecode-anything run --target \"node ./new-cli.ts\" --agent claude --cache --strict",
    artifacts: ["Claude / Codex / Agy / OpenCode", "Incremental --slice tracking", "Live watch mode"],
    accent: "amber",
    detailCode: `[iter 1/5] slice=cli-calc   hard=12/13  soft=4/4  -> FAIL (inv-total-math)
  [goldfish] spawning fresh context with compact diff (340 tokens)
[iter 2/5] slice=cli-calc   hard=13/13  soft=4/4  -> PASS (100.0%)
  [vault]    4/4 hidden holdouts verified live`,
  },
  {
    id: "oracle",
    number: "04",
    title: "Differential Oracle",
    headline: "Two-tier hard/soft gate + active anti-cheat verification",
    description:
      "Hard invariants (exit codes, golden stdout, JSON schemas, DOM landmarks, monotone video states, filesystem diffs) must hit 100%. Soft perceptual rules (SSIM, pixel diff, palette, XY-cut IoU) warn or fail under --strict. Constant stubs and contract tampering are rejected automatically.",
    command: "vibecode-anything verify --target \"node ./new-cli.ts\" --strict --cache",
    artifacts: ["Hard 100% gate", "Soft perceptual engine", "Anti-cheat + tamper guard"],
    accent: "emerald",
    detailCode: `GATE: PASS (exit 0)   |  Hard: 17/17 (100%)  |  Soft: 5/5 (SSIM 0.996)
  Anti-Cheat:   OK (0 STUB_CONSTANT_OUTPUT, 0 HOLDOUT_OVERFIT)
  Tamper Guard: OK (contract SHA-256 + vault seal verified)
  Replay Cache: 13/17 cached · 4/4 holdouts live (2.48x faster)`,
  },
  {
    id: "proof",
    number: "05",
    title: "Parity Proof",
    headline: "Self-contained offline visual reports & CI/CD gates",
    description:
      "Every verify emits a zero-external-asset report.html with interactive Before/After split sliders, pixel-diff heatmaps, convergence charts, and unified diffs—plus SARIF 2.1.0, JUnit XML, parity SVG badges, and PR regression summaries.",
    command: "vibecode-anything report --out .vibecode/report.html --sarif results.sarif --badge parity.svg",
    artifacts: [".vibecode/report.html", "SARIF 2.1.0 & JUnit XML", "PR Summary & SVG Badge"],
    accent: "emerald",
    detailCode: `Wrote .vibecode/report.html      (offline, XSS-escaped, secrets redacted)
Wrote .vibecode/parity.svg       (flat-square badge: parity 100%)
Wrote .vibecode/results.sarif    (GitHub Code Scanning SARIF 2.1.0)
Wrote .vibecode/junit.xml        (CI test reporter ready)`,
  },
];

export const ARCHITECTURE_NODES: ArchNode[] = [
  // 9 Ingestors
  {
    id: "ing-cli",
    label: "CLI",
    group: "ingestor",
    subtitle: "Binaries, scripts & --fs-diff",
    command: "vibecode-anything ingest --domain cli --source \"node ./ref.ts\" --fs-diff",
    detail: "Walks --help trees, subcommands, flag permutations, negative exit probes, and sandbox filesystem mutations.",
    fallbackNote: "Zero external dependencies (Node.js child_process sandbox)",
  },
  {
    id: "ing-web",
    label: "Web",
    group: "ingestor",
    subtitle: "Routes, DOM & interactive flows",
    command: "vibecode-anything ingest --domain web --source http://localhost:3000 --crawl-depth 2 --holdout-route /admin",
    detail: "Crawls routes, extracts semantic DOM landmarks, captures network traces & console/pageerror guards.",
    fallbackNote: "Playwright optional — degrades cleanly to native fetch + HTML parser",
  },
  {
    id: "ing-openapi",
    label: "OpenAPI",
    group: "ingestor",
    subtitle: "OpenAPI 3.x & Swagger 2.0",
    command: "vibecode-anything ingest --source ./petstore.yaml --base-url http://127.0.0.1:3000",
    detail: "Auto-detects YAML/JSON specs, resolves $ref + allOf schemas, and validates status, headers, and Draft 2020-12 shapes.",
    fallbackNote: "Built-in pure-Node YAML parser & JSON Schema validator",
  },
  {
    id: "ing-graphql",
    label: "GraphQL",
    group: "ingestor",
    subtitle: "SDL & __schema introspection",
    command: "vibecode-anything ingest --source ./schema.graphql --base-url http://127.0.0.1:4000/graphql",
    detail: "Auto-builds safe read queries, skips mutations by default, catches HTTP 200 errors[] & non-null contract breaks.",
    fallbackNote: "Built-in GraphQL SDL parser with zero runtime deps",
  },
  {
    id: "ing-postman",
    label: "Postman",
    group: "ingestor",
    subtitle: "Postman v2.x collections",
    command: "vibecode-anything ingest --source ./collection.postman_collection.json",
    detail: "Imports folder hierarchies, variables, headers, and test expectations while stripping secrets before writing contracts.",
    fallbackNote: "Zero-flag JSON bridge directly into multi-modal API oracle",
  },
  {
    id: "ing-curl",
    label: "cURL",
    group: "ingestor",
    subtitle: "Copy-as-cURL command traces",
    command: "vibecode-anything ingest --source ./requests.curl.txt",
    detail: "Parses browser/DevTools Copy-as-cURL snippets, strips Authorization/Cookie tokens, and replays golden assertions.",
    fallbackNote: "Zero-dependency cURL tokenizer & request replay engine",
  },
  {
    id: "ing-http",
    label: ".http",
    group: "ingestor",
    subtitle: "REST Client .http / .rest files",
    command: "vibecode-anything ingest --source ./endpoints.http",
    detail: "Parses ### request blocks, @variable bindings, and query parameters with secret redaction and baseline diffing.",
    fallbackNote: "Native parser built directly into vibecode-anything",
  },
  {
    id: "ing-media",
    label: "Media",
    group: "ingestor",
    subtitle: "PNG mockups, video & keyframes",
    command: "vibecode-anything ingest --domain video --source ./frames/ --scene-threshold 0.25",
    detail: "Verifies dimensions, non-blank renders, SSIM, YIQ pixel diff, palette, XY-cut region IoU, and monotone state-order DP.",
    fallbackNote: "Pure-Node PNG/SSIM/XY-cut built in; sharp & ffmpeg optional",
  },
  {
    id: "ing-repo",
    label: "Git Repo",
    group: "ingestor",
    subtitle: "Exported symbol & API surface",
    command: "vibecode-anything ingest --domain repo --source ./reference-pkg",
    detail: "Scans public TypeScript/ESM exports, signatures, and module boundaries to prevent silent port regressions.",
    fallbackNote: "Pure Node.js static surface analyzer",
  },

  // 5 Reporters
  {
    id: "rep-sarif",
    label: "SARIF",
    group: "reporter",
    subtitle: "SARIF 2.1.0 Code Scanning",
    command: "vibecode-anything report --sarif .vibecode/results.sarif",
    detail: "Publishes invariant failures as standard SARIF 2.1.0 diagnostics directly in GitHub Security & PR annotations.",
    fallbackNote: "Schema-compliant JSON output with zero external packages",
  },
  {
    id: "rep-junit",
    label: "JUnit",
    group: "reporter",
    subtitle: "JUnit XML test suites",
    command: "vibecode-anything report --junit .vibecode/junit.xml",
    detail: "Integrates differential parity checks into GitHub Actions, GitLab CI, Buildkite, and Jenkins test dashboards.",
    fallbackNote: "Maps every slice & invariant to XML testcase nodes",
  },
  {
    id: "rep-html",
    label: "HTML",
    group: "reporter",
    subtitle: "Self-contained report.html",
    command: "vibecode-anything report --out .vibecode/report.html",
    detail: "100% offline visual proof with Before/After PNG slider, pixel-diff heatmap, convergence sparkline, and XSS escaping.",
    fallbackNote: "Zero CDN links; readable via MCP resource vibecode://report",
  },
  {
    id: "rep-mcp",
    label: "MCP",
    group: "reporter",
    subtitle: "Stdio JSON-RPC 2.0 server",
    command: "vibecode-anything mcp",
    detail: "Exposes 6 tools, 4 live resources, and 2 prompts to Claude Code, Cursor, Antigravity, Codex, and Windsurf.",
    fallbackNote: "Zero stdout noise; vault holdouts hidden from MCP reads",
  },
  {
    id: "rep-gha",
    label: "GitHub Action",
    group: "reporter",
    subtitle: "PR summary, badge & baseline gate",
    command: "uses: nguyenthanhthe/vibecode-anything@master",
    detail: "Blocks regressions against baseline-report.json, renders flat-square parity SVG badges, and posts PR summaries.",
    fallbackNote: "Drop-in action.yml with caching & --strict support",
  },
];
