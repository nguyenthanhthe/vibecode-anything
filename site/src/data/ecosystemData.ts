export type EcosystemTabId =
  | "claude-code"
  | "cursor"
  | "antigravity"
  | "codex"
  | "windsurf"
  | "mcp"
  | "github-action"
  | "sdk";

export interface EcosystemTab {
  id: EcosystemTabId;
  label: string;
  tagline: string;
  installCmd: string;
  configTitle: string;
  language: string;
  code: string;
  highlights: string[];
}

export interface McpToolSpec {
  name: string;
  purpose: string;
  params: string;
  safetyNote: string;
}

export const MCP_TOOLS: McpToolSpec[] = [
  {
    name: "vibecode_discover",
    purpose: "Scan workspace ecosystems, entrypoints, HTTP/web routes, API specs, and suggested contract slices",
    params: "{ dir?, maxDepth?, maxFiles? }",
    safetyNote: "Strictly workspace-contained read-only scan with zero mutations",
  },
  {
    name: "vibecode_lock",
    purpose: "Snapshot working behavior into contract.json + SPEC.md + lock.json or run check=true tamper/drift audit",
    params: "{ check?, source?, domain?, target?, force?, strict?, noSpec?, noVerify? }",
    safetyNote: "Detects silent contract tampering and baseline drift before refactors",
  },
  {
    name: "vibecode_ingest",
    purpose: "Probe any reference (CLI, Web, OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Bruno, Insomnia, Media, Repo) into contract.json + SPEC.md",
    params: "{ source?, domain?, force?, routes?, crawlDepth?, holdoutRoutes?, fromHar? }",
    safetyNote: "Seals boundary holdouts in ~/.vibecode-vault/ outside MCP read scope",
  },
  {
    name: "vibecode_verify",
    purpose: "Run differential oracle against candidate target with slice filtering & SHA-256 cache replay",
    params: "{ target, strict?, invariantIds?, sliceIds?, useCache?, noReport? }",
    safetyNote: "Auto-redacts secrets & vault holdout inputs before returning compact diff",
  },
  {
    name: "vibecode_status",
    purpose: "Return contract metadata, adapter availability, per-slice progress, and latest parity gate",
    params: "{}",
    safetyNote: "Includes slice dependency DAG status without leaking vault paths",
  },
  {
    name: "vibecode_diff",
    purpose: "Inspect exact failing invariant diff or compare current report against a baseline ParityReport JSON",
    params: "{ invariantId?, baselinePath?, strict? }",
    safetyNote: "Token-efficient failure output built for Goldfish fresh-context iterations",
  },
  {
    name: "vibecode_doctor",
    purpose: "Verify Node >=20 runtime, optional Playwright/sharp/ffmpeg adapters, and MCP registration health",
    params: "{ scope?, antigravityDir?, strict? }",
    safetyNote: "Reports graceful fallback capability when optional adapters are absent",
  },
  {
    name: "vibecode_report",
    purpose: "Emit offline report.html, flat-square parity SVG badge, PR Markdown, SARIF 2.1.0, or JUnit XML",
    params: "{ outPath?, badgePath?, markdownPath?, sarifPath?, junitPath?, noReport?, label? }",
    safetyNote: "Zero external assets, strict HTML/XSS escaping, secret redaction",
  },
];

export const ECOSYSTEM_TABS: EcosystemTab[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    tagline: "Register stdio MCP + SKILL.md or drive autonomous Goldfish fresh-context loops with --agent claude.",
    installCmd: "npm i -g vibecode-anything && vibecode-anything setup --clients claude-code --scope project",
    configTitle: ".mcp.json (auto-merged by setup)",
    language: "json",
    code: `{
  "mcpServers": {
    "vibecode-anything": {
      "command": "npx",
      "args": ["-y", "vibecode-anything", "mcp"]
    }
  }
}

# Or launch autonomous fresh-context rebuild loop:
# vibecode-anything run --target "node ./new-cli.ts" --agent claude --max-iterations 5 --strict --cache`,
    highlights: [
      "Idempotent .mcp.json merge without clobbering existing servers",
      "Installs SKILL.md workflow automatically for slice-by-slice builds",
      "Native Goldfish loop adapter (--agent claude) with quota & tamper guards",
    ],
  },
  {
    id: "cursor",
    label: "Cursor",
    tagline: "Wire local stdio MCP directly into .cursor/mcp.json and verify every edit live.",
    installCmd: "npx vibecode-anything setup --clients cursor --scope project",
    configTitle: ".cursor/mcp.json",
    language: "json",
    code: `{
  "mcpServers": {
    "vibecode-anything": {
      "command": "vibecode-anything",
      "args": ["mcp"]
    }
  }
}

# Pair with live watch mode in a side terminal:
# vibecode-anything watch --target "node ./dist/app.js" --watch-path ./src --debounce 250`,
    highlights: [
      "Exposes vibecode://spec and vibecode://report directly as MCP resources",
      "Live watch mode surfaces newlyFixed & newlyBroken invariant transitions",
      "Runs 100% locally with zero telemetry or cloud uploads",
    ],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    tagline: "Native skill + MCP integration plus Goldfish --agent agy runner support.",
    installCmd: "npx vibecode-anything setup --clients antigravity --scope project",
    configTitle: "Antigravity MCP + Skill Setup",
    language: "bash",
    code: `# Auto-install MCP config + skills/vibecode-anything/SKILL.md
vibecode-anything setup --clients antigravity --scope project

# Check environment & MCP wiring health
vibecode-anything doctor --strict --pretty

# Run closed-loop rebuild using Antigravity CLI
vibecode-anything run --target "node ./candidate.ts" --agent agy --max-iterations 5 --strict`,
    highlights: [
      "Supports custom --antigravity-dir targeting for workspace or global config",
      "Zero stdout noise on JSON-RPC 2.0 stdio transport",
      "Prompts vibecode_rebuild_slice & vibecode_fix_failures ready out of the box",
    ],
  },
  {
    id: "codex",
    label: "Codex",
    tagline: "Plug differential parity verification into OpenAI Codex CLI agents and CI workflows.",
    installCmd: "npx vibecode-anything setup --clients codex --scope project",
    configTitle: "Codex Autonomous Parity Loop",
    language: "bash",
    code: `# 1. Ingest reference into contract + deterministic SPEC.md + hidden vault
vibecode-anything ingest --source ./openapi.yaml --base-url http://127.0.0.1:3000 --force

# 2. Drive Codex with fresh context per failing slice
vibecode-anything run --target "http://127.0.0.1:3000" --agent codex --max-iterations 6 --cache --strict

# 3. Audit contract hygiene before commit
vibecode-anything lint --strict --pretty`,
    highlights: [
      "Fresh-context Goldfish iterations eliminate long-horizon context drift",
      "Contract SHA-256 verification blocks unauthorized contract edits",
      "Deterministic SPEC.md prevents agents from inventing unverified behavior",
    ],
  },
  {
    id: "windsurf",
    label: "Windsurf",
    tagline: "Instant stdio MCP registration for Windsurf (and Cline / OpenCode via --clients all).",
    installCmd: "npx vibecode-anything setup --clients windsurf --scope project",
    configTitle: "Windsurf MCP Config + Multi-Client Auto Setup",
    language: "bash",
    code: `# Preview exact files without modifying disk
vibecode-anything setup --clients windsurf --dry-run

# Or configure all 7 supported coding agents at once
vibecode-anything setup --clients all --scope project`,
    highlights: [
      "Supports --dry-run diff preview before touching any config file",
      "Covers Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf & Cline",
      "Gracefully degrades when optional Playwright / sharp / ffmpeg aren't installed",
    ],
  },
  {
    id: "mcp",
    label: "MCP Server",
    tagline: "Newline-delimited JSON-RPC 2.0 over stdio: 8 tools, 4 live resources, 2 workflow prompts.",
    installCmd: "vibecode-anything mcp",
    configTitle: "MCP Capabilities Manifest",
    language: "text",
    code: `Transport:  stdio (newline-delimited JSON-RPC 2.0, zero stdout log noise)
Tools (8):  vibecode_discover · vibecode_lock · vibecode_ingest · vibecode_verify · vibecode_status · vibecode_diff · vibecode_doctor · vibecode_report
Resources:  vibecode://contract · vibecode://spec · vibecode://last-report · vibecode://report
Prompts:    vibecode_rebuild_slice · vibecode_fix_failures
Security:   ~/.vibecode-vault/ holdouts are strictly isolated from MCP reads`,
    highlights: [
      "Zero runtime dependencies — pure Node.js >=20 stdio server",
      "vibecode_discover & vibecode_lock enable instant refactor safety locks",
      "vibecode://report returns self-contained HTML visual proof directly",
    ],
  },
  {
    id: "github-action",
    label: "GitHub Action",
    tagline: "Enforce behavioral + visual parity on every PR with regression baselines and badges.",
    installCmd: "uses: nguyenthanhthe/vibecode-anything@v0.4.0",
    configTitle: ".github/workflows/parity-gate.yml",
    language: "yaml",
    code: `name: Differential Parity Gate
on: [pull_request]

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "node ./dist/server.js"
          strict: "true"
          cache: "true"
          badge: ".vibecode/parity.svg"
          baseline: ".vibecode/baseline-report.json"`,
    highlights: [
      "Posts rich Markdown parity summary directly to $GITHUB_STEP_SUMMARY",
      "Blocks PR regressions via diff --baseline comparison (exit 1)",
      "Outputs SARIF 2.1.0, JUnit XML, offline report.html & flat-square SVG badge",
    ],
  },
  {
    id: "sdk",
    label: "TypeScript SDK",
    tagline: "Embed ingestion, verification, codegen exporters, HTML proof reports, and badges directly in Node.js >=20.",
    installCmd: "npm install vibecode-anything",
    configTitle: "verify-parity.ts",
    language: "typescript",
    code: `import {
  ingest,
  readContract,
  verifyContract,
  writeHtmlReport,
  renderParityBadgeSvg,
} from "vibecode-anything";

await ingest({ source: "./petstore.yaml", cwd: process.cwd(), force: true });
const contract = readContract(process.cwd());
const report = await verifyContract(contract, {
  target: "http://127.0.0.1:3000",
  strict: true,
  useCache: true,
  cwd: process.cwd(),
});

writeHtmlReport({ contract, report, workspaceDir: process.cwd() });
const badgeSvg = renderParityBadgeSvg(report);`,
    highlights: [
      "100% strict TypeScript with full declaration types (./dist/index.d.ts)",
      "0 runtime dependencies — safe for lean tooling & CI runners",
      "Programmatic access to YAML/GraphQL/AsyncAPI/Protobuf/OpenRPC parsers, SSIM engine & all 12 exporters",
    ],
  },
];
