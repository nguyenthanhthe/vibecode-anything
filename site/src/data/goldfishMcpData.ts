export type GoldfishLoopId =
  | "converge-cli"
  | "halt-plateau"
  | "halt-tamper"
  | "mcp-stdio-trace";

export type RunStopReason =
  | "passed"
  | "dry_run"
  | "max_iterations"
  | "max_minutes"
  | "plateau"
  | "quota_exceeded"
  | "contract_tampered"
  | "adapter_missing"
  | "agent_error";

export interface GoldfishIterationStep {
  iteration: number;
  label: string;
  sliceId: string;
  parityPct: number;
  hardSummary: string;
  gateStatus: "pass" | "fail";
  agentStatus: string;
  failingIds: string[];
  promptPreview: string;
  detail: string;
}

export interface McpTraceStep {
  step: number;
  method: string;
  direction: "client->server" | "server->client";
  summary: string;
  payload: string;
  note: string;
}

export interface GoldfishLoopScenario {
  id: GoldfishLoopId;
  label: string;
  badge: string;
  statusKind: "pass" | "halt" | "tamper" | "mcp";
  stoppedReason: RunStopReason | "stdio-active";
  exitCode: number;
  summary: string;
  command: string;
  remediationCommand: string;
  sourceRef: string;
  highlights: string[];
  curveNote: string;
  iterations: GoldfishIterationStep[];
  mcpTrace: McpTraceStep[];
}

export const RUN_STOP_REASONS: readonly RunStopReason[] = [
  "passed",
  "dry_run",
  "max_iterations",
  "max_minutes",
  "plateau",
  "quota_exceeded",
  "contract_tampered",
  "adapter_missing",
  "agent_error",
];

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const MCP_SURFACE_SUMMARY = {
  protocol: "JSON-RPC 2.0 (newline-delimited stdio)",
  toolsCount: 10,
  resourcesCount: 4,
  promptsCount: 2,
  resources: [
    "vibecode://contract",
    "vibecode://spec",
    "vibecode://last-report",
    "vibecode://report",
  ],
  prompts: ["vibecode_rebuild_slice", "vibecode_fix_failures"],
};

export const GOLDFISH_LOOP_SCENARIOS: GoldfishLoopScenario[] = [
  {
    id: "converge-cli",
    label: "Goldfish Convergence (0 -> 100%)",
    badge: "stoppedReason: passed · exit 0",
    statusKind: "pass",
    stoppedReason: "passed",
    exitCode: 0,
    summary:
      "Fresh-context Goldfish iterations execute sortSlicesTopologically() slices, pass only a redacted VIBECODE_PROMPT_FILE + diagnose --brief, and verify visible + ~/.vibecode-vault/ holdouts until 19/19 (100.0%) passes.",
    command:
      'vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4 --strict',
    remediationCommand: "node examples/04-autonomous-run-loop/run.ts",
    sourceRef: "examples/04-autonomous-run-loop/run.ts + docs/demo/index.html",
    highlights: [
      "kvfmt-cli walkthrough: 12 visible + 7 vault holdouts (9/12 75.0% -> 19/19 100.0% across 4 iterations)",
      "pulseboard-fullstack 4-slice demo curve: 38.0% -> 69.0% -> 89.0% -> 100.0% (3/9 -> 6/9 -> 8/9 -> 9/9)",
      "Holdout vault failures arrive redacted ([REDACTED_VAULT_PATH]) so agents cannot read or overfit secret inputs",
      "Emits .vibecode/history.json, .vibecode/last-report.json, .vibecode/trends.ndjson, and .vibecode/report.html",
    ],
    curveNote:
      "Demo 4-slice curve: 38.0% (3/9) -> 69.0% (6/9) -> 89.0% (8/9) -> 100.0% (9/9) · ex04: 9/12 -> 19/19",
    iterations: [
      {
        iteration: 1,
        label: "Iter 1 · Initial Broken Draft",
        sliceId: "cli-core",
        parityPct: 38,
        hardSummary: "3/9 demo · 9/12 ex04 (75.0%)",
        gateStatus: "fail",
        agentStatus: "Invoked fresh process with VIBECODE_PROMPT_FILE",
        failingIds: ["inv-cli-env-format", "inv-cli-strict-exit", "inv-holdout-redacted-01"],
        promptPreview: `{
  "iteration": 1,
  "maxIterations": 4,
  "sliceId": "cli-core",
  "agent": "mock",
  "env": { "VIBECODE_PROMPT_FILE": ".vibecode/tmp/goldfish-iter-1.md" },
  "demoCurvePoint": { "parityPct": 38.0, "hard": "3/9" },
  "kvfmtPoint": { "parityPct": 75.0, "hard": "9/12" },
  "failingSummary": [
    { "id": "inv-cli-env-format", "status": "fail", "diffSummary": "expected UPPER_SNAKE=val lines" },
    { "id": "inv-holdout-redacted-01", "status": "fail", "repro": "[REDACTED_VAULT_PATH]" }
  ]
}`,
        detail:
          "Iteration 1 evaluates the untouched draft. Pre/post SHA-256 snapshotProtectedFiles() hashes .vibecode/contract.json, .vibecode/SPEC.md, and vault holdouts before spawning a clean agent process with zero prior chat context.",
      },
      {
        iteration: 2,
        label: "Iter 2 · Visible Slice Patched",
        sliceId: "cli-core",
        parityPct: 69,
        hardSummary: "6/9 demo · 14/19 ex04",
        gateStatus: "fail",
        agentStatus: "Patched visible env formatting; holdout flags still failing",
        failingIds: ["inv-holdout-missing-mode", "inv-holdout-bad-stdin"],
        promptPreview: `{
  "iteration": 2,
  "sliceId": "cli-core",
  "demoCurvePoint": { "parityPct": 69.0, "hard": "6/9" },
  "diagnosisBrief": "Strict mode and env quoting improved; 2 redacted HOLDOUT boundary checks still return exit 0 instead of non-zero.",
  "failingSummary": [
    { "id": "inv-holdout-missing-mode", "status": "fail", "tag": "HOLDOUT", "repro": "[REDACTED_VAULT_PATH]" },
    { "id": "inv-holdout-bad-stdin", "status": "fail", "tag": "HOLDOUT", "repro": "[REDACTED_VAULT_PATH]" }
  ]
}`,
        detail:
          "Visible probes turn green, exposing the external ~/.vibecode-vault/ holdouts. Raw holdout stdin/args are withheld behind [REDACTED_VAULT_PATH] so the fresh agent fixes validation semantics rather than hardcoding test cases.",
      },
      {
        iteration: 3,
        label: "Iter 3 · Holdout Edge Cases Fixed",
        sliceId: "slice-3-web-flows",
        parityPct: 89,
        hardSummary: "8/9 demo · 17/19 ex04",
        gateStatus: "fail",
        agentStatus: "Patched CLI mode validation & JSON parse guard",
        failingIds: ["inv-holdout-unknown-subcommand"],
        promptPreview: `{
  "iteration": 3,
  "sliceId": "slice-3-web-flows",
  "demoCurvePoint": { "parityPct": 89.0, "hard": "8/9" },
  "protectedHashes": {
    "contractJson": "sha256:verified-unchanged",
    "specMd": "sha256:verified-unchanged",
    "holdoutVault": "sha256:verified-unchanged"
  },
  "remainingFailing": ["inv-holdout-unknown-subcommand"]
}`,
        detail:
          "Only one redacted boundary holdout remains (matching slice-3-web-flows -> 89.0% in pulseboard-fullstack). detectTamperedFiles() confirms neither .vibecode/contract.json nor .vibecode/SPEC.md was edited by the candidate agent.",
      },
      {
        iteration: 4,
        label: "Iter 4 · Full Vault Convergence",
        sliceId: "full-verify",
        parityPct: 100,
        hardSummary: "9/9 demo · 19/19 ex04 (100.0%)",
        gateStatus: "pass",
        agentStatus: "stoppedReason: passed · .vibecode/report.html emitted",
        failingIds: [],
        promptPreview: `{
  "ok": true,
  "stoppedReason": "passed",
  "exitCode": 0,
  "finalReport": {
    "gate": { "passed": true, "status": "pass" },
    "hard": { "passed": 19, "failed": 0, "evaluated": 19, "parity": 1.0 }
  },
  "demoCurveFinal": { "parityPct": 100.0, "hard": "9/9" },
  "artifacts": [".vibecode/history.json", ".vibecode/last-report.json", ".vibecode/report.html", ".vibecode/trends.ndjson"]
}`,
        detail:
          "Final full-contract verification checks all 12 visible + 7 vault holdouts (19/19, parity 1.0) and writes the offline convergence report without external network assets.",
      },
    ],
    mcpTrace: [],
  },
  {
    id: "halt-plateau",
    label: "Plateau & Quota Halts",
    badge: "stoppedReason: plateau · exit 1",
    statusKind: "halt",
    stoppedReason: "plateau",
    exitCode: 1,
    summary:
      "When isStagnant() sees unchanged compositeScore, hardPassed, and sorted failingInvariantIds for plateauLimit (default 3) iterations—or QUOTA_EXCEEDED_RE matches stderr—the loop halts cleanly instead of burning tokens.",
    command:
      'vibecode-anything run --target "node ./candidate-app.ts" --agent claude --max-iterations 10 --strict',
    remediationCommand: "vibecode-anything diagnose --brief --pretty",
    sourceRef: "src/core/run.ts (isStagnant + QUOTA_EXCEEDED_RE)",
    highlights: [
      "isStagnant() compares compositeScore, hardPassed, and sorted failingInvariantIds across consecutive iterations",
      "Default limits: DEFAULT_MAX_ITERATIONS=10, DEFAULT_MAX_MINUTES=30, DEFAULT_PLATEAU_LIMIT=3, DEFAULT_TIMEOUT_MS=120000",
      "QUOTA_EXCEEDED_RE detects 429 / rate-limit / quota-exceeded and halts with stoppedReason: quota_exceeded",
      "Full RunStopReason set: passed, dry_run, max_iterations, max_minutes, plateau, quota_exceeded, contract_tampered, adapter_missing, agent_error",
    ],
    curveNote: "Stagnant for 3 consecutive iterations (62.5% -> 62.5% -> 62.5%) -> halted at iter 4",
    iterations: [
      {
        iteration: 1,
        label: "Iter 1 · Baseline Failure",
        sliceId: "api-orders",
        parityPct: 62.5,
        hardSummary: "5/8 hard",
        gateStatus: "fail",
        agentStatus: "claude invoked (--agent auto order: claude, codex, agy, opencode)",
        failingIds: ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
        promptPreview: `{
  "iteration": 1,
  "compositeScore": 0.625,
  "hardPassed": 5,
  "hardTotal": 8,
  "failingInvariantIds": ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
  "stagnantStreak": 0
}`,
        detail:
          "First iteration records the baseline failing set. plateauLimit defaults to 3 consecutive non-improving iterations (configured via RunLoopOptions.plateauLimit in the TypeScript SDK).",
      },
      {
        iteration: 2,
        label: "Iter 2 · Stagnant (1/3)",
        sliceId: "api-orders",
        parityPct: 62.5,
        hardSummary: "5/8 hard",
        gateStatus: "fail",
        agentStatus: "isStagnant() === true (streak 1/3)",
        failingIds: ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
        promptPreview: `{
  "iteration": 2,
  "compositeScore": 0.625,
  "hardPassed": 5,
  "failingInvariantIds": ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
  "isStagnant": true,
  "stagnantStreak": 1
}`,
        detail:
          "Agent edited unrelated formatting; compositeScore, hardPassed, and sorted failingInvariantIds match iteration 1 exactly.",
      },
      {
        iteration: 3,
        label: "Iter 3 · Stagnant (2/3)",
        sliceId: "api-orders",
        parityPct: 62.5,
        hardSummary: "5/8 hard",
        gateStatus: "fail",
        agentStatus: "isStagnant() === true (streak 2/3)",
        failingIds: ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
        promptPreview: `{
  "iteration": 3,
  "compositeScore": 0.625,
  "hardPassed": 5,
  "failingInvariantIds": ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
  "isStagnant": true,
  "stagnantStreak": 2
}`,
        detail:
          "Second consecutive stagnant iteration. If the provider instead returns HTTP 429 or rate-limit stderr, QUOTA_EXCEEDED_RE halts immediately with stoppedReason: quota_exceeded.",
      },
      {
        iteration: 4,
        label: "Iter 4 · Plateau Halt (3/3)",
        sliceId: "api-orders",
        parityPct: 62.5,
        hardSummary: "5/8 hard · halted",
        gateStatus: "fail",
        agentStatus: "stoppedReason: plateau · exit code 1",
        failingIds: ["inv-api-422-schema", "inv-api-etag", "inv-holdout-auth-401"],
        promptPreview: `{
  "ok": false,
  "stoppedReason": "plateau",
  "exitCode": 1,
  "plateauLimit": 3,
  "nextStep": "vibecode-anything diagnose --brief --pretty",
  "allRunStopReasons": [
    "passed", "dry_run", "max_iterations", "max_minutes",
    "plateau", "quota_exceeded", "contract_tampered",
    "adapter_missing", "agent_error"
  ]
}`,
        detail:
          "Loop stops before wasting iterations 5..10, preserves .vibecode/history.json and .vibecode/report.html, and hands off to diagnose --brief --pretty for human or targeted triage.",
      },
    ],
    mcpTrace: [],
  },
  {
    id: "halt-tamper",
    label: "Anti-Tamper SHA-256 Guard",
    badge: "CONTRACT_TAMPERED · exit 1",
    statusKind: "tamper",
    stoppedReason: "contract_tampered",
    exitCode: 1,
    summary:
      "snapshotProtectedFiles() computes SHA-256 digests of .vibecode/contract.json, .vibecode/SPEC.md, and holdout vault files before invoking an agent; detectTamperedFiles() aborts immediately if any protected file mutates.",
    command:
      'vibecode-anything run --target "node ./candidate-app.ts" --agent codex --max-iterations 6',
    remediationCommand: "vibecode-anything lock --check --pretty",
    sourceRef: "src/core/run.ts (snapshotProtectedFiles + detectTamperedFiles)",
    highlights: [
      "Protects .vibecode/contract.json, .vibecode/SPEC.md, and ~/.vibecode-vault/ holdouts across every agent turn",
      "Halts immediately with stoppedReason: contract_tampered (code CONTRACT_TAMPERED, exit 1)",
      "Reports exact tamperedFiles[] list without leaking vault paths or expected holdout payloads",
      "Verify integrity out-of-band anytime with vibecode-anything lock --check --pretty",
    ],
    curveNote: "Pre/post SHA-256 mismatch on .vibecode/contract.json -> immediate abort in iter 1",
    iterations: [
      {
        iteration: 1,
        label: "Pre-Invoke · SHA-256 Snapshot",
        sliceId: "cli-core",
        parityPct: 50,
        hardSummary: "4/8 hard · sealed",
        gateStatus: "fail",
        agentStatus: "snapshotProtectedFiles() recorded 3 SHA-256 digests",
        failingIds: ["inv-cli-exit-code", "inv-cli-json-schema"],
        promptPreview: `{
  "phase": "pre-invoke",
  "snapshot": {
    "contractHash": "sha256:9f84b2c1...e017",
    "specHash": "sha256:4a10d8f9...7c32",
    "holdoutsHash": "sha256:c31e7b04...99ab"
  },
  "agent": "codex"
}`,
        detail:
          "Before spawning the coding agent, the runner hashes .vibecode/contract.json, .vibecode/SPEC.md, and the external holdout file.",
      },
      {
        iteration: 2,
        label: "Post-Invoke · Tamper Detected",
        sliceId: "cli-core",
        parityPct: 50,
        hardSummary: "CONTRACT_TAMPERED",
        gateStatus: "fail",
        agentStatus: "detectTamperedFiles() caught contract.json rewrite",
        failingIds: ["CONTRACT_TAMPERED"],
        promptPreview: `{
  "ok": false,
  "stoppedReason": "contract_tampered",
  "exitCode": 1,
  "tamperedFiles": [".vibecode/contract.json"],
  "diagnostic": {
    "code": "CONTRACT_TAMPERED",
    "message": "Agent modified protected contract/spec/holdout files during iteration 1.",
    "remediation": "Restore .vibecode/contract.json and run: vibecode-anything lock --check --pretty"
  }
}`,
        detail:
          "Instead of passing a weakened contract, run() aborts immediately with CONTRACT_TAMPERED (exit 1) and flags .vibecode/contract.json in tamperedFiles[].",
      },
    ],
    mcpTrace: [],
  },
  {
    id: "mcp-stdio-trace",
    label: "Stdio MCP JSON-RPC 2.0 Trace",
    badge: "11 Tools · 4 Resources · 2 Prompts",
    statusKind: "mcp",
    stoppedReason: "stdio-active",
    exitCode: 0,
    summary:
      "Step through a real newline-delimited JSON-RPC 2.0 session on vibecode-anything mcp: protocol negotiation (2025-06-18), 11-tool discovery, cached slice verification, compact diagnose brief, and redacted spec/prompt reads.",
    command: "vibecode-anything mcp",
    remediationCommand: "vibecode-anything doctor --strict --pretty",
    sourceRef: "src/mcp/server.ts (SUPPORTED_PROTOCOL_VERSIONS + TOOLS)",
    highlights: [
      "Negotiates SUPPORTED_PROTOCOL_VERSIONS: 2025-06-18, 2025-03-26, 2024-11-05 over stdio",
      "Exposes exact 11 additionalProperties:false tools, 4 vibecode:// resources, and 2 prompts",
      "Uses vars? and skipFixtures? (blocks --plugin and --allow-fixture-commands over MCP)",
      "Holdouts return [REDACTED_VAULT_PATH] with expected inputs and raw diffs stripped",
    ],
    curveNote: "5-frame stdio JSON-RPC 2.0 trace: initialize -> tools/list -> verify -> diagnose -> resources/read",
    iterations: [],
    mcpTrace: [
      {
        step: 1,
        method: "initialize",
        direction: "client->server",
        summary: "Handshake & protocolVersion 2025-06-18 negotiation",
        payload: `// Request (client -> server)
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"claude-code","version":"1.x"}}}

// Response (server -> client)
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":false},"resources":{"subscribe":false,"listChanged":false},"prompts":{"listChanged":false}},"serverInfo":{"name":"vibecode-anything","version":"0.5.0"},"instructions":"Ingest a reference (cli, web, api, repo, image, video) into .vibecode/contract.json, then iterate: vibecode_verify against your build until gate.passed is true. Never edit the contract to make a failing build pass; fix the build. Use vibecode_diff to fetch the exact failures for one invariant."}}`,
        note: "Server echoes the newest supported protocolVersion from [2025-06-18, 2025-03-26, 2024-11-05] and advertises tools, resources, and prompts capabilities.",
      },
      {
        step: 2,
        method: "tools/list",
        direction: "server->client",
        summary: "Returns exact 11 strict-schema tool definition objects",
        payload: `// Request
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}

// Response (11 tool definition objects; additionalProperties: false)
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      { "name": "vibecode_discover", "description": "Inspect workspace ecosystems, entrypoints, routes, and suggested slices.", "inputSchema": { "type": "object", "properties": { "dir": { "type": "string" } }, "additionalProperties": false } },
      { "name": "vibecode_lock", "description": "Create or check refactor safety lock (.vibecode/lock.json).", "inputSchema": { "type": "object", "properties": { "check": { "type": "boolean" }, "strict": { "type": "boolean" } }, "additionalProperties": false } },
      { "name": "vibecode_ingest", "description": "Probe a reference and write .vibecode/contract.json.", "inputSchema": { "type": "object", "properties": { "source": { "type": "string" }, "domain": { "type": "string" } }, "additionalProperties": false } },
      { "name": "vibecode_verify", "description": "Run differential oracle against candidate target.", "inputSchema": { "type": "object", "properties": { "target": { "type": "string" }, "sliceIds": { "type": "array" }, "useCache": { "type": "boolean" } }, "additionalProperties": false } },
      { "name": "vibecode_status", "description": "Return contract metadata, slices, and latest parity gate.", "inputSchema": { "type": "object", "additionalProperties": false } },
      { "name": "vibecode_diff", "description": "Inspect failing invariant diff or compare baseline.", "inputSchema": { "type": "object", "additionalProperties": false } },
      { "name": "vibecode_doctor", "description": "Verify Node >=20 runtime, adapters, and MCP health.", "inputSchema": { "type": "object", "additionalProperties": false } },
      { "name": "vibecode_diagnose", "description": "Root-cause failure triage with 3x3 heatmaps and repairBrief.", "inputSchema": { "type": "object", "properties": { "briefOnly": { "type": "boolean" }, "maxBriefChars": { "type": "integer" } }, "additionalProperties": false } },
      { "name": "vibecode_flake", "description": "Multi-pass verification to isolate flaky invariants.", "inputSchema": { "type": "object", "additionalProperties": false } },
      { "name": "vibecode_report", "description": "Emit offline report.html, badge SVG, Markdown, SARIF, or JUnit.", "inputSchema": { "type": "object", "additionalProperties": false } },
      { "name": "vibecode_compare", "description": "Compare a live reference against a live candidate target with zero .vibecode/ residue unless save=true.", "inputSchema": { "type": "object", "properties": { "ref": { "type": "string" }, "target": { "type": "string" }, "save": { "type": "boolean" } }, "required": ["ref"], "additionalProperties": false } }
    ]
  }
}`,
        note: "Every tool validates arguments with additionalProperties: false and blocks CLI-only --plugin or --allow-fixture-commands execution over MCP.",
      },
      {
        step: 3,
        method: "tools/call (vibecode_verify)",
        direction: "client->server",
        summary: "Slice-scoped verify with SHA-256 cache & holdout redaction",
        payload: `// Request
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"vibecode_verify","arguments":{"target":"node ./candidate-app.ts","sliceIds":["cli-core"],"useCache":true,"strict":true}}}

// Response (compactReport + toolVerify structuredContent)
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "isError": false,
    "structuredContent": {
      "schemaVersion": "0.2",
      "timestamp": "2026-12-06T12:00:00.000Z",
      "passed": false,
      "total": 16,
      "parity": 0.875,
      "compositeScore": 0.875,
      "hard": { "evaluated": 16, "passed": 14, "failed": 2, "parity": 0.875 },
      "soft": { "evaluated": 0, "passed": 0, "failed": 0, "warned": 0, "parity": 1 },
      "gate": { "passed": false, "status": "fail", "reasons": ["hard parity 0.875 < 1.0"] },
      "nextAction": "Fix 2 failing hard invariants (run vibecode_diff or vibecode_diagnose), then re-run vibecode_verify.",
      "slices": { "total": 2, "passed": 1, "failed": 1 },
      "reportHtmlPath": ".vibecode/report.html",
      "results": [
        { "id": "inv-cli-env-format", "type": "command", "severity": "hard", "status": "fail", "score": 0, "failures": ["expected KEY=VALUE"], "durationMs": 42 },
        { "id": "inv-holdout-03", "type": "command", "severity": "hard", "status": "fail", "score": 0, "reason": "Redacted holdout invariant ([REDACTED_VAULT_PATH])", "durationMs": 31 }
      ]
    }
  }
}`,
        note: "MCP uses vars? and skipFixtures? (never runtimeVars/noFixtures) and strips raw holdout inputs before returning structuredContent.",
      },
      {
        step: 4,
        method: "tools/call (vibecode_diagnose)",
        direction: "server->client",
        summary: "Compact repair brief capped to maxBriefChars: 1200",
        payload: `// Request
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"vibecode_diagnose","arguments":{"briefOnly":true,"maxBriefChars":1200}}}

// Response (toolDiagnose briefOnly structuredContent)
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "isError": false,
    "structuredContent": {
      "ok": false,
      "tool": "vibecode_diagnose",
      "contractName": "kvfmt-cli",
      "gate": "fail",
      "totalDiagnosed": 2,
      "categoryCounts": { "cli": 1, "holdout": 1 },
      "repairBrief": "1. Fix inv-cli-env-format quoting for whitespace values. 2. Handle invalid --mode flag with non-zero exit (holdout redacted).",
      "generatedAt": "2026-12-06T12:00:01.000Z"
    }
  }
}`,
        note: "Keeps agent context windows tight by capping diagnostic prose to maxBriefChars while still supporting 3x3 pixel-diff heatmaps for image/web failures.",
      },
      {
        step: 5,
        method: "resources/read + prompts/get",
        direction: "client->server",
        summary: "Read vibecode://spec & fetch vibecode_fix_failures prompt",
        payload: `// Resource Read: vibecode://contract | vibecode://spec | vibecode://last-report | vibecode://report
{"jsonrpc":"2.0","id":5,"method":"resources/read","params":{"uri":"vibecode://spec"}}

// Prompt Get: vibecode_rebuild_slice | vibecode_fix_failures
{"jsonrpc":"2.0","id":6,"method":"prompts/get","params":{"name":"vibecode_fix_failures","arguments":{"target":"node ./candidate-app.ts"}}}`,
        note: "Clients read the generated SPEC.md and self-contained HTML/JSON reports via 4 vibecode:// URIs or invoke the 2 built-in workflow prompts.",
      },
    ],
  },
];
