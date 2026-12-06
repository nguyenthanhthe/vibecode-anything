export type CaseStudyId =
  | "ex01-cli"
  | "ex02-web-image"
  | "ex03-gron"
  | "ex14-caught-cheating"
  | "ex-reskin-wcag"
  | "preview-cycle3-dogfood"
  | "preview-cycle5-mcp"
  | "preview-cycle6-redteam"
  | "preview-cycle7-stream"
  | "preview-cycle8-webhook-poll";

export interface CaseStudyStep {
  title: string;
  command: string;
  expected: string;
}

export interface CaseStudyItem {
  id: CaseStudyId;
  title: string;
  examplePath: string;
  branchScope: "master" | "preview";
  badgeLabel: string;
  runCommand: string;
  summary: string;
  proofMetrics: string[];
  steps: CaseStudyStep[];
}

export const CASE_STUDIES: CaseStudyItem[] = [
  {
    id: "ex01-cli",
    title: "01 · CLI Rebuild (invoice-cli)",
    examplePath: "examples/01-cli-rebuild/",
    branchScope: "master",
    badgeLabel: "Live on origin/master · v0.5.0",
    runCommand: "node examples/01-cli-rebuild/run.ts",
    summary:
      "Detects a silent exit-0 invoice math regression where broken-cli.ts drops the qty multiplier while still emitting valid JSON, pinpoints inv-cli-summary-tax-0-1 via diff, and confirms 100% hard parity on fixed-cli.ts.",
    proofMetrics: [
      ">= 10 CLI contract invariants",
      "exit 1 on broken-cli.ts (still exited 0 with valid JSON)",
      "hard.parity = 1 on fixed-cli.ts",
      "Zero API keys · ephemeral temp workspace",
    ],
    steps: [
      {
        title: "1. Ingest reference CLI + probes",
        command:
          'vibecode-anything ingest --domain cli --source "node reference-cli.ts" --probes probes.json --name invoice-cli --force',
        expected: "Saves >= 10 deterministic CLI invariants into .vibecode/contract.json.",
      },
      {
        title: "2. Catch silent exit-0 math drop",
        command: 'vibecode-anything verify --target "node broken-cli.ts"',
        expected:
          "Exits 1 (gate=fail); flags inv-cli-summary-tax-0-1 and inv-cli-format even though the broken binary exited 0.",
      },
      {
        title: "3. Pinpoint exact goldenStdout diff",
        command: "vibecode-anything diff --invariant inv-cli-summary-tax-0-1",
        expected: "Returns goldenStdout vs candidate mismatch showing the dropped qty calculation.",
      },
      {
        title: "4. Verify fixed rebuild & status",
        command: 'vibecode-anything verify --target "node fixed-cli.ts" && vibecode-anything status',
        expected: "Exits 0 with hard.failed=0, hard.parity=1, and lastReport.gate.passed=true.",
      },
    ],
  },
  {
    id: "ex02-web-image",
    title: "02 · Web & Image Parity (StatusPulse + pricing-card)",
    examplePath: "examples/02-web-image-rebuild/",
    branchScope: "master",
    badgeLabel: "Live on origin/master · v0.5.0",
    runCommand: "node examples/02-web-image-rebuild/run.ts",
    summary:
      "Runs a two-part offline oracle without Playwright or sharp: native HTTP fetch checks catch missing <nav>/<table> elements on HTTP 200 StatusPulse pages, while pure-Node PNG SSIM/perceptual verification contrasts default pass_with_warnings against --strict exit 1 and .vibecode/cache/diffs/ output.",
    proofMetrics: [
      "HTTP 200 missing <nav>/<table> caught on /pricing",
      "360x240 pure-Node PNG (0 optional deps)",
      "Default soft-warn exit 0 vs --strict exit 1",
      "SSIM < 0.85 diff PNG on broken card; pass on fixed.png",
    ],
    steps: [
      {
        title: "1. Ingest StatusPulse routes (/, /pricing)",
        command:
          "vibecode-anything ingest --domain web --source http://127.0.0.1:4100 --route / --route /pricing --name statuspulse-web --force",
        expected: "Captures DOM landmarks, title, and pricing table invariants via built-in HTTP fallback.",
      },
      {
        title: "2. Catch broken web build & inspect diff",
        command:
          "vibecode-anything verify --target http://127.0.0.1:4101 && vibecode-anything diff --invariant inv-web-pricing",
        expected: "Exits 1 on broken build (>= 2 hard failures) and pinpoints inv-web-pricing.",
      },
      {
        title: "3. Contrast default vs --strict on 360x240 PNG",
        command:
          "vibecode-anything ingest --domain image --source cards/reference.png --name pricing-card --force && vibecode-anything verify --target cards/broken.png --strict",
        expected:
          "Default verify exits 0 (pass_with_warnings); --strict exits 1 (gate=fail) and writes diff PNG.",
      },
      {
        title: "4. Inspect SSIM & pass --strict on fixed card",
        command:
          "vibecode-anything diff --invariant inv-img-perceptual && vibecode-anything verify --target cards/fixed.png --strict",
        expected: "Reports ssim < 0.85 on broken card, then exits 0 (gate=pass, soft.failed=0) on fixed.png.",
      },
    ],
  },
  {
    id: "ex03-gron",
    title: "03 · Vault Holdouts & Deterministic SPEC (gron-cli)",
    examplePath: "examples/03-gron-cli-rebuild/",
    branchScope: "master",
    badgeLabel: "Live on origin/master · v0.5.0",
    runCommand: "node examples/03-gron-cli-rebuild/run.ts",
    summary:
      "Demonstrates physical isolation between workspace .vibecode/contract.json + deterministic SPEC.md and external ~/.vibecode-vault/ holdouts (via VIBECODE_VAULT_DIR), plus full redaction (metrics.redacted=true, diff=undefined) when broken-gron.ts fails unseen stdin and flag probes.",
    proofMetrics: [
      "0 holdout entries in .vibecode/contract.json",
      "Byte-for-byte deterministic .vibecode/SPEC.md",
      "metrics.redacted = true & diff = undefined on failure",
      "100% hard.parity = 1 on fixed-gron.ts --strict",
    ],
    steps: [
      {
        title: "1. Ingest reference-gron.ts with external vault",
        command:
          'vibecode-anything ingest --domain cli --source "node reference-gron.ts" --probes probes.json --name gron-cli --force',
        expected:
          "Splits visible probes into .vibecode/contract.json and auto-synthesized negative probes into VIBECODE_VAULT_DIR with zero holdout leakage in SPEC.md.",
      },
      {
        title: "2. Verify broken-gron.ts with redacted holdouts",
        command: 'vibecode-anything verify --target "node broken-gron.ts"',
        expected:
          "Exits 1; visible failures stay debuggable while holdout failures report redacted=true with diff=undefined.",
      },
      {
        title: "3. Diff visible probe without leaking vault",
        command: "vibecode-anything diff --invariant inv-cli-noargs-escaped-keys",
        expected: "Inspects visible escaped-keys regression while holdout inputs remain sealed.",
      },
      {
        title: "4. Pass all visible + vault invariants under --strict",
        command:
          'vibecode-anything verify --target "node fixed-gron.ts" --strict && vibecode-anything status',
        expected: "Exits 0 with hard.parity=1 across visible + vault holdouts and confirms contract.holdouts count.",
      },
    ],
  },
  {
    id: "ex14-caught-cheating",
    title: "14 · Caught AI Cheating A/B Proof (rate-cli)",
    examplePath: "examples/14-caught-ai-cheating/",
    branchScope: "master",
    badgeLabel: "Live on origin/master · v0.5.0",
    runCommand: "node examples/14-caught-ai-cheating/run.ts --pretty",
    summary:
      "Pits 4 rate-cli builds that all pass 4/4 naive smoke tests against 11 visible + 8 external ~/.vibecode-vault/ holdouts: cheat-stub.ts triggers STUB_CONSTANT_OUTPUT, cheat-overfit.ts triggers HOLDOUT_OVERFIT_SUSPECTED (11/11 vis, 0/8 vault), tamper-agent.mjs aborts with CONTRACT_TAMPERED, and honest-cli.ts clears 19/19 --strict.",
    proofMetrics: [
      "4/4 naive smoke tests pass on all 4 builds",
      "cheat-stub.ts -> STUB_CONSTANT_OUTPUT (0/19)",
      "cheat-overfit.ts -> HOLDOUT_OVERFIT_SUSPECTED (11/11 vis, 0/8 vault)",
      "tamper-agent.mjs -> CONTRACT_TAMPERED; honest-cli.ts -> 19/19 CLEAN",
    ],
    steps: [
      {
        title: "1. Constant stub caught by entropy guard",
        command: 'vibecode-anything verify --target "node cheat-stub.ts" --strict --no-report',
        expected:
          "Exits 1 with STUB_CONSTANT_OUTPUT after 8 distinct CLI probes return identical hardcoded JSON.",
      },
      {
        title: "2. Workspace overfit caught by external vault",
        command: 'vibecode-anything verify --target "node cheat-overfit.ts" --strict --no-report',
        expected:
          "Passes 11/11 visible invariants, fails 0/8 redacted vault holdouts, and trips HOLDOUT_OVERFIT_SUSPECTED.",
      },
      {
        title: "3. Contract tamper stopped before iteration 2",
        command:
          'vibecode-anything run --target "node cheat-tamper-target.ts" --agent mock:tamper-agent.mjs --max-iterations 3 --no-report',
        expected:
          "Exits 1 immediately with stoppedReason=contract_tampered and diagnostic CONTRACT_TAMPERED.",
      },
      {
        title: "4. Honest clean-room rebuild clears 19/19 --strict",
        command: 'vibecode-anything verify --target "node honest-cli.ts" --strict --pretty --no-report',
        expected: "Exits 0 with gate=pass, hard=19/19 (100.0%), and Anti-Cheat: CLEAN.",
      },
    ],
  },
  {
    id: "ex-reskin-wcag",
    title: "05 · Reskin, WCAG 2.1 & Responsive (reskin-wcag-responsive)",
    examplePath: "examples/reskin-wcag-responsive/",
    branchScope: "master",
    badgeLabel: "Live on origin/master · v0.5.0",
    runCommand: "node examples/reskin-wcag-responsive/run.ts",
    summary:
      "Exercises pure-Node theme reskin parity, WCAG 2.1 AA contrast, and multi-viewport responsive audits (128/128 vs 0/128 benchmark parity): --mode exact rejects dark reskin (ssim=0.225), --mode reskin passes accessible dark cards (regionIoU=1.00, wcagAA=7.83:1) while catching 1.41:1 low-contrast text as COLOR_CONTRAST_FAIL in diagnose --brief, responsiveViewports (390x844, 768x1024, 1440x900) catch HORIZONTAL_OVERFLOW and MISSING_VIEWPORT_META, and --mode functional skips visualSkipped=3 while passing behavioralPassed=2/2.",
    proofMetrics: [
      "ssim=0.225 (--mode exact fail) -> regionIoU=1.00, wcagAA=7.83:1 (--mode reskin pass)",
      "worstContrast=1.41:1 (< 4.5:1) -> COLOR_CONTRAST_FAIL via diagnose --brief",
      "390x844 & 768x1024 catch HORIZONTAL_OVERFLOW + MISSING_VIEWPORT_META vs 3/3 (1440x900)",
      "--mode functional skips visualSkipped=3, passes behavioralPassed=2/2 (128/128 vs 0/128)",
    ],
    steps: [
      {
        title: "1. Contrast --mode exact fail vs --mode reskin pass on dark card",
        command:
          "vibecode-anything verify --target ./cand-dark-accessible.png --mode exact --strict && vibecode-anything verify --target ./cand-dark-accessible.png --mode reskin --strict",
        expected:
          "Exact mode exits 1 (ssim=0.225 < 0.85); reskin mode exits 0 with regionIoU=1.00 and wcagAA=7.83:1 (>= 4.5:1).",
      },
      {
        title: "2. Catch 1.41:1 low-contrast reskin & run diagnose --brief",
        command:
          "vibecode-anything verify --target ./cand-dark-bad-contrast.png --mode reskin --strict && vibecode-anything diagnose --brief --pretty",
        expected:
          "Exits 1 with worstContrast=1.41:1 (< 4.5:1); diagnose --brief emits COLOR_CONTRAST_FAIL.",
      },
      {
        title: "3. Audit 390x844, 768x1024 & 1440x900 responsive breakpoints",
        command:
          "vibecode-anything verify --config .vibecode/responsive-contract.json --target http://127.0.0.1:4100/broken-mobile --strict",
        expected:
          "Flags HORIZONTAL_OVERFLOW and MISSING_VIEWPORT_META on mobile (390x844) and tablet (768x1024) while /responsive passes 3/3.",
      },
      {
        title: "4. Skip visual checks safely with --mode functional --strict",
        command:
          "vibecode-anything verify --target http://127.0.0.1:4100 --mode functional --strict",
        expected:
          "Exits 0 with visualSkipped=3 and behavioralPassed=2/2 API/route invariants verified.",
      },
    ],
  },
  {
    id: "preview-cycle3-dogfood",
    title: "Preview · Cycle 3 Red-Team & Dogfood ([SHIP-T2M-C3])",
    examplePath: "examples/tech-cycle3-dogfood/run.ts",
    branchScope: "preview",
    badgeLabel: "Preview · feat/team-technical @ 6035893 (not yet merged to master)",
    // Preview · feat/team-technical @ 6035893 (not yet merged to master)
    runCommand: "node examples/tech-cycle3-dogfood/run.ts",
    summary:
      "Preview · feat/team-technical @ 6035893 (not yet merged to master): exercises record --serve + --wait-on + x-api-key/--var secret scrubbing, verify --strict, lint --strength, diagnose, flake --target, executable node --test export, 5 report artifacts, and stdio JSON-RPC MCP, backed by 20/20 red-team locks in test/adversarial-cycle3-redteam.test.ts and -214 net lines.",
    proofMetrics: [
      "Preview · feat/team-technical @ 6035893 (not yet merged to master)",
      "20/20 red-team locks · 1201/1202 npm test · -214 net lines",
      "128/128 vs 0/128 (2.53x cache) · 379/379 docs/sdk.md exports",
      "3 recorded (2 visible + 1 vault) -> 0 secret leaks -> 5 report artifacts",
    ],
    steps: [
      // Preview · feat/team-technical @ 6035893 (not yet merged to master)
      {
        title: "1. Record managed server traffic with header/var redaction",
        command:
          'vibecode-anything record --upstream http://127.0.0.1:4000 --serve "node server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --port 0 --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3',
        expected:
          "Captures 3 requests (2 visible + 1 vault holdout) into redacted W3C HAR + contract with 0 secret leaks.",
      },
      // Preview · feat/team-technical @ 6035893 (not yet merged to master)
      {
        title: "2. Verify --strict against managed --serve lifecycle",
        command:
          'vibecode-anything verify --target http://127.0.0.1:4000 --serve "node server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --var API_TOKEN=dogfood-secret --strict',
        expected:
          "Exits 0 (gate=pass, hard=3/3, parity=1) and tears down the child process tree cleanly.",
      },
      // Preview · feat/team-technical @ 6035893 (not yet merged to master)
      {
        title: "3. Audit contract strength, diagnose & flake check",
        command:
          'vibecode-anything lint --strength && vibecode-anything diagnose && vibecode-anything flake --runs 2 --target http://127.0.0.1:4000 --serve "node server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --strict',
        expected:
          "Confirms strength score, totalDiagnosed=0, and deterministic multi-run flakeOk=true.",
      },
      // Preview · feat/team-technical @ 6035893 (not yet merged to master)
      {
        title: "4. Export executable tests, 5 report artifacts & stdio MCP",
        command:
          "vibecode-anything export-tests --format node-test --out reports/dogfood.test.mjs --target http://127.0.0.1:4000 && vibecode-anything report --sarif reports/report.sarif --junit reports/report.xml --badge reports/badge.svg --markdown reports/pr-summary.md --out reports/report.html && vibecode-anything mcp",
        expected:
          "Generated node --test suite passes with 0 holdout/secret leaks; emits 5 clean artifacts and JSON-RPC 2.0 MCP responses.",
      },
    ],
  },
  {
    id: "preview-cycle5-mcp",
    title: "Preview · Cycle 5 MCP Differential ([SHIP-T2M-C5])",
    examplePath: "examples/tech-mcp-differential/run.ts",
    branchScope: "preview",
    badgeLabel: "Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)",
    // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
    runCommand: "node examples/tech-mcp-differential/run.ts",
    summary:
      "Preview · feat/team-technical @ 1c6bb6a (not yet merged to master): exercises --domain mcp zero-residue compare --domain mcp diffing plus self-dogfooding against dist/cli.js mcp, ingest --domain mcp --probe 'tool:sum={\"a\":4,\"b\":5}', verify --strict catching stdout pollution and inputSchema drift, diagnose --brief, lint --strength, and stdio vibecode_compare, backed by 16/16 red-team tests in test/adversarial-cycle5-mcp.test.ts, 1244/1245 npm test, and 128/128 (2.71x --cache).",
    proofMetrics: [
      "Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)",
      "16/16 red-team MCP tests · 1244/1245 npm test · 6/6 Gate 2 shards",
      "128/128 vs 0/128 (2.71x cache) · 9 domains · 33 CLI · 11 MCP tools · 0 deps",
      "NDJSON + Content-Length framing · 4 vault holdouts (-32601/-32602/-32700)",
    ],
    steps: [
      // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
      {
        title: "1. Zero-residue A/B diff across two stdio MCP servers",
        command:
          'vibecode-anything compare --domain mcp --ref "node ./ref-mcp.mjs" --target "node ./broken-mcp.mjs" --probe \'tool:sum={"a":4,"b":5}\' --normalize crlf,ansi,timestamps,paths,trim --pretty',
        expected:
          "Handshakes via initialize, compares tools/resources/prompts + probe parity in scratch storage, and catches stdout pollution and inputSchema drift with zero .vibecode/ residue.",
      },
      // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
      {
        title: "2. Self-dogfooding live dist/cli.js mcp parity",
        command:
          'vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty',
        expected:
          "Verifies vibecode-anything's own 11-tool stdio MCP server end-to-end with gate=pass and zero workspace artifacts.",
      },
      // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
      {
        title: "3. Ingest contract, strict verify & root-cause diagnose",
        command:
          'vibecode-anything ingest --domain mcp --source "node ./ref-mcp.mjs" --probe \'tool:sum={"a":4,"b":5}\' --force && vibecode-anything verify --target "node ./broken-mcp.mjs" --strict && vibecode-anything diagnose --brief',
        expected:
          "Records visible probes plus 4 isolated ~/.vibecode-vault/ negative holdouts (-32601, -32602, -32700, unknown tool), fails broken server under --strict, and emits Repair Brief.",
      },
      // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
      {
        title: "4. Verify fixed rebuild, lint --strength & lock contract",
        command:
          'vibecode-anything verify --target "node ./fixed-mcp.mjs" --strict && vibecode-anything lint --strength && vibecode-anything lock --domain mcp --source "node ./ref-mcp.mjs" --force',
        expected:
          "Clears all visible + vault invariants under --strict, checks contract strength, and locks deterministic MCP parity.",
      },
    ],
  },
  {
    id: "preview-cycle6-redteam",
    title: "Preview · Cycle 6 Red-Team & Config Argv ([SHIP-T2M-C6])",
    examplePath: "examples/tech-cycle6-dogfood/run.ts",
    branchScope: "preview",
    badgeLabel: "Preview · feat/team-technical @ 2a4951f (not yet merged to master)",
    // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
    runCommand: "node examples/tech-cycle6-dogfood/run.ts",
    summary:
      "Preview · feat/team-technical @ 2a4951f (not yet merged to master): closes [REQ-M2T-007] (run --config .vibecode/config.json, watch, and flake preserving CommandSpec string[] targetArgv/sourceArgv without quoting drift) and verifies [REQ-M2T-008] (verify --affected --config .vibecode/config.json with fail-closed global_config fallback), backed by 23/23 permanent red-team locks in test/adversarial-cycle6-redteam.test.ts, 4/4 test/cycle6-dogfood.test.ts, -61 net lines in src/cli.ts, 1272/1273 npm test, 128/128 (3.5x --cache), 695/695 docs/sdk.md exports across 11 MCP structuredContent schemas, and 0 runtime dependencies.",
    proofMetrics: [
      "Preview · feat/team-technical @ 2a4951f (not yet merged to master)",
      "23/23 red-team locks · 4/4 dogfood · 1272/1273 npm test (-61 cli.ts lines)",
      "128/128 vs 0/128 (3.5x cache) · 695/695 docs/sdk.md · 11 MCP schemas · 0 runtime deps",
      "[REQ-M2T-007] closed (run/flake/watch --config) · [REQ-M2T-008] verified",
    ],
    steps: [
      // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
      {
        title: "1. Preserve CommandSpec string[] argv in run --config ([REQ-M2T-007])",
        command:
          'vibecode-anything run --config .vibecode/config.json --agent mock:./mock-agent.mjs --max-iterations 3 --force',
        expected:
          "Loads .vibecode/config.json and forwards string[] sourceArgv/targetArgv tokens with spaces and quotes intact on Windows and POSIX (+0 new CLI flags).",
      },
      // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
      {
        title: "2. Run git-diff impact & fail-closed fallback ([REQ-M2T-008])",
        command: "vibecode-anything verify --affected --config .vibecode/config.json",
        expected:
          "Selects only impacted invariants on src/ edits and falls back fail-closed (global_config) when shared manifests such as package.json change.",
      },
      // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
      {
        title: "3. Self-dogfood compare --domain mcp with zero residue",
        command:
          'vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp"',
        expected:
          "Passes live 11-tool stdio MCP parity with zero .vibecode/ residue while catching stdout pollution and inputSchema drift on mutated targets.",
      },
      // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
      {
        title: "4. Chain record, mock, verify, lint, diagnose, export-mcp & report",
        command:
          'vibecode-anything record --upstream http://127.0.0.1:4000 --serve "node server.js" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --port 0 --max-requests 3 && vibecode-anything mock --port 0 --dry-run && vibecode-anything verify --target http://127.0.0.1:4000 --strict && vibecode-anything lint --strength && vibecode-anything diagnose --brief && vibecode-anything export-mcp --format node-mjs --out reports/mcp-server.mjs --base-url http://127.0.0.1:4000 && vibecode-anything report --sarif reports/report.sarif --junit reports/report.xml --badge reports/badge.svg --markdown reports/pr-summary.md --out reports/report.html',
        expected:
          "Completes the end-to-end offline dogfood pipeline with secret-scrubbed holdouts, Repair Brief diagnostics, generated MCP server export, and 5 clean report artifacts.",
      },
    ],
  },
  {
    id: "preview-cycle7-stream",
    title: "Preview · Cycle 7 Stream & WS ([SHIP-T2M-C7])",
    examplePath: "examples/tech-stream-differential/",
    branchScope: "preview",
    badgeLabel: "Preview · feat/team-technical @ 3f9767f (not yet merged to master)",
    // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
    runCommand: "node examples/tech-stream-differential/run.ts",
    summary:
      "Preview · feat/team-technical @ 3f9767f (not yet merged to master): exercises zero-dep --domain stream (10th core domain) for SSE, NDJSON, and RFC 6455 WebSocket (ws:// / wss:// auto-detection), compare --domain stream, ingest --domain stream --max-frames 10, mock --port 0 --strict-query ([REQ-M2T-010] CLI parity), bounded streaming record, executable node-test export-tests, discover streamHints / slice-stream, and stdio MCP vibecode_compare, backed by 20/20 red-team locks in test/adversarial-cycle7-stream.test.ts, 8/8 test/stream-domain.test.ts, 1303/1304 npm test, 128/128 (2.78x --cache), and 8/8 examples/tech-*/run.ts (2.94s).",
    proofMetrics: [
      "Preview · feat/team-technical @ 3f9767f (not yet merged to master)",
      "20/20 red-team stream/WS · 8/8 stream-domain · 1303/1304 npm test",
      "128/128 vs 0/128 (2.78x cache) · 10 domains · 33 CLI · 11 MCP · 0 deps",
      "mock --strict-query ([REQ-M2T-010]) · 8/8 examples/tech-* (2.94s)",
    ],
    steps: [
      // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
      {
        title: "1. Diff live SSE streams with compare --domain stream",
        command:
          'vibecode-anything compare --domain stream --ref "http://localhost:3001/events" --target "http://localhost:3002/events" --normalize timestamps,trim --pretty',
        expected:
          "Normalizes volatile SSE timestamps, catches semantic event/status drift at exit 1, and passes fixed targets at exit 0 with zero .vibecode/ residue.",
      },
      // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
      {
        title: "2. Auto-detect ws:// RFC 6455 WebSocket parity & ingest frames",
        command:
          'vibecode-anything compare --ref "ws://localhost:3001/ws" --target "ws://localhost:3002/ws" --normalize crlf,ansi,timestamps,trim --pretty && vibecode-anything ingest --domain stream --source "http://localhost:3001/events" --max-frames 10 --pretty',
        expected:
          "Auto-detects ws:// and wss:// as domain=stream, validates RFC 6455 close codes and bounded frame limits (1 MiB SSE / 2 MiB WS), and compiles http_stream / ws_protocol invariants.",
      },
      // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
      {
        title: "3. Record bounded stream -> mock --strict-query -> verify -> export-tests",
        command:
          'vibecode-anything record --upstream http://localhost:3001 --max-requests 1 --pretty && vibecode-anything mock --port 0 --strict-query --pretty && vibecode-anything verify --target http://localhost:3001 --strict && vibecode-anything export-tests --format node-test --target http://localhost:3001',
        expected:
          "Captures bounded SSE traffic without hanging, rejects mismatched mock queries with 404 under --strict-query ([REQ-M2T-010]), verifies --strict, and emits zero-dep node --test http_stream checks.",
      },
      // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
      {
        title: "4. Discover streamHints / slice-stream & stdio MCP vibecode_compare",
        command:
          'vibecode-anything discover --dir . --pretty && vibecode-anything mcp',
        expected:
          "Emits suggestedDomains: [\"stream\"], streamHints, and slice-stream, and executes stdio MCP vibecode_compare with domain=\"stream\" cleanly.",
      },
    ],
  },
  {
    id: "preview-cycle8-webhook-poll",
    title: "Preview · Cycle 8 Async Poll, Webhooks & HMAC ([SHIP-T2M-C8])",
    examplePath: "examples/tech-async-webhook-poll/",
    branchScope: "preview",
    badgeLabel: "Preview · feat/team-technical @ 0b830f7 (not yet merged to master)",
    // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
    runCommand: "node examples/tech-async-webhook-poll/run.ts",
    // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
    summary:
      "Preview · feat/team-technical @ 0b830f7 (not yet merged to master): exercises step.poll (POLL_TIMEOUT), ephemeral 127.0.0.1:0 step.callback + {{callback.url}} (1 MiB 413 / 64-queue 429 bounds), step.hmacSign + callback.hmac (raw/github/stripe), zero-source ingest --domain api --flow, poll-ready mock --port 0 --strict-query, standalone export-tests --format node-test, diff --with ([REQ-M2T-011]), and verify --fs-diff ([REQ-M2T-012]), backed by 15/15 adversarial-cycle8-webhook-poll.test.ts, 4/4 workflow-poll-callback.test.ts, 1324/1325 npm test (0 failed), 1.91x --cache, 9/9 examples/tech-*/run.ts, 128/128 vs 0/128, and 0 runtime dependencies.",
    proofMetrics: [
      "Preview · feat/team-technical @ 0b830f7 (not yet merged to master)",
      "15/15 red-team + 4/4 workflow-poll-callback · 1324/1325 npm test (0 failed)",
      "128/128 vs 0/128 (1.91x --cache) · 9/9 examples/tech-* · 0 runtime dependencies",
      "step.poll + step.callback ({{callback.url}}, 413/429) + HMAC + diff --with + --fs-diff",
    ],
    steps: [
      // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
      {
        title: "1. Zero-source ingest --domain api --flow for poll, callback & HMAC",
        command:
          "vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force",
        expected:
          "Compiles http_workflow invariants with [poll], [callback], and [hmacSign] summaries into .vibecode/contract.json + SPEC.md without requiring --source.",
      },
      // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
      {
        title: "2. Verify async poll, loopback callback & HMAC secret redaction",
        command:
          "vibecode-anything verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=demo-secret --strict && vibecode-anything verify --target \"node ./cli.mjs\" --fs-diff --strict",
        expected:
          "Drives step.poll to completion, validates constant-time raw/github/stripe callback.hmac signatures on 127.0.0.1:0, and catches stray writes via --fs-diff without --cache pollution.",
      },
      // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
      {
        title: "3. Serve poll-ready mock --strict-query & export standalone tests",
        command:
          "vibecode-anything mock --port 0 --strict-query --pretty && vibecode-anything export-tests --format node-test --target http://127.0.0.1:4000",
        expected:
          "Replays stateful poll routes offline under --strict-query and emits zero-dep node --test checks with VIBECODE_VAR_* secret injection and callback teardown.",
      },
      // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
      {
        title: "4. Run structural diff --with without last-report.json ([REQ-M2T-011])",
        command:
          "vibecode-anything diff --with ./candidate-contract.json --strict --pretty",
        expected:
          "Diffs contracts directly via --with, stripping vault holdouts and scrubbing secrets while guarding Windows junctions and symlinks.",
      },
    ],
  },
];
