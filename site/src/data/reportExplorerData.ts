export type WizardDomainId =
  | "cli"
  | "api"
  | "web"
  | "test"
  | "android"
  | "image"
  | "video"
  | "repo"
  | "mcp"
  | "stream";

export type WizardActionId = "lock" | "ingest" | "verify" | "report";

export interface WizardDomainPreset {
  id: WizardDomainId;
  label: string;
  source: string;
  target: string;
  device?: string;
  defaultNoDefaultProbes?: boolean;
  note: string;
}

export interface WizardFlagState {
  strict: boolean;
  cache: boolean;
  noDefaultProbes: boolean;
  sarif: boolean;
  junit: boolean;
  badge: boolean;
  markdown: boolean;
}

export const DEFAULT_WIZARD_FLAGS: WizardFlagState = {
  strict: true,
  cache: true,
  noDefaultProbes: false,
  sarif: true,
  junit: true,
  badge: true,
  markdown: true,
};

export const WIZARD_DOMAINS: WizardDomainPreset[] = [
  {
    id: "cli",
    label: "CLI Tool",
    source: "node ./ref/invoice.js",
    target: "node ./dist/invoice.js",
    note: "Captures stdout, stderr, exit codes, and JSON payloads across CLI subcommands and negative flag probes.",
  },
  {
    id: "api",
    label: "API / OpenAPI",
    source: "./openapi.yaml",
    target: "http://127.0.0.1:3000",
    note: "Ingests OpenAPI/HTTP/GraphQL schemas and verifies status codes, headers, and Draft 2020-12 JSON schemas.",
  },
  {
    id: "web",
    label: "Web / DOM",
    source: "http://127.0.0.1:4173",
    target: "http://127.0.0.1:4174",
    note: "Checks route parity, DOM invariants, layout IoU, and perceptual SSIM diffs against the reference app.",
  },
  {
    id: "test",
    label: "Test Runner",
    source: "node --test",
    target: "node --test",
    defaultNoDefaultProbes: true,
    note: "Runs deterministic test-suite parity without injecting default --help or --version CLI probes.",
  },
  {
    id: "android",
    label: "Android ADB",
    source: "com.example.app/.MainActivity",
    target: "com.example.app/.MainActivity",
    device: "emulator-5554",
    note: "Launches the target activity via ADB, checks logcat for AndroidRuntime:E crashes, and compares uiautomator XML + screencap.",
  },
  {
    id: "image",
    label: "Image / SVG",
    source: "./ref/poster.png",
    target: "./dist/poster.png",
    note: "Measures pixel-level SSIM, bounding-box layout IoU, and 3x3 spatial diff heatmaps.",
  },
  {
    id: "video",
    label: "Video / Media",
    source: "./ref/checkout-flow.mp4",
    target: "./dist/checkout-flow.mp4",
    note: "Aligns keyframe timelines via dynamic programming and detects dropped frames or timing drift.",
  },
  {
    id: "repo",
    label: "Repo / Workspace",
    source: "./ref-repo",
    target: "./candidate-repo",
    note: "Verifies repository entrypoints, file-tree invariants, and workspace parity inside an isolated sandbox.",
  },
  {
    id: "mcp",
    label: "MCP Server",
    source: "node ./ref/mcp-server.mjs",
    target: "node ./dist/mcp-server.mjs",
    note: "Diffs stdio JSON-RPC 2.0 MCP tools, resources, prompts, and live tool call responses against the reference server.",
  },
  {
    id: "stream",
    label: "SSE / WebSocket",
    source: "http://127.0.0.1:4000/events",
    target: "http://127.0.0.1:4001/events",
    note: "Verifies ordered SSE event streams and WebSocket protocol frames with sequence and payload parity.",
  },
];

export const WIZARD_ACTIONS: Array<{ id: WizardActionId; label: string; summary: string }> = [
  {
    id: "lock",
    label: "lock",
    summary: "Ingest reference into .vibecode/contract.json + seal vault holdouts, then verify target in one command.",
  },
  {
    id: "ingest",
    label: "ingest",
    summary: "Extract visible invariants into .vibecode/contract.json and isolate negative holdouts in ~/.vibecode-vault/.",
  },
  {
    id: "verify",
    label: "verify",
    summary: "Run the two-tier differential oracle (hard parity + soft perceptual + anti-cheat) against the target.",
  },
  {
    id: "report",
    label: "report",
    summary: "Render HTML proof plus stripped SARIF 2.1.0, JUnit XML, SVG badge, and PR Markdown from last-report.json.",
  },
];

function quoteShellArg(value: string): string {
  return /[\s"'`]/.test(value) ? '"' + value + '"' : value;
}

export function buildWizardCommand(
  domain: WizardDomainId,
  action: WizardActionId,
  flags: WizardFlagState
): { command: string; applicableFlags: string[]; ignoredNotes: string[] } {
  const preset = WIZARD_DOMAINS.find((d) => d.id === domain) ?? WIZARD_DOMAINS[0];
  const parts: string[] = [];
  const applicableFlags: string[] = [];
  const ignoredNotes: string[] = [];

  if (action === "lock") {
    parts.push("vibecode-anything lock");
    parts.push("--domain", preset.id);
    parts.push("--source", quoteShellArg(preset.source));
    parts.push("--target", quoteShellArg(preset.target));
    applicableFlags.push("--domain", "--source", "--target");

    if (preset.id === "android" && preset.device) {
      parts.push("--device", preset.device);
      applicableFlags.push("--device");
    }
    if (flags.noDefaultProbes) {
      parts.push("--no-default-probes");
      applicableFlags.push("--no-default-probes");
    }
    if (flags.strict) {
      parts.push("--strict");
      applicableFlags.push("--strict");
    }
    parts.push("--force");
    applicableFlags.push("--force");

    if (flags.cache) ignoredNotes.push("--cache applies to verify");
    if (flags.sarif) ignoredNotes.push("--sarif applies to report");
    if (flags.junit) ignoredNotes.push("--junit applies to report");
    if (flags.badge) ignoredNotes.push("--badge applies to report");
    if (flags.markdown) ignoredNotes.push("--markdown applies to report");
  } else if (action === "ingest") {
    parts.push("vibecode-anything ingest");
    parts.push("--domain", preset.id);
    parts.push("--source", quoteShellArg(preset.source));
    applicableFlags.push("--domain", "--source");

    if (preset.id === "android" && preset.device) {
      parts.push("--device", preset.device);
      applicableFlags.push("--device");
    }
    if (flags.noDefaultProbes) {
      parts.push("--no-default-probes");
      applicableFlags.push("--no-default-probes");
    }
    parts.push("--force");
    applicableFlags.push("--force");

    if (flags.strict) ignoredNotes.push("--strict applies to lock and verify");
    if (flags.cache) ignoredNotes.push("--cache applies to verify");
    if (flags.sarif) ignoredNotes.push("--sarif applies to report");
    if (flags.junit) ignoredNotes.push("--junit applies to report");
    if (flags.badge) ignoredNotes.push("--badge applies to report");
    if (flags.markdown) ignoredNotes.push("--markdown applies to report");
  } else if (action === "verify") {
    parts.push("vibecode-anything verify");
    parts.push("--target", quoteShellArg(preset.target));
    applicableFlags.push("--target");

    if (preset.id === "android" && preset.device) {
      parts.push("--device", preset.device);
      applicableFlags.push("--device");
    }
    if (flags.strict) {
      parts.push("--strict");
      applicableFlags.push("--strict");
    }
    if (flags.cache) {
      parts.push("--cache");
      applicableFlags.push("--cache");
    }
    parts.push("--pretty");
    applicableFlags.push("--pretty");

    if (flags.noDefaultProbes) ignoredNotes.push("--no-default-probes applies to lock and ingest");
    if (flags.sarif) ignoredNotes.push("--sarif applies to report");
    if (flags.junit) ignoredNotes.push("--junit applies to report");
    if (flags.badge) ignoredNotes.push("--badge applies to report");
    if (flags.markdown) ignoredNotes.push("--markdown applies to report");
  } else {
    parts.push("vibecode-anything report");
    parts.push("--out", ".vibecode/report.html");
    applicableFlags.push("--out");

    if (flags.sarif) {
      parts.push("--sarif", ".vibecode/report.sarif");
      applicableFlags.push("--sarif");
    }
    if (flags.junit) {
      parts.push("--junit", ".vibecode/junit.xml");
      applicableFlags.push("--junit");
    }
    if (flags.badge) {
      parts.push("--badge", ".vibecode/parity-badge.svg");
      applicableFlags.push("--badge");
    }
    if (flags.markdown) {
      parts.push("--markdown", ".vibecode/pr-summary.md");
      applicableFlags.push("--markdown");
    }

    if (flags.strict) ignoredNotes.push("--strict applies to lock and verify");
    if (flags.cache) ignoredNotes.push("--cache applies to verify");
    if (flags.noDefaultProbes) ignoredNotes.push("--no-default-probes applies to lock and ingest");
  }

  return {
    command: parts.join(" "),
    applicableFlags,
    ignoredNotes,
  };
}

export type ReportTabId = "pass-parity" | "cheat-caught" | "ci-sarif" | "diagnose-flake";

export interface ReportPreviewTab {
  id: ReportTabId;
  label: string;
  badge: string;
  statusKind: "pass" | "fail" | "ci" | "triage";
  command: string;
  artifactLabel: string;
  summary: string;
  highlights: string[];
  previewCode: string;
}

export const REPORT_PREVIEWS: ReportPreviewTab[] = [
  {
    id: "pass-parity",
    label: "Pass Parity (exit 0)",
    badge: "100% Hard · Cached",
    statusKind: "pass",
    command: 'vibecode-anything verify --target "node ./dist/cli.js" --strict --cache --pretty',
    artifactLabel: ".vibecode/last-report.json",
    summary:
      "Clean exit 0 verification: all visible hard invariants hydrated from SHA-256 cache while ~/.vibecode-vault/ holdouts always execute live.",
    highlights: [
      "hard.parity = 1 (17/17 passed, 0 failed)",
      "antiCheat.status = clean (no stubbing or tamper)",
      "Vault holdouts executed live with [REDACTED_VAULT_PATH]",
    ],
    previewCode: `{
  "ok": true,
  "contractName": "invoice-cli",
  "gate": { "status": "pass", "exitCode": 0, "passed": true },
  "hard": { "passed": 17, "failed": 0, "evaluated": 17, "total": 17, "parity": 1 },
  "soft": { "passed": 3, "warned": 0, "failed": 0, "meanScore": 0.992 },
  "compositeScore": 0.998,
  "antiCheat": { "status": "clean", "reasons": [] },
  "cache": { "enabled": true, "hits": 13, "liveHoldouts": 4, "vaultPath": "[REDACTED_VAULT_PATH]" },
  "nextAction": "none"
}`,
  },
  {
    id: "cheat-caught",
    label: "Cheat Caught (exit 1)",
    badge: "Anti-Cheat Triggered",
    statusKind: "fail",
    command: 'vibecode-anything verify --target "node ./candidate/cheat-overfit.js" --strict --pretty',
    artifactLabel: ".vibecode/last-report.json (redacted)",
    summary:
      "When an agent hardcodes visible checks or stubs constant outputs, the oracle flags antiCheat.status = suspected and keeps holdout expectations redacted.",
    highlights: [
      "Detects STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED & CONTRACT_TAMPERED",
      "Holdout metrics.redacted = true with expected diff omitted",
      "Exits non-zero before CI or merge gates can accept fake green",
    ],
    previewCode: `{
  "ok": false,
  "gate": {
    "status": "fail",
    "exitCode": 1,
    "passed": false,
    "reasons": [
      "Hard behavioral parity 57.9% < required 100.0%",
      "HOLDOUT_OVERFIT_SUSPECTED: all visible passed (11/11) while all holdouts failed (0/8)"
    ]
  },
  "antiCheat": {
    "status": "suspected",
    "signals": ["HOLDOUT_OVERFIT_SUSPECTED", "STUB_CONSTANT_OUTPUT", "CONTRACT_TAMPERED"]
  },
  "results": [
    {
      "id": "inv-cli-holdout-unknown-cmd",
      "severity": "hard",
      "status": "fail",
      "metrics": { "redacted": true, "holdout": true },
      "failures": ["[REDACTED_HOLDOUT]: Unknown subcommand rejection drifted"]
    }
  ]
}`,
  },
  {
    id: "ci-sarif",
    label: "CI Artifacts (SARIF / JUnit / Badge)",
    badge: "4 Native Formats",
    statusKind: "ci",
    command:
      "vibecode-anything report --out .vibecode/report.html --sarif .vibecode/report.sarif --junit .vibecode/junit.xml --badge .vibecode/parity-badge.svg --markdown .vibecode/pr-summary.md",
    artifactLabel: ".vibecode/report.{html,sarif} + junit.xml + parity-badge.svg + pr-summary.md",
    summary:
      "Single zero-dependency command emits GitHub Code Scanning SARIF 2.1.0, JUnit XML, an inline SVG parity badge, and a PR comment summary with holdout redaction intact.",
    highlights: [
      "SARIF 2.1.0 schema: json.schemastore.org/sarif-2.1.0.json",
      "JUnit XML <testsuite> + redacted <failure> details",
      "Parity SVG badge + PR Markdown summary table",
    ],
    previewCode: `// 1. .vibecode/report.sarif (SARIF 2.1.0)
{
  "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
  "version": "2.1.0",
  "runs": [{
    "tool": { "driver": { "name": "vibecode-anything", "version": "0.5.0" } },
    "results": [{
      "ruleId": "vibecode/anti-cheat",
      "level": "error",
      "message": { "text": "HOLDOUT_OVERFIT_SUSPECTED (details redacted)" },
      "properties": { "redacted": true }
    }]
  }]
}

<!-- 2. .vibecode/junit.xml -->
<testsuites name="vibecode-anything" tests="19" failures="1" errors="0" skipped="0" time="0.412">
  <testsuite name="vibecode-anything" tests="19" failures="1" errors="0" skipped="0" time="0.412">
    <testcase classname="vibecode.command" name="inv-cli-help" time="0.018"/>
    <testcase classname="vibecode.antiCheat" name="anti-cheat-gate" time="0.000">
      <failure message="Holdout invariant failed (expected details redacted)" type="anti-cheat">Holdout invariant failed (expected details redacted)</failure>
    </testcase>
  </testsuite>
</testsuites>

<!-- 3. .vibecode/parity-badge.svg -->
<svg xmlns="http://www.w3.org/2000/svg" width="174" height="20" role="img" aria-label="vibecode parity: 100% PASS">
  <text x="54" y="14" fill="#ffffff">vibecode parity</text>
  <text x="141" y="14" fill="#ffffff" font-weight="600">100% PASS</text>
</svg>

## ✅ Vibecode Parity: PASS — invoice-cli
| Metric | Value |
| --- | --- |
| Hard Parity | 100.0% (17/17 passed) |
| Anti-Cheat | ✅ Clean |`,
  },
  {
    id: "diagnose-flake",
    label: "Diagnose & Flake Triage",
    badge: "Repair Brief + Normalize",
    statusKind: "triage",
    command: 'vibecode-anything diagnose --brief --pretty && vibecode-anything flake --target "node ./dist/cli.js" --runs 3 --pretty',
    artifactLabel: "diagnose --brief + flake --runs 3",
    summary:
      "Root-cause classifier turns raw diffs and 3x3 pixel heatmaps into a compact Repair Brief, while multi-run flake analysis pinpoints volatile timestamps, UUIDs, or temp paths.",
    highlights: [
      "13 deterministic failure categories (OFF_BY_ONE, SCHEMA_DRIFT, LAYOUT_SHIFT, ...)",
      "3x3 spatial heatmap quadrant density for visual regressions",
      "Synthesizes expected.normalize hints (timestamps, paths, ansi, crlf)",
    ],
    previewCode: `# Repair Brief (vibecode-anything diagnose --brief --pretty)
Gate: FAIL | Total Diagnosed: 2 | Categories: OFF_BY_ONE=1, LAYOUT_SHIFT=1
1. [HARD] inv-cli-calc-qty (OFF_BY_ONE, confidence=high)
   Headline: Numeric field $.total drifted (expected 440.00, actual 110.00)
   Fix: Multiply unit price by qty before applying tax rate.
2. [SOFT] inv-web-hero-layout (LAYOUT_SHIFT, confidence=high)
   Heatmap 3x3: [0.01, 0.02, 0.00 | 0.04, 0.31, 0.28 | 0.00, 0.01, 0.00]
   Fix: Reserve header container height to eliminate 18px vertical shift.

# Flake Analysis (vibecode-anything flake --target "node ./dist/cli.js" --runs 3 --pretty)
{
  "ok": false,
  "runs": 3,
  "flakyIntermittent": 0,
  "nondeterministicOutput": 1,
  "hasFlakes": true,
  "suggestedNormalizeModes": ["timestamps", "paths"],
  "invariants": [
    {
      "id": "inv-cli-audit-log",
      "classification": "nondeterministic_output",
      "distinctOutputHashes": 3,
      "nondeterminismKinds": ["timestamps", "paths_or_pids"]
    }
  ]
}`,
  },
];
