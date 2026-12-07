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
    target: 128,
    suffix: " / 128",
    comparison: "vs 0 / 128 naive baseline",
    label: "Subtle Bugs Caught",
    sublabel: "100% mutant recall across 18 tasks & 9 categories",
    accent: "emerald",
  },
  {
    id: "cache-speedup",
    target: 2.2,
    decimals: 2,
    suffix: "x",
    comparison: "14,729 ms -> 6,706 ms",
    label: "Warm Cache Speedup",
    sublabel: "13/17 visible probes cached; 4 vault holdouts stay live",
    accent: "cyan",
  },
  {
    id: "zero-deps",
    target: 0,
    suffix: " deps",
    comparison: "Pure Node.js >=20",
    label: "Runtime Dependencies",
    sublabel: "PNG codec, SSIM, YAML, GraphQL, AsyncAPI, Protobuf, OpenRPC, Test Runner, Android ADB & MCP built in",
    accent: "slate",
  },
  {
    id: "test-suite",
    target: 112,
    suffix: " files",
    comparison: "1,134+ passing strict TS tests",
    label: "Automated Test Suites",
    sublabel: "Adversarial red-team hardening, fuzzing & cross-OS CI",
    accent: "emerald",
  },
];

export const PIPELINE_STAGES: PipelineStage[] = [
  {
    id: "ingest",
    number: "01",
    title: "Ingest & Lock",
    headline: "Probe any live reference into executable golden traces",
    description:
      "Run discover or lock on a repo, load .vibecode/config.json (--config) with shell-safe argv arrays, or ingest any CLI, --domain test runner, --domain android (--device <serial>), URL, OpenAPI YAML, AsyncAPI 2.x/3.x, Protobuf .proto, OpenRPC 1.x, GraphQL SDL, Postman, Bruno .bru, Insomnia v4, Copy-as-cURL, .http file, HAR 1.2 trace, media frames, or Git repo inside an isolated sandbox.",
    command: "vibecode-anything ingest --source \"node ./ref-cli.ts\" --fs-diff --force",
    artifacts: [".vibecode/contract.json", ".vibecode/config.json", "~/.vibecode-vault/<hash>/holdouts.json"],
    accent: "cyan",
    detailCode: `$ vibecode-anything discover --pretty && vibecode-anything lock --pretty
  [discover]    Detected OpenAPI 3.0.3 YAML + Bruno .bru + Insomnia v4
  [probes]      11 visible invariants + 8 isolated vault holdouts
  [redaction]   Authorization & X-Api-Key stripped before write
  [vault]       Holdouts sealed in ~/.vibecode-vault/9f4c12a8/holdouts.json`,
  },
  {
    id: "contract",
    number: "02",
    title: "Contract",
    headline: "Zero-assumption v0.2.0 contract + external holdout vault",
    description:
      "Every visible invariant, JSON schema, DOM landmark, and perceptual threshold compiles into canonical schemaVersion 0.2.0 and deterministic SPEC.md. Hidden negative probes live outside the repo so coding agents cannot inspect, overfit, or edit them.",
    command: "vibecode-anything lint --strict --pretty",
    artifacts: ["SPEC.md (deterministic)", "SHA-256 tamper seal", "Dependency-ordered slices"],
    accent: "cyan",
    detailCode: `{
  "schemaVersion": "0.2.0",
  "slices": [
    { "id": "cli-core", "title": "CLI Core", "invariantIds": ["inv-cli-exit", "inv-layout-ssim"], "status": "pending" }
  ],
  "invariants": [
    { "id": "inv-cli-exit", "severity": "hard", "type": "command", "expected": { "exitCode": 0 } },
    { "id": "inv-layout-ssim", "severity": "soft", "type": "image_perceptual", "tolerance": { "minSSIM": 0.96 } }
  ]
}`,
  },
  {
    id: "build",
    number: "03",
    title: "Build",
    headline: "Goldfish fresh-context loop drives any coding agent",
    description:
      "Instead of letting a degraded context window hallucinate or cheat, vibecode-anything run launches a clean agent session per slice iteration—feeding only SPEC.md and compact failing diffs—while halting immediately on CONTRACT_TAMPERED.",
    command: "vibecode-anything run --target \"node ./new-cli.ts\" --agent claude --cache --strict",
    artifacts: ["Claude / Codex / Agy / OpenCode", "merge & --slice DAG", "lock --check tamper guard"],
    accent: "amber",
    detailCode: `[iter 1/5] slice=cli-core   hard=11/19  soft=0/0  -> FAIL (inv-cli-quote)
  [goldfish] spawning fresh context with compact diff (340 tokens)
[iter 2/5] slice=cli-core   hard=19/19  soft=0/0  -> PASS (100.0%)
  [vault]    8/8 hidden ~/.vibecode-vault/ holdouts verified live`,
  },
  {
    id: "oracle",
    number: "04",
    title: "Differential Oracle",
    headline: "Two-tier hard/soft gate + active anti-cheat verification",
    description:
      "Hard invariants (exit codes, golden stdout, JSON schemas, DOM landmarks, Android ADB & UI XML, monotone video states, filesystem diffs) must hit 100%. Soft perceptual rules warn or fail under --strict. Run diagnose --brief for 3x3 heatmaps + repair briefs or flake to isolate nondeterminism.",
    command: "vibecode-anything verify --target \"node ./new-cli.ts\" --strict --cache",
    artifacts: ["Hard 100% gate", "diagnose --brief & flake", "Anti-cheat + tamper guard"],
    accent: "emerald",
    detailCode: `GATE: PASS (exit 0)   |  Hard: 19/19 (100%)  |  Vault: 8/8 Live
  Anti-Cheat:   CLEAN (0 STUB_CONSTANT_OUTPUT, 0 HOLDOUT_OVERFIT_SUSPECTED)
  Tamper Guard: CLEAN (0 CONTRACT_TAMPERED — SHA-256 seal verified)
  Replay Cache: 13/17 cached · 4/4 holdouts live (2.20x faster)`,
  },
  {
    id: "proof",
    number: "05",
    title: "Parity Proof & Export",
    headline: "Offline visual reports, CI gates & zero-dep codegen exporters",
    description:
      "Emit 100% offline report.html with Before/After sliders, SARIF 2.1.0, JUnit XML, and SVG badges—or compile any contract via export-tests, export-openapi, export-http, export-client, export-har, export-graphql, export-mcp, export-schema, export-load, export-docs, export-ci, export-server, and mock.",
    command: "vibecode-anything report --out .vibecode/report.html --sarif results.sarif --badge parity.svg",
    artifacts: [".vibecode/report.html (/demo/)", "SARIF 2.1.0 & JUnit XML", "12 Zero-Dep Exporters + mock"],
    accent: "emerald",
    detailCode: `Wrote .vibecode/report.html      (offline, XSS-escaped, secrets redacted)
Wrote .vibecode/parity.svg       (flat-square badge: parity 100%)
Wrote .vibecode/results.sarif    (GitHub Code Scanning SARIF 2.1.0)
Exporters: export-tests · export-openapi · export-client · export-har · export-schema · export-load · export-docs · export-ci · export-server`,
  },
];

export const ARCHITECTURE_NODES: ArchNode[] = [
  // 14 Reference Ingestors
  {
    id: "ing-cli",
    label: "CLI",
    group: "ingestor",
    subtitle: "Binaries, scripts & --fs-diff",
    command: "vibecode-anything ingest --domain cli --source \"node ./ref.ts\" --no-default-probes --fs-diff",
    detail: "Walks --help trees, subcommands, flag permutations (or skips defaults via --no-default-probes), negative exit probes, and sandbox filesystem mutations.",
    fallbackNote: "Zero external dependencies (Node.js child_process sandbox) + .vibecode/config.json argv arrays",
  },
  {
    id: "ing-test",
    label: "Test Runner",
    group: "ingestor",
    subtitle: "Deterministic --domain test & --config",
    command: "vibecode-anything ingest --domain test --source \"node --test\" --config .vibecode/config.json",
    detail: "Executes test suites once with zero extra CLI probes, strips volatile timings/timestamps, and extracts stable pass/fail summary markers alongside argv-array .vibecode/config.json.",
    fallbackNote: "Zero external dependencies; supports Windows-safe CommandSpec string[] argv arrays",
  },
  {
    id: "ing-android",
    label: "Android ADB",
    group: "ingestor",
    subtitle: "--domain android & --device <serial>",
    command: "vibecode-anything ingest --domain android --source com.example.app/.MainActivity --device emulator-5554",
    detail: "Resolves ADB targets, installs optional APKs, launches activities, checks pidof + AndroidRuntime:E logcat crashes, captures uiautomator XML, and pulls Windows-safe screencap PNGs.",
    fallbackNote: "Pure-Node ADB & UI XML parser; requires Android SDK adb on PATH",
  },
  {
    id: "ing-web",
    label: "Web / HAR",
    group: "ingestor",
    subtitle: "Routes, DOM, flows & HAR 1.2",
    command: "vibecode-anything ingest --domain web --source http://localhost:3000 --crawl-depth 2 --holdout-route /admin",
    detail: "Crawls routes, replays --from-har traces, extracts DOM landmarks, and enforces console/pageerror guards.",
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
    id: "ing-asyncapi",
    label: "AsyncAPI / Proto",
    group: "ingestor",
    subtitle: "AsyncAPI, Protobuf & OpenRPC",
    command: "vibecode-anything ingest --domain proto --source ./orders.proto",
    detail: "Ingests AsyncAPI 2.x/3.0 webhooks, Protobuf .proto (google.api.http + ConnectRPC), and OpenRPC 1.x JSON-RPC 2.0 specs into deterministic schema invariants with secret scrubbing.",
    fallbackNote: "Built-in zero-dep AsyncAPI, Protobuf .proto & OpenRPC parsers",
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
    id: "ing-bruno",
    label: "Bruno",
    group: "ingestor",
    subtitle: "Bruno .bru & bruno.json suites",
    command: "vibecode-anything ingest --source ./bruno-collection --base-url http://127.0.0.1:3000",
    detail: "Parses native Bruno .bru request directories and environments, scrubbing secrets before compiling contract slices.",
    fallbackNote: "Pure-Node .bru parser built directly into vibecode-anything",
  },
  {
    id: "ing-insomnia",
    label: "Insomnia",
    group: "ingestor",
    subtitle: "Insomnia v4 JSON & YAML exports",
    command: "vibecode-anything ingest --source ./insomnia-v4.yaml --base-url http://127.0.0.1:3000",
    detail: "Imports Insomnia v4 workspaces, request groups, headers, and mergeable API contracts with zero external dependencies.",
    fallbackNote: "Supports both Insomnia JSON and YAML export formats",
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
    fallbackNote: "Pure Node.js static surface analyzer + discover/lock support",
  },

  // 7 Reporters, Bridges & Exporters
  {
    id: "rep-diagnose",
    label: "Diagnose & Flake",
    group: "reporter",
    subtitle: "Root-cause triage & multi-pass flake",
    command: "vibecode-anything diagnose --brief && vibecode-anything flake --target \"node ./app.js\" --runs 3",
    detail: "Computes 3x3 spatial pixel-diff heatmaps, bounding-box shift vectors, compact repair briefs, and multi-pass nondeterminism normalize hints.",
    fallbackNote: "Also available over MCP as vibecode_diagnose & vibecode_flake",
  },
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
    label: "HTML Proof",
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
    detail: "Exposes 10 tools, 4 live resources, and 2 prompts to Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, and Cline.",
    fallbackNote: "Zero stdout noise; vault holdouts hidden from MCP reads",
  },
  {
    id: "rep-gha",
    label: "GitHub Action",
    group: "reporter",
    subtitle: "PR summary, badge & baseline gate",
    command: "uses: nguyenthanhthe/vibecode-anything@v0.4.0",
    detail: "Blocks regressions against baseline-report.json, renders flat-square parity SVG badges, and posts PR summaries.",
    fallbackNote: "Drop-in action.yml with caching & --strict support",
  },
  {
    id: "rep-exporters",
    label: "Exporters & Mock",
    group: "reporter",
    subtitle: "Codegen, OpenAPI, HAR, Load, CI & Mock",
    command: "vibecode-anything export-ci --format github-actions && vibecode-anything mock --port 0 --dry-run",
    detail: "Compiles contracts into export-tests, export-openapi, export-http, export-client, export-har, export-graphql, export-mcp, export-schema, export-load, export-docs, export-ci, export-server, merge, lint, and deterministic mock servers.",
    fallbackNote: "All secrets & holdouts stripped automatically on every export",
  },
];
