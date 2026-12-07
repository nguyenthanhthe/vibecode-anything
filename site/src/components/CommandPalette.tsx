import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bug,
  Check,
  Compass,
  Copy,
  Search,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { DOMAIN_SCENARIOS, type DomainKey } from "../data/playgroundData";
import { CACHE_BENCHMARK, TOTAL_MUTANTS } from "../data/benchmarkData";
import type { WorkbenchTabId } from "../data/workbenchData";
import type { CaseStudyId } from "../data/caseStudiesData";
import type { ReportTabId } from "../data/reportExplorerData";
import type { GoldfishLoopId } from "../data/goldfishMcpData";
import type { MultiDomainMatrixId } from "../data/multiDomainMatrixData";
import type { ComparisonId } from "../data/comparisonsData";

interface CommandItem {
  id: string;
  group: "Navigation" | "Oracle Simulation" | "Shader & Motion" | "Quick-Copy CLI";
  label: string;
  detail: string;
  keywords: string;
  copyText?: string;
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigateSection: (selector: string) => void;
  heroBugInjected: boolean;
  onToggleHeroBug: () => void;
  forceSvgFallback: boolean;
  onToggleShaderFallback: () => void;
  smoothScrollEnabled: boolean;
  onToggleSmoothScroll: () => void;
  onSelectPlaygroundDomain: (domain: DomainKey, injectBug?: boolean, run?: boolean) => void;
  onSelectWorkbenchTab?: (tab: WorkbenchTabId) => void;
  onSelectCaseStudy?: (caseId: CaseStudyId) => void;
  onSelectReportTab?: (tab: ReportTabId) => void;
  onSelectLoopMode?: (id: GoldfishLoopId) => void;
  onSelectMatrixMode?: (id: MultiDomainMatrixId) => void;
  onSelectCompare?: (id: ComparisonId) => void;
}

export function CommandPalette({
  open,
  onClose,
  onNavigateSection,
  heroBugInjected,
  onToggleHeroBug,
  forceSvgFallback,
  onToggleShaderFallback,
  smoothScrollEnabled,
  onToggleSmoothScroll,
  onSelectPlaygroundDomain,
  onSelectWorkbenchTab,
  onSelectCaseStudy,
  onSelectReportTab,
  onSelectLoopMode,
  onSelectMatrixMode,
  onSelectCompare,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const skipRestoreFocusRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const navigateToSection = (selector: string) => {
    skipRestoreFocusRef.current = true;
    onNavigateSection(selector);
    onClose();
  };

  const copyCommand = (id: string, cmd: string) => {
    setCopiedId(id);
    try {
      void navigator.clipboard?.writeText(cmd)?.catch(() => {});
    } catch {
      // Clipboard may be unavailable in headless mode
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId(null);
    }, 1400);
  };

  const items = useMemo<CommandItem[]>(
    () => [
      // Navigation
      {
        id: "nav-hero",
        group: "Navigation",
        label: "Jump to Differential Oracle Hero",
        detail: "3D WebGL dual-lattice shader & live bug morph",
        keywords: "hero 3d webgl top home",
        action: () => navigateToSection("#hero"),
      },
      {
        id: "nav-quickstart",
        group: "Navigation",
        label: "Jump to 60-Second Role Quickstart",
        detail: "Brownfield Test, API + Mock, AI Holdout Gate, Android ADB",
        keywords: "quickstart preset copy brownfield test android adb mock",
        action: () => navigateToSection("#quickstart"),
      },
      {
        id: "nav-pipeline",
        group: "Navigation",
        label: "Jump to 5-Stage Pipeline & Node Graph",
        detail: "Ingest -> Contract -> Build -> Oracle -> Proof",
        keywords: "pipeline architecture ingestor reporter graph",
        action: () => navigateToSection("#pipeline"),
      },
      {
        id: "nav-visual-arch",
        group: "Navigation",
        label: "Jump to Visual Proof Architecture Diagrams",
        detail: "5 v0.5.0 GA diagrams + 8 feat/team-technical [SHIP-T2M-C1..C8] previews",
        keywords: "diagram svg architecture capabilities reskin wcag spatial record mock mcp redteam config stream ws webhook poll hmac preview",
        action: () => navigateToSection("#visual-architecture"),
      },
      {
        id: "nav-caught-cheating",
        group: "Navigation",
        label: "Jump to Caught-AI-Cheating A/B Proof",
        detail: "STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED & CONTRACT_TAMPERED",
        keywords: "caught cheating stub overfit tamper vault example 14",
        action: () => navigateToSection("#caught-cheating"),
      },
      {
        id: "nav-case-studies",
        group: "Navigation",
        label: "Jump to Reproducible Case Studies",
        detail: "Offline walkthroughs: 01 CLI, 02 Web/Image, 03 gron, 14 Anti-Cheat, 05 Reskin/WCAG, Cycle 3, Cycle 5 MCP, Cycle 6, Cycle 7 Stream & Cycle 8 Async Poll Previews",
        keywords: "case studies walkthrough examples offline repro cli web image gron reskin wcag responsive dogfood mcp cycle6 cycle7 cycle8 redteam config argv stream ws webhook poll hmac",
        action: () => navigateToSection("#case-studies"),
      },
      {
        id: "nav-case-ex01",
        group: "Navigation",
        label: "Case Study: 01 CLI Rebuild (invoice-cli)",
        detail: "examples/01-cli-rebuild/ — exit-0 qty multiplier regression caught via diff",
        keywords: "case study 01 cli invoice rebuild diff",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("ex01-cli");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-ex14",
        group: "Navigation",
        label: "Case Study: 14 Caught AI Cheating (rate-cli)",
        detail: "examples/14-caught-ai-cheating/ — 3 fake greens vs 1 honest 19/19 rebuild",
        keywords: "case study 14 caught cheating rate cli stub overfit tamper",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("ex14-caught-cheating");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-ex-reskin-wcag",
        group: "Navigation",
        label: "Case Study: 05 Reskin, WCAG 2.1 & Responsive",
        detail: "examples/reskin-wcag-responsive/run.ts — #case=ex-reskin-wcag (--mode reskin, 7.83:1 AA, 390x844/768x1024/1440x900)",
        keywords: "case study 05 reskin wcag aa aaa contrast responsive 390x844 spatial heatmap",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("ex-reskin-wcag");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-preview-dogfood",
        group: "Navigation",
        label: "Case Study: Preview Cycle 3 Dogfood (feat/team-technical @ 6035893)",
        detail: "Preview · feat/team-technical @ 6035893 (not yet merged to master) — red-team & record --serve dogfood",
        keywords: "case study preview cycle3 dogfood redteam feat/team-technical record serve",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("preview-cycle3-dogfood");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-preview-mcp",
        group: "Navigation",
        label: "Case Study: Preview Cycle 5 MCP (feat/team-technical @ 1c6bb6a)",
        detail: "Preview · feat/team-technical @ 1c6bb6a (not yet merged to master) — --domain mcp differential engine",
        keywords: "case study preview cycle5 mcp protocol compare feat/team-technical 1c6bb6a",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("preview-cycle5-mcp");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-preview-cycle6",
        group: "Navigation",
        label: "Case Study: Preview Cycle 6 Red-Team & Config Argv (feat/team-technical @ 2a4951f)",
        detail: "Preview · feat/team-technical @ 2a4951f (not yet merged to master) — 23/23 red-team locks & CommandSpec argv",
        keywords: "case study preview cycle6 redteam config argv feat/team-technical 2a4951f",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("preview-cycle6-redteam");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-preview-cycle7",
        group: "Navigation",
        label: "Case Study: Preview Cycle 7 Stream & WS (feat/team-technical @ 3f9767f)",
        detail: "Preview · feat/team-technical @ 3f9767f (not yet merged to master) — examples/tech-stream-differential/run.ts (--domain stream & mock --strict-query)",
        keywords: "case study preview cycle7 stream ws sse ndjson mock strict-query feat/team-technical 3f9767f",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("preview-cycle7-stream");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-case-preview-cycle8",
        group: "Navigation",
        label: "Case Study: Preview Cycle 8 Async Poll, Webhooks & HMAC (feat/team-technical @ 0b830f7)",
        detail: "Preview · feat/team-technical @ 0b830f7 (not yet merged to master) — examples/tech-async-webhook-poll/run.ts (step.poll, step.callback & HMAC)",
        keywords: "case study preview cycle8 async poll webhook callback hmac ingest flow diff with fs-diff feat/team-technical 0b830f7",
        action: () => {
          if (onSelectCaseStudy) {
            skipRestoreFocusRef.current = true;
            onSelectCaseStudy("preview-cycle8-webhook-poll");
            onClose();
          } else {
            navigateToSection("#case-studies");
          }
        },
      },
      {
        id: "nav-demo",
        group: "Navigation",
        label: "Open Live Visual Proof Report (/demo/)",
        detail: "Interactive Before/After PNG split slider & redacted holdouts",
        keywords: "demo report html visual proof slider before after",
        action: () => {
          skipRestoreFocusRef.current = true;
          window.location.assign(`${import.meta.env.BASE_URL}demo/`);
          onClose();
        },
      },
      {
        id: "nav-playground",
        group: "Navigation",
        label: "Jump to Live Differential Oracle Playground",
        detail: `${DOMAIN_SCENARIOS.length} domains, side-by-side diffs & visual parity slider`,
        keywords: "playground oracle diff slider live test android",
        action: () => navigateToSection("#playground"),
      },
      {
        id: "nav-benchmarks",
        group: "Navigation",
        label: `Jump to ${TOTAL_MUTANTS}/${TOTAL_MUTANTS} Benchmark Arena`,
        detail: `${TOTAL_MUTANTS}/${TOTAL_MUTANTS} subtle bugs caught vs 0/${TOTAL_MUTANTS} naive + ${CACHE_BENCHMARK.speedup.toFixed(2)}x cache`,
        keywords: `benchmark ${TOTAL_MUTANTS} cache speedup anticheat holdout`,
        action: () => navigateToSection("#benchmarks"),
      },
      {
        id: "nav-terminal",
        group: "Navigation",
        label: "Jump to Interactive CLI Terminal",
        detail: "Run simulated vibecode ingest / verify / diff / doctor",
        keywords: "terminal cli shell sandbox",
        action: () => navigateToSection("#terminal"),
      },
      {
        id: "nav-workbench-config",
        group: "Navigation",
        label: "Workbench: .vibecode/config.json Builder",
        detail: "Build CommandSpec argv arrays & strict/fsDiff/noDefaultProbes config",
        keywords: "workbench config json argv presets test android",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("config");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-exporters",
        group: "Navigation",
        label: "Workbench: 12 Zero-Dep Exporters",
        detail: "Inspect export-tests, export-ci, export-schema, export-mcp, export-har & vault stripping",
        keywords: "workbench exporters openapi graphql k6 zod mcp server har",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("exporters");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-ci",
        group: "Navigation",
        label: "Workbench: CI Parity Gate & Remediation",
        detail: "Generate GitHub Action YAML + diff/diagnose/flake/lint loop",
        keywords: "workbench ci action yml sarif junit diff diagnose flake lint",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("ci-gate");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-mock-lint",
        group: "Navigation",
        label: "Workbench: Mock Server & Strength Lint",
        detail: "11 API spec/trace ingestors, mock --dry-run, lint --strength & 7-check doctor",
        keywords: "workbench mock lint strength doctor openapi asyncapi proto openrpc graphql postman insomnia bruno curl har",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("mock-lint");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-sdk-plugins",
        group: "Navigation",
        label: "Workbench: Legacy Lock, Merge & Plugin SDK",
        detail: "discover, lock --check, merge --dry-run, --slice, --plugin & TypeScript SDK",
        keywords: "workbench sdk plugins discover lock check merge slice concurrency",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("sdk-plugins");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-watch-import",
        group: "Navigation",
        label: "Workbench: Brownfield Import & Smart Watch",
        detail: "--from-tests, fixtures rollback, --fs-diff, --affected, watch --smart & diagnose/flake",
        keywords: "workbench watch import from-tests fixtures fs-diff affected smart diagnose flake",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("watch-import");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-workbench-codegen-stack",
        group: "Navigation",
        label: "Workbench: Contract-to-Stack Codegen & Load",
        detail: "export-client, export-har, export-graphql, export-mcp, export-schema, export-server, export-load, export-docs & export-ci",
        keywords: "workbench codegen stack client har graphql mcp schema server load k6 node-bench docs llms-txt ci",
        action: () => {
          if (onSelectWorkbenchTab) {
            skipRestoreFocusRef.current = true;
            onSelectWorkbenchTab("codegen-stack");
            onClose();
          } else {
            navigateToSection("#workbench");
          }
        },
      },
      {
        id: "nav-report-explorer",
        group: "Navigation",
        label: "Jump to CLI Wizard & Report Explorer",
        detail: "8-domain CLI command builder + live SARIF, JUnit, badge & diagnose previews",
        keywords: "report explorer wizard cli domain lock ingest verify report sarif junit badge",
        action: () => navigateToSection("#report-explorer"),
      },
      {
        id: "nav-report-pass",
        group: "Navigation",
        label: "Report Explorer: Pass Parity (exit 0)",
        detail: "verify --strict --cache JSON report with clean antiCheat & redacted vault",
        keywords: "report explorer pass parity exit 0 cache vault",
        action: () => {
          if (onSelectReportTab) {
            skipRestoreFocusRef.current = true;
            onSelectReportTab("pass-parity");
            onClose();
          } else {
            navigateToSection("#report-explorer");
          }
        },
      },
      {
        id: "nav-report-cheat",
        group: "Navigation",
        label: "Report Explorer: Cheat Caught (exit 1)",
        detail: "HOLDOUT_OVERFIT_SUSPECTED / STUB_CONSTANT_OUTPUT redacted failure report",
        keywords: "report explorer cheat caught overfit stub tamper redacted",
        action: () => {
          if (onSelectReportTab) {
            skipRestoreFocusRef.current = true;
            onSelectReportTab("cheat-caught");
            onClose();
          } else {
            navigateToSection("#report-explorer");
          }
        },
      },
      {
        id: "nav-report-sarif",
        group: "Navigation",
        label: "Report Explorer: CI Artifacts (SARIF / JUnit / Badge)",
        detail: "report --sarif --junit --badge --markdown output previews",
        keywords: "report explorer ci sarif junit badge markdown",
        action: () => {
          if (onSelectReportTab) {
            skipRestoreFocusRef.current = true;
            onSelectReportTab("ci-sarif");
            onClose();
          } else {
            navigateToSection("#report-explorer");
          }
        },
      },
      {
        id: "nav-report-diagnose",
        group: "Navigation",
        label: "Report Explorer: Diagnose & Flake Triage",
        detail: "diagnose --brief Repair Brief + 3x3 heatmap + flake normalize hints",
        keywords: "report explorer diagnose brief flake triage normalize heatmap",
        action: () => {
          if (onSelectReportTab) {
            skipRestoreFocusRef.current = true;
            onSelectReportTab("diagnose-flake");
            onClose();
          } else {
            navigateToSection("#report-explorer");
          }
        },
      },
      {
        id: "nav-ecosystem",
        group: "Navigation",
        label: "Jump to Ecosystem & MCP Integration Hub",
        detail: "Claude Code, Cursor, Antigravity, Codex, MCP, GitHub Action, SDK",
        keywords: "ecosystem mcp claude cursor antigravity codex windsurf sdk action",
        action: () => navigateToSection("#ecosystem"),
      },
      {
        id: "nav-goldfish-loop",
        group: "Navigation",
        label: "Jump to Goldfish Loop & Stdio MCP Trace",
        detail: "Fresh-context run convergence, plateau/tamper halts & JSON-RPC 2.0 wire trace",
        keywords: "goldfish loop run mcp json-rpc trace plateau tamper vault",
        action: () => navigateToSection("#goldfish-loop"),
      },
      {
        id: "nav-loop-converge",
        group: "Navigation",
        label: "Goldfish Loop: Convergence (0 -> 100%)",
        detail: "examples/04-autonomous-run-loop & 38.0% -> 100.0% slice progression",
        keywords: "loop converge goldfish run mock-agent kvfmt pulseboard",
        action: () => {
          if (onSelectLoopMode) {
            skipRestoreFocusRef.current = true;
            onSelectLoopMode("converge-cli");
            onClose();
          } else {
            navigateToSection("#goldfish-loop");
          }
        },
      },
      {
        id: "nav-loop-plateau",
        group: "Navigation",
        label: "Goldfish Loop: Plateau & Quota Halts",
        detail: "isStagnant() plateauLimit: 3 & QUOTA_EXCEEDED_RE stop guards",
        keywords: "loop plateau quota halt stagnant runstopreason",
        action: () => {
          if (onSelectLoopMode) {
            skipRestoreFocusRef.current = true;
            onSelectLoopMode("halt-plateau");
            onClose();
          } else {
            navigateToSection("#goldfish-loop");
          }
        },
      },
      {
        id: "nav-loop-tamper",
        group: "Navigation",
        label: "Goldfish Loop: Anti-Tamper SHA-256 Guard",
        detail: "snapshotProtectedFiles() & CONTRACT_TAMPERED immediate abort",
        keywords: "loop tamper contract_tampered sha256 snapshotprotectedfiles",
        action: () => {
          if (onSelectLoopMode) {
            skipRestoreFocusRef.current = true;
            onSelectLoopMode("halt-tamper");
            onClose();
          } else {
            navigateToSection("#goldfish-loop");
          }
        },
      },
      {
        id: "nav-loop-mcp-trace",
        group: "Navigation",
        label: "Stdio MCP: JSON-RPC 2.0 Wire Trace",
        detail: "initialize (2025-06-18) -> tools/list (10) -> vibecode_verify -> resources/read",
        keywords: "loop mcp stdio json-rpc initialize tools call resources read",
        action: () => {
          if (onSelectLoopMode) {
            skipRestoreFocusRef.current = true;
            onSelectLoopMode("mcp-stdio-trace");
            onClose();
          } else {
            navigateToSection("#goldfish-loop");
          }
        },
      },
      {
        id: "nav-multidomain-matrix",
        group: "Navigation",
        label: "Jump to Multi-Domain Target-Map & Impact Matrix",
        detail: "--target-map, --var redaction, SSE/WS streams, WCAG reskin, perf_budget & --affected",
        keywords: "multidomain matrix target-map var stream ws perf reskin wcag affected plugins",
        action: () => navigateToSection("#multidomain-matrix"),
      },
      {
        id: "nav-matrix-target-map",
        group: "Navigation",
        label: "Matrix: --target-map & Secret-Safe --var",
        detail: "examples/multidomain-vars-uistates — cli/api/web/repo routing + [REDACTED_VAR]",
        keywords: "matrix target-map var redaction ui states static",
        action: () => {
          if (onSelectMatrixMode) {
            skipRestoreFocusRef.current = true;
            onSelectMatrixMode("target-map-vars");
            onClose();
          } else {
            navigateToSection("#multidomain-matrix");
          }
        },
      },
      {
        id: "nav-matrix-streams-ws",
        group: "Navigation",
        label: "Matrix: Stateful SSE / NDJSON & RFC 6455 WebSocket",
        detail: "examples/stateful-stream-ws — http_stream, ws_protocol & finallySteps cleanup",
        keywords: "matrix streams ws sse ndjson websocket finallysteps",
        action: () => {
          if (onSelectMatrixMode) {
            skipRestoreFocusRef.current = true;
            onSelectMatrixMode("streams-ws");
            onClose();
          } else {
            navigateToSection("#multidomain-matrix");
          }
        },
      },
      {
        id: "nav-matrix-perf-trends",
        group: "Navigation",
        label: "Matrix: perf_budget & status --trends",
        detail: "examples/perf-budget-and-trends — uncached p95Ms/maxBytes + trends.ndjson sparkline",
        keywords: "matrix perf budget trends sparkline p95 latency",
        action: () => {
          if (onSelectMatrixMode) {
            skipRestoreFocusRef.current = true;
            onSelectMatrixMode("perf-trends");
            onClose();
          } else {
            navigateToSection("#multidomain-matrix");
          }
        },
      },
      {
        id: "nav-matrix-reskin-wcag",
        group: "Navigation",
        label: "Matrix: --mode reskin WCAG 2.1 & Responsive Audit",
        detail: "examples/reskin-wcag-responsive — 4.5:1 AA / 7.0:1 AAA + 390x844/768x1024/1440x900",
        keywords: "matrix reskin wcag contrast responsive viewport functional",
        action: () => {
          if (onSelectMatrixMode) {
            skipRestoreFocusRef.current = true;
            onSelectMatrixMode("reskin-wcag");
            onClose();
          } else {
            navigateToSection("#multidomain-matrix");
          }
        },
      },
      {
        id: "nav-matrix-impact-plugins",
        group: "Navigation",
        label: "Matrix: --affected Impact, watch --smart & Plugins",
        detail: "66.7% reverse-import reduction, --concurrency 1..8 & builtin-svg-a11y",
        keywords: "matrix affected impact watch smart concurrency plugin",
        action: () => {
          if (onSelectMatrixMode) {
            skipRestoreFocusRef.current = true;
            onSelectMatrixMode("impact-plugins");
            onClose();
          } else {
            navigateToSection("#multidomain-matrix");
          }
        },
      },
      {
        id: "nav-comparisons",
        group: "Navigation",
        label: "Jump to Skeptical-Engineer Comparison Matrix",
        detail: "v0.5.0 GA tradeoffs vs self-tests, LLM-judge, E2E/snapshots, mocks, codegen & scripts",
        keywords: "comparisons tradeoffs skeptical self-tests llm-judge snapshot e2e mocks codegen scripts",
        action: () => navigateToSection("#comparisons"),
      },
      {
        id: "compare-self-tests",
        group: "Navigation",
        label: "Compare: vs. Agent-Written Workspace Tests",
        detail: "~/.vibecode-vault/ isolation, STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED & CONTRACT_TAMPERED",
        keywords: "compare self tests vitest jest pytest holdout vault overfit tamper",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("self-tests");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },
      {
        id: "compare-llm-judge",
        group: "Navigation",
        label: "Compare: vs. LLM-as-Judge & AI Eval Harnesses",
        detail: "0 LLM calls in verify, 128/128 vs 0/128, lint --strength & diagnose --brief",
        keywords: "compare llm judge promptfoo deepeval stochastic deterministic",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("llm-judge");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },
      {
        id: "compare-e2e-snapshot",
        group: "Navigation",
        label: "Compare: vs. Snapshots, Playwright & Chromatic/axe",
        detail: "--mode reskin regionIoU=1.00, pure-Node WCAG 2.1 AA/AAA & 390x844 responsive triage",
        keywords: "compare e2e snapshot playwright chromatic axe reskin wcag",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("e2e-snapshot");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },
      {
        id: "compare-api-mocks",
        group: "Navigation",
        label: "Compare: vs. Postman, Pact, WireMock & Prism",
        detail: "11 API formats, holdout-stripped mock, --target-map, http_stream & ws_protocol",
        keywords: "compare api mocks postman pact wiremock prism openapi asyncapi proto",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("api-mocks");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },
      {
        id: "compare-codegen",
        group: "Navigation",
        label: "Compare: vs. OpenAPI Generator, Orval & Quicktype",
        detail: "0 JVM, 12 stripped exporters & export-schema --strict __proto__ guards",
        keywords: "compare codegen openapi generator orval quicktype export-client export-schema",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("codegen");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },
      {
        id: "compare-scripts-fuzz",
        group: "Navigation",
        label: "Compare: vs. Hand-Rolled Scripts & PBT / Fuzzers",
        detail: "discover, lock --check SHA-256, verify --affected --target-map & confined --plugin .mjs",
        keywords: "compare scripts fuzz fast-check hypothesis lock check affected plugin",
        action: () => {
          if (onSelectCompare) {
            skipRestoreFocusRef.current = true;
            onSelectCompare("scripts-fuzz");
            onClose();
          } else {
            navigateToSection("#comparisons");
          }
        },
      },

      // Oracle Simulation
      {
        id: "sim-hero-bug",
        group: "Oracle Simulation",
        label: heroBugInjected ? "Hero: Verify Parity (Emerald Lock)" : "Hero: Inject Subtle Bug (Crimson Drift)",
        detail: "Morph the live 3D GLSL shader between parity lock and drift",
        keywords: "hero bug inject verify shader morph crimson emerald",
        action: () => {
          onToggleHeroBug();
          onClose();
        },
      },
      {
        id: "sim-play-cli",
        group: "Oracle Simulation",
        label: "Playground: Inject CLI qty Bug & Run Oracle",
        detail: "invoice-cli — dropped qty multiplier + exit-0 flag drift",
        keywords: "cli bug inject run invoice",
        action: () => {
          onSelectPlaygroundDomain("cli", true, true);
          navigateToSection("#playground");
        },
      },
      {
        id: "sim-play-web",
        group: "Oracle Simulation",
        label: "Playground: Inspect Web UI Visual Slider + Bug",
        detail: "StatusPulse — missing <nav> + 18px layout shift (SSIM 0.812)",
        keywords: "web ui visual slider ssim layout bug",
        action: () => {
          onSelectPlaygroundDomain("web", true, true);
          navigateToSection("#playground");
        },
      },
      {
        id: "sim-play-graphql",
        group: "Oracle Simulation",
        label: "Playground: Inject GraphQL HTTP 200 Error Break",
        detail: "orders.graphql — non-null Customer.email! violation",
        keywords: "graphql http 200 errors schema bug",
        action: () => {
          onSelectPlaygroundDomain("graphql", true, true);
          navigateToSection("#playground");
        },
      },
      {
        id: "sim-play-media",
        group: "Oracle Simulation",
        label: "Playground: Inspect Media Frame Desync Slider",
        detail: "checkout-flow — dropped Confirm Modal keyframe (DP desync)",
        keywords: "media video frame slider desync",
        action: () => {
          onSelectPlaygroundDomain("media", true, true);
          navigateToSection("#playground");
        },
      },
      {
        id: "sim-play-test",
        group: "Oracle Simulation",
        label: "Playground: Inspect Test Runner Domain (--domain test)",
        detail: "node --test via .vibecode/config.json argv array + --no-default-probes",
        keywords: "test runner config argv no-default-probes",
        action: () => {
          onSelectPlaygroundDomain("test", true, true);
          navigateToSection("#playground");
        },
      },
      {
        id: "sim-play-android",
        group: "Oracle Simulation",
        label: "Playground: Inspect Android ADB Screencap + Crash Guard",
        detail: "com.acme.wallet — logcat AndroidRuntime:E + uiautomator + screencap SSIM",
        keywords: "android adb device uiautomator screencap",
        action: () => {
          onSelectPlaygroundDomain("android", true, true);
          navigateToSection("#playground");
        },
      },

      // Shader & Motion
      {
        id: "ctrl-shader",
        group: "Shader & Motion",
        label: forceSvgFallback ? "Enable 3D WebGL Shader Mode" : "Switch Hero to 2D Precision SVG Fallback",
        detail: "Toggle GPU GLSL dual-lattice vs lightweight vector mode",
        keywords: "webgl shader 3d svg fallback gpu",
        action: () => {
          onToggleShaderFallback();
          onClose();
        },
      },
      {
        id: "ctrl-scroll",
        group: "Shader & Motion",
        label: smoothScrollEnabled ? "Disable Smooth Scroll (Instant Motion)" : "Enable Lenis Smooth Scroll",
        detail: "Toggle Lenis + ScrollTrigger choreography",
        keywords: "lenis smooth scroll motion reduced",
        action: () => {
          onToggleSmoothScroll();
          onClose();
        },
      },

      // Quick-Copy CLI
      {
        id: "copy-setup",
        group: "Quick-Copy CLI",
        label: "Copy: npx vibecode-anything setup",
        detail: "Auto-register stdio MCP + SKILL.md across coding agents",
        keywords: "copy setup install mcp",
        copyText: "npx vibecode-anything setup",
        action: () => copyCommand("copy-setup", "npx vibecode-anything setup"),
      },
      {
        id: "copy-verify",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything verify --strict --cache",
        detail: "Run two-tier differential oracle with SHA-256 replay cache",
        keywords: "copy verify strict cache",
        copyText: "vibecode-anything verify --strict --cache",
        action: () => copyCommand("copy-verify", "vibecode-anything verify --strict --cache"),
      },
      {
        id: "copy-run",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything run --target \"node ./candidate-app.ts\" --agent claude --strict",
        detail: "Launch Goldfish fresh-context autonomous rebuild loop",
        keywords: "copy run goldfish claude autonomous",
        copyText:
          'vibecode-anything run --target "node ./candidate-app.ts" --agent claude --max-iterations 5 --strict --cache',
        action: () =>
          copyCommand(
            "copy-run",
            'vibecode-anything run --target "node ./candidate-app.ts" --agent claude --max-iterations 5 --strict --cache'
          ),
      },
      {
        id: "copy-run-mock",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything run --agent mock:... --max-iterations 4",
        detail: "Run deterministic offline Goldfish loop against mock-agent.mjs",
        keywords: "copy run mock goldfish offline loop",
        copyText:
          'vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4 --strict',
        action: () =>
          copyCommand(
            "copy-run-mock",
            'vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4 --strict'
          ),
      },
      {
        id: "copy-mcp",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything mcp",
        detail: "Start newline-delimited JSON-RPC 2.0 stdio MCP server",
        keywords: "copy mcp stdio json-rpc server",
        copyText: "vibecode-anything mcp",
        action: () => copyCommand("copy-mcp", "vibecode-anything mcp"),
      },
      {
        id: "copy-compare-mcp",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything compare --domain mcp ...",
        detail: "Preview · feat/team-technical @ 1c6bb6a (not yet merged to master) — live stdio MCP diff",
        keywords: "copy compare mcp domain protocol normalize preview 1c6bb6a",
        // Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)
        copyText:
          'vibecode-anything compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty',
        action: () =>
          copyCommand(
            "copy-compare-mcp",
            'vibecode-anything compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty'
          ),
      },
      {
        id: "copy-run-config-preview",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything run --config .vibecode/config.json --strict",
        detail: "Preview · feat/team-technical @ 2a4951f (not yet merged to master) — CommandSpec argv config run",
        keywords: "copy run config argv commandspec strict preview 2a4951f",
        // Preview · feat/team-technical @ 2a4951f (not yet merged to master)
        copyText: "vibecode-anything run --config .vibecode/config.json --strict",
        action: () =>
          copyCommand(
            "copy-run-config-preview",
            "vibecode-anything run --config .vibecode/config.json --strict"
          ),
      },
      {
        id: "copy-compare-stream-preview",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything compare --domain stream ...",
        detail: "Preview · feat/team-technical @ 3f9767f (not yet merged to master) — live SSE/NDJSON/WS stream diff",
        keywords: "copy compare stream domain sse ndjson ws normalize preview 3f9767f",
        // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
        copyText:
          'vibecode-anything compare --domain stream --ref "http://localhost:3001/events" --target "http://localhost:3002/events" --normalize timestamps,trim --pretty',
        action: () =>
          // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
          copyCommand(
            "copy-compare-stream-preview",
            'vibecode-anything compare --domain stream --ref "http://localhost:3001/events" --target "http://localhost:3002/events" --normalize timestamps,trim --pretty'
          ),
      },
      {
        id: "copy-mock-strict-query-preview",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything mock --port 0 --strict-query --pretty",
        detail: "Preview · feat/team-technical @ 3f9767f (not yet merged to master) — strict-query HTTP/SSE/NDJSON/WS mock",
        keywords: "copy mock strict-query port sse ws preview 3f9767f",
        // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
        copyText: "vibecode-anything mock --port 0 --strict-query --pretty",
        action: () =>
          // Preview · feat/team-technical @ 3f9767f (not yet merged to master)
          copyCommand(
            "copy-mock-strict-query-preview",
            "vibecode-anything mock --port 0 --strict-query --pretty"
          ),
      },
      {
        id: "copy-ingest-flow-preview",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything ingest --domain api --flow ./flow.json ...",
        detail: "Preview · feat/team-technical @ 0b830f7 (not yet merged to master) — zero-source workflow ingest (poll/callback/HMAC)",
        keywords: "copy ingest domain api flow poll callback hmac preview 0b830f7",
        // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
        copyText:
          "vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force",
        action: () =>
          // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
          copyCommand(
            "copy-ingest-flow-preview",
            "vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force"
          ),
      },
      {
        id: "copy-diff-with-preview",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything diff --with ./candidate-contract.json --strict",
        detail: "Preview · feat/team-technical @ 0b830f7 (not yet merged to master) — structural contract diff without last-report.json",
        keywords: "copy diff with contract baseline preview 0b830f7",
        // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
        copyText: "vibecode-anything diff --with ./candidate-contract.json --strict --pretty",
        action: () =>
          // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
          copyCommand(
            "copy-diff-with-preview",
            "vibecode-anything diff --with ./candidate-contract.json --strict --pretty"
          ),
      },
      {
        id: "copy-verify-fsdiff-preview",
        group: "Quick-Copy CLI",
        label: 'Copy: vibecode-anything verify --target "node ./cli.mjs" --fs-diff --strict',
        detail: "Preview · feat/team-technical @ 0b830f7 (not yet merged to master) — verify with sandbox filesystem diffing",
        keywords: "copy verify fs-diff sandbox target strict preview 0b830f7",
        // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
        copyText: 'vibecode-anything verify --target "node ./cli.mjs" --fs-diff --strict',
        action: () =>
          // Preview · feat/team-technical @ 0b830f7 (not yet merged to master)
          copyCommand(
            "copy-verify-fsdiff-preview",
            'vibecode-anything verify --target "node ./cli.mjs" --fs-diff --strict'
          ),
      },
      {
        id: "copy-target-map-var",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything verify --target-map ... --var ...",
        detail: "Route cli/api/web domains with secret-redacted --var and --concurrency 4",
        keywords: "copy verify target-map var concurrency strict",
        copyText:
          'vibecode-anything verify --target-map cli="node cli.mjs" --target-map api="http://127.0.0.1:4001" --target-map web="http://127.0.0.1:4002" --var ADMIN_PASS=demo-secret --concurrency 4 --strict',
        action: () =>
          copyCommand(
            "copy-target-map-var",
            'vibecode-anything verify --target-map cli="node cli.mjs" --target-map api="http://127.0.0.1:4001" --target-map web="http://127.0.0.1:4002" --var ADMIN_PASS=demo-secret --concurrency 4 --strict'
          ),
      },
      {
        id: "copy-verify-affected",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything verify --affected --target-map ...",
        detail: "Run transitive reverse-import impact selection across mapped targets",
        keywords: "copy verify affected target-map impact strict",
        copyText:
          'vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --target-map cli="node cli.mjs" --strict',
        action: () =>
          copyCommand(
            "copy-verify-affected",
            'vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --target-map cli="node cli.mjs" --strict'
          ),
      },
      {
        id: "copy-status-trends",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything status --trends --pretty",
        detail: "Inspect .vibecode/trends.ndjson sparkline & hotspot counts",
        keywords: "copy status trends pretty sparkline",
        copyText: "vibecode-anything status --trends --pretty",
        action: () => copyCommand("copy-status-trends", "vibecode-anything status --trends --pretty"),
      },
      {
        id: "copy-doctor",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything doctor --strict --pretty",
        detail: "Audit Node >=20 runtime, optional adapters, SKILL drift & MCP health",
        keywords: "copy doctor health check skill drift",
        copyText: "vibecode-anything doctor --strict --pretty",
        action: () => copyCommand("copy-doctor", "vibecode-anything doctor --strict --pretty"),
      },
      {
        id: "copy-mock-dry-run",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything mock --port 0 --dry-run --pretty",
        detail: "Preview holdout-stripped HTTP mock routes bound to 127.0.0.1",
        keywords: "copy mock dry-run port http routes holdout",
        copyText: "vibecode-anything mock --port 0 --dry-run --pretty",
        action: () => copyCommand("copy-mock-dry-run", "vibecode-anything mock --port 0 --dry-run --pretty"),
      },
      {
        id: "copy-lint-strength",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything lint --strength --strict --pretty",
        detail: "Score contract mutation resistance (0..100, Grade A..F) and check 12 lint rules",
        keywords: "copy lint strength strict mutation audit score grade",
        copyText: "vibecode-anything lint --strength --strict --pretty",
        action: () => copyCommand("copy-lint-strength", "vibecode-anything lint --strength --strict --pretty"),
      },
      {
        id: "copy-version",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything --version",
        detail: "Print installed vibecode-anything v0.5.0 version",
        keywords: "copy version -v",
        copyText: "vibecode-anything --version",
        action: () => copyCommand("copy-version", "vibecode-anything --version"),
      },
      {
        id: "copy-diagnose",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything diagnose --brief --pretty",
        detail: "Root-cause triage with 3x3 pixel-diff heatmaps & repair brief",
        keywords: "copy diagnose brief triage",
        copyText: "vibecode-anything diagnose --brief --pretty",
        action: () => copyCommand("copy-diagnose", "vibecode-anything diagnose --brief --pretty"),
      },
      {
        id: "copy-reskin-wcag-verify",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything verify --target ./cand-dark.png --mode reskin --strict --pretty",
        detail: "Verify theme reskin via regionIoU + WCAG 2.1 AA contrast without pixel-lock false failures",
        keywords: "copy verify reskin wcag contrast region iou theme migration",
        copyText: "vibecode-anything verify --target ./cand-dark.png --mode reskin --strict --pretty",
        action: () =>
          copyCommand(
            "copy-reskin-wcag-verify",
            "vibecode-anything verify --target ./cand-dark.png --mode reskin --strict --pretty"
          ),
      },
      {
        id: "copy-diagnose-brief-reskin",
        group: "Quick-Copy CLI",
        label: "Copy: verify --mode reskin --strict && diagnose --brief",
        detail: "Verify reskin contrast/layout and emit 3x3 spatial heatmap + COLOR_CONTRAST_FAIL repair brief",
        keywords: "copy diagnose brief reskin color contrast fail layout shift spatial heatmap",
        copyText:
          "vibecode-anything verify --target ./cand-dark.png --mode reskin --strict && vibecode-anything diagnose --brief",
        action: () =>
          copyCommand(
            "copy-diagnose-brief-reskin",
            "vibecode-anything verify --target ./cand-dark.png --mode reskin --strict && vibecode-anything diagnose --brief"
          ),
      },
      {
        id: "copy-flake",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything flake --target \"node ./app.js\" --runs 3",
        detail: "Multi-pass nondeterminism detection with normalize hints",
        keywords: "copy flake nondeterminism runs",
        copyText: "vibecode-anything flake --target \"node ./app.js\" --runs 3",
        action: () => copyCommand("copy-flake", "vibecode-anything flake --target \"node ./app.js\" --runs 3"),
      },
      {
        id: "copy-setup-update",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything setup --update --pretty",
        detail: "Idempotently refresh existing MCP & SKILL.md registrations",
        keywords: "copy setup update mcp skill",
        copyText: "vibecode-anything setup --update --pretty",
        action: () => copyCommand("copy-setup-update", "vibecode-anything setup --update --pretty"),
      },
      {
        id: "copy-test-domain",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything ingest --domain test --source \"node --test\"",
        detail: "Verify test suites deterministically without default CLI probe flags",
        keywords: "copy test domain ingest no-default-probes",
        copyText: "vibecode-anything ingest --domain test --source \"node --test\" --force",
        action: () =>
          copyCommand("copy-test-domain", "vibecode-anything ingest --domain test --source \"node --test\" --force"),
      },
      {
        id: "copy-android-domain",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything ingest --domain android --device emulator-5554",
        detail: "ADB launch, logcat crash check, uiautomator XML & screencap parity",
        keywords: "copy android adb device ingest",
        copyText:
          "vibecode-anything ingest --domain android --source com.example.app/.MainActivity --device emulator-5554 --force",
        action: () =>
          copyCommand(
            "copy-android-domain",
            "vibecode-anything ingest --domain android --source com.example.app/.MainActivity --device emulator-5554 --force"
          ),
      },
      {
        id: "copy-lock-check",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything lock --check --pretty",
        detail: "Verify .vibecode/lock.json SHA-256 parity during legacy refactors",
        keywords: "copy lock check refactor sha256 tamper",
        copyText: "vibecode-anything lock --check --pretty",
        action: () => copyCommand("copy-lock-check", "vibecode-anything lock --check --pretty"),
      },
      {
        id: "copy-verify-plugin",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything verify --plugin ./plugins/custom-check.mjs --concurrency 4",
        detail: "Run workspace-confined ESM plugin oracle in deterministic parallel order",
        keywords: "copy verify plugin concurrency strict sdk",
        copyText:
          'vibecode-anything verify --target "node ./dist/app.js" --concurrency 4 --plugin ./plugins/custom-check.mjs --strict',
        action: () =>
          copyCommand(
            "copy-verify-plugin",
            'vibecode-anything verify --target "node ./dist/app.js" --concurrency 4 --plugin ./plugins/custom-check.mjs --strict'
          ),
      },
      {
        id: "copy-from-tests",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything ingest --from-tests ./tests --name brownfield-orders --pretty",
        detail: "Static O(N) test-suite import (0 code exec, vault holdouts & [REDACTED] scrub)",
        keywords: "copy ingest from-tests brownfield pytest jest vitest supertest",
        copyText:
          "vibecode-anything ingest --from-tests ./tests --name brownfield-orders --pretty",
        action: () =>
          copyCommand(
            "copy-from-tests",
            "vibecode-anything ingest --from-tests ./tests --name brownfield-orders --pretty"
          ),
      },
      {
        id: "copy-watch-smart",
        group: "Quick-Copy CLI",
        label: 'Copy: vibecode-anything watch --target "node ./dist/app.js" --smart --debounce 200',
        detail: "Smart selective watch with reverse-import filtering & newlyFixed/newlyBroken",
        keywords: "copy watch smart debounce target watch-path newlyfixed newlybroken",
        copyText:
          'vibecode-anything watch --target "node ./dist/app.js" --smart --watch-path ./src --debounce 200 --pretty',
        action: () =>
          copyCommand(
            "copy-watch-smart",
            'vibecode-anything watch --target "node ./dist/app.js" --smart --watch-path ./src --debounce 200 --pretty'
          ),
      },
      {
        id: "copy-export-client",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything export-client --format ts-fetch --base-url http://127.0.0.1:4010",
        detail: "Compile visible HTTP invariants into zero-dep typed client (ts-fetch | python | go)",
        keywords: "copy export-client ts-fetch python go codegen",
        copyText:
          "vibecode-anything export-client --format ts-fetch --base-url http://127.0.0.1:4010 --out ./clients/api-client.ts --pretty",
        action: () =>
          copyCommand(
            "copy-export-client",
            "vibecode-anything export-client --format ts-fetch --base-url http://127.0.0.1:4010 --out ./clients/api-client.ts --pretty"
          ),
      },
      {
        id: "copy-export-schema",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything export-schema --format zod --strict",
        detail: "Emit runtime Zod validators, Draft 2020-12 JSON Schema, or strict TS guards",
        keywords: "copy export-schema zod json-schema typescript strict guards",
        copyText:
          "vibecode-anything export-schema --format zod --strict --out ./exports/schemas.ts --pretty",
        action: () =>
          copyCommand(
            "copy-export-schema",
            "vibecode-anything export-schema --format zod --strict --out ./exports/schemas.ts --pretty"
          ),
      },
      {
        id: "copy-export-load",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything export-load --format node-bench --strict",
        detail: "Generate zero-secret k6, Artillery YAML, or zero-dep Node load benchmark suite",
        keywords: "copy export-load k6 artillery node-bench strict",
        copyText:
          "vibecode-anything export-load --format node-bench --base-url http://127.0.0.1:4010 --strict --out ./exports/load.mjs --pretty",
        action: () =>
          copyCommand(
            "copy-export-load",
            "vibecode-anything export-load --format node-bench --base-url http://127.0.0.1:4010 --strict --out ./exports/load.mjs --pretty"
          ),
      },
      {
        id: "copy-export-docs",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything export-docs --format llms-txt --strict",
        detail: "Compile Markdown, zero-CDN interactive HTML, or llms.txt contract reference",
        keywords: "copy export-docs markdown html llms-txt strict",
        copyText:
          "vibecode-anything export-docs --format llms-txt --base-url http://127.0.0.1:4010 --strict --out ./exports/llms.txt --pretty",
        action: () =>
          copyCommand(
            "copy-export-docs",
            "vibecode-anything export-docs --format llms-txt --base-url http://127.0.0.1:4010 --strict --out ./exports/llms.txt --pretty"
          ),
      },
      {
        id: "copy-export-server",
        group: "Quick-Copy CLI",
        label: "Copy: vibecode-anything export-server --format node-http --port 4010",
        detail: "Generate runnable node-http, express-ts, or python-http server scaffold",
        keywords: "copy export-server node-http express-ts python-http port strict",
        copyText:
          "vibecode-anything export-server --format node-http --port 4010 --strict --out ./exports/server.mjs --pretty",
        action: () =>
          copyCommand(
            "copy-export-server",
            "vibecode-anything export-server --format node-http --port 4010 --strict --out ./exports/server.mjs --pretty"
          ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [heroBugInjected, forceSvgFallback, smoothScrollEnabled]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        item.keywords.includes(q) ||
        item.group.toLowerCase().includes(q)
    );
  }, [items, query]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      skipRestoreFocusRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setSelectedIdx(0);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const shouldRestore = !skipRestoreFocusRef.current;
      skipRestoreFocusRef.current = false;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (shouldRestore && prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    }
  }, [open]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "Tab") {
        const container = dialogRef.current;
        if (!container) return;
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIdx((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIdx((i) =>
          filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length
        );
      } else if (event.key === "Enter" && filtered[selectedIdx]) {
        event.preventDefault();
        filtered[selectedIdx].action();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, filtered, selectedIdx, onClose]);

  if (!open) return null;

  const groupIcon = (group: CommandItem["group"]) => {
    switch (group) {
      case "Navigation":
        return <Compass className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />;
      case "Oracle Simulation":
        return heroBugInjected ? (
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
        ) : (
          <Bug className="h-3.5 w-3.5 text-rose-400" aria-hidden="true" />
        );
      case "Shader & Motion":
        return <Sliders className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />;
      case "Quick-Copy CLI":
        return <Terminal className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#020408]/80 px-4 pt-16 backdrop-blur-sm sm:pt-24"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      data-testid="command-palette-dialog"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-700/90 bg-[#0A0F18] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-slate-800 px-4 py-3.5 focus-within:ring-2 focus-within:ring-inset focus-within:ring-cyan-400/70">
          <Search className="h-4 w-4 text-cyan-400" aria-hidden="true" />
          <input
            ref={inputRef}
            data-testid="command-palette-input"
            type="text"
            aria-label="Filter commands"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Navigate, inject subtle bugs, toggle 3D shader, or copy CLI commands..."
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-400 focus-visible:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            aria-label="Close command palette"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="precision-scroll max-h-[60vh] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center font-mono text-xs text-slate-400">
              No matching commands for &ldquo;{query}&rdquo;
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selectedIdx;
              const isCopied = copiedId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={item.action}
                  aria-current={active ? "true" : undefined}
                  data-testid={`palette-item-${item.id}`}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors ${
                    active ? "bg-slate-800/90 text-white" : "text-slate-300 hover:bg-slate-900"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700/80 bg-[#05070B]">
                      {groupIcon(item.group)}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{item.label}</div>
                      <div className="truncate font-mono text-[11px] text-slate-400">
                        {item.detail}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {item.copyText ? (
                      isCopied ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          Copied
                        </span>
                      ) : (
                        <Copy className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                      )
                    ) : (
                      <span className="font-mono text-[10px] text-slate-400">{item.group}</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800/90 bg-[#070B12] px-4 py-2.5 font-mono text-[11px] text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <Sparkles className="h-3 w-3 text-cyan-400" aria-hidden="true" />
            Arrows to move · Enter to execute · Esc to close
          </span>
          <span>Cmd+K / Ctrl+K</span>
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedId ? "Copied command to clipboard" : ""}
        </span>
      </div>
    </div>
  );
}
