export type MultiDomainMatrixId =
  | "target-map-vars"
  | "streams-ws"
  | "perf-trends"
  | "reskin-wcag"
  | "impact-plugins";

export interface MultiDomainCheckItem {
  step: number; // 1-based index (idx + 1), matching data-testid="multidomain-check-<step>"
  label: string;
  domainOrOracle: string;
  status: "pass" | "fail" | "skipped";
  summary: string;
  output: string;
}

export interface MultiDomainMatrixScenario {
  id: MultiDomainMatrixId;
  tabLabel: string;
  title: string;
  subtitle: string;
  exampleRef: string;
  command: string;
  secondaryCommand?: string;
  remediationCommand?: string;
  verdictBadge: string;
  checks: readonly MultiDomainCheckItem[];
}

export const MULTIDOMAIN_MATRIX_SCENARIOS: MultiDomainMatrixScenario[] = [
  {
    id: "target-map-vars",
    tabLabel: "--target-map & --var",
    title: "Single-Contract Multi-Domain Routing & Secret Redaction",
    subtitle:
      "Route cli, api, web, and repo invariants inside one .vibecode/contract.json via repeatable --target-map <domain=target>, inject {{vars.NAME}} with --var (never persisted, bypasses --cache), and scrub raw, URL-encoded, form-encoded (+), and JSON-escaped (\\) secret variants.",
    exampleRef: "examples/multidomain-vars-uistates/run.ts",
    command:
      'vibecode-anything verify --target-map cli="node cli.mjs" --target-map api="http://127.0.0.1:4001" --target-map web="http://127.0.0.1:4002" --var ADMIN_PASS=demo-secret --concurrency 4 --strict',
    remediationCommand: "node examples/multidomain-vars-uistates/run.ts",
    verdictBadge: "4/4 pass · 0 secret leaks",
    checks: [
      {
        step: 1,
        label: "CLI Target Route (cli -> node cli.mjs)",
        domainOrOracle: "cli · command",
        status: "pass",
        summary: "resolveTargetForInvariant() routes domain=cli to node cli.mjs",
        output: `{
  "invariantId": "inv-cli-status",
  "domain": "cli",
  "resolvedTarget": "node cli.mjs",
  "status": "pass",
  "stdout": { "tool": "notes-cli", "version": "1.2.0", "ok": true }
}`,
      },
      {
        step: 2,
        label: "API Auth Workflow + finallySteps Logout",
        domainOrOracle: "api · http_workflow",
        status: "pass",
        summary: "Injects {{vars.ADMIN_PASS}} via --var; finallySteps runs logout even on failure",
        output: `{
  "invariantId": "inv-api-admin-flow",
  "domain": "api",
  "varsBounds": { "maxRuntimeVars": 64, "maxValueChars": 16384 },
  "trace": { "logins": 1, "authedActions": 1, "logouts": 1 },
  "redactionVariants": ["raw", "urlEncoded", "formPlus", "jsonEscaped"],
  "status": "pass"
}`,
      },
      {
        step: 3,
        label: "Static Web UI States (0-Playwright) & Focus Trap Catch",
        domainOrOracle: "web · web_ui_states",
        status: "fail",
        summary: "uiChecks=4/4 backend=static passes clean; tabindex=\"-1\" + missing role=\"alert\" fails",
        output: `{
  "cleanRun": { "uiChecks": "4/4", "backend": "static", "states": ["disabled", "empty_state", "error_state", "keyboard_tab"] },
  "mutatedHtmlRun": {
    "exitCode": 1,
    "diagnoseCategory": "STATE_ORDER_BROKEN",
    "reason": "tabindex=-1 focus trap and missing role=alert error_state",
    "repro": "--var ADMIN_PASS=<REDACTED>",
    "stdoutTokens": "[REDACTED_VAR]",
    "secretLeaks": 0
  }
}`,
      },
      {
        step: 4,
        label: "Built-In SVG Security & A11y Plugin",
        domainOrOracle: "repo · plugin_svg_a11y",
        status: "pass",
        summary: "Built-in plugin builtin-svg-a11y verifies workspace SVG asset with zero deps",
        output: `{
  "invariantId": "inv-repo-logo-a11y",
  "plugin": "builtin-svg-a11y",
  "invariantType": "plugin_svg_a11y",
  "checks": ["titlePresent", "safeViewBox", "noScriptOrEventHandler", "noExternalHref"],
  "status": "pass"
}`,
      },
    ],
  },
  {
    id: "streams-ws",
    tabLabel: "SSE / NDJSON & WS",
    title: "Stateful Workflows, Streaming Responses & RFC 6455 WebSocket",
    subtitle:
      "Verify ordered SSE/NDJSON event streams (http_stream), pure-Node RFC 6455 WebSocket frames with automatic PING/PONG and close-code assertions (ws_protocol), and guaranteed http_workflow finallySteps cleanup.",
    exampleRef: "examples/stateful-stream-ws/run.ts",
    command: "vibecode-anything verify --target http://127.0.0.1:4010 --strict --pretty",
    secondaryCommand: "vibecode-anything diagnose --brief --pretty",
    remediationCommand: "node examples/stateful-stream-ws/run.ts",
    verdictBadge: "4/4 parity=100.0% · wsClose=1000",
    checks: [
      {
        step: 1,
        label: "http_workflow + finallySteps Cleanup",
        domainOrOracle: "api · http_workflow",
        status: "pass",
        summary: "Cleanup steps execute deterministically whether intermediate assertions pass or fail",
        output: `{
  "oracle": "http_workflow",
  "brokenRun": { "hard": "1/4", "exitCode": 1, "finallyCleanup": "1/1", "serverItemsLeft": 0 },
  "goodRun": { "hard": "4/4", "exitCode": 0, "parity": "100.0%", "serverItemsLeft": 0 }
}`,
      },
      {
        step: 2,
        label: "http_stream (SSE & NDJSON Ordered Events)",
        domainOrOracle: "api · http_stream",
        status: "pass",
        summary: "Validates format sse|ndjson|auto, orderedEvents, terminalEvent, and forbidMalformedEvents",
        output: `{
  "oracle": "http_stream",
  "limits": { "DEFAULT_TIMEOUT_MS": 10000, "DEFAULT_MAX_BYTES": 4194304, "DEFAULT_MAX_EVENTS": 1000 },
  "brokenDiagnose": ["SCHEMA_DRIFT", "STATE_ORDER_BROKEN", "STREAM_TRUNCATED"],
  "sampleObservation": "Sample-run observation: brief=1520 chars, secretLeaks=0"
}`,
      },
      {
        step: 3,
        label: "Pure-Node RFC 6455 WebSocket (ws_protocol)",
        domainOrOracle: "api · ws_protocol",
        status: "pass",
        summary: "Handles send/expect/close steps, automatic PING/PONG replies, and closeCode=1000",
        output: `{
  "oracle": "ws_protocol",
  "limits": { "DEFAULT_WS_MAX_BYTES": 2097152, "MAX_HANDSHAKE_BYTES": 65536, "MAX_WS_FRAGMENTS": 4096 },
  "goodRun": { "wsPongs": 1, "wsClose": 1000, "status": "pass" }
}`,
      },
    ],
  },
  {
    id: "perf-trends",
    tabLabel: "Perf Budgets & Trends",
    title: "Uncached perf_budget Gates & .vibecode/trends.ndjson Sparklines",
    subtitle:
      "Declare type: perf_budget invariants inside .vibecode/contract.json (maxP95Ms, maxBytes, maxErrorRate). perf_budget always bypasses --cache while other invariants stay cached, and status --trends reads .vibecode/trends.ndjson.",
    exampleRef: "examples/perf-budget-and-trends/run.ts",
    command: "vibecode-anything status --trends --pretty",
    secondaryCommand:
      'vibecode-anything verify --target-map api="http://127.0.0.1:4020" --target-map cli="node cli.mjs" --cache --strict',
    remediationCommand: "vibecode-anything lint --strength --strict",
    verdictBadge: "perfBudgetCached=false · grade=A",
    checks: [
      {
        step: 1,
        label: "Strength Audit Before Perf Gate (lint --strength)",
        domainOrOracle: "contract · mutation-audit",
        status: "pass",
        summary: "Confirms contract resists weak stubs before measuring latency and payload size",
        output: `{
  "command": "vibecode-anything lint --strength --strict",
  "exitCode": 0,
  "grade": "A",
  "score": 100,
  "invariants": 4,
  "holdouts": 1
}`,
      },
      {
        step: 2,
        label: "N+1 Latency & Payload Bloat Catch (perf_budget)",
        domainOrOracle: "api · perf_budget",
        status: "fail",
        summary: "Detects 160ms N+1 delay and 20076B > 4096B payload with perfBudgetCached=false",
        output: `{
  "invariantId": "inv-api-orders-perf",
  "type": "perf_budget",
  "limits": { "DEFAULT_PERF_RUNS": 5, "MAX_PERF_RUNS": 30, "DEFAULT_PERF_WARMUP": 1, "MAX_PERF_BODY_BYTES": 10485760 },
  "perfBudgetCached": false,
  "sampleObservation": "Sample-run observation: injected 160ms delay yielded p95Ms=179.4; payload=20076B > maxBytes=4096",
  "diagnoseCategory": "PERFORMANCE_REGRESSION"
}`,
      },
      {
        step: 3,
        label: "Trend Sparkline & Hotspot Triage (status --trends)",
        domainOrOracle: "diagnostics · trends",
        status: "pass",
        summary: "Queries .vibecode/trends.ndjson without leaking holdouts or ANSI escapes when piped",
        output: `{
  "command": "vibecode-anything status --trends --pretty",
  "runs": 6,
  "sparkline": "██▇▇██",
  "topHotspot": "inv-api-orders-perf(failures=2, flips=2)",
  "holdoutCount": 1,
  "leaks": 0,
  "pipedAnsiEscapes": 0
}`,
      },
    ],
  },
  {
    id: "reskin-wcag",
    tabLabel: "Reskin & WCAG 2.1",
    title: "Semantic Verify Modes (--mode reskin / functional / structural) & Responsive Audit",
    subtitle:
      "Switch from pixel-exact diffing to --mode reskin to skip palette color locks and enforce pure-Node WCAG 2.1 contrast (4.5:1 AA / 7.0:1 AAA), audit mobile/tablet/desktop viewports, or run --mode functional to isolate behavioral parity.",
    exampleRef: "examples/reskin-wcag-responsive/run.ts",
    command: "vibecode-anything verify --target ./cand-dark.png --mode reskin --strict",
    secondaryCommand:
      "vibecode-anything verify --target http://127.0.0.1:4040 --mode functional --strict",
    remediationCommand: "node examples/reskin-wcag-responsive/run.ts",
    verdictBadge: "wcagAA=7.83:1 · 3/3 viewports",
    checks: [
      {
        step: 1,
        label: "--mode exact vs --mode reskin (Accessible Dark Theme)",
        domainOrOracle: "image · visual-semantic",
        status: "pass",
        summary: "exact fails dark reskin (ssim=0.225); reskin skips palette lock and passes wcagAA=7.83:1",
        output: `{
  "exactMode": { "exitCode": 1, "ssim": 0.225, "diffRatio": 1.0 },
  "reskinMode": { "exitCode": 0, "theme": "dark", "skipPalette": true, "regionIoU": 1.0, "wcagAA": "7.83:1" }
}`,
      },
      {
        step: 2,
        label: "Low-Contrast Reskin Rejection (COLOR_CONTRAST_FAIL)",
        domainOrOracle: "image · wcag-audit",
        status: "fail",
        summary: "Pure-Node WCAG 2.1 audit catches 1.41:1 text contrast against 4.5:1 AA / 3.0:1 large floor",
        output: `{
  "mode": "reskin",
  "exitCode": 1,
  "contrastRatio": "1.41:1",
  "thresholds": { "AA_normal": "4.5:1", "AA_large": "3.0:1", "AAA_normal": "7.0:1", "AAA_large": "4.5:1" },
  "violations": 2,
  "diagnoseCategory": "COLOR_CONTRAST_FAIL"
}`,
      },
      {
        step: 3,
        label: "DEFAULT_RESPONSIVE_VIEWPORTS (390x844 · 768x1024 · 1440x900)",
        domainOrOracle: "web · responsive",
        status: "pass",
        summary: "Flags HORIZONTAL_OVERFLOW / INTERACTIVE_TARGET_TOO_SMALL on /broken-mobile; passes /responsive (3/3)",
        output: `{
  "viewports": { "mobile": "390x844", "tablet": "768x1024", "desktop": "1440x900" },
  "brokenMobile": { "failedViewports": ["mobile", "tablet"], "checks": ["HORIZONTAL_OVERFLOW", "ELEMENT_OVERFLOW", "INTERACTIVE_TARGET_TOO_SMALL (<24px)", "MISSING_VIEWPORT_META"] },
  "responsivePage": { "passed": "3/3" }
}`,
      },
      {
        step: 4,
        label: "--mode functional (Behavioral-Only Isolation)",
        domainOrOracle: "multi · functional",
        status: "skipped",
        summary: "Skips 3 visual invariants cleanly while verifying 2/2 behavioral invariants",
        output: `{
  "mode": "functional",
  "visualInvariantsSkipped": 3,
  "behavioralPassed": "2/2",
  "exitCode": 0
}`,
      },
    ],
  },
  {
    id: "impact-plugins",
    tabLabel: "Impact, Watch & Plugins",
    title: "Transitive --affected, watch --smart, Bounded Parallelism & Plugins",
    subtitle:
      "Cut verification scope by 66.7% via reverse-import --affected (failing closed on global_config), track newlyFixed/newlyBroken via watch --smart, and scale bounded --concurrency 1..8 alongside CLI-only --plugin extensions.",
    exampleRef: "examples/impact-smart-watch-strength/run.ts + examples/plugins-parallel-gauntlet/run.ts",
    command:
      'vibecode-anything verify --affected --target-map api="http://127.0.0.1:4030" --target-map cli="node cli.mjs"',
    secondaryCommand:
      'vibecode-anything verify --target "node cli.mjs" --concurrency 4 --plugin plugins/custom-header-check.mjs --strict',
    remediationCommand:
      'vibecode-anything watch --target "node cli.mjs" --watch-path src --debounce 300 --smart',
    verdictBadge: "66.7% reduction · 7/7 deterministic",
    checks: [
      {
        step: 1,
        label: "Transitive Reverse-Import Selection (--affected)",
        domainOrOracle: "core · impact",
        status: "pass",
        summary: "Selects 1/3 invariants (66.7% reduction), skips docsOnly=true, fails closed on global_config",
        output: `{
  "maxImpactGraphFiles": 1500,
  "moduleChange": { "selected": "1/3", "reductionPct": 66.7 },
  "docsOnlyChange": { "docsOnly": true, "selected": 0 },
  "configChange": { "fallbackToFull": true, "reason": "global_config" }
}`,
      },
      {
        step: 2,
        label: "watch --smart Transitions & lint --strength",
        domainOrOracle: "core · watch + lint",
        status: "pass",
        summary: "watch --smart emits newlyFixed / newlyBroken transitions; lint --strength catches grade=D stubs",
        output: `{
  "watchSmart": { "flags": ["--watch-path", "--debounce", "--smart"], "newlyFixed": ["inv-users"], "newlyBroken": [] },
  "strengthAudit": { "weakContract": "grade=D, score=45", "hardenedContract": "grade=A, score=100" }
}`,
      },
      {
        step: 3,
        label: "Bounded Parallelism (--concurrency 1..8) & Cache Replay",
        domainOrOracle: "core · scheduler",
        status: "pass",
        summary: "7/7 pass with identicalOrder=true between --concurrency 1 and 4; warm replay 7/7 cachedHits",
        output: `{
  "concurrencyBounds": "1..8 (default 1)",
  "passed": "7/7",
  "identicalOrder": true,
  "warmReplayCachedHits": "7/7"
}`,
      },
      {
        step: 4,
        label: "CLI-Only --plugin & Built-In Zero-Dep Plugins",
        domainOrOracle: "plugins · builtins",
        status: "pass",
        summary: "Built-in plugins: builtin-svg-a11y, builtin-state-file, builtin-ndjson-summary; traversal exits 2",
        output: `{
  "builtins": [
    { "plugin": "builtin-svg-a11y", "invariantType": "plugin_svg_a11y" },
    { "plugin": "builtin-state-file", "invariantType": "plugin_state_file" },
    { "plugin": "builtin-ndjson-summary", "reporterFormat": "ndjson-summary" }
  ],
  "mcpPolicy": "CLI-only (--plugin blocked over MCP)",
  "pathTraversal": { "command": "--plugin ../../evil.mjs", "exitCode": 2, "code": "CONFIG_INVALID" }
}`,
      },
    ],
  },
];
