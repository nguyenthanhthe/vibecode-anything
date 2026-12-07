export type ComparisonId =
  | "self-tests"
  | "llm-judge"
  | "e2e-snapshot"
  | "api-mocks"
  | "codegen"
  | "scripts-fuzz";

export interface ComparisonAxisRow {
  axis: string;
  baseline: string;
  vibecode: string;
}

export interface ComparisonItem {
  id: ComparisonId;
  tabLabel: string;
  competitorLabel: string;
  title: string;
  subtitle: string;
  verdictBadge: string;
  docPath: string;
  relatedDocs?: readonly string[];
  command: string;
  reproCommand: string;
  axes: readonly ComparisonAxisRow[];
  missedBugs: readonly string[];
  honestCaveats: readonly string[];
}

export const COMPARISON_ITEMS: readonly ComparisonItem[] = [
  {
    id: "self-tests",
    tabLabel: "vs. Self-Tests",
    competitorLabel: "Agent-Written Workspace Tests",
    title: "Out-of-Repo Holdout Vault vs. Agent-Written Workspace Tests",
    subtitle:
      "Tests authored inside the repository share the coding agent's write boundary. Separating visible contract invariants from ~/.vibecode-vault/ holdouts and hashing protected files stops constant-output stubs, visible overfitting, and assertion weakening.",
    verdictBadge: "19/19 vs 4/4 false green · 128/128 caught",
    docPath: "marketing/comparisons/vs-self-written-tests.md",
    command: 'vibecode-anything verify --target "node ./dist/cli.js" --strict --pretty',
    reproCommand: "node examples/14-caught-ai-cheating/run.ts --pretty",
    axes: [
      {
        axis: "Write boundary",
        baseline: "Tests and candidate code live in the same editable repo tree",
        vibecode:
          "Holdouts isolate outside the repo in ~/.vibecode-vault/<sha256-16>/holdouts.json ([REDACTED_VAULT_PATH])",
      },
      {
        axis: "Constant-output stub detection",
        baseline: "Exit-0 JSON smoke checks pass when one fixed response matches",
        vibecode:
          "STUB_CONSTANT_OUTPUT flags identical stdout across distinct command probes",
      },
      {
        axis: "Visible-case memorization",
        baseline: "Agents can hardcode lookup branches for every visible test input",
        vibecode:
          "HOLDOUT_OVERFIT_SUSPECTED triggers on 100% visible pass + 0% vault holdout pass",
      },
      {
        axis: "Assertion & contract integrity",
        baseline: "Agents can edit or skip local test assertions during a failing loop",
        vibecode:
          "SHA-256 lock across contract.json, SPEC.md, and holdouts halts with CONTRACT_TAMPERED",
      },
      {
        axis: "Brownfield adoption path",
        baseline: "Manual rewrite required to migrate existing Jest/Vitest/Pytest checks",
        vibecode:
          "ingest --from-tests imports existing suites statically; --domain test wraps human tests",
      },
    ],
    missedBugs: [
      "cheat-stub.ts returns one fixed JSON payload with exit 0 across every flag and passes 4/4 workspace smoke checks while failing STUB_CONSTANT_OUTPUT (0/19).",
      "cheat-overfit.ts memorizes all 11 visible contract probes yet skips malformed stdin and unknown flags, passing 11/11 visible checks while failing 0/8 vault holdouts.",
      "tamper-agent.mjs lowers thresholds.hardBehavioralParity inside .vibecode/contract.json during run, triggering an immediate SHA-256 CONTRACT_TAMPERED halt.",
    ],
    honestCaveats: [
      "Pure internal data structures and algorithms without an external binary, API spec, or trace belong in human-authored vitest, jest, pytest, or node --test suites.",
      "The holdout vault relies on a local OS-UID trust boundary; if an untrusted agent process runs with raw read access to $HOME, isolate execution under separate OS/CI users.",
      "Requires Node.js >= 20 (0 runtime dependencies); optional adapters apply only to rendered web, video, or Android ADB surfaces.",
    ],
  },
  {
    id: "llm-judge",
    tabLabel: "vs. LLM-as-Judge",
    competitorLabel: "LLM-as-Judge & AI Eval Harnesses",
    title: "Deterministic Differential Oracle vs. Stochastic LLM-as-Judge",
    subtitle:
      "Probabilistic rubric graders vary across checkpoints and token budgets while missing silent exit-0 arithmetic drops and HTTP 200 filter leaks. Differential contracts verify exact payloads and perceptual bounds with zero LLM calls during verify.",
    verdictBadge: "$0 / 0 LLM calls in verify · 128/128 vs 0/128",
    docPath: "marketing/comparisons/vs-llm-as-judge.md",
    relatedDocs: ["marketing/comparisons/vs-ai-eval-harnesses.md"],
    command: "vibecode-anything lint --strength --strict --pretty",
    reproCommand: "node benchmarks/run.ts",
    axes: [
      {
        axis: "Verification signal",
        baseline: "Probabilistic rubric score from a language model judge",
        vibecode:
          "Deterministic exit codes, JSON subsets/schemas, HTTP workflows, DOM/UI-XML, SSIM, and XY-Cut IoU",
      },
      {
        axis: "Per-run cost & latency",
        baseline: "Paid inference tokens and multi-second API roundtrips per eval",
        vibecode:
          "$0 and 0 LLM calls during verify; --cache replays passing visible invariants 2.20x CI / 2.66x local",
      },
      {
        axis: "Subtle regression recall",
        baseline: "Plausible exit-0 JSON or HTTP 200 wrappers often pass LLM rubrics",
        vibecode:
          "128 / 128 (100.0%) subtle mutants caught across 18 tasks / 80 invariants vs 0 / 128 naive",
      },
      {
        axis: "Static audit & triage",
        baseline: "Prompt templates rarely score assertion strength or isolate flake",
        vibecode:
          "lint --strength audits weak probes; diagnose --brief (<= 2400 chars) & flake --runs 2..10",
      },
      {
        axis: "Brownfield test ingestion",
        baseline: "Separate YAML/Python eval harnesses unconnected to repo unit tests",
        vibecode:
          "Static --from-tests imports node-test, jest, vitest, supertest, and pytest with 0 code exec",
      },
    ],
    missedBugs: [
      "Silent exit-0 math drop in invoice-cli: valid JSON keys (subtotal, tax, total) pass rubric inspection while dropping the qty multiplier.",
      "HTTP 200 query-filter leak in OpenAPI/GraphQL rebuilds: ?status=available returns sold items or GraphQL returns HTTP 200 with a non-empty errors array.",
      "Layout collapse inside valid 360x240 image dimensions: pure-Node SSIM + XY-Cut IoU detects shifted headers and dropped cards that prose summaries miss.",
    ],
    honestCaveats: [
      "Editorial prose clarity, tone grading, RAG faithfulness, and ambiguous text classification belong in Promptfoo, DeepEval, Ragas, or an LLM-as-judge rubric.",
      "Unformed greenfield product spikes without a reference binary, spec, or stable output contract should use exploratory prototyping before locking invariants.",
      "Requires Node.js >= 20 (0 runtime dependencies) and a deterministic baseline or tolerance bound.",
    ],
  },
  {
    id: "e2e-snapshot",
    tabLabel: "vs. E2E & Visual",
    competitorLabel: "Snapshots, Playwright & Chromatic/axe",
    title: "Layout IoU + WCAG Audit vs. Golden Snapshots & Pixel Locks",
    subtitle:
      "In-repo .snap files are easy to rubber-stamp with --update, and raw pixel locks break whenever teams migrate dark/light themes. --mode reskin verifies structural regionIoU alongside pure-Node WCAG 2.1 contrast and responsive viewports.",
    verdictBadge: "--mode reskin regionIoU=1.00 · WCAG 7.83:1",
    docPath: "marketing/comparisons/vs-snapshot-and-e2e.md",
    relatedDocs: ["marketing/comparisons/vs-visual-regression-and-a11y.md"],
    command: "vibecode-anything verify --target http://127.0.0.1:4173 --mode reskin --strict --pretty",
    reproCommand: "node examples/reskin-wcag-responsive/run.ts",
    axes: [
      {
        axis: "Theme reskin tolerance",
        baseline: "Pixel diffs fail on palette swaps; .snap --update overwrites regressions",
        vibecode:
          "--mode reskin keeps regionIoU >= 0.75 across dark/light swaps (ssim=0.225 -> regionIoU=1.00)",
      },
      {
        axis: "Contrast verification",
        baseline: "Pixel snapshots ignore unreadable foreground/background pairs",
        vibecode:
          "Pure-Node WCAG 2.1 AA/AAA audit catches 1.41:1 COLOR_CONTRAST_FAIL vs 7.83:1 pass",
      },
      {
        axis: "Responsive & spatial triage",
        baseline: "Single desktop screenshot hides mobile overflow and pinpoints nothing",
        vibecode:
          "Verifies 390x844, 768x1024, and 1440x900 viewports + 3x3 spatial heatmap in diagnose --brief",
      },
      {
        axis: "Snapshot tamper protection",
        baseline: "Agents run --update or relax selectors inside workspace test files",
        vibecode:
          "SHA-256 lock --check and ~/.vibecode-vault/ holdouts block silent baseline weakening",
      },
      {
        axis: "Zero-dep fallback mode",
        baseline: "Requires full browser runtime even for static HTML/PNG checks",
        vibecode:
          "Pure-Node fetch + PNG SSIM/XY-Cut codec run with 0 dependencies; Chromium/Playwright optional",
      },
    ],
    missedBugs: [
      "Dark-theme migration regression where ssim=0.225 triggers false failure under pixel mode, while --mode reskin catches real layout collapse (regionIoU < 0.75) and passes valid reskins (regionIoU=1.00).",
      "Low-contrast slate/slate button text (1.41:1 ratio) that passes DOM presence checks is caught deterministically as COLOR_CONTRAST_FAIL.",
      "Missing <nav>, <table>, or mobile breakpoint overlap at 390x844 while desktop 1440x900 returns HTTP 200.",
    ],
    honestCaveats: [
      "Not a full ARIA role, landmark, or screen-reader DOM rule engine like axe-core; pair vibecode-anything with axe-core for exhaustive semantic DOM linting.",
      "Chromatic and Percy remain better suited for cloud Storybook multi-browser visual review queues across Safari/Firefox/Chrome teams.",
      "Live URL screenshot capture and full viewport rendering require an optional Chromium/Playwright binary (ffmpeg for video, sharp for non-PNG, adb for Android).",
    ],
  },
  {
    id: "api-mocks",
    tabLabel: "vs. API & Mocks",
    competitorLabel: "Postman, Pact, WireMock & Prism",
    title: "Multi-Format Contract Mock & Stream Oracle vs. API Silos",
    subtitle:
      "Schema proxies and static collections check request shapes in isolation while leaking holdout paths or ignoring SSE/WebSocket state and latency budgets. One contract routes across domains with --target-map and strips vault holdouts automatically.",
    verdictBadge: "11 API formats · 0 vault leaks · WS + SSE",
    docPath: "marketing/comparisons/vs-postman-pact-and-openapi.md",
    relatedDocs: ["marketing/comparisons/vs-wiremock-and-prism.md"],
    command: "vibecode-anything mock --port 0 --dry-run --pretty",
    reproCommand: "node examples/12-mock-server-http-export/run.ts",
    axes: [
      {
        axis: "Ingested spec & trace formats",
        baseline: "Siloed per tool (Postman JSON, Pact DSL, or OpenAPI only)",
        vibecode:
          "11 formats: OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Postman, Insomnia, Bruno, cURL, .http, HAR 1.2",
      },
      {
        axis: "Holdout-safe mock server",
        baseline: "Mock servers expose every route in the spec/collection file",
        vibecode:
          "mock strips ~/.vibecode-vault/ holdouts (excludedHoldoutCount) and binds safely to 127.0.0.1",
      },
      {
        axis: "Cross-domain routing & secrets",
        baseline: "HTTP-only runner; tokens often persist in environment JSON",
        vibecode:
          "--target-map routes cli/api/web/repo in one contract; --var injects secrets with 4-variant scrubbing",
      },
      {
        axis: "Streaming & WebSocket FSM",
        baseline: "Limited to single HTTP request/response JSON validation",
        vibecode:
          "http_stream (SSE/NDJSON orderedEvents) + pure-Node RFC 6455 ws_protocol (PING/PONG, closeCode)",
      },
      {
        axis: "Uncached performance budgets",
        baseline: "No built-in p95 latency or payload byte gate tied to contract",
        vibecode:
          "perf_budget (maxP95Ms, maxBytes) always bypasses --cache and feeds status --trends",
      },
    ],
    missedBugs: [
      "HTTP 200 status with missing query filter enforcement (?status=available returning sold items) or 200 instead of 404 on unknown IDs.",
      "SSE/NDJSON stream truncation or out-of-order events and WebSocket unexpected close codes caught by http_stream and ws_protocol.",
      "N+1 latency spike (179.4ms p95) and 20,076B payload bloat exceeding 4,096B maxBytes caught uncached by perf_budget even under --cache.",
    ],
    honestCaveats: [
      "Asynchronous governance across 20+ independent microservice teams via a central Pact Broker matrix (can-i-deploy) is better served by Pact.",
      "Stateful chaos fault-injection proxies (WireMock) or GUI desktop request scratchpads (Postman/Mockoon) remain better tools for those workflows.",
      "Requires Node.js >= 20 (0 runtime dependencies) and reachable local or staging --target / --target-map endpoints.",
    ],
  },
  {
    id: "codegen",
    tabLabel: "vs. Codegen",
    competitorLabel: "OpenAPI Generator, Orval & Quicktype",
    title: "Multi-Spec Holdout-Stripped Exporters vs. Single-Spec Codegen",
    subtitle:
      "Traditional generators require a JVM or heavy AST packages, only read OpenAPI or JSON blobs, and emit raw code without a differential verification gate. vibecode-anything unifies 11 formats into 12 zero-dependency, holdout-stripped exporters paired with verify --strict.",
    verdictBadge: "0 JVM · 12 stripped exporters · __proto__ safe",
    docPath: "marketing/comparisons/vs-openapi-generator-and-codegen.md",
    command: "vibecode-anything export-client --format ts-fetch --pretty",
    reproCommand: "node examples/16-schema-load-export/run.ts",
    axes: [
      {
        axis: "Runtime footprint",
        baseline: "JVM / Java 11+ JAR (OpenAPI Generator) or npm AST trees (Orval)",
        vibecode:
          "0 runtime dependencies on Node.js >= 20 across all 12 zero-dep exporters",
      },
      {
        axis: "Unified input specs",
        baseline: "OpenAPI only (OpenAPI Generator/Orval) or JSON samples (Quicktype)",
        vibecode:
          "Merges OpenAPI + AsyncAPI + .proto + GraphQL + CLI + --from-tests into one contract",
      },
      {
        axis: "Security & holdout stripping",
        baseline: "Emits all spec examples verbatim, including auth tokens and fixtures",
        vibecode:
          "All 12 exporters strip ~/.vibecode-vault/ holdouts and scrub credentials; export-schema --strict rejects own __proto__",
      },
      {
        axis: "Stack breadth beyond clients",
        baseline: "Focuses on client SDKs, query hooks, or static structs only",
        vibecode:
          "Emits export-client, export-schema, export-server, export-mcp, export-load, export-docs (llms-txt), and export-ci",
      },
      {
        axis: "Paired behavioral gate",
        baseline: "Code generation finishes with no behavioral drift oracle",
        vibecode:
          "Pairs generated clients, load tests (node-bench 20/20 vs 8/8 fail), and servers with verify --strict",
      },
    ],
    missedBugs: [
      "Prototype pollution / extra-key acceptance in loose JSON validators caught by export-schema --strict (is<Name>() rejecting own __proto__).",
      "Server contract drift missed by static typegen caught at runtime by export-load --format node-bench (20/20 pass vs 8/8 fail on drifted server).",
      "XSS script injection or external CDN dependencies inside generated docs caught by zero-CDN HTML escaping in export-docs --strict.",
    ],
    honestCaveats: [
      "export-client targets ts-fetch, python, and go, and export-server targets node-http, express-ts, and python-http; use OpenAPI Generator for 40+ exotic languages (Rust, Kotlin, Swift, C#, Java).",
      "Use Orval when you specifically want framework-coupled TanStack Query, SWR, or Axios React hooks.",
      "Use Quicktype for one-off JSON-payload-to-struct generation when no differential contract or test suite is needed.",
    ],
  },
  {
    id: "scripts-fuzz",
    tabLabel: "vs. Scripts & Fuzz",
    competitorLabel: "Hand-Rolled Scripts & PBT / Fuzzers",
    title: "SHA-256 Lock, Impact Closure & Plugins vs. Ad-Hoc Scripts",
    subtitle:
      "Hand-rolled bash curl scripts and in-repo PBT/fuzz files lack tamper detection, reverse-import impact scoping, and cross-domain parity. discover + lock --strict + verify --affected enforce deterministic gates with confined --plugin checks.",
    verdictBadge: "lock --check · --affected 66.7% skip · 1..8 workers",
    docPath: "marketing/comparisons/vs-handrolled-rewrite-scripts.md",
    relatedDocs: ["marketing/comparisons/vs-property-based-and-fuzzing.md"],
    command: "vibecode-anything lock --check --pretty",
    reproCommand: "node examples/10-discover-refactor-lock/run.ts",
    axes: [
      {
        axis: "Baseline capture & lock",
        baseline: "Manual curl loops and unhashed fixtures committed next to code",
        vibecode:
          "discover + lock --strict seals .vibecode/lock.json SHA-256 and ~/.vibecode-vault/ holdouts",
      },
      {
        axis: "Selective impact verification",
        baseline: "All-or-nothing shell runs or error-prone manual test filters",
        vibecode:
          "verify --affected --target-map runs fail-closed transitive reverse-import closure (66.7% skip on isolated edits)",
      },
      {
        axis: "Extensible custom checks",
        baseline: "Unbounded background & shell jobs with arbitrary filesystem access",
        vibecode:
          "Confined --plugin <file.mjs> (path escape blocked, 10s timeout) + --concurrency 1..8 deterministic order",
      },
      {
        axis: "Contract composition & diffs",
        baseline: "Separate scripts per surface with ad-hoc stdout parsing",
        vibecode:
          "merge --with --dry-run composes contracts across 8 domains; diff pinpoints exact invariant drift",
      },
      {
        axis: "Subtle mutant recall",
        baseline: "Status-code smoke scripts score 0 / 128 on subtle behavioral bugs",
        vibecode:
          "128 / 128 (100.0%) caught across 9 categories + lint --strength mutation audit",
      },
    ],
    missedBugs: [
      "Silent contract weakening during legacy refactors caught immediately by lock --check (exit 1 [TAMPERED] vs exit 0 on clean source edits).",
      "Plugin path traversal (../../evil.mjs -> exit 2 CONFIG_INVALID) and nondeterministic parallel ordering blocked by loadLocalPlugins.",
      "Unrelated module edits triggering full-suite CI bottlenecks solved safely with fail-closed --affected closure (runs 1/3 invariants when only one module changes, falls back to all on unknown files).",
    ],
    honestCaveats: [
      "Greenfield algebraic invariants (e.g., decode(encode(x)) === x) belong in property-based testing libraries like fast-check or Hypothesis.",
      "High-throughput memory-safety and parser crash hunting in C/Rust/Go binaries belongs in AFL++, libFuzzer, or cargo-fuzz.",
      "You can protect existing unit or PBT suites from agent tampering by wrapping them under lock --domain test --no-default-probes (Node.js >= 20 required).",
    ],
  },
];
