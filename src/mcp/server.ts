import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTRACT_FILE, readContract, readHoldouts, readRawContract, writeContract, writeLastReport, readLastReport, resolveHoldoutVaultPath, resolveWorkspace } from "../core/store.js";
import { splitCommand } from "../core/exec.js";
import { writeSpecFile } from "../core/spec-writer.js";
import { writeHtmlReport } from "../core/html-report.js";
import { renderPrCommentMarkdown, writeParityBadgeSvg, writePrCommentMarkdown } from "../core/badge.js";
import { writeJunitXml, writeSarifReport } from "../core/ci-formats.js";
import { compareReports, renderRegressionMarkdown } from "../core/regression.js";
import { redactHoldoutResult } from "../core/parity.js";
import { readRunHistory } from "../core/run.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { isCurlCommandText } from "../ingestors/curl.js";
import { redactHeaders } from "../ingestors/trace.js";
import { redactRuntimeVarsDeep, verifyContract } from "../oracles/index.js";
import { redactRuntimeVars, validateRuntimeVarsObject, validateTargetMapObject, type TargetMap } from "../core/target-map.js";
import { probeAdapters } from "../core/adapters.js";
import { getContractSlices, resolveSliceInvariants, summarizeSlices, updateSliceProgress } from "../core/slices.js";
import { runDoctor } from "../core/doctor.js";
import { discoverProject } from "../discovery/discover.js";
import type { ProjectDiscoveryReport } from "../discovery/discover.js";
import { autoInferLockTarget, checkLockStatus, lockProject } from "../discovery/lock.js";
import type { LockDiscoverHint, LockProjectOptions } from "../discovery/lock.js";
import { ingestFromTests } from "../discovery/test-importer.js";
import { diagnoseReport } from "../diagnostics/diagnose.js";
import { analyzeFlakes } from "../diagnostics/flake.js";
import { auditContractStrength, type MutationAuditReport } from "../diagnostics/mutation-audit.js";
import { analyzeTrends, appendTrendEntry, MAX_TREND_ENTRIES, readTrendEntries, type TrendReport } from "../diagnostics/trends.js";
import { analyzeImpact, getGitChangedFiles, type ImpactAnalysisReport } from "../core/impact.js";
import { toDiagnostic, VibecodeError, errorCode, errorMessage } from "../core/errors.js";
import { validateHttpUrlNoSsrf } from "../core/net-security.js";
import {
  STRICT_CONTROL_CHARS_RE,
  assertNoForbiddenObjectKeysDeep,
  defineOwnProp,
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isHoldoutResultRecord,
  isInsideOrEqualDir,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  isSecretRelativePath,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  parseSafeHttpBaseUrl,
  readBoundedFileUtf8,
  redactDeepValue,
  redactSensitiveTextWithOptions,
  resolvePathViaExistingAncestor,
  safeReadPlainObject
} from "../core/security.js";
import { normalizeConcurrency } from "../core/scheduler.js";
import { compareLiveTargets, parseNormalizeModes } from "../core/compare.js";
import { VALID_VERIFY_MODES, normalizeWcagLevel } from "../core/visual-semantic.js";
import { makeDefaultContract, SCHEMA_VERSION, VALID_DOMAINS } from "../core/schema.js";
import { PACKAGE_VERSION } from "../core/version.js";
import type { HttpWorkflowInput } from "../oracles/http-workflow.js";
import type {
  ApiEndpointOption,
  ContractV02,
  Diagnostic,
  Domain,
  FixtureRunSummary,
  Invariant,
  InvariantResult,
  McpServerInstance,
  McpServerOptions,
  McpToolResult,
  NormalizeMode,
  ParityReport,
  ProbeSpec,
  VerifyMode,
  WcagLevel,
  WebFlowOption,
  WebRouteOption
} from "../core/types.js";

const SERVER_NAME = "vibecode-anything";
const SERVER_VERSION = PACKAGE_VERSION;
// Newest first. `initialize` echoes the client's version when we speak it.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const RESOURCE_UNAVAILABLE = -32002;

const INSTRUCTIONS = [
  "Ingest a reference (cli, web, api, repo, image, video) into .vibecode/contract.json,",
  "then iterate: vibecode_verify against your build until gate.passed is true.",
  "Never edit the contract to make a failing build pass; fix the build.",
  "Use vibecode_diff to fetch the exact failures for one invariant."
].join(" ");

const PROBES_SCHEMA = {
  type: "array",
  description:
    "Extra CLI or MCP probes: a command/probe string, {name?, args, stdin?, env?, expected?}, {name?, op?, method, params?, expected?}, or {name?, op: 'raw', rawFrame, expected?}.",
  items: {
    anyOf: [
      { type: "string" },
      {
        type: "object",
        required: ["args"],
        properties: {
          name: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          stdin: { type: "string" },
          env: { type: "object", additionalProperties: { type: "string" } },
          expected: { type: "object" }
        }
      },
      {
        type: "object",
        required: ["method"],
        properties: {
          name: { type: "string" },
          op: { type: "string" },
          method: { type: "string" },
          params: {},
          expected: { type: "object" }
        }
      },
      {
        type: "object",
        required: ["op", "rawFrame"],
        properties: {
          name: { type: "string" },
          op: { type: "string", enum: ["raw"] },
          rawFrame: { type: "string" },
          expected: { type: "object" }
        }
      }
    ]
  }
};

const DOMAIN_ENUM = [
  "cli",
  "script",
  "test",
  "android",
  "web",
  "url",
  "api",
  "repo",
  "mcp",
  "stream",
  "image",
  "video",
  "rea",
  "cli-anything",
  "postman",
  "curl",
  "graphql",
  "http-file",
  "insomnia",
  "bruno",
  "asyncapi",
  "proto",
  "openrpc"
];

const TOOLS = [
  {
    name: "vibecode_discover",
    description:
      "Inspect the workspace (or a subdirectory inside it) to detect ecosystems, manifests, frameworks, entrypoints, HTTP/web routes, API specs, inferred ports, suggested domains/slices, and ready-to-run lock/ingest commands.",
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Optional workspace-contained directory to inspect (defaults to workspace root)."
        },
        maxDepth: {
          type: "integer",
          minimum: 0,
          maximum: 12,
          description: "Maximum directory traversal depth (0..12, default 6)."
        },
        maxFiles: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Maximum number of files to scan (1..2000, default 500)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_lock",
    description:
      "Create a refactor safety lock (.vibecode/contract.json, .vibecode/SPEC.md, external vault holdouts, and .vibecode/lock.json) with baseline verification, or check tamper & source drift with check=true.",
    inputSchema: {
      type: "object",
      properties: {
        check: {
          type: "boolean",
          description: "Check existing .vibecode/lock.json integrity, contract tampering, and source drift without mutating files."
        },
        source: {
          type: "string",
          description: "Command, URL, repo path, or spec file. Auto-inferred via project discovery when omitted."
        },
        domain: {
          type: "string",
          enum: DOMAIN_ENUM
        },
        target: {
          type: "string",
          description: "Optional verification target command or URL."
        },
        name: { type: "string" },
        force: { type: "boolean", description: "Overwrite an existing lock or contract (default false)." },
        strict: { type: "boolean", description: "Turn soft perceptual mismatches into hard baseline failures." },
        noSpec: { type: "boolean", description: "Skip generating .vibecode/SPEC.md (default false)." },
        noVerify: { type: "boolean", description: "Skip baseline self-verification when creating the lock (default false)." },
        noDefaultProbes: {
          type: "boolean",
          description: "Disable default --help/--version probes for cli/script ingest so probes run explicitly."
        },
        device: {
          type: "string",
          description: "Optional Android ADB device serial (e.g. emulator-5554 or 192.168.1.188:5555) for android domain."
        },
        probes: PROBES_SCHEMA,
        routes: { type: "array", items: { type: "string" } },
        endpoints: { type: "array" },
        baseUrl: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        storageState: { type: "string" },
        fsDiff: { type: "boolean" },
        crawlDepth: { type: "integer", minimum: 1, maximum: 3, description: "Same-origin web BFS crawl depth (1..3, default 1)." },
        holdoutRoutes: { type: "array", items: { type: "string" }, description: "Additional web routes stored as hidden holdouts." }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_ingest",
    description:
      "Probe a reference and write a v0.2 .vibecode/contract.json. domain is auto-detected from source when omitted.",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          enum: DOMAIN_ENUM
        },
        source: { type: "string", description: "Command, URL, repo path, image path, video path, or keyframe directory." },
        name: { type: "string" },
        target: { type: "string", description: "Optional runtime target command or URL recorded when importing tests with fromTests." },
        force: { type: "boolean", description: "Overwrite an existing contract (default false)." },
        probes: PROBES_SCHEMA,
        routes: { type: "array", items: { type: "string" } },
        flow: {
          anyOf: [
            { type: "object" },
            { type: "array", minItems: 1, items: { type: "object" } }
          ],
          description:
            "Interactive web_flow definition ({ id?, description?, startPath?, viewport?, steps, expected }) or API http_workflow definition (object or non-empty array of workflow objects)."
        },
        endpoints: { type: "array" },
        baseUrl: { type: "string" },
        sceneThreshold: { type: "number" },
        maxFrames: { type: "integer" },
        noSpec: { type: "boolean", description: "Skip generating .vibecode/SPEC.md on ingest (default false)." },
        noDefaultProbes: {
          type: "boolean",
          description: "Disable default --help/--version probes for cli/script ingest so probes run explicitly."
        },
        device: {
          type: "string",
          description: "Optional Android ADB device serial (e.g. emulator-5554 or 192.168.1.188:5555) for android domain."
        },
        crawlDepth: { type: "integer", minimum: 1, maximum: 3, description: "Same-origin web BFS crawl depth (1..3, default 1)." },
        holdoutRoutes: { type: "array", items: { type: "string" }, description: "Additional web routes stored as hidden holdouts." },
        crop: { type: "string" },
        env: { type: "object", additionalProperties: { type: "string" } },
        fsDiff: { type: "boolean" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        storageState: { type: "string" },
        fromCommands: { type: "string" },
        fromHar: { type: "string" },
        fromTests: {
          type: "string",
          description: "Workspace-contained test file or directory to statically import (node:test, Jest, Vitest, Supertest, pytest) without executing test code."
        }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_verify",
    description:
      "Run the differential oracle against a build target. Saves .vibecode/last-report.json and returns a compact parity report.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Command or URL of the build under test (optional when targets is given)." },
        targets: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Per-domain targets, e.g. { \"web\": \"http://localhost:3000\", \"cli\": \"node ./bin/app.mjs\" }; target is the fallback."
        },
        vars: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Runtime workflow secrets for {{vars.NAME}} templates; never cached and redacted from all output."
        },
        mode: {
          type: "string",
          enum: ["exact", "structural", "functional", "reskin"],
          description: "Semantic verification mode: exact (default), structural, functional, or reskin (enforces WCAG 2.1 contrast)."
        },
        wcagLevel: {
          type: "string",
          enum: ["AA", "AAA", "aa", "aaa"],
          description: "WCAG 2.1 contrast audit level (aa or aaa); runs contrast audit even in exact mode."
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description: "Bounded parallel invariant worker count (1..8, default 1; deterministic result ordering)."
        },
        strict: { type: "boolean", description: "Turn soft perceptual mismatches into hard failures." },
        affected: {
          type: "boolean",
          description: "Analyze git-changed files and verify only impacted invariants (fail-closed fallback to full run on config/contract/shared-hub changes)."
        },
        invariantIds: { type: "array", items: { type: "string" } },
        sliceIds: { type: "array", items: { type: "string" }, description: "Incremental contract slice IDs to verify and update." },
        useCache: { type: "boolean", description: "Reuse cached passing non-holdout invariant results when local target inputs match." },
        noReport: { type: "boolean", description: "Skip generating .vibecode/report.html after verification." },
        skipFixtures: { type: "boolean", description: "Skip contract.fixtures setup, teardown, and workspace rollback for this verification run." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        storageState: { type: "string" },
        fsDiff: { type: "boolean", description: "Enable workspace filesystem diff tracking for CLI invariants during verification." }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_status",
    description:
      "Contract metadata, hard/soft counts, optional adapter availability, slice summary, last parity summary, and optional verification trend & hotspot analytics.",
    inputSchema: {
      type: "object",
      properties: {
        includeTrends: {
          type: "boolean",
          description: "Include verification trend analytics, sparklines, latency drift, and flaky hotspots from .vibecode/trends.ndjson (default false)."
        },
        trendWindow: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Sliding window of recent verification runs to analyze when includeTrends is true (1..200, default 20)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_diff",
    description:
      "Full metrics/failures for one invariant from the last report, or regression comparison against a baseline ParityReport JSON.",
    inputSchema: {
      type: "object",
      properties: {
        invariantId: { type: "string", description: "Invariant ID to inspect from .vibecode/last-report.json." },
        baselinePath: {
          type: "string",
          description: "Optional workspace-relative path to a baseline ParityReport JSON to compare against the last report."
        },
        strict: {
          type: "boolean",
          description: "Treat warnings and pass_with_warnings transitions as regressions when comparing against baselinePath."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_doctor",
    description: "Check environment health (Node, Playwright, ffmpeg/ffprobe, sharp, rea, cli-anything, and MCP registration).",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["project", "global"] },
        antigravityDir: { type: "string" },
        strict: { type: "boolean" }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_diagnose",
    description:
      "Run root-cause failure triage on .vibecode/last-report.json with 3x3 spatial pixel-diff heatmaps, bounding-box shift vectors, and a compact repair brief (holdouts strictly redacted).",
    inputSchema: {
      type: "object",
      properties: {
        includeVisualHeatmap: {
          type: "boolean",
          description: "Compute 3x3 spatial pixel-diff heatmaps for visual failures (default true)."
        },
        maxBriefChars: {
          type: "integer",
          minimum: 200,
          maximum: 20000,
          description: "Maximum character budget for the generated repairBrief markdown (200..20000, default 2400)."
        },
        briefOnly: {
          type: "boolean",
          description: "Return only summary counts and repairBrief without full per-item arrays (default false)."
        },
        includeStrength: {
          type: "boolean",
          description: "Also run static oracle strength & stub-bypass mutation audit on .vibecode/contract.json (default false)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_flake",
    description:
      "Run sequential multi-pass differential verification (bypassing cache) to detect flaky or nondeterministic invariants and suggest expected.normalize rules (holdouts always redacted).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Command or URL of the build under test (optional when targets is given)." },
        targets: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Per-domain targets, e.g. { \"web\": \"http://localhost:3000\", \"cli\": \"node ./bin/app.mjs\" }; target is the fallback."
        },
        vars: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Runtime workflow secrets for {{vars.NAME}} templates; redacted from all output."
        },
        runs: {
          type: "integer",
          minimum: 2,
          maximum: 10,
          description: "Number of sequential verification runs (2..10, default 3)."
        },
        invariantIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional invariant IDs to evaluate."
        },
        sliceIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional contract slice IDs to evaluate."
        },
        strict: {
          type: "boolean",
          description: "Treat soft warnings as failures during flake analysis."
        },
        skipFixtures: {
          type: "boolean",
          description: "Skip contract.fixtures setup, teardown, and workspace rollback during flake analysis."
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional HTTP request headers forwarded to the target."
        },
        storageState: {
          type: "string",
          description: "Optional workspace-contained Playwright storageState JSON file path."
        }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_report",
    description:
      "Generate a self-contained visual HTML proof report, parity SVG badge, PR Markdown summary, SARIF 2.1.0 report, and/or JUnit XML from the last parity report.",
    inputSchema: {
      type: "object",
      properties: {
        outPath: { type: "string", description: "Output HTML path relative to workspace (default .vibecode/report.html)." },
        badgePath: { type: "string", description: "Optional output parity SVG badge path relative to workspace." },
        markdownPath: { type: "string", description: "Optional output PR Markdown summary path relative to workspace." },
        sarifPath: { type: "string", description: "Optional output SARIF 2.1.0 report path relative to workspace." },
        junitPath: { type: "string", description: "Optional output JUnit XML report path relative to workspace." },
        noReport: { type: "boolean", description: "Skip writing HTML report when only badge/markdown/sarif/junit is desired." },
        label: { type: "string", description: "Custom left-side label text for SVG badge." }
      },
      additionalProperties: false
    }
  },
  {
    name: "vibecode_compare",
    description:
      "Compare a live reference (ref) against a live candidate target (target or targets) with zero .vibecode/ residue unless save=true. Supports normalize (crlf, ansi, timestamps, paths, trim) and optional contract persistence.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Reference command, URL, repo path, spec file, image, or video to compare against."
        },
        target: {
          type: "string",
          description: "Candidate target command or URL (optional when targets is given)."
        },
        targets: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Per-domain candidate targets, e.g. { \"web\": \"http://localhost:3000\", \"cli\": \"node ./bin/app.mjs\" }; target is the fallback."
        },
        domain: {
          type: "string",
          enum: DOMAIN_ENUM
        },
        name: { type: "string" },
        probes: PROBES_SCHEMA,
        noDefaultProbes: {
          type: "boolean",
          description: "Disable default --help/--version probes for cli/script ingest so probes run explicitly."
        },
        routes: { type: "array", items: { type: "string" } },
        crawlDepth: {
          type: "integer",
          minimum: 1,
          maximum: 3,
          description: "Same-origin web BFS crawl depth (1..3, default 1)."
        },
        holdoutRoutes: {
          type: "array",
          items: { type: "string" },
          description: "Additional web routes evaluated as hidden holdouts."
        },
        endpoints: { type: "array" },
        baseUrl: { type: "string" },
        normalize: {
          type: "array",
          items: {
            type: "string",
            enum: ["crlf", "ansi", "timestamps", "paths", "trim"]
          },
          description: "Live comparison normalization modes (crlf, ansi, timestamps, paths, trim)."
        },
        mode: {
          type: "string",
          enum: ["exact", "structural", "functional", "reskin"],
          description: "Semantic verification mode: exact (default), structural, functional, or reskin (enforces WCAG 2.1 contrast)."
        },
        wcagLevel: {
          type: "string",
          enum: ["AA", "AAA", "aa", "aaa"],
          description: "WCAG 2.1 contrast audit level (aa or aaa); runs contrast audit even in exact mode."
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description: "Bounded parallel invariant worker count (1..8, default 1; deterministic result ordering)."
        },
        strict: { type: "boolean", description: "Turn soft perceptual mismatches into hard failures." },
        save: {
          type: "boolean",
          description: "Persist .vibecode/contract.json, .vibecode/SPEC.md, external vault holdouts, .vibecode/last-report.json, and .vibecode/report.html (default false: zero residue)."
        },
        force: { type: "boolean", description: "Overwrite an existing .vibecode/contract.json when save=true (default false)." },
        noSpec: { type: "boolean", description: "Skip generating .vibecode/SPEC.md when save=true (default false)." },
        noReport: { type: "boolean", description: "Skip generating .vibecode/report.html when save=true (default false)." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        storageState: { type: "string" },
        vars: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Runtime workflow secrets for {{vars.NAME}} templates; redacted from all output."
        },
        device: {
          type: "string",
          description: "Optional Android ADB device serial (e.g. emulator-5554 or 192.168.1.188:5555) for android domain."
        },
        fsDiff: { type: "boolean" }
      },
      required: ["ref"],
      additionalProperties: false
    }
  }
];

const COMPARE_API_SUB_DOMAINS: ReadonlySet<string> = new Set([
  "curl",
  "postman",
  "graphql",
  "http-file",
  "insomnia",
  "bruno",
  "asyncapi",
  "proto",
  "openrpc"
]);

const ALLOWED_COMPARE_KEYS: ReadonlySet<string> = new Set([
  "ref",
  "target",
  "targets",
  "domain",
  "name",
  "probes",
  "noDefaultProbes",
  "routes",
  "crawlDepth",
  "holdoutRoutes",
  "endpoints",
  "baseUrl",
  "normalize",
  "mode",
  "wcagLevel",
  "concurrency",
  "strict",
  "save",
  "force",
  "noSpec",
  "noReport",
  "headers",
  "storageState",
  "vars",
  "device",
  "fsDiff"
]);

const ALLOWED_VERIFY_KEYS: ReadonlySet<string> = new Set([
  "target",
  "targets",
  "vars",
  "mode",
  "wcagLevel",
  "concurrency",
  "strict",
  "affected",
  "invariantIds",
  "sliceIds",
  "useCache",
  "noReport",
  "skipFixtures",
  "headers",
  "storageState",
  "fsDiff",
  "revealHoldouts"
]);

const ALLOWED_INGEST_KEYS: ReadonlySet<string> = new Set([
  "domain",
  "source",
  "name",
  "target",
  "force",
  "probes",
  "routes",
  "flow",
  "endpoints",
  "baseUrl",
  "sceneThreshold",
  "maxFrames",
  "noSpec",
  "noDefaultProbes",
  "device",
  "crawlDepth",
  "holdoutRoutes",
  "crop",
  "env",
  "fsDiff",
  "headers",
  "storageState",
  "fromCommands",
  "fromHar",
  "fromTests"
]);

const ALLOWED_DOCTOR_KEYS: ReadonlySet<string> = new Set(["scope", "antigravityDir", "strict"]);

const ALLOWED_REPORT_KEYS: ReadonlySet<string> = new Set([
  "outPath",
  "badgePath",
  "markdownPath",
  "sarifPath",
  "junitPath",
  "noReport",
  "label"
]);

const RESERVED_REPORT_OUTPUT_REL_PATHS: ReadonlySet<string> = new Set([
  ".vibecode/contract.json",
  ".vibecode/lock.json",
  ".vibecode/spec.md",
  ".vibecode/last-report.json",
  ".vibecode/trends.ndjson",
  ".vibecode/history.json",
  ".vibecode/holdouts.json"
]);

interface McpPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: McpPromptArgument[];
}

const PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: "vibecode_rebuild_slice",
    description:
      "Generate a deterministic fresh-context rebuild prompt for the next (or specified) contract slice.",
    arguments: [
      {
        name: "sliceId",
        description: "Optional slice ID (defaults to next incomplete slice)",
        required: false
      },
      {
        name: "target",
        description: "Optional target build command or URL",
        required: false
      }
    ]
  },
  {
    name: "vibecode_fix_failures",
    description:
      "Generate a focused fresh-context fix prompt summarizing visible failing invariants and repro commands from the last parity report.",
    arguments: [
      {
        name: "target",
        description: "Optional target build command or URL",
        required: false
      }
    ]
  }
];

const MAX_PROMPT_SPEC_CHARS = 12_000;
const MAX_PROMPT_DIFF_CHARS = 1_500;

const RESOURCES = [
  {
    uri: "vibecode://contract",
    name: "Contract",
    description: "The on-disk .vibecode/contract.json reference contract.",
    mimeType: "application/json"
  },
  {
    uri: "vibecode://spec",
    name: "Zero-Assumption Spec",
    description: "Deterministic re-implementation spec (.vibecode/SPEC.md), excluding holdouts.",
    mimeType: "text/markdown"
  },
  {
    uri: "vibecode://last-report",
    name: "Last parity report",
    description: "The most recent verify report (.vibecode/last-report.json).",
    mimeType: "application/json"
  },
  {
    uri: "vibecode://report",
    name: "Visual parity report",
    description: "Self-contained HTML visual proof report (.vibecode/report.html).",
    mimeType: "text/html"
  }
];

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function textResult<T>(payload: T, { isError = false }: { isError?: boolean } = {}): McpToolResult<T> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

function parseMcpCrop(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid crop value; expected w:h:x:y with positive width and height.");
  }
  const match = raw.match(/^\s*(\d+):(\d+):(\d+):(\d+)\s*$/);
  if (!match) {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid crop value; expected w:h:x:y with positive width and height.");
  }
  const w = Number(match[1]);
  const h = Number(match[2]);
  const x = Number(match[3]);
  const y = Number(match[4]);
  if (
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    w <= 0 ||
    h <= 0 ||
    x < 0 ||
    y < 0
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid crop value; expected w:h:x:y with positive width and height.");
  }
  return `${w}:${h}:${x}:${y}`;
}

function parseMcpStringRecord(raw: unknown, fieldName: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const read = safeReadPlainObject(raw, fieldName, {
    forbiddenKeyPolicy: "reject",
    includeNonEnumerable: false
  });
  if (!read.ok) {
    if (read.kind === "forbidden_key") {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} contains forbidden key: ${redactMcpText(read.key ?? "")}`);
    }
    if (read.kind === "not_plain") {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be an object mapping strings to strings.`);
    }
    throw new VibecodeError("CONTRACT_INVALID", redactMcpText(read.error));
  }
  const out: Record<string, string> = {};
  for (const [rawKey, val] of read.entries) {
    const key = rawKey.trim();
    if (!key || typeof val !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} entries must have non-empty string keys and string values.`);
    }
    defineOwnProp(out, key, val);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseMcpBoolean(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a boolean.`);
  }
  return raw;
}

function getCurrentUserInfoSafe(): { username: string; homedir: string } | null {
  try {
    const info = os.userInfo();
    if (info && typeof info.username === "string" && info.username) {
      return { username: info.username, homedir: info.homedir || os.homedir() };
    }
  } catch {
    // os.userInfo() can fail in minimal containers without a passwd entry.
  }
  return null;
}

function expandLeadingTilde(rawPath: string, rootDir?: string): string {
  if (!rawPath.startsWith("~")) return rawPath;
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  if (rootDir) {
    if (rawPath === "~+") return path.resolve(rootDir);
    if (rawPath.startsWith("~+/") || rawPath.startsWith("~+\\")) {
      return path.join(path.resolve(rootDir), rawPath.slice(3));
    }
  }
  const oldPwd = process.env.OLDPWD?.trim();
  if (oldPwd) {
    if (rawPath === "~-") return path.resolve(oldPwd);
    if (rawPath.startsWith("~-/") || rawPath.startsWith("~-\\")) {
      return path.join(path.resolve(oldPwd), rawPath.slice(3));
    }
  }
  const userInfo = getCurrentUserInfoSafe();
  if (userInfo) {
    const prefix = `~${userInfo.username}`;
    if (rawPath === prefix) return userInfo.homedir;
    if (rawPath.startsWith(`${prefix}/`) || rawPath.startsWith(`${prefix}\\`)) {
      return path.join(userInfo.homedir, rawPath.slice(prefix.length + 1));
    }
  }
  return rawPath;
}

function expandLeadingTildeCandidates(rawPath: string, rootDir?: string): string[] {
  const primary = expandLeadingTilde(rawPath, rootDir);
  if (!rawPath.startsWith("~")) return [primary];
  const userInfo = getCurrentUserInfoSafe();
  if (userInfo) {
    const envHome = os.homedir();
    if (envHome && envHome !== userInfo.homedir) {
      const prefix = `~${userInfo.username}`;
      if (rawPath === prefix) return [primary, envHome];
      if (rawPath.startsWith(`${prefix}/`) || rawPath.startsWith(`${prefix}\\`)) {
        return [primary, path.join(envHome, rawPath.slice(prefix.length + 1))];
      }
    }
  }
  return [primary];
}

function isPureHttpUrlToken(raw: string, options: { allowWs?: boolean } = {}): boolean {
  const s = raw.trim();
  const schemePrefix = options.allowWs ? "(?:https?|wss?)" : "https?";
  if (!new RegExp(`^${schemePrefix}:\\/\\/[^\\s"'\`;|<>\\r\\n\\\\]+$`, "i").test(s)) return false;
  if (s.includes("&&") || s.includes("$(") || s.includes("${") || /\$[A-Za-z_]/.test(s)) return false;
  if (s.includes("&")) {
    if (/[{}]/.test(s)) return false;
    const qIdx = s.indexOf("?");
    const hIdx = s.indexOf("#");
    const cutoff = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
    if (cutoff < 0 || s.indexOf("&") < cutoff) return false;
  }
  try {
    const u = new URL(s);
    return (
      u.protocol === "http:" ||
      u.protocol === "https:" ||
      (options.allowWs === true && (u.protocol === "ws:" || u.protocol === "wss:"))
    );
  } catch {
    return false;
  }
}
function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function lstatExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function safeRealpathOrNearestAncestor(targetPath: string): string {
  return resolvePathViaExistingAncestor(targetPath) ?? path.resolve(targetPath);
}

function getVaultBaseDirs(rootDir?: string): string[] {
  const dirs = new Set<string>();
  const addDir = (candidate: string | undefined): void => {
    if (!candidate || !candidate.trim()) return;
    const resolved = path.resolve(expandLeadingTilde(candidate.trim(), rootDir));
    dirs.add(resolved);
    dirs.add(safeRealpathOrNearestAncestor(resolved));
  };
  addDir(process.env.VIBECODE_VAULT_DIR);
  addDir(path.join(os.homedir(), ".vibecode-vault"));
  if (rootDir) {
    try {
      const vaultFile = resolveHoldoutVaultPath(rootDir);
      addDir(path.dirname(vaultFile));
      addDir(path.dirname(path.dirname(vaultFile)));
    } catch {
      // Ignore vault path derivation failures.
    }
  }
  return [...dirs];
}

function isInsideVaultDir(targetPath: string, rootDir?: string): boolean {
  const resolvedTarget = path.resolve(expandLeadingTilde(targetPath, rootDir));
  const realTarget = safeRealpathOrNearestAncestor(resolvedTarget);
  for (const vaultDir of getVaultBaseDirs(rootDir)) {
    if (isInsideOrEqualDir(resolvedTarget, vaultDir) || isInsideOrEqualDir(realTarget, vaultDir)) {
      return true;
    }
  }
  return false;
}

function redactVaultOrText(rawText: string, isVaultTarget: boolean): string {
  const redacted = redactMcpText(rawText);
  if (isVaultTarget && !redacted.includes("[REDACTED_VAULT_PATH]")) {
    return "[REDACTED_VAULT_PATH]";
  }
  return redacted;
}

function isPathTargetingVaultOrHoldout(candidatePath: string, rootDir: string): boolean {
  const baseRoot = path.resolve(rootDir);
  const realBase = safeRealpath(baseRoot);
  const resolved = path.resolve(candidatePath);
  const realTarget = safeRealpathOrNearestAncestor(resolved);
  if (
    hasVaultOrHoldoutSegment(resolved) ||
    hasVaultOrHoldoutSegment(realTarget) ||
    isInsideVaultDirectory(resolved) ||
    isInsideVaultDirectory(realTarget) ||
    isInsideVaultDir(resolved, baseRoot) ||
    isInsideVaultDir(realTarget, baseRoot)
  ) {
    return true;
  }
  if (isInsideOrEqualDir(resolved, baseRoot)) {
    const rel = path.relative(baseRoot, resolved);
    if (rel && hasVaultOrHoldoutSegment(rel)) return true;
  }
  if (isInsideOrEqualDir(realTarget, realBase)) {
    const realRel = path.relative(realBase, realTarget);
    if (realRel && hasVaultOrHoldoutSegment(realRel)) return true;
  }
  return false;
}

type McpContainedPathKind = "output" | "input-file" | "dir" | "input-path";

function assertContainedRelSecurity(
  rel: string,
  baseRoot: string,
  candidatePath: string,
  rawDisplay: string,
  fieldName: string,
  kind: McpContainedPathKind
): void {
  if (!rel) return;
  if (hasVaultOrHoldoutSegment(rel) || isInsideVaultDirectory(candidatePath) || isPathTargetingVaultOrHoldout(candidatePath, baseRoot)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(rawDisplay, true)}`
    );
  }
  if (kind !== "dir") {
    const posixRel = rel.replace(/\\/g, "/");
    if (isSecretRelativePath(posixRel, { ignoredSegments: new Set([".git"]) })) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `${fieldName} cannot access secret or credential files: ${redactMcpText(rawDisplay)}`
      );
    }
    if (kind === "output" && RESERVED_REPORT_OUTPUT_REL_PATHS.has(posixRel.toLowerCase())) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `${fieldName} cannot overwrite protected vibecode state file: ${redactMcpText(rawDisplay)}`
      );
    }
  }
}

function resolveMcpContainedPath(
  rootDir: string,
  raw: unknown,
  fieldName: string,
  kind: McpContainedPathKind
): string {
  const baseRoot = path.resolve(rootDir);
  if (kind === "dir" && raw === undefined) return baseRoot;
  const noun = kind === "dir" ? "directory" : kind === "input-path" ? "file or directory" : "file";
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty ${noun} path string.`);
  }
  if (raw.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  const allowRoot = kind === "dir" || kind === "input-path";
  const resolved = path.resolve(baseRoot, expandLeadingTilde(trimmed, baseRoot));

  if (hasVaultOrHoldoutSegment(trimmed) || isPathTargetingVaultOrHoldout(resolved, baseRoot)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(trimmed, true)}`
    );
  }
  if (hasCrossPlatformPathEscape(trimmed) || !isInsideOrEqualDir(resolved, baseRoot)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const rel = path.relative(baseRoot, resolved);
  if (!allowRoot && !rel) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  assertContainedRelSecurity(rel, baseRoot, resolved, trimmed, fieldName, kind);

  const realBase = fs.existsSync(baseRoot) ? safeRealpath(baseRoot) : null;
  if (realBase) {
    const realTarget = safeRealpathOrNearestAncestor(resolved);
    if (isPathTargetingVaultOrHoldout(realTarget, baseRoot)) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(trimmed, true)}`
      );
    }
    if (!isInsideOrEqualDir(realTarget, realBase)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    const realTargetRel = path.relative(realBase, realTarget);
    if (!allowRoot && !realTargetRel) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    assertContainedRelSecurity(realTargetRel, baseRoot, realTarget, trimmed, fieldName, kind);
  }

  if (kind === "output") {
    try {
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink()) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot write through a symbolic link: ${redactMcpText(trimmed)}`);
      }
      if (lst.isDirectory()) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a file, not a directory: ${redactMcpText(trimmed)}`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
    }
    return resolved;
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    if (kind === "dir") {
      throw new VibecodeError("NOT_FOUND", `${fieldName} directory does not exist: ${redactMcpText(trimmed)}`);
    }
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} ${kind === "input-file" ? "file" : "path"} does not exist: ${redactMcpText(trimmed)}`
    );
  }
  if (kind === "input-file" && st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a file, not a directory: ${redactMcpText(trimmed)}`);
  }
  if (kind === "dir" && !st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a directory: ${redactMcpText(trimmed)}`);
  }
  if (kind === "input-path" && !st.isFile() && !st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a regular file or directory: ${redactMcpText(trimmed)}`);
  }

  if (realBase) {
    const realResolved = safeRealpath(resolved);
    if (isPathTargetingVaultOrHoldout(realResolved, baseRoot)) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(trimmed, true)}`
      );
    }
    if (!isInsideOrEqualDir(realResolved, realBase)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    const realRel = path.relative(realBase, realResolved);
    assertContainedRelSecurity(realRel, baseRoot, realResolved, trimmed, fieldName, kind);
  }

  return resolved;
}

function resolveMcpOutputPath(rootDir: string, raw: unknown, fieldName: string): string | undefined {
  return raw === undefined ? undefined : resolveMcpContainedPath(rootDir, raw, fieldName, "output");
}

function resolveMcpContainedInputFile(rootDir: string, raw: unknown, fieldName: string): string {
  return resolveMcpContainedPath(rootDir, raw, fieldName, "input-file");
}

function resolveMcpContainedDir(rootDir: string, raw: unknown, fieldName: string): string {
  return resolveMcpContainedPath(rootDir, raw, fieldName, "dir");
}

function resolveMcpContainedInputPath(rootDir: string, raw: unknown, fieldName: string): string {
  return resolveMcpContainedPath(rootDir, raw, fieldName, "input-path");
}

const STRICT_PATH_DOMAINS = new Set(["repo", "image", "video", "rea", "cli-anything"]);
const STRICT_SOURCE_FILE_DOMAINS = new Set(["image", "video", "rea", "cli-anything", "postman"]);
const HYBRID_PATH_OR_INLINE_DOMAINS = new Set([
  "api",
  "postman",
  "curl",
  "graphql",
  "http-file",
  "insomnia",
  "bruno",
  "asyncapi",
  "openrpc",
  "proto"
]);
const NON_EXEC_DATA_EXTS = new Set([
  ".json",
  ".yaml",
  ".yml",
  ".har",
  ".http",
  ".rest",
  ".graphql",
  ".gql",
  ".bru",
  ".proto",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".m4v",
  ".curl",
  ".txt",
  ".xml",
  ".toml",
  ".env",
  ".ini",
  ".conf",
  ".log",
  ".md",
  ".csv"
]);
const HOLDOUT_FILENAME_IN_TEXT_RE = /\bholdouts?(?:-[a-f0-9]+)?\.json\b/i;
const LEGACY_HOLDOUT_IN_TEXT_RE = /\.vibecode[\\/]holdouts?\b/i;
const VAULT_ENV_VAR_IN_TEXT_RE = /\bVIBECODE_VAULT_DIR\b/i;
const INLINE_SPEC_PREFIX_RE =
  /^\s*(?:\{|(?:openapi|swagger|asyncapi|openrpc|_type)\s*:|(?:syntax\s*=|package\s+[A-Za-z_][A-Za-z0-9_.]*\s*;|message\s+[A-Za-z_]\w*\s*\{|service\s+[A-Za-z_]\w*\s*\{)|(?:type|schema|input|interface|enum|union|scalar|query|mutation|subscription)\s+[A-Za-z_{]|meta\s*\{|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+|curl(?:\.exe)?\s+)/i;
const CURL_INLINE_RE = /^\s*(?:[^\s"'`]*[\\/])?curl(?:\.exe)?\s+/i;
const PATH_TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const MAX_COMMAND_TOKEN_DEPTH = 6;
const MAX_COMMAND_TOKEN_NODES = 512;
const MAX_NORMALIZE_PASSES = 16;
const SHELL_OPERATOR_SPLIT_RE = /[;|&<>()`\r\n,]+/;
const CURL_LONG_AT_FLAGS = new Set([
  "--data",
  "--data-binary",
  "--data-raw",
  "--data-ascii",
  "--data-urlencode",
  "--json",
  "--header"
]);
const CURL_LONG_FORM_FLAGS = new Set(["--form", "--form-string"]);
const CURL_LONG_FILE_FLAGS = new Set([
  "--config",
  "--cookie-jar",
  "--upload-file",
  "--output",
  "--cacert",
  "--cert",
  "--key",
  "--netrc-file",
  "--proxy-cacert",
  "--proxy-cert",
  "--proxy-key",
  "--trace",
  "--trace-ascii",
  "--dump-header"
]);
const CURL_SHORT_AT_FLAGS = new Set(["d", "H"]);
const CURL_SHORT_FILE_FLAGS = new Set(["K", "c", "T", "o", "E", "D"]);
const CURL_SHORT_BOOL_FLAGS = new Set(["s", "S", "L", "i", "I", "k", "v", "f", "G", "g", "N", "O", "4", "6", "0"]);
const CURL_SHORT_NON_FILE_VALUE_FLAGS = new Set(["X", "u", "U", "A", "e", "w", "m", "x"]);

function detectDomainInWorkspace(rootDir: string, source: string): Domain {
  const trimmed = source.trim();
  if (!trimmed || isPureHttpUrlToken(trimmed, { allowWs: true })) return detectDomain(trimmed);
  if (!/[\r\n]/.test(trimmed)) {
    const absCandidate = path.resolve(rootDir, trimmed);
    if (fs.existsSync(absCandidate)) {
      return detectDomain(absCandidate);
    }
  }
  return detectDomain(trimmed);
}

function textMentionsVaultOrHoldout(rawText: string, rootDir: string): boolean {
  const lower = rawText.toLowerCase();
  if (lower.includes(".vibecode-vault")) return true;
  if (
    HOLDOUT_FILENAME_IN_TEXT_RE.test(rawText) ||
    LEGACY_HOLDOUT_IN_TEXT_RE.test(rawText) ||
    VAULT_ENV_VAR_IN_TEXT_RE.test(rawText)
  ) {
    return true;
  }
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (envVault) {
    const resolvedVault = path.resolve(expandLeadingTilde(envVault, rootDir));
    const realVault = safeRealpathOrNearestAncestor(resolvedVault);
    for (const variant of [envVault, resolvedVault, realVault, resolvedVault.replace(/\\/g, "/"), realVault.replace(/\\/g, "/")]) {
      if (variant && lower.includes(variant.toLowerCase())) return true;
    }
  }
  if (!/[\r\n]/.test(rawText)) {
    for (const expanded of expandLeadingTildeCandidates(rawText, rootDir)) {
      const candidate = path.resolve(rootDir, expanded);
      if (
        isInsideVaultDirectory(candidate) ||
        isInsideVaultDir(candidate, rootDir) ||
        hasVaultOrHoldoutSegment(candidate) ||
        hasVaultOrHoldoutSegment(safeRealpathOrNearestAncestor(candidate))
      ) {
        return true;
      }
      if ((rawText.includes("/") || rawText.includes("\\") || fs.existsSync(candidate) || lstatExists(candidate)) &&
        isPathTargetingVaultOrHoldout(candidate, rootDir)) {
        return true;
      }
    }
  }
  return false;
}

function stripOuterMatchingQuotes(raw: string): string {
  let cand = raw.trim();
  while (
    cand.length >= 2 &&
    ((cand.startsWith('"') && cand.endsWith('"')) || (cand.startsWith("'") && cand.endsWith("'")))
  ) {
    cand = cand.slice(1, -1).trim();
  }
  return cand;
}

function expandCommandEnvVars(raw: string, rootDir: string): string {
  const absRoot = path.resolve(rootDir);
  const absHome = os.homedir();
  const vaultBase = path.resolve(
    expandLeadingTilde(process.env.VIBECODE_VAULT_DIR?.trim() || "~/.vibecode-vault", absRoot)
  );
  const oldPwd = process.env.OLDPWD?.trim();
  const absOldPwd = oldPwd ? path.resolve(oldPwd) : undefined;
  return raw.replace(
    /\$\{(PWD|HOME|VIBECODE_VAULT_DIR|OLDPWD)(?:(?::?[-=?]|[%#]+)[^}]*)?\}|\$(PWD|HOME|VIBECODE_VAULT_DIR|OLDPWD)(?![A-Za-z0-9_])/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      if (name === "PWD") return absRoot;
      if (name === "HOME") return absHome;
      if (name === "VIBECODE_VAULT_DIR") return vaultBase;
      if (name === "OLDPWD" && absOldPwd) return absOldPwd;
      return match;
    }
  );
}

interface NormalizedCandidateResult {
  value: string;
  converged: boolean;
}

function normalizeCommandCandidatePath(rawCand: string, rootDir: string): NormalizedCandidateResult {
  let cand = rawCand.trim();
  let converged = false;

  for (let pass = 0; pass < MAX_NORMALIZE_PASSES; pass++) {
    const prev = cand;
    cand = stripOuterMatchingQuotes(cand);
    cand = cand.replace(/^(?:\$\(|[0-9]+(?=[<>])|[<>]+|@)+/, "");
    cand = stripOuterMatchingQuotes(cand);
    cand = cand.replace(/\)+$/, "");
    if (/^file:\/\//i.test(cand)) {
      let fileRest = cand.replace(/^file:\/\//i, "").replace(/[?#].*$/, "");
      if (fileRest.includes("%")) {
        try {
          fileRest = decodeURIComponent(fileRest);
        } catch {
          // Keep raw remainder when percent-encoding is malformed.
        }
      }
      fileRest = fileRest.replace(/^(?:localhost|127\.0\.0\.1)(?=[\\/]|$)/i, "");
      cand = fileRest.replace(/^\/+(?=[$~])/, "");
    }
    cand = expandCommandEnvVars(cand, rootDir);
    cand = expandLeadingTilde(cand, rootDir);
    if (process.platform === "win32") {
      cand = cand.replace(/^[\\/.]+(?=[A-Za-z]:[\\/])/, "");
    }
    cand = cand.trim();
    if (cand === prev) {
      converged = true;
      break;
    }
  }

  if (!converged) {
    return { value: cand.trim(), converged: false };
  }

  cand = cand.replace(/^(?:\$\{|\$)+/, "");
  cand = cand.replace(/[)}]+$/, "");
  return { value: cand.trim(), converged: true };
}

function needsRecursiveTokenization(trimmed: string): boolean {
  if (SHELL_OPERATOR_SPLIT_RE.test(trimmed)) return true;
  const parts = splitCommand(trimmed);
  return parts.length > 1 || (parts.length === 1 && parts[0] !== trimmed);
}

interface RecursiveCommandCandidatesResult {
  candidates: string[];
  truncated: boolean;
  unconverged: boolean;
}

function collectRecursiveCommandCandidates(rawText: string, rootDir: string): RecursiveCommandCandidatesResult {
  const candidates: string[] = [];
  const seenCandidates = new Set<string>();
  const visited = new Set<string>();
  const queue: Array<{ text: string; depth: number }> = [];
  let truncated = false;
  let unconverged = false;

  const recordCandidate = (value: string): void => {
    if (!value || isPureHttpUrlToken(value) || seenCandidates.has(value)) return;
    seenCandidates.add(value);
    candidates.push(value);
  };

  const enqueue = (text: string, depth: number): void => {
    const trimmed = text.trim();
    if (!trimmed || isPureHttpUrlToken(trimmed)) return;
    if (depth > 0 && !needsRecursiveTokenization(trimmed)) return;
    if (visited.has(trimmed)) return;
    if (depth > MAX_COMMAND_TOKEN_DEPTH || visited.size >= MAX_COMMAND_TOKEN_NODES) {
      truncated = true;
      return;
    }
    visited.add(trimmed);
    queue.push({ text: trimmed, depth });
  };

  const addCandidate = (rawCand: string): void => {
    const trimmed = rawCand.trim();
    if (!trimmed || isPureHttpUrlToken(trimmed)) return;
    recordCandidate(trimmed);
    const { value: normalized, converged } = normalizeCommandCandidatePath(trimmed, rootDir);
    if (!converged) {
      unconverged = true;
    }
    recordCandidate(normalized);
    if (process.platform !== "win32" && normalized.includes("\\")) {
      let unescaped = normalized;
      for (let pass = 0; pass < MAX_NORMALIZE_PASSES && unescaped.includes("\\"); pass++) {
        const next = unescaped.replace(/\\(.)/g, "$1").trim();
        if (next === unescaped) break;
        unescaped = next;
      }
      unescaped = unescaped.replace(/\\+$/, "").trim();
      recordCandidate(unescaped);
      const unescapedNorm = normalizeCommandCandidatePath(unescaped, rootDir);
      if (!unescapedNorm.converged) {
        unconverged = true;
      }
      recordCandidate(unescapedNorm.value);
    }
  };

  enqueue(rawText, 0);

  while (queue.length > 0 && !truncated && !unconverged) {
    const { text, depth } = queue.shift()!;

    const splitToks = splitCommand(text);
    const opToks = text.split(SHELL_OPERATOR_SPLIT_RE);
    const combined = [...splitToks, ...opToks];

    for (const rawTok of combined) {
      if (truncated || unconverged) break;
      const tok = rawTok.trim();
      if (!tok || isPureHttpUrlToken(tok)) continue;

      addCandidate(tok);

      const hasWhitespace = /\s/.test(tok);
      if (!hasWhitespace) {
        for (let eqIdx = tok.indexOf("="); eqIdx >= 0 && eqIdx < tok.length - 1; eqIdx = tok.indexOf("=", eqIdx + 1)) {
          const rhs = tok.slice(eqIdx + 1).trim();
          addCandidate(rhs);
          enqueue(rhs, depth + 1);
        }

        for (let atIdx = tok.indexOf("@"); atIdx >= 0 && atIdx < tok.length - 1; atIdx = tok.indexOf("@", atIdx + 1)) {
          const atPath = tok.slice(atIdx + 1).trim();
          addCandidate(atPath);
          enqueue(atPath, depth + 1);
        }
      } else {
        const firstSpace = tok.search(/\s/);
        const eqIdx = tok.indexOf("=");
        if (eqIdx >= 0 && eqIdx < firstSpace && eqIdx < tok.length - 1) {
          addCandidate(tok.slice(eqIdx + 1).trim());
        }
        const atIdx = tok.indexOf("@");
        if (atIdx >= 0 && atIdx < firstSpace && atIdx < tok.length - 1) {
          addCandidate(tok.slice(atIdx + 1).trim());
        }
      }

      if (/^file:\/\//i.test(tok)) {
        try {
          const u = new URL(tok);
          if (u.pathname) {
            let decodedPathname = u.pathname;
            if (decodedPathname.includes("%")) {
              try {
                decodedPathname = decodeURIComponent(decodedPathname);
              } catch {
                // Keep raw pathname when percent-encoding is malformed.
              }
            }
            addCandidate(decodedPathname);
          }
        } catch {
          // Ignore malformed file URL.
        }
        const strippedFile = tok.replace(/^file:\/\/(?:localhost|127\.0\.0\.1)?/i, "");
        if (strippedFile) {
          addCandidate(strippedFile);
          enqueue(strippedFile, depth + 1);
        }
      }

      const expandedTok = expandCommandEnvVars(
        tok.replace(/\$\{IFS\}|\$IFS(?![A-Za-z0-9_])/g, " "),
        rootDir
      );
      const stripped = expandedTok
        .replace(/^(?:\$\(|[0-9]+[<>]+|[<>]+)+/, "")
        .replace(/\)+$/, "")
        .trim();
      if (stripped && stripped !== tok) {
        addCandidate(stripped);
        enqueue(stripped, depth + 1);
      }

      if (tok !== text) {
        enqueue(tok, depth + 1);
      }
    }
  }

  return { candidates, truncated, unconverged };
}

function commandTokensTargetVaultOrHoldout(rawText: string, rootDir: string): boolean {
  const { candidates, truncated, unconverged } = collectRecursiveCommandCandidates(rawText, rootDir);
  if (truncated || unconverged) {
    return true;
  }
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  const envVaultVariants: string[] = [];
  if (envVault) {
    const resolvedVault = path.resolve(expandLeadingTilde(envVault, rootDir));
    const realVault = safeRealpathOrNearestAncestor(resolvedVault);
    for (const variant of [envVault, resolvedVault, realVault, resolvedVault.replace(/\\/g, "/"), realVault.replace(/\\/g, "/")]) {
      if (variant) envVaultVariants.push(variant.toLowerCase());
    }
  }
  for (const cand of candidates) {
    const lowerCand = cand.toLowerCase();
    if (
      hasVaultOrHoldoutSegment(cand) ||
      HOLDOUT_FILENAME_IN_TEXT_RE.test(cand) ||
      LEGACY_HOLDOUT_IN_TEXT_RE.test(cand) ||
      VAULT_ENV_VAR_IN_TEXT_RE.test(cand) ||
      envVaultVariants.some((v) => lowerCand.includes(v))
    ) {
      return true;
    }
    for (const expanded of expandLeadingTildeCandidates(cand, rootDir)) {
      const resolved = path.resolve(rootDir, expanded);
      const realTarget = safeRealpathOrNearestAncestor(resolved);
      if (
        isInsideVaultDirectory(resolved) ||
        isInsideVaultDirectory(realTarget) ||
        isInsideVaultDir(resolved, rootDir) ||
        isInsideVaultDir(realTarget, rootDir) ||
        hasVaultOrHoldoutSegment(resolved) ||
        hasVaultOrHoldoutSegment(realTarget)
      ) {
        return true;
      }
      if ((cand.includes("/") || cand.includes("\\") || fs.existsSync(resolved) || lstatExists(resolved)) &&
        isPathTargetingVaultOrHoldout(resolved, rootDir)) {
        return true;
      }
    }
  }
  return false;
}

function assertNoVaultAccessInText(rootDir: string, rawText: string, fieldName: string): void {
  if (rawText.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  if (textMentionsVaultOrHoldout(rawText, rootDir)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(rawText, true)}`
    );
  }
  if (isPureHttpUrlToken(rawText, { allowWs: true })) return;
  if (commandTokensTargetVaultOrHoldout(rawText, rootDir)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(rawText, true)}`
    );
  }
}

function assertMcpPathContainedInWorkspace(rootDir: string, rawPath: string, fieldName: string): void {
  const trimmed = rawPath.trim();
  const baseRoot = path.resolve(rootDir);
  const realBase = safeRealpath(baseRoot);
  const resolved = path.resolve(baseRoot, expandLeadingTilde(trimmed, baseRoot));
  const realTarget = safeRealpathOrNearestAncestor(resolved);
  if (hasVaultOrHoldoutSegment(trimmed) || isPathTargetingVaultOrHoldout(resolved, baseRoot) || isPathTargetingVaultOrHoldout(realTarget, baseRoot)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} cannot access vault or holdout paths: ${redactVaultOrText(trimmed, true)}`
    );
  }
  if (hasCrossPlatformPathEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  if (!isInsideOrEqualDir(resolved, baseRoot) || !isInsideOrEqualDir(realTarget, realBase)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
}

function validateMcpInlineCurlArgs(rootDir: string, rawText: string, fieldName: string): void {
  const unfolded = rawText.replace(/\\\r?\n/g, " ");
  const lines = unfolded.split(/\r?\n/);

  const checkFileCandidate = (rawFilePath: string | undefined): void => {
    if (!rawFilePath) return;
    const cleaned = rawFilePath.trim();
    if (!cleaned || cleaned === "-") return;
    assertMcpPathContainedInWorkspace(rootDir, cleaned, fieldName);
    if (/[;|&]/.test(cleaned)) {
      const beforeOp = cleaned.split(/[;|&]/)[0]?.trim();
      if (beforeOp && beforeOp !== "-") {
        assertMcpPathContainedInWorkspace(rootDir, beforeOp, fieldName);
      }
    }
  };

  const checkAtValue = (rawVal: string | undefined, allowNamedUrlencode = false): void => {
    if (!rawVal) return;
    const val = rawVal.trim();
    if (val.startsWith("@")) {
      checkFileCandidate(val.slice(1));
      return;
    }
    if (allowNamedUrlencode && !val.startsWith("=")) {
      const atIdx = val.indexOf("@");
      const eqIdx = val.indexOf("=");
      if (atIdx >= 0 && (eqIdx < 0 || atIdx < eqIdx)) {
        checkFileCandidate(val.slice(atIdx + 1));
      }
    }
  };

  const checkFormValue = (rawVal: string | undefined): void => {
    if (!rawVal) return;
    const val = rawVal.trim();
    const eqIdx = val.indexOf("=");
    const rhs = eqIdx >= 0 ? val.slice(eqIdx + 1).trim() : val;
    if (rhs.startsWith("@") || rhs.startsWith("<")) {
      const filePart = rhs.slice(1).split(";")[0];
      checkFileCandidate(filePart);
    }
  };

  const checkCookieValue = (rawVal: string | undefined): void => {
    if (!rawVal) return;
    const val = rawVal.trim();
    if (!val || val === "-") return;
    const candidate = path.resolve(rootDir, expandLeadingTilde(val.replace(/^@/, ""), rootDir));
    const looksLikeFile =
      !val.includes("=") ||
      val.includes("/") ||
      val.includes("\\") ||
      val.startsWith("~") ||
      val.startsWith("@") ||
      PATH_TRAVERSAL_SEGMENT_RE.test(val) ||
      lstatExists(candidate) ||
      fs.existsSync(candidate);
    if (looksLikeFile) {
      checkFileCandidate(val.replace(/^@/, ""));
    }
  };

  const checkInlineUrlCandidate = (rawUrl: string | undefined): void => {
    if (!rawUrl) return;
    const val = rawUrl.trim();
    if (!val) return;
    if (/^(?:https?|wss?):\/\//i.test(val)) {
      validateMcpHttpUrl(val, fieldName, { allowWs: true, allowUserinfo: true, errorCode: "CONTRACT_INVALID" });
    }
  };

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;
    const tokens = splitCommand(trimmedLine);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (/^file:\/\//i.test(tok)) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot use file:// URLs: ${redactMcpText(tok)}`);
      }
      if (tok === "--") break;

      if (tok.startsWith("--")) {
        const eqIdx = tok.indexOf("=");
        const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
        const inlineVal = eqIdx > 0 ? tok.slice(eqIdx + 1) : undefined;
        const consumeVal = (): string | undefined => (inlineVal !== undefined ? inlineVal : tokens[++i]);

        if (CURL_LONG_AT_FLAGS.has(flag)) {
          checkAtValue(consumeVal(), flag === "--data-urlencode");
        } else if (CURL_LONG_FORM_FLAGS.has(flag)) {
          checkFormValue(consumeVal());
        } else if (CURL_LONG_FILE_FLAGS.has(flag)) {
          checkFileCandidate(consumeVal());
        } else if (flag === "--cookie") {
          checkCookieValue(consumeVal());
        } else if (flag === "--url") {
          checkInlineUrlCandidate(consumeVal());
        } else if (inlineVal !== undefined) {
          checkInlineUrlCandidate(inlineVal);
        }
        continue;
      }

      if (tok.startsWith("-") && tok.length > 1) {
        for (let j = 1; j < tok.length; j++) {
          const ch = tok[j];
          if (CURL_SHORT_BOOL_FLAGS.has(ch)) continue;
          const rest = j + 1 < tok.length ? tok.slice(j + 1) : undefined;
          const consumeShortVal = (): string | undefined => (rest !== undefined ? rest : tokens[++i]);

          if (CURL_SHORT_AT_FLAGS.has(ch)) {
            checkAtValue(consumeShortVal());
          } else if (ch === "F") {
            checkFormValue(consumeShortVal());
          } else if (CURL_SHORT_FILE_FLAGS.has(ch)) {
            checkFileCandidate(consumeShortVal());
          } else if (ch === "b") {
            checkCookieValue(consumeShortVal());
          } else if (CURL_SHORT_NON_FILE_VALUE_FLAGS.has(ch)) {
            consumeShortVal();
          }
          break;
        }
        continue;
      }

      checkInlineUrlCandidate(tok);
    }
  }
}

const DISALLOWED_MCP_URL_SCHEME_RE = /^(?:file|javascript|data|vbscript|blob|about|mailto|ftp|ftps|gopher):/i;

function assertNotDisallowedUrlScheme(rawValue: string, fieldName: string): void {
  if (/^file:\/\//i.test(rawValue)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot use file:// URLs: ${redactMcpText(rawValue)}`);
  }
  if (DISALLOWED_MCP_URL_SCHEME_RE.test(rawValue)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} uses unsupported URL scheme: ${redactMcpText(rawValue)}`);
  }
}

const ANDROID_PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const ANDROID_ACTIVITY_NAME_RE = /^[A-Za-z0-9_.$]+$/;
const ANDROID_DEVICE_SERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;

function validateMcpDevice(rawDevice: unknown, fieldName: string): string | undefined {
  if (rawDevice === undefined) return undefined;
  if (typeof rawDevice !== "string" || !rawDevice.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty Android device serial string.`);
  }
  const trimmed = rawDevice.trim();
  if (STRICT_CONTROL_CHARS_RE.test(trimmed) || !ANDROID_DEVICE_SERIAL_RE.test(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `Invalid ${fieldName} serial: ${redactMcpText(trimmed)}`);
  }
  return trimmed;
}

function validateMcpAndroidComponent(component: string, fieldName: string): void {
  const slashIdx = component.indexOf("/");
  if (slashIdx >= 0) {
    const packageName = component.slice(0, slashIdx).trim();
    const activity = component.slice(slashIdx + 1).trim();
    if (!ANDROID_PACKAGE_NAME_RE.test(packageName)) {
      throw new VibecodeError("CONTRACT_INVALID", `Invalid Android package name in ${fieldName}: ${redactMcpText(packageName)}`);
    }
    if (!activity || activity.includes("..") || !ANDROID_ACTIVITY_NAME_RE.test(activity)) {
      throw new VibecodeError("CONTRACT_INVALID", `Invalid Android activity name in ${fieldName}: ${redactMcpText(activity)}`);
    }
    return;
  }
  if (!ANDROID_PACKAGE_NAME_RE.test(component)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Invalid Android ${fieldName} "${redactMcpText(component)}". Expected <package>, <package>/<activity>, or <path.apk>[::<package>[/<activity>]].`
    );
  }
}

function validateMcpAndroidSpec(rootDir: string, rawValue: string, fieldName: string): void {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  if (STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain control characters.`);
  }
  assertNoVaultAccessInText(rootDir, trimmed, fieldName);
  assertNotDisallowedUrlScheme(trimmed, fieldName);
  if (trimmed.includes("::")) {
    const idx = trimmed.indexOf("::");
    const apkPath = trimmed.slice(0, idx).trim();
    const component = trimmed.slice(idx + 2).trim();
    if (!apkPath) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} APK path before '::' must not be empty.`);
    }
    assertMcpPathContainedInWorkspace(rootDir, apkPath, fieldName);
    if (!component) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must include <package>[/<activity>] after '::'.`);
    }
    validateMcpAndroidComponent(component, fieldName);
    return;
  }
  if (/\.apk$/i.test(trimmed)) {
    assertMcpPathContainedInWorkspace(rootDir, trimmed, fieldName);
    return;
  }
  validateMcpAndroidComponent(trimmed, fieldName);
}

function validateMcpTestCommand(rootDir: string, rawValue: string, fieldName: string): void {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  if (STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain control characters.`);
  }
  assertNoVaultAccessInText(rootDir, trimmed, fieldName);
  assertNotDisallowedUrlScheme(trimmed, fieldName);
  if (/[\r\n]/.test(trimmed)) return;
  const tokens = splitCommand(trimmed);
  if (tokens.length !== 1) return;
  const candidate = path.resolve(rootDir, expandLeadingTilde(trimmed, rootDir));
  const baseRoot = path.resolve(rootDir);
  const realBase = safeRealpath(baseRoot);
  const realCandidate = safeRealpathOrNearestAncestor(candidate);
  const existsOrSymlinkOnDisk = lstatExists(candidate) || fs.existsSync(candidate);
  const containsTraversal =
    PATH_TRAVERSAL_SEGMENT_RE.test(trimmed) ||
    hasCrossPlatformPathEscape(trimmed) ||
    /^~(?:[+-]|[A-Za-z0-9._-]+)?(?:[\\/]|$)/.test(trimmed);
  if (existsOrSymlinkOnDisk) {
    if (isInsideOrEqualDir(candidate, baseRoot) && !isInsideOrEqualDir(realCandidate, realBase)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    if (!isInsideOrEqualDir(candidate, baseRoot)) {
      let isDir = false;
      let isExecutableFile = false;
      try {
        const st = fs.statSync(candidate);
        isDir = st.isDirectory();
        isExecutableFile =
          st.isFile() &&
          (process.platform === "win32" ? /\.(exe|cmd|bat|com)$/i.test(candidate) : (st.mode & 0o111) !== 0);
      } catch {
        // Broken symlink outside workspace.
      }
      const ext = path.extname(candidate).toLowerCase();
      if (isDir || NON_EXEC_DATA_EXTS.has(ext) || !isExecutableFile) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
      }
    }
    return;
  }
  if (containsTraversal || !isInsideOrEqualDir(candidate, baseRoot) || !isInsideOrEqualDir(realCandidate, realBase)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
}

function validateMcpHttpUrl(
  rawUrl: string,
  fieldName: string,
  options: { allowWs?: boolean; allowUserinfo?: boolean; errorCode?: string } = {}
): URL {
  const parsed = parseSafeHttpBaseUrl(rawUrl, { allowWs: options.allowWs });
  return validateHttpUrlNoSsrf(parsed.toString(), {
    allowWs: options.allowWs,
    allowUserinfo: options.allowUserinfo === true,
    errorCode: options.errorCode ?? "CONTRACT_INVALID",
    label: fieldName
  });
}

function validateMcpStdioCommand(rootDir: string, rawValue: string, fieldName: string): void {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  if (isPureHttpUrlToken(trimmed, { allowWs: true }) || /^(?:https?|wss?):\/\//i.test(trimmed)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fieldName} for domain "mcp" must be a local stdio command, not an HTTP/WS URL.`
    );
  }
  validateMcpTestCommand(rootDir, trimmed, fieldName);
}

function validateMcpSource(rootDir: string, rawSource: string, explicitDomain: string | undefined, fieldName: string): void {
  const trimmed = rawSource.trim();
  if (!trimmed) return;
  assertNoVaultAccessInText(rootDir, trimmed, fieldName);
  assertNotDisallowedUrlScheme(trimmed, fieldName);
  const domain = explicitDomain?.toLowerCase();
  if (domain === "android") {
    validateMcpAndroidSpec(rootDir, trimmed, fieldName);
    return;
  }
  if (domain === "test") {
    validateMcpTestCommand(rootDir, trimmed, fieldName);
    return;
  }
  if (domain === "mcp") {
    validateMcpStdioCommand(rootDir, trimmed, fieldName);
    return;
  }
  if (domain === "stream") {
    try {
      validateMcpHttpUrl(trimmed, fieldName, {
        allowWs: true,
        errorCode: "CONTRACT_INVALID"
      });
    } catch (err: unknown) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName}: ${redactMcpText(errorMessage(err))}`);
    }
    return;
  }
  if (
    domain !== "cli" &&
    domain !== "script" &&
    (isPureHttpUrlToken(trimmed, { allowWs: true }) ||
      ((domain === "web" || domain === "url" || domain === "api") && /^(?:https?|wss?):\/\//i.test(trimmed)))
  ) {
    try {
      validateMcpHttpUrl(trimmed, fieldName, {
        allowWs: domain === "api" || !domain,
        errorCode: "CONTRACT_INVALID"
      });
    } catch (err: unknown) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName}: ${redactMcpText(errorMessage(err))}`);
    }
    return;
  }

  if (domain === "repo") {
    resolveMcpContainedDir(rootDir, trimmed, fieldName);
    return;
  }
  if (domain && STRICT_SOURCE_FILE_DOMAINS.has(domain)) {
    assertMcpPathContainedInWorkspace(rootDir, trimmed, fieldName);
    return;
  }

  const hasNewline = /[\r\n]/.test(trimmed);
  const looksStrictlyInline = INLINE_SPEC_PREFIX_RE.test(trimmed);
  const looksInlineCurl = CURL_INLINE_RE.test(trimmed) || isCurlCommandText(trimmed);
  const candidate = !hasNewline ? path.resolve(rootDir, expandLeadingTilde(trimmed, rootDir)) : "";
  const existsOrSymlinkOnDisk = !hasNewline && (lstatExists(candidate) || fs.existsSync(candidate));
  const containsTraversal =
    !hasNewline &&
    (PATH_TRAVERSAL_SEGMENT_RE.test(trimmed) ||
      hasCrossPlatformPathEscape(trimmed) ||
      /^~(?:[+-]|[A-Za-z0-9._-]+)?(?:[\\/]|$)/.test(trimmed));

  if (domain && HYBRID_PATH_OR_INLINE_DOMAINS.has(domain)) {
    if (!hasNewline && (containsTraversal || existsOrSymlinkOnDisk || !looksStrictlyInline)) {
      assertMcpPathContainedInWorkspace(rootDir, trimmed, fieldName);
      if (existsOrSymlinkOnDisk) {
        for (const brunoEntry of ["bruno.json", "environments"]) {
          const brunoPath = path.join(candidate, brunoEntry);
          if (lstatExists(brunoPath)) {
            assertMcpPathContainedInWorkspace(rootDir, brunoPath, fieldName);
          }
        }
      }
      return;
    }
    if (domain === "curl" || looksInlineCurl) {
      validateMcpInlineCurlArgs(rootDir, trimmed, fieldName);
    }
    return;
  }

  if (!domain) {
    if (looksInlineCurl) {
      validateMcpInlineCurlArgs(rootDir, trimmed, fieldName);
    }
    if (!hasNewline) {
      const tokens = splitCommand(trimmed);
      const baseRoot = path.resolve(rootDir);
      const realBase = safeRealpath(baseRoot);
      const realCandidate = safeRealpathOrNearestAncestor(candidate);
      if (existsOrSymlinkOnDisk) {
        if (isInsideOrEqualDir(candidate, baseRoot) && !isInsideOrEqualDir(realCandidate, realBase)) {
          throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
        }
        if (!isInsideOrEqualDir(candidate, baseRoot)) {
          let isDir = false;
          let isExecutableFile = false;
          try {
            const st = fs.statSync(candidate);
            isDir = st.isDirectory();
            isExecutableFile =
              st.isFile() &&
              (process.platform === "win32" ? /\.(exe|cmd|bat|com)$/i.test(candidate) : (st.mode & 0o111) !== 0);
          } catch {
            // Broken symlink outside workspace.
          }
          const ext = path.extname(candidate).toLowerCase();
          if (isDir || NON_EXEC_DATA_EXTS.has(ext) || !isExecutableFile) {
            throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
          }
        }
        for (const brunoEntry of ["bruno.json", "environments"]) {
          const brunoPath = path.join(candidate, brunoEntry);
          if (lstatExists(brunoPath)) {
            assertMcpPathContainedInWorkspace(rootDir, brunoPath, fieldName);
          }
        }
        return;
      }
      if (tokens.length === 1 && (containsTraversal || !looksStrictlyInline)) {
        if (containsTraversal) {
          throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
        }
        if (!isInsideOrEqualDir(candidate, baseRoot) || !isInsideOrEqualDir(realCandidate, realBase)) {
          throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
        }
      }
    }
  }
}

function validateMcpEnv(rootDir: string, env: Record<string, string> | undefined): void {
  if (!env) return;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "VIBECODE_VAULT_DIR") {
      throw new VibecodeError("CONTRACT_INVALID", "env cannot override VIBECODE_VAULT_DIR.");
    }
    assertNoVaultAccessInText(rootDir, value, `env.${key}`);
  }
}

function validateMcpProbeNestedStrings(rootDir: string, value: unknown, fieldPath: string, depth = 0): void {
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.includes("\0")) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldPath} must not contain NUL bytes.`);
    }
    assertNoVaultAccessInText(rootDir, value, fieldPath);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        validateMcpProbeNestedStrings(rootDir, value[i], `${fieldPath}[${i}]`, depth + 1);
      }
    }
    return;
  }
  if (isPlainObjectSafe(value)) {
    for (const k of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(k)) continue;
      if (STRICT_CONTROL_CHARS_RE.test(k)) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldPath} key must not contain control characters.`);
      }
      assertNoVaultAccessInText(rootDir, k, `${fieldPath}.${k}`);
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (desc && "value" in desc) {
        validateMcpProbeNestedStrings(rootDir, desc.value, `${fieldPath}.${k}`, depth + 1);
      }
    }
  }
}

function validateMcpProbes(rootDir: string, rawProbes: unknown): void {
  if (!Array.isArray(rawProbes)) return;
  for (let i = 0; i < rawProbes.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(rawProbes, i)) continue;
    const item = rawProbes[i];
    if (typeof item === "string") {
      assertNoVaultAccessInText(rootDir, item, `probes[${i}]`);
      if (STRICT_CONTROL_CHARS_RE.test(item)) {
        throw new VibecodeError("CONTRACT_INVALID", `probes[${i}] must not contain control characters.`);
      }
    } else if (isPlainObjectSafe(item)) {
      assertNoForbiddenObjectKeysDeep(item, `probes[${i}]`, { errorCode: "CONTRACT_INVALID" });
      if (item.name !== undefined) {
        if (typeof item.name !== "string") {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].name must be a string.`);
        }
        assertNoVaultAccessInText(rootDir, item.name, `probes[${i}].name`);
        if (STRICT_CONTROL_CHARS_RE.test(item.name)) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].name must not contain control characters.`);
        }
      }
      if (item.op !== undefined) {
        if (typeof item.op !== "string" || !item.op.trim()) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].op must be a non-empty string.`);
        }
        assertNoVaultAccessInText(rootDir, item.op, `probes[${i}].op`);
        if (STRICT_CONTROL_CHARS_RE.test(item.op)) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].op must not contain control characters.`);
        }
      }
      if (item.method !== undefined) {
        if (typeof item.method !== "string" || !item.method.trim()) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].method must be a non-empty string.`);
        }
        assertNoVaultAccessInText(rootDir, item.method, `probes[${i}].method`);
        if (STRICT_CONTROL_CHARS_RE.test(item.method)) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].method must not contain control characters.`);
        }
      }
      if (item.rawFrame !== undefined) {
        if (typeof item.rawFrame !== "string") {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].rawFrame must be a string.`);
        }
        if (item.rawFrame.includes("\0")) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].rawFrame must not contain NUL bytes.`);
        }
        assertNoVaultAccessInText(rootDir, item.rawFrame, `probes[${i}].rawFrame`);
      }
      if (item.op === "raw" && typeof item.rawFrame !== "string") {
        throw new VibecodeError("CONTRACT_INVALID", `probes[${i}] with op "raw" requires a string rawFrame.`);
      }
      if (item.params !== undefined) {
        validateMcpProbeNestedStrings(rootDir, item.params, `probes[${i}].params`);
      }
      if (item.expected !== undefined) {
        if (!isPlainObjectSafe(item.expected)) {
          throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].expected must be an object.`);
        }
        validateMcpProbeNestedStrings(rootDir, item.expected, `probes[${i}].expected`);
      }
      if (Array.isArray(item.args)) {
        for (let j = 0; j < item.args.length; j++) {
          if (typeof item.args[j] === "string") {
            const argStr = item.args[j] as string;
            assertNoVaultAccessInText(rootDir, argStr, `probes[${i}].args[${j}]`);
            if (STRICT_CONTROL_CHARS_RE.test(argStr)) {
              throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].args[${j}] must not contain control characters.`);
            }
          }
        }
      }
      if (typeof item.stdin === "string") {
        assertNoVaultAccessInText(rootDir, item.stdin, `probes[${i}].stdin`);
      }
      if (isPlainObjectSafe(item.env)) {
        for (const k of Object.getOwnPropertyNames(item.env)) {
          if (isForbiddenObjectKey(k)) {
            throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].env contains forbidden key: ${redactMcpText(k)}`);
          }
          if (STRICT_CONTROL_CHARS_RE.test(k)) {
            throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].env key must not contain control characters.`);
          }
          if (k.toUpperCase() === "VIBECODE_VAULT_DIR") {
            throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].env cannot override VIBECODE_VAULT_DIR.`);
          }
          const desc = Object.getOwnPropertyDescriptor(item.env, k);
          if (desc && "value" in desc && typeof desc.value === "string") {
            assertNoVaultAccessInText(rootDir, desc.value, `probes[${i}].env.${k}`);
            if (STRICT_CONTROL_CHARS_RE.test(desc.value)) {
              throw new VibecodeError("CONTRACT_INVALID", `probes[${i}].env.${redactMcpText(k)} must not contain control characters.`);
            }
          }
        }
      }
    }
  }
}

function validateMcpRoutesAndEndpoints(
  rootDir: string,
  routes: unknown,
  endpoints: unknown,
  flow?: unknown,
  holdoutRoutes?: unknown
): void {
  const checkUrlCandidate = (raw: unknown, fieldPath: string): void => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    assertNotDisallowedUrlScheme(trimmed, fieldPath);
    if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
      try {
        validateMcpHttpUrl(trimmed, fieldPath, { allowWs: true, errorCode: "CONTRACT_INVALID" });
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldPath}: ${redactMcpText(errorMessage(err))}`);
      }
    }
  };
  if (routes !== undefined) {
    validateMcpProbeNestedStrings(rootDir, routes, "routes");
    if (Array.isArray(routes)) {
      for (let i = 0; i < routes.length; i++) {
        const item = routes[i];
        if (typeof item === "string") checkUrlCandidate(item, `routes[${i}]`);
        else if (isPlainObjectSafe(item)) {
          checkUrlCandidate(item.path, `routes[${i}].path`);
          checkUrlCandidate(item.url, `routes[${i}].url`);
        }
      }
    }
  }
  if (endpoints !== undefined && endpoints !== null) {
    validateMcpProbeNestedStrings(rootDir, endpoints, "endpoints");
    if (Array.isArray(endpoints)) {
      for (let i = 0; i < endpoints.length; i++) {
        const item = endpoints[i];
        if (typeof item === "string") checkUrlCandidate(item, `endpoints[${i}]`);
        else if (isPlainObjectSafe(item)) {
          checkUrlCandidate(item.path, `endpoints[${i}].path`);
          checkUrlCandidate(item.url, `endpoints[${i}].url`);
        }
      }
    }
  }
  if (Array.isArray(holdoutRoutes)) {
    for (let i = 0; i < holdoutRoutes.length; i++) {
      if (typeof holdoutRoutes[i] !== "string") continue;
      assertNoVaultAccessInText(rootDir, holdoutRoutes[i], `holdoutRoutes[${i}]`);
      checkUrlCandidate(holdoutRoutes[i], `holdoutRoutes[${i}]`);
    }
  }
  if (flow !== undefined) {
    validateMcpProbeNestedStrings(rootDir, flow, "flow");
    const checkFlowSteps = (steps: unknown, prefix: string): void => {
      if (!Array.isArray(steps)) return;
      for (let s = 0; s < steps.length; s++) {
        const step = steps[s];
        if (!isPlainObjectSafe(step)) continue;
        checkUrlCandidate(step.url, `${prefix}[${s}].url`);
        checkUrlCandidate(step.path, `${prefix}[${s}].path`);
        if (isPlainObjectSafe(step.callback)) {
          checkUrlCandidate(step.callback.path, `${prefix}[${s}].callback.path`);
        }
      }
    };
    const workflows = Array.isArray(flow) ? flow : [flow];
    for (let w = 0; w < workflows.length; w++) {
      const wf = workflows[w];
      if (!isPlainObjectSafe(wf)) continue;
      checkUrlCandidate(wf.startPath, `flow[${w}].startPath`);
      checkFlowSteps(wf.steps, `flow[${w}].steps`);
      checkFlowSteps(wf.finallySteps, `flow[${w}].finallySteps`);
    }
  }
}

function validateMcpCommandsFileContent(rootDir: string, commandsFilePath: string): void {
  const read = readBoundedFileUtf8(commandsFilePath, 2 * 1024 * 1024, { noFollow: false, rejectBinary: false });
  if (!read.ok) return;
  for (const rawLine of read.text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    assertNoVaultAccessInText(rootDir, trimmed, "fromCommands");
  }
}

function collectTargetConsumingDomains(
  rootDir: string,
  contract: ContractV02,
  options: { invariantIds?: readonly string[]; mode?: VerifyMode } = {}
): Set<string> {
  const allContractInvs = [...(contract.invariants || []), ...readHoldouts(rootDir)];
  const filterIds =
    Array.isArray(options.invariantIds) && options.invariantIds.length > 0
      ? new Set(options.invariantIds)
      : null;
  let evaluated = filterIds ? allContractInvs.filter((inv) => filterIds.has(inv.id)) : allContractInvs;
  if (options.mode === "functional") {
    evaluated = evaluated.filter((inv) => inv.type !== "image_layout" && inv.type !== "image_perceptual");
  }

  const targetDomains = new Set<string>();
  for (const inv of evaluated) {
    const t = String(inv.type || "").toLowerCase();
    const dom = String(inv.domain || "").toLowerCase();
    if (t === "repo_exports") {
      targetDomains.add("repo");
    } else if (t === "image_layout" || t === "image_perceptual") {
      targetDomains.add("image");
    } else if (t === "video_timeline") {
      targetDomains.add("video");
    } else if (t === "android_app" || t === "android_visual") {
      targetDomains.add("android");
    } else if (t === "mcp_protocol") {
      targetDomains.add("mcp");
    } else if (t === "command") {
      targetDomains.add(dom === "test" ? "test" : "cli");
    } else if (t.startsWith("web_")) {
      targetDomains.add("web");
    } else if (t === "http_stream" || t === "ws_protocol" || t === "http") {
      targetDomains.add(dom === "stream" ? "stream" : "api");
    } else if (t === "http_workflow" || t === "perf_budget") {
      targetDomains.add("api");
    } else if (t.startsWith("plugin_")) {
      // Plugin invariants consume input.path/workspace rather than treating fallback target as a repo directory.
      continue;
    }
    if (dom === "rea" || dom === "cli-anything" || dom === "android" || dom === "test" || dom === "mcp" || dom === "stream") {
      targetDomains.add(dom);
    }
  }

  if (allContractInvs.length === 0) {
    for (const d of contract.target?.domains || []) {
      targetDomains.add(String(d).toLowerCase());
    }
  }
  return targetDomains;
}

function validateMcpTargetForDomain(
  rootDir: string,
  domain: string,
  rawTarget: string,
  fieldName: string
): void {
  const trimmed = rawTarget.trim();
  if (!trimmed) return;
  assertNoVaultAccessInText(rootDir, trimmed, fieldName);
  assertNotDisallowedUrlScheme(trimmed, fieldName);
  const lowerDomain = domain.toLowerCase();
  if (lowerDomain === "repo") {
    resolveMcpContainedDir(rootDir, trimmed, fieldName);
    return;
  }
  if (lowerDomain === "android") {
    validateMcpAndroidSpec(rootDir, trimmed, fieldName);
    return;
  }
  if (lowerDomain === "test") {
    validateMcpTestCommand(rootDir, trimmed, fieldName);
    return;
  }
  if (lowerDomain === "mcp") {
    validateMcpStdioCommand(rootDir, trimmed, fieldName);
    return;
  }
  if (STRICT_PATH_DOMAINS.has(lowerDomain)) {
    if (!isPureHttpUrlToken(trimmed, { allowWs: true })) {
      assertMcpPathContainedInWorkspace(rootDir, trimmed, fieldName);
      return;
    }
    try {
      validateMcpHttpUrl(trimmed, fieldName, { allowWs: false, errorCode: "CONTRACT_INVALID" });
    } catch (err: unknown) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName}: ${redactMcpText(errorMessage(err))}`);
    }
    return;
  }
  if (lowerDomain === "web" || lowerDomain === "url" || lowerDomain === "api" || lowerDomain === "stream") {
    try {
      validateMcpHttpUrl(trimmed, fieldName, {
        allowWs: lowerDomain === "api" || lowerDomain === "stream",
        errorCode: "CONFIG_INVALID"
      });
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", `${fieldName}: ${redactMcpText(errorMessage(err))}`);
    }
  }
}

function validateMcpFallbackTargetForContract(
  rootDir: string,
  rawTarget: string,
  targetDomains: ReadonlySet<string>,
  fieldName: string,
  overriddenTargets?: TargetMap
): void {
  const trimmed = rawTarget.trim();
  if (!trimmed) return;
  assertNoVaultAccessInText(rootDir, trimmed, fieldName);
  assertNotDisallowedUrlScheme(trimmed, fieldName);
  const isOverridden = (d: string): boolean =>
    Boolean(overriddenTargets && Object.prototype.hasOwnProperty.call(overriddenTargets, d));
  if (targetDomains.has("repo") && !isOverridden("repo")) {
    resolveMcpContainedDir(rootDir, trimmed, fieldName);
  } else if (targetDomains.has("android") && !isOverridden("android")) {
    validateMcpTargetForDomain(rootDir, "android", trimmed, fieldName);
  } else if (targetDomains.has("test") && !isOverridden("test")) {
    validateMcpTargetForDomain(rootDir, "test", trimmed, fieldName);
  } else if (targetDomains.has("mcp") && !isOverridden("mcp")) {
    validateMcpTargetForDomain(rootDir, "mcp", trimmed, fieldName);
  } else if (
    ((targetDomains.has("image") && !isOverridden("image")) ||
      (targetDomains.has("video") && !isOverridden("video")) ||
      (targetDomains.has("rea") && !isOverridden("rea")) ||
      (targetDomains.has("cli-anything") && !isOverridden("cli-anything"))) &&
    !isPureHttpUrlToken(trimmed, { allowWs: true })
  ) {
    assertMcpPathContainedInWorkspace(rootDir, trimmed, fieldName);
  } else if (
    (targetDomains.has("web") && !isOverridden("web")) ||
    (targetDomains.has("url") && !isOverridden("url")) ||
    (targetDomains.has("api") && !isOverridden("api")) ||
    (targetDomains.has("stream") && !isOverridden("stream"))
  ) {
    const fallbackDom =
      targetDomains.has("stream") && !isOverridden("stream")
        ? "stream"
        : targetDomains.has("api") && !isOverridden("api")
          ? "api"
          : "web";
    validateMcpTargetForDomain(rootDir, fallbackDom, trimmed, fieldName);
  } else if (
    !targetDomains.has("cli") &&
    !targetDomains.has("script") &&
    !targetDomains.has("test") &&
    !targetDomains.has("mcp") &&
    (isPureHttpUrlToken(trimmed, { allowWs: true }) || /^(?:https?|wss?):\/\//i.test(trimmed))
  ) {
    try {
      validateMcpHttpUrl(trimmed, fieldName, { allowWs: true, errorCode: "CONFIG_INVALID" });
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", `${fieldName}: ${redactMcpText(errorMessage(err))}`);
    }
  }
}

const MCP_EXAMPLE_SPEC_PATH_RE = /^(?:examples?|samples?|demos?|docs|tests?|__tests__|fixtures?|benchmarks?)\//i;
const MCP_LOCK_SPEC_PRIORITY: Readonly<Record<string, number>> = {
  openapi: 0,
  asyncapi: 1,
  openrpc: 2,
  proto: 3,
  graphql: 4,
  postman: 5,
  insomnia: 6,
  bruno: 7,
  "http-file": 8
};

function isExistingMcpWorkspaceFile(rootDir: string, relPath: string, allowDir = false): boolean {
  try {
    const st = fs.statSync(path.resolve(rootDir, relPath));
    return st.isFile() || (allowDir && st.isDirectory());
  } catch {
    return false;
  }
}

function buildMcpLockDiscoverHint(
  rootDir: string,
  report: ProjectDiscoveryReport,
  explicitDomain?: string,
  explicitTarget?: string
): LockDiscoverHint {
  const entryFiles: string[] = [];
  const seen = new Set<string>();
  const addFile = (rel: string | undefined): void => {
    if (!rel || seen.has(rel) || entryFiles.length >= 25) return;
    seen.add(rel);
    entryFiles.push(rel);
  };
  for (const ep of report.entrypoints) addFile(ep.path);
  for (const sp of report.specs) addFile(sp.path);
  for (const mf of report.manifests) addFile(mf.path);

  const baseHint: LockDiscoverHint = {
    name: report.projectName,
    ...(entryFiles.length > 0 ? { entryFiles } : {})
  };

  const cliEntry = report.entrypoints.find(
    (e) => e.kind === "cli" && typeof e.path === "string" && isExistingMcpWorkspaceFile(rootDir, e.path)
  );
  const repoEntry = report.entrypoints.find(
    (e) => e.kind === "repo" && typeof e.path === "string" && isExistingMcpWorkspaceFile(rootDir, e.path)
  );
  const lockableSpecs = report.specs
    .filter((s) => {
      if (s.kind === "har") return false;
      if (!isExistingMcpWorkspaceFile(rootDir, s.path, s.kind === "bruno")) return false;
      try {
        validateMcpSource(rootDir, s.path, s.ingestDomain, "source");
        return true;
      } catch {
        return false;
      }
    })
    .sort((a, b) => {
      const aEx = MCP_EXAMPLE_SPEC_PATH_RE.test(a.path) ? 1 : 0;
      const bEx = MCP_EXAMPLE_SPEC_PATH_RE.test(b.path) ? 1 : 0;
      if (aEx !== bEx) return aEx - bEx;
      const pa = MCP_LOCK_SPEC_PRIORITY[a.kind] ?? 9;
      const pb = MCP_LOCK_SPEC_PRIORITY[b.kind] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.path.localeCompare(b.path);
    });
  const primarySpec = lockableSpecs.find((s) => !MCP_EXAMPLE_SPEC_PATH_RE.test(s.path));
  const fallbackSpec = lockableSpecs[0];
  const isHttpTarget = typeof explicitTarget === "string" && isPureHttpUrlToken(explicitTarget);
  const isWsTarget =
    typeof explicitTarget === "string" &&
    isPureHttpUrlToken(explicitTarget, { allowWs: true }) &&
    /^wss?:\/\//i.test(explicitTarget.trim());

  if (explicitDomain) {
    if (explicitDomain === "stream") {
      if (isHttpTarget || isWsTarget) {
        return { ...baseHint, domain: "stream", target: explicitTarget!.trim() };
      }
      return baseHint;
    }
    if (explicitDomain === "cli" || explicitDomain === "script") {
      if (cliEntry) {
        const cmd = cliEntry.command ?? `node ${cliEntry.path}`;
        return { ...baseHint, domain: explicitDomain, source: cmd, target: cmd };
      }
      return baseHint;
    }
    if (explicitDomain === "repo") {
      if (repoEntry) {
        return { ...baseHint, domain: "repo", source: rootDir, target: rootDir };
      }
      return baseHint;
    }
    if (
      explicitDomain === "api" ||
      explicitDomain === "graphql" ||
      explicitDomain === "postman" ||
      explicitDomain === "http-file" ||
      explicitDomain === "insomnia" ||
      explicitDomain === "bruno" ||
      explicitDomain === "asyncapi" ||
      explicitDomain === "proto" ||
      explicitDomain === "openrpc"
    ) {
      const matchedSpec =
        explicitDomain === "api"
          ? (primarySpec ?? fallbackSpec)
          : lockableSpecs.find((s) => s.ingestDomain === explicitDomain);
      if (matchedSpec) {
        return { ...baseHint, domain: matchedSpec.ingestDomain, source: path.resolve(rootDir, matchedSpec.path) };
      }
      return baseHint;
    }
    return baseHint;
  }

  if (isWsTarget) {
    return { ...baseHint, domain: "stream", target: explicitTarget!.trim() };
  }

  if (isHttpTarget) {
    if (primarySpec) {
      return { ...baseHint, domain: primarySpec.ingestDomain, source: path.resolve(rootDir, primarySpec.path) };
    }
    return baseHint;
  }

  if (cliEntry) {
    const cmd = cliEntry.command ?? `node ${cliEntry.path}`;
    return { ...baseHint, domain: "cli", source: cmd, target: cmd };
  }
  if (primarySpec) {
    return { ...baseHint, domain: primarySpec.ingestDomain, source: path.resolve(rootDir, primarySpec.path) };
  }
  if (repoEntry) {
    return { ...baseHint, domain: "repo", source: rootDir, target: rootDir };
  }
  if (fallbackSpec) {
    return { ...baseHint, domain: fallbackSpec.ingestDomain, source: path.resolve(rootDir, fallbackSpec.path) };
  }
  return baseHint;
}

function redactMcpText(input: string): string {
  const redacted = redactSensitiveTextWithOptions(input, { vaultToken: "[REDACTED_VAULT_PATH]" });
  return redacted.replace(/[^\s"'`<>()[\]{}]*\$\{?VIBECODE_VAULT_DIR\}?[^\s"'`<>()[\]{}]*/gi, "[REDACTED_VAULT_PATH]");
}

function redactMcpValue(value: unknown): unknown {
  return redactDeepValue(value, {
    maxDepth: 12,
    redactText: redactMcpText,
    unwrapError: true,
    truncatedToken: "[Truncated]",
    circularToken: "[Circular]"
  });
}

function redactMcpDiagnostic(diag: Diagnostic): Diagnostic {
  return {
    code: redactMcpText(diag.code),
    message: redactMcpText(diag.message),
    ...(diag.adapter !== undefined ? { adapter: redactMcpText(diag.adapter) } : {}),
    ...(diag.installHint !== undefined ? { installHint: redactMcpText(diag.installHint) } : {}),
    ...(diag.fallbackHint !== undefined ? { fallbackHint: redactMcpText(diag.fallbackHint) } : {}),
    ...(diag.details !== undefined ? { details: redactMcpValue(diag.details) } : {})
  };
}

function sanitizeHoldoutResultForMcp(result: InvariantResult, holdoutInv?: Invariant): InvariantResult {
  const isHoldout = Boolean(holdoutInv) || isHoldoutResultRecord(result);
  if (!isHoldout) return result;
  if (result.status === "pass" || result.status === "skipped") {
    return {
      id: result.id,
      type: result.type,
      severity: result.severity,
      status: result.status,
      score: result.score,
      metrics: { redacted: true },
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
    };
  }
  const base = holdoutInv
    ? redactHoldoutResult({ ...holdoutInv, holdout: true }, result, false)
    : {
        id: result.id,
        type: result.type,
        severity: result.severity,
        status: result.status,
        score: result.status === "warn" ? result.score : 0,
        failures:
          result.metrics?.redacted === true &&
          Array.isArray(result.failures) &&
          typeof result.failures[0] === "string" &&
          result.failures[0].trim() &&
          !/\.vibecode-vault|holdouts?(?:-[a-f0-9]+)?\.json/i.test(result.failures[0])
            ? [redactMcpText(result.failures[0].trim())]
            : ["Holdout invariant failed (expected details redacted)"],
        metrics: {
          ...(result.metrics?.exitCode !== undefined ? { exitCode: result.metrics.exitCode } : {}),
          redacted: true
        },
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
      };
  const safeFailures = (base.failures || ["Holdout invariant failed (expected details redacted)"]).map((f) => {
    const cleaned = redactMcpText(f);
    return cleaned.includes("[REDACTED_VAULT_PATH]")
      ? "Holdout invariant failed (expected details redacted)"
      : cleaned;
  });
  return {
    id: base.id,
    type: base.type,
    severity: base.severity,
    status: base.status,
    score: base.score,
    failures: safeFailures,
    metrics: {
      ...(base.metrics?.exitCode !== undefined ? { exitCode: base.metrics.exitCode } : {}),
      redacted: true
    },
    ...(base.durationMs !== undefined ? { durationMs: base.durationMs } : {})
  };
}

function sanitizeVisibleResultForMcp(result: InvariantResult): InvariantResult {
  const copy: InvariantResult = {
    ...result,
    id: redactMcpText(result.id),
    type: redactMcpText(String(result.type)) as InvariantResult["type"]
  };
  if (Array.isArray(result.failures)) {
    copy.failures = result.failures.map((f) => redactMcpText(f));
  }
  if (typeof result.reason === "string") {
    copy.reason = redactMcpText(result.reason);
  }
  if (typeof result.repro === "string") {
    copy.repro = redactMcpText(result.repro);
  }
  if (result.diff !== undefined) {
    copy.diff = redactMcpValue(result.diff) as InvariantResult["diff"];
  }
  if (result.metrics !== undefined) {
    copy.metrics = redactMcpValue(result.metrics) as InvariantResult["metrics"];
  }
  if (result.diagnostic) {
    copy.diagnostic = redactMcpDiagnostic(result.diagnostic);
  }
  return copy;
}

function sanitizeFixtureSummaryForMcp(summary: FixtureRunSummary): FixtureRunSummary {
  return {
    ...summary,
    warnings: Array.isArray(summary.warnings) ? summary.warnings.map((w) => redactMcpText(w)) : [],
    records: Array.isArray(summary.records)
      ? summary.records.map((rec) => ({
          ...rec,
          target: redactMcpText(rec.target),
          ...(typeof rec.detail === "string" ? { detail: redactMcpText(rec.detail) } : {})
        }))
      : []
  };
}

function sanitizeReportForMcp(report: ParityReport, holdoutById: ReadonlyMap<string, Invariant>): ParityReport {
  return {
    ...report,
    ...(typeof report.timestamp === "string" ? { timestamp: redactMcpText(report.timestamp) } : {}),
    ...(report.gate
      ? {
          gate: {
            ...report.gate,
            reasons: Array.isArray(report.gate.reasons)
              ? report.gate.reasons.map((reason) => redactMcpText(reason))
              : report.gate.reasons
          }
        }
      : {}),
    ...(report.antiCheat
      ? {
          antiCheat: {
            ...report.antiCheat,
            reasons: Array.isArray(report.antiCheat.reasons)
              ? report.antiCheat.reasons.map((reason) => redactMcpText(reason))
              : report.antiCheat.reasons
          }
        }
      : {}),
    ...(report.fixtureSummary ? { fixtureSummary: sanitizeFixtureSummaryForMcp(report.fixtureSummary) } : {}),
    results: (report.results || []).map((r) => {
      const holdoutInv = holdoutById.get(r.id);
      const isHoldout = Boolean(holdoutInv) || isHoldoutResultRecord(r);
      return isHoldout ? sanitizeHoldoutResultForMcp(r, holdoutInv) : sanitizeVisibleResultForMcp(r);
    })
  };
}

function formatCompactDiffForPrompt(diff: Record<string, unknown> | undefined): string | undefined {
  if (!diff || Object.keys(diff).length === 0) return undefined;
  const golden = diff.goldenStdout as { unified?: unknown } | undefined;
  const rawUnified =
    golden && typeof golden.unified === "string" && golden.unified.trim().length > 0
      ? golden.unified
      : typeof diff.unified === "string" && diff.unified.trim().length > 0
        ? diff.unified
        : undefined;
  let text: string;
  if (rawUnified) {
    text = redactMcpText(rawUnified);
  } else {
    try {
      const serialized = JSON.stringify(diff, null, 2);
      if (!serialized || serialized === "{}") return undefined;
      text = redactMcpText(serialized);
    } catch {
      return undefined;
    }
  }
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return undefined;
  const truncated =
    normalized.length > MAX_PROMPT_DIFF_CHARS
      ? `${normalized.slice(0, MAX_PROMPT_DIFF_CHARS)}\n... [truncated]`
      : normalized;
  return truncated.replace(/`{3,}/g, (match) => match.split("").join(" "));
}

function sanitizeResult(result: InvariantResult): InvariantResult {
  if (result.metrics?.redacted === true && "repro" in result) {
    const copy = { ...result };
    delete copy.repro;
    return copy;
  }
  return result;
}

function sanitizeHeadersRecord(headers: unknown): unknown {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return headers;
  return redactHeaders(headers as Record<string, string>, "mask");
}

function sanitizeKeyedMaskRecord(
  raw: unknown,
  isMaskedKey: (key: string) => boolean
): unknown {
  if (!isPlainObjectSafe(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!key || isForbiddenObjectKey(key) || isForbiddenObjectKey(rawKey)) continue;
    const safeKey = redactMcpText(key);
    if (isForbiddenObjectKey(safeKey)) continue;
    defineOwnProp(out, safeKey, isMaskedKey(key) ? "[REDACTED]" : redactMcpValue(rawVal));
  }
  return out;
}

function sanitizeFixturesResource(rawFixtures: unknown): unknown {
  if (!isPlainObjectSafe(rawFixtures)) return rawFixtures;
  const copy = redactMcpValue(rawFixtures) as Record<string, unknown>;
  for (const key of ["httpSetup", "httpTeardown"] as const) {
    if (Array.isArray(copy[key])) {
      copy[key] = (copy[key] as unknown[]).map((hook) => {
        if (!isPlainObjectSafe(hook)) return hook;
        const h = { ...hook };
        if (h.headers) h.headers = sanitizeHeadersRecord(h.headers);
        return h;
      });
    }
  }
  for (const key of ["commandSetup", "commandTeardown"] as const) {
    if (Array.isArray(copy[key])) {
      copy[key] = (copy[key] as unknown[]).map((hook) => {
        if (!isPlainObjectSafe(hook)) return hook;
        const h = { ...hook };
        if (h.env) h.env = sanitizeKeyedMaskRecord(h.env, isSensitiveKeyName);
        return h;
      });
    }
  }
  return copy;
}

function sanitizeContractResource(raw: unknown): unknown {
  if (!isPlainObjectSafe(raw)) return raw;
  if (!Array.isArray(raw.invariants)) return redactMcpValue(raw);
  return {
    ...raw,
    ...(raw.target !== undefined ? { target: redactMcpValue(raw.target) } : {}),
    ...(raw.artifacts !== undefined ? { artifacts: redactMcpValue(raw.artifacts) } : {}),
    ...(raw.slices !== undefined ? { slices: redactMcpValue(raw.slices) } : {}),
    ...(raw.fixtures !== undefined ? { fixtures: sanitizeFixturesResource(raw.fixtures) } : {}),
    invariants: raw.invariants
      .filter((inv) => !(isPlainObjectSafe(inv) && (inv.holdout === true || isHoldoutResultRecord(inv))))
      .map((inv) => {
        if (!isPlainObjectSafe(inv)) return redactMcpValue(inv);
        const item = redactMcpValue(inv) as Record<string, unknown>;
        if (isPlainObjectSafe(inv.input)) {
          const inp = { ...(item.input as Record<string, unknown>) };
          if (inv.input.headers !== undefined) inp.headers = sanitizeHeadersRecord(inv.input.headers);
          if (inv.input.env !== undefined) inp.env = sanitizeKeyedMaskRecord(inv.input.env, isSensitiveKeyName);
          if (inv.input.query !== undefined) {
            inp.query = sanitizeKeyedMaskRecord(
              inv.input.query,
              (k) => isSensitiveQueryParamName(k) || isSensitiveKeyName(k)
            );
          }
          item.input = inp;
        }
        if (isPlainObjectSafe(inv.expected)) {
          const exp = { ...(item.expected as Record<string, unknown>) };
          if (inv.expected.headers !== undefined) exp.headers = sanitizeHeadersRecord(inv.expected.headers);
          item.expected = exp;
        }
        return item;
      })
  };
}

function sanitizeImpactForMcp(impact: ImpactAnalysisReport): ImpactAnalysisReport {
  return {
    ...impact,
    changedFiles: impact.changedFiles.map((f) => redactMcpText(f)),
    transitiveFiles: impact.transitiveFiles.map((f) => redactMcpText(f)),
    selectedInvariantIds: impact.selectedInvariantIds.map((id) => redactMcpText(id)),
    skippedInvariantIds: impact.skippedInvariantIds.map((id) => redactMcpText(id)),
    affectedSliceIds: impact.affectedSliceIds.map((id) => redactMcpText(id)),
    matches: impact.matches.map((m) => ({
      ...m,
      id: redactMcpText(m.id),
      files: m.files.map((f) => redactMcpText(f))
    }))
  };
}

function sanitizeMutationAuditForMcp(report: MutationAuditReport): MutationAuditReport {
  return {
    ...report,
    hardeningBrief: redactMcpText(report.hardeningBrief),
    invariants: report.invariants.map((inv) => ({
      ...inv,
      id: redactMcpText(inv.id),
      type: redactMcpText(inv.type),
      risks: inv.risks.map((r) => ({
        ...r,
        ...(r.invariantId !== undefined ? { invariantId: redactMcpText(r.invariantId) } : {}),
        message: redactMcpText(r.message),
        mutantScenario: redactMcpText(r.mutantScenario),
        recommendation: redactMcpText(r.recommendation)
      }))
    })),
    contractRisks: report.contractRisks.map((r) => ({
      ...r,
      message: redactMcpText(r.message),
      mutantScenario: redactMcpText(r.mutantScenario),
      recommendation: redactMcpText(r.recommendation)
    })),
    topRisks: report.topRisks.map((r) => ({
      ...r,
      ...(r.invariantId !== undefined ? { invariantId: redactMcpText(r.invariantId) } : {}),
      message: redactMcpText(r.message),
      mutantScenario: redactMcpText(r.mutantScenario),
      recommendation: redactMcpText(r.recommendation)
    }))
  };
}

function resolveGitShortShaSafe(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--short=12", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 2000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
    }).trim();
    return /^[0-9a-f]{4,40}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeTrendsForMcp(report: TrendReport): TrendReport {
  return {
    ...report,
    ...(report.latest
      ? {
          latest: {
            ...report.latest,
            timestamp: redactMcpText(report.latest.timestamp),
            ...(report.latest.gitSha !== undefined ? { gitSha: redactMcpText(report.latest.gitSha) } : {}),
            ...(report.latest.mode !== undefined ? { mode: redactMcpText(report.latest.mode) } : {}),
            visibleInvariants: report.latest.visibleInvariants.map((sample) => ({
              ...sample,
              id: redactMcpText(sample.id)
            }))
          }
        }
      : {}),
    latencyDrift: {
      ...report.latencyDrift,
      slowestInvariants: report.latencyDrift.slowestInvariants.map((item) => ({
        ...item,
        id: redactMcpText(item.id)
      }))
    },
    hotspots: report.hotspots.map((hotspot) => ({
      ...hotspot,
      id: redactMcpText(hotspot.id)
    })),
    summaryBrief: redactMcpText(report.summaryBrief)
  };
}

function compactReport(report: ParityReport) {
  return {
    schemaVersion: report.schemaVersion,
    timestamp: report.timestamp,
    passed: report.passed,
    total: report.total,
    parity: report.parity,
    compositeScore: report.compositeScore,
    hard: report.hard,
    soft: report.soft,
    gate: report.gate,
    nextAction: report.nextAction,
    ...(report.antiCheat ? { antiCheat: report.antiCheat } : {}),
    ...(report.fixtureSummary?.applied ? { fixtureSummary: report.fixtureSummary } : {}),
    results: (report.results || []).map((r) => ({
      id: r.id,
      type: r.type,
      severity: r.severity,
      status: r.status,
      score: r.score,
      ...(Array.isArray(r.failures) && r.failures.length ? { failures: r.failures.slice(0, 5) } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.repro && r.metrics?.redacted !== true ? { repro: r.repro } : {}),
      durationMs: r.durationMs
    }))
  };
}

export function createMcpServer({
  cwd = process.cwd(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  deps = {}
}: McpServerOptions = {}): McpServerInstance {
  const rootDir = path.resolve(cwd);
  const log = (msg: string): void => {
    if (process.env.VIBECODE_MCP_DEBUG) stderr.write(`[vibecode-anything mcp] ${msg}\n`);
  };

  const write = (message: unknown): void => {
    stdout.write(JSON.stringify(message) + "\n");
  };

  async function statusPayload(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_status arguments must be an object.");
    }
    const allowedKeys = new Set(["includeTrends", "trendWindow"]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_status argument: ${redactMcpText(key)}`);
      }
    }
    const includeTrends = parseMcpBoolean(args.includeTrends, "includeTrends") === true;
    let trendWindow: number | undefined;
    if (args.trendWindow !== undefined) {
      if (
        typeof args.trendWindow !== "number" ||
        !Number.isInteger(args.trendWindow) ||
        args.trendWindow < 1 ||
        args.trendWindow > MAX_TREND_ENTRIES
      ) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `trendWindow must be an integer between 1 and ${MAX_TREND_ENTRIES}.`
        );
      }
      trendWindow = args.trendWindow;
    }

    let contract: ContractV02 | null = null;
    let contractError: Diagnostic | null = null;
    try {
      contract = readContract(rootDir);
    } catch (err: unknown) {
      if (errorCode(err) !== "CONTRACT_NOT_FOUND") contractError = redactMcpDiagnostic(toDiagnostic(err));
    }
    const adapters = await (deps.probeAdapters || probeAdapters)();
    const last = readLastReport(rootDir);
    const holdouts = contract ? readHoldouts(rootDir) : [];
    const allInvs = contract ? [...contract.invariants, ...holdouts] : [];
    const hard = allInvs.filter((i) => i.severity === "hard").length;
    const soft = allInvs.filter((i) => i.severity === "soft").length;
    const rawSlices = contract ? summarizeSlices(contract) : undefined;
    const safeSlices = rawSlices
      ? {
          ...rawSlices,
          ...(rawSlices.nextSlice ? { nextSlice: redactMcpText(rawSlices.nextSlice) } : {}),
          slices: rawSlices.slices.map((s) => ({
            ...s,
            id: redactMcpText(s.id),
            title: redactMcpText(s.title)
          }))
        }
      : undefined;
    let trends: TrendReport | undefined;
    if (includeTrends) {
      const holdoutIds = new Set<string>(holdouts.map((h) => h.id));
      if (contract) {
        for (const inv of contract.invariants) {
          if (inv.holdout === true) holdoutIds.add(inv.id);
        }
      }
      const rawEntries = readTrendEntries(rootDir);
      const safeEntries =
        holdoutIds.size > 0
          ? rawEntries.map((entry) => ({
              ...entry,
              visibleInvariants: entry.visibleInvariants.filter((s) => !holdoutIds.has(s.id))
            }))
          : rawEntries;
      trends = sanitizeTrendsForMcp(
        analyzeTrends(safeEntries, trendWindow !== undefined ? { window: trendWindow } : undefined)
      );
    }
    return {
      ok: true,
      command: "status",
      contract: contract
        ? {
            exists: true,
            schemaVersion: redactMcpText(contract.schemaVersion),
            name: redactMcpText(contract.target.name),
            domains: contract.target.domains.map((d) => redactMcpText(String(d))),
            sources: redactMcpValue(contract.target.sources),
            invariants: allInvs.length,
            holdouts: holdouts.length,
            hard,
            soft,
            thresholds: contract.thresholds,
            slices: safeSlices
          }
        : { exists: false, ...(contractError ? { error: redactMcpDiagnostic(contractError) } : {}) },
      adapters,
      lastReport: last
        ? {
            timestamp: redactMcpText(last.timestamp),
            gate: {
              ...last.gate,
              reasons: Array.isArray(last.gate.reasons) ? last.gate.reasons.map((r) => redactMcpText(r)) : last.gate.reasons
            },
            hard: last.hard,
            soft: last.soft,
            compositeScore: last.compositeScore,
            parity: last.parity,
            nextAction: typeof last.nextAction === "string" ? redactMcpText(last.nextAction) : last.nextAction
          }
        : null,
      ...(trends ? { trends } : {})
    };
  }

  async function toolIngest(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest arguments must be an object.");
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !ALLOWED_INGEST_KEYS.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_ingest argument: ${redactMcpText(key)}`);
      }
    }
    assertNoForbiddenObjectKeysDeep(args, "vibecode_ingest", { errorCode: "CONTRACT_INVALID" });
    if (args.source !== undefined && typeof args.source !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest source must be a string.");
    }
    if (args.domain !== undefined && typeof args.domain !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest domain must be a string.");
    }
    if (args.name !== undefined && typeof args.name !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest name must be a string.");
    }
    if (args.target !== undefined && typeof args.target !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest target must be a string.");
    }
    if (args.baseUrl !== undefined && typeof args.baseUrl !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest baseUrl must be a string.");
    }

    const rawSource = typeof args.source === "string" ? args.source.trim() : "";
    const fromCommands =
      args.fromCommands === undefined ? undefined : resolveMcpContainedInputFile(rootDir, args.fromCommands, "fromCommands");
    const fromHar =
      args.fromHar === undefined ? undefined : resolveMcpContainedInputFile(rootDir, args.fromHar, "fromHar");
    const fromTests =
      args.fromTests === undefined ? undefined : resolveMcpContainedInputPath(rootDir, args.fromTests, "fromTests");
    const multiImportCount = [fromCommands, fromHar, fromTests].filter(Boolean).length;
    if (multiImportCount > 1) {
      throw new VibecodeError("CONTRACT_INVALID", "Cannot combine fromCommands, fromHar, and fromTests in a single vibecode_ingest call.");
    }

    const explicitDomain = typeof args.domain === "string" && args.domain.trim() ? args.domain.trim() : undefined;
    let flow: WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | undefined;
    if (args.flow !== undefined) {
      assertNoForbiddenObjectKeysDeep(args.flow, "flow", { errorCode: "CONTRACT_INVALID" });
      if (Array.isArray(args.flow)) {
        if (args.flow.length === 0 || !args.flow.every((item) => isPlainObjectSafe(item))) {
          throw new VibecodeError("CONTRACT_INVALID", "flow array must contain at least one plain workflow object.");
        }
        flow = args.flow as Array<WebFlowOption | HttpWorkflowInput>;
      } else if (isPlainObjectSafe(args.flow)) {
        flow = args.flow as WebFlowOption | HttpWorkflowInput;
      } else {
        throw new VibecodeError("CONTRACT_INVALID", "flow must be an object or non-empty array of workflow objects.");
      }
    }
    const hasApiFlowSteps =
      Array.isArray(flow) || (isPlainObjectSafe(flow) && Array.isArray((flow as { steps?: unknown }).steps));
    const canOmitSourceForFlow =
      args.flow !== undefined &&
      (explicitDomain?.toLowerCase() === "api" || (explicitDomain === undefined && hasApiFlowSteps));
    if (!rawSource && !fromCommands && !fromHar && !fromTests && !canOmitSourceForFlow) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_ingest requires source, fromCommands, fromHar, or fromTests");
    }

    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;
    const noDefaultProbes = parseMcpBoolean(args.noDefaultProbes, "noDefaultProbes");
    const device = validateMcpDevice(args.device, "device");
    const force = parseMcpBoolean(args.force, "force") === true;
    const trimmedTarget = typeof args.target === "string" && args.target.trim() ? args.target.trim() : undefined;
    if (trimmedTarget) {
      assertNoVaultAccessInText(rootDir, trimmedTarget, "target");
      assertNotDisallowedUrlScheme(trimmedTarget, "target");
      if (fromTests) {
        if (isPureHttpUrlToken(trimmedTarget, { allowWs: true }) || /^(?:https?|wss?):\/\//i.test(trimmedTarget)) {
          try {
            validateMcpHttpUrl(trimmedTarget, "target", {
              allowWs: true,
              allowUserinfo: true,
              errorCode: "CONTRACT_INVALID"
            });
          } catch (err: unknown) {
            throw new VibecodeError("CONTRACT_INVALID", `target: ${redactMcpText(errorMessage(err))}`);
          }
        }
      } else if (explicitDomain) {
        validateMcpTargetForDomain(rootDir, explicitDomain, trimmedTarget, "target");
      } else if (isPureHttpUrlToken(trimmedTarget, { allowWs: true }) || /^(?:https?|wss?):\/\//i.test(trimmedTarget)) {
        try {
          validateMcpHttpUrl(trimmedTarget, "target", { allowWs: true, errorCode: "CONTRACT_INVALID" });
        } catch (err: unknown) {
          throw new VibecodeError("CONTRACT_INVALID", `target: ${redactMcpText(errorMessage(err))}`);
        }
      }
    }
    const baseUrl = typeof args.baseUrl === "string" && args.baseUrl.trim() ? args.baseUrl.trim() : undefined;
    if (baseUrl) {
      assertNoVaultAccessInText(rootDir, baseUrl, "baseUrl");
      assertNotDisallowedUrlScheme(baseUrl, "baseUrl");
      try {
        validateMcpHttpUrl(baseUrl, "baseUrl", {
          allowWs: explicitDomain?.toLowerCase() === "api" || explicitDomain?.toLowerCase() === "stream",
          errorCode: "CONTRACT_INVALID"
        });
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `baseUrl: ${redactMcpText(errorMessage(err))}`);
      }
    }
    if (rawSource) {
      validateMcpSource(rootDir, rawSource, explicitDomain, "source");
    }

    if (fromTests) {
      const imported = await ingestFromTests(fromTests, {
        cwd: rootDir,
        ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(trimmedTarget ? { target: trimmedTarget } : {}),
        force,
        noSpec
      });
      return {
        ok: true,
        command: "ingest",
        domain: imported.contract.target.domains[0] ?? "api",
        domains: imported.contract.target.domains,
        ...(imported.contractPath ? { contractPath: redactMcpText(imported.contractPath) } : {}),
        ...(imported.specPath ? { specPath: redactMcpText(imported.specPath) } : {}),
        invariants: imported.importedCount,
        visibleInvariants: imported.contract.invariants.length,
        holdouts: imported.holdoutCount,
        filesScanned: imported.filesScanned,
        frameworks: imported.frameworks,
        warnings: imported.warnings.map((w) => redactMcpText(w))
      };
    }

    const crop = parseMcpCrop(args.crop);
    const env = parseMcpStringRecord(args.env, "env");
    validateMcpEnv(rootDir, env);
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff");
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState =
      args.storageState === undefined ? undefined : resolveMcpContainedInputFile(rootDir, args.storageState, "storageState");
    let crawlDepth: number | undefined;
    if (args.crawlDepth !== undefined) {
      if (
        typeof args.crawlDepth !== "number" ||
        !Number.isInteger(args.crawlDepth) ||
        args.crawlDepth < 1 ||
        args.crawlDepth > 3
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "crawlDepth must be an integer between 1 and 3");
      }
      crawlDepth = args.crawlDepth;
    }
    if (args.probes !== undefined && !Array.isArray(args.probes)) {
      throw new VibecodeError("CONTRACT_INVALID", "probes must be an array.");
    }
    if (args.routes !== undefined && !Array.isArray(args.routes)) {
      throw new VibecodeError("CONTRACT_INVALID", "routes must be an array.");
    }
    if (args.holdoutRoutes !== undefined && !Array.isArray(args.holdoutRoutes)) {
      throw new VibecodeError("CONTRACT_INVALID", "holdoutRoutes must be an array.");
    }
    if (args.endpoints !== undefined && args.endpoints !== null && !Array.isArray(args.endpoints)) {
      throw new VibecodeError("CONTRACT_INVALID", "endpoints must be an array.");
    }
    const holdoutRoutes = Array.isArray(args.holdoutRoutes)
      ? args.holdoutRoutes.filter((r): r is string => typeof r === "string")
      : [];

    if (fromCommands) {
      validateMcpCommandsFileContent(rootDir, fromCommands);
    }
    validateMcpRoutesAndEndpoints(rootDir, args.routes, args.endpoints, flow, holdoutRoutes);
    validateMcpProbes(rootDir, args.probes);
    if (!Boolean(args.force) && fs.existsSync(resolveWorkspace(rootDir).contractPath)) {
      throw new VibecodeError("CONTRACT_INVALID", `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`);
    }
    const effectiveSource = rawSource || fromCommands || fromHar || (canOmitSourceForFlow ? baseUrl || "flow" : "");
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : path.basename(rootDir);
    const result = await ingest(
      {
        ...(explicitDomain
          ? { domain: explicitDomain }
          : (!fromCommands && !fromHar
              ? { domain: canOmitSourceForFlow && !rawSource ? "api" : detectDomainInWorkspace(rootDir, rawSource) }
              : {})),
        ...(rawSource ? { source: rawSource } : {}),
        name,
        ...(force ? { force: true } : {}),
        probes: Array.isArray(args.probes) ? (args.probes as Array<string | ProbeSpec>) : [],
        routes: Array.isArray(args.routes) ? (args.routes as Array<string | WebRouteOption>) : [],
        flow,
        endpoints: Array.isArray(args.endpoints) && args.endpoints.length ? (args.endpoints as Array<string | ApiEndpointOption>) : null,
        baseUrl: typeof args.baseUrl === "string" ? args.baseUrl : undefined,
        sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
        maxFrames: typeof args.maxFrames === "number" ? args.maxFrames : undefined,
        noSpec,
        ...(noDefaultProbes === true ? { noDefaultProbes: true } : {}),
        ...(device !== undefined ? { device } : {}),
        ...(crawlDepth !== undefined ? { crawlDepth } : {}),
        ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
        ...(crop !== undefined ? { crop } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(fsDiff !== undefined ? { fsDiff } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(storageState !== undefined ? { storageState } : {}),
        ...(fromCommands !== undefined ? { fromCommands } : {}),
        ...(fromHar !== undefined ? { fromHar } : {}),
        cwd: rootDir
      },
      deps.ingestDeps || {}
    );

    const contract = makeDefaultContract({ name, domain: result.domain, source: effectiveSource });
    const invDomains = (result.invariants || []).map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
    contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))] as Domain[];
    contract.target.sources = result.sources;
    contract.artifacts = result.artifacts;
    contract.invariants = result.invariants;
    const contractPath = writeContract(contract, rootDir, { force: Boolean(args.force), replaceHoldouts: true });
    const holdoutCount = (result.invariants || []).filter((i) => i.holdout === true).length;
    const specPath = noSpec ? undefined : writeSpecFile(rootDir, { contract, holdoutCount });

    return {
      ok: true,
      command: "ingest",
      domain: result.domain,
      contractPath: redactMcpText(contractPath),
      ...(specPath ? { specPath: redactMcpText(specPath) } : {}),
      invariants: result.invariants.length,
      holdouts: holdoutCount,
      warnings: (result.warnings || []).map((w) => (typeof w === "string" ? redactMcpText(w) : redactMcpDiagnostic(w)))
    };
  }

  async function toolVerify(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONFIG_INVALID", "vibecode_verify arguments must be an object.");
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "plugin") ||
      Object.prototype.hasOwnProperty.call(args, "plugins") ||
      Object.prototype.hasOwnProperty.call(args, "pluginRegistry")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Custom local plugin loading is CLI-only and not permitted over MCP; built-in plugins run automatically."
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "allowFixtureCommands") ||
      Object.prototype.hasOwnProperty.call(args, "allowCommandHooks")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Fixture command hooks are CLI-only (--allow-fixture-commands) and not permitted over MCP."
      );
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !ALLOWED_VERIFY_KEYS.has(key)) {
        throw new VibecodeError("CONFIG_INVALID", `Unexpected vibecode_verify argument: ${redactMcpText(key)}`);
      }
    }
    const rawTargets = args.targets !== undefined ? validateTargetMapObject(args.targets) : undefined;
    const targets = rawTargets && Object.keys(rawTargets).length > 0 ? rawTargets : undefined;
    if (targets) {
      for (const [domain, mappedTarget] of Object.entries(targets)) {
        if (typeof mappedTarget === "string") {
          validateMcpTargetForDomain(rootDir, domain, mappedTarget, `targets.${domain}`);
        }
      }
    }
    const rawVars = args.vars !== undefined ? validateRuntimeVarsObject(args.vars) : undefined;
    const vars = rawVars && Object.keys(rawVars).length > 0 ? rawVars : undefined;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        if (k.toUpperCase() === "VIBECODE_VAULT_DIR") {
          throw new VibecodeError("CONTRACT_INVALID", "vars cannot override VIBECODE_VAULT_DIR.");
        }
        assertNoVaultAccessInText(rootDir, v, `vars.${k}`);
      }
    }
    const runVerify = async () => {
      const headers = parseMcpStringRecord(args.headers, "headers");
      assertNoForbiddenObjectKeysDeep(args, "vibecode_verify", { errorCode: "CONFIG_INVALID" });
      return toolVerifyWithRuntime(args, targets, vars, headers);
    };
    if (!vars) return runVerify();
    try {
      return redactRuntimeVarsDeep(await runVerify(), vars);
    } catch (err: unknown) {
      throw new VibecodeError(errorCode(err) ?? "INTERNAL_ERROR", redactMcpText(redactRuntimeVars(errorMessage(err), vars)));
    }
  }

  async function toolVerifyWithRuntime(
    args: Record<string, unknown>,
    targets?: TargetMap,
    vars?: Record<string, string>,
    prevalidatedHeaders?: Record<string, string>
  ) {
    const rawTarget = args.target;
    if (rawTarget !== undefined && typeof rawTarget !== "string") {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL");
    }
    const target = typeof rawTarget === "string" && rawTarget.trim() ? rawTarget : "";
    if (!target && !targets) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL (or a targets domain map)");
    }
    const trimmedTarget = target.trim();
    if (trimmedTarget) {
      assertNoVaultAccessInText(rootDir, trimmedTarget, "target");
      assertNotDisallowedUrlScheme(trimmedTarget, "target");
    }
    const headers = prevalidatedHeaders ?? parseMcpStringRecord(args.headers, "headers");
    const storageState =
      args.storageState === undefined ? undefined : resolveMcpContainedInputFile(rootDir, args.storageState, "storageState");
    let mode: VerifyMode | undefined;
    if (args.mode !== undefined) {
      if (typeof args.mode !== "string" || !VALID_VERIFY_MODES.has(args.mode.trim())) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Invalid verify mode: ${redactMcpText(String(args.mode))} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
        );
      }
      mode = args.mode.trim() as VerifyMode;
    }
    const wcagLevel = args.wcagLevel !== undefined ? normalizeWcagLevel(args.wcagLevel) : undefined;
    let concurrency: number | undefined;
    if (args.concurrency !== undefined) {
      if (args.concurrency === null) {
        throw new VibecodeError("CONFIG_INVALID", "Invalid verify concurrency null: expected an integer between 1 and 8.");
      }
      concurrency = normalizeConcurrency(args.concurrency);
    }
    const strict = Boolean(args.strict);
    const affected = parseMcpBoolean(args.affected, "affected") === true;
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff") === true;
    const useCache = parseMcpBoolean(args.useCache, "useCache") === true;
    const cacheBypassedReason = useCache && vars ? "runtime_vars_present" : undefined;
    const noReport = parseMcpBoolean(args.noReport, "noReport") === true;
    const skipFixtures = parseMcpBoolean(args.skipFixtures, "skipFixtures") === true;
    const contract = readContract(rootDir);
    const { artifactsDir, cacheDir } = resolveWorkspace(rootDir);
    const sliceArgs = Array.isArray(args.sliceIds) ? args.sliceIds.map(String).filter(Boolean) : [];
    const explicitIds = Array.isArray(args.invariantIds) ? args.invariantIds.map(String).filter(Boolean) : [];
    let resolvedSliceIds: string[] = [];
    const invariantIds: string[] = [];
    const seenIds = new Set<string>();
    if (sliceArgs.length > 0) {
      const resolved = resolveSliceInvariants(contract, sliceArgs);
      resolvedSliceIds = resolved.slices.map((s) => s.id);
      for (const id of resolved.invariantIds) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          invariantIds.push(id);
        }
      }
    }
    for (const id of explicitIds) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        invariantIds.push(id);
      }
    }

    const holdouts = readHoldouts(rootDir);
    const holdoutIds = new Set(
      [...holdouts, ...contract.invariants.filter((i) => i.holdout === true)].map((i) => i.id)
    );

    let impact: ImpactAnalysisReport | undefined;
    let effectiveInvariantIds = invariantIds;
    if (affected) {
      const safeContractForImpact: ContractV02 = {
        ...contract,
        invariants: contract.invariants.filter((inv) => inv.holdout !== true)
      };
      const changedFiles = getGitChangedFiles(rootDir);
      const lastReport = readLastReport(rootDir);
      const failedIdsFromLastReport = (lastReport?.results ?? [])
        .filter((r) => r.status !== "pass" && r.status !== "skipped" && !holdoutIds.has(r.id))
        .map((r) => r.id);
      const rawImpact = analyzeImpact(safeContractForImpact, changedFiles, {
        cwd: rootDir,
        previousFailedIds: failedIdsFromLastReport,
        selectAllOnEmpty: false
      });
      impact = sanitizeImpactForMcp(rawImpact);
      if (!rawImpact.fallbackToFull) {
        if (invariantIds.length > 0) {
          const impactedSet = new Set(rawImpact.selectedInvariantIds);
          effectiveInvariantIds = invariantIds.filter((id) => impactedSet.has(id));
        } else {
          effectiveInvariantIds = [...rawImpact.selectedInvariantIds];
        }
        if (effectiveInvariantIds.length === 0) {
          const noImpactReport: ParityReport = {
            schemaVersion: contract.schemaVersion || SCHEMA_VERSION,
            timestamp: new Date().toISOString(),
            passed: 0,
            total: 0,
            parity: 1.0,
            compositeScore: 1.0,
            hard: { passed: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, parity: 1.0 },
            soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1.0, parity: 1.0 },
            gate: {
              passed: true,
              status: "pass",
              exitCode: 0,
              reasons: ["No impacted invariants to re-run"]
            },
            nextAction: "none",
            results: []
          };
          return {
            ...compactReport(noImpactReport),
            ...(cacheBypassedReason ? { cacheBypassedReason } : {}),
            note: "No impacted invariants to re-run",
            impact
          };
        }
      }
    }

    if (trimmedTarget) {
      const targetDomains = collectTargetConsumingDomains(rootDir, contract, {
        invariantIds: effectiveInvariantIds,
        ...(mode ? { mode } : {})
      });
      validateMcpFallbackTargetForContract(rootDir, trimmedTarget, targetDomains, "target", targets);
    }

    const verifyStartedAt = Date.now();
    const report = await verifyContract(
      contract,
      {
        target,
        ...(targets ? { targets } : {}),
        ...(vars ? { vars } : {}),
        cwd: rootDir,
        contract,
        artifactsDir,
        cacheDir,
        strict,
        ...(mode ? { mode } : {}),
        ...(wcagLevel ? { wcagLevel } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        revealHoldouts: false,
        ...(useCache ? { useCache: true } : {}),
        invariantIds: effectiveInvariantIds,
        ...(headers !== undefined ? { headers } : {}),
        ...(storageState !== undefined ? { storageState } : {}),
        ...(fsDiff ? { fsDiff: true } : {}),
        ...(skipFixtures ? { skipFixtures: true } : {}),
        allowFixtureCommands: false,
        runtimeCache: {}
      },
      deps.verifyDeps || {}
    );
    const totalDurationMs = Math.max(0, Date.now() - verifyStartedAt);
    const quote = (v: string): string => (v.includes('"') && !v.includes("'") ? `'${v}'` : `"${v.replace(/"/g, '\\"')}"`);
    const reproPrefix = [
      "vibecode-anything verify",
      ...(target ? [`--target ${quote(target)}`] : []),
      ...Object.entries(targets ?? {}).map(([d, t]) => `--target-map ${quote(`${d}=${String(t)}`)}`)
    ].join(" ");
    const varFlags = Object.keys(vars ?? {}).map((name) => ` --var ${name}=<REDACTED>`).join("");
    const strictSuffix = strict ? " --strict" : "";
    const modeSuffix = mode && mode !== "exact" ? ` --mode ${mode}` : "";
    const wcagSuffix = wcagLevel ? ` --wcag-level ${wcagLevel.toLowerCase()}` : "";
    for (const r of report.results || []) {
      if ((r.status === "fail" || r.status === "error") && !holdoutIds.has(r.id) && r.metrics?.redacted !== true) {
        const repro = `${reproPrefix} --invariant ${r.id}${strictSuffix}${modeSuffix}${wcagSuffix}`;
        r.repro = (vars ? redactRuntimeVars(repro, vars) : redactMcpText(repro)) + varFlags;
      }
    }
    const holdoutById = new Map<string, Invariant>();
    for (const h of holdouts) holdoutById.set(h.id, h);
    for (const inv of contract.invariants) {
      if (inv.holdout === true && !holdoutById.has(inv.id)) holdoutById.set(inv.id, inv);
    }
    const safeReport = sanitizeReportForMcp(report, holdoutById);
    writeLastReport(safeReport, rootDir);
    if (!noReport) {
      try {
        const gitSha = resolveGitShortShaSafe(rootDir);
        const trendInput = vars ? redactRuntimeVarsDeep(safeReport, vars) : safeReport;
        appendTrendEntry(rootDir, trendInput, {
          ...(gitSha ? { gitSha } : {}),
          ...(mode ? { mode } : {}),
          ...(affected ? { affected: true } : {}),
          totalDurationMs
        });
      } catch {
        // Best-effort: trend persistence is non-fatal on read-only workspaces or confined symlink errors.
      }
    }
    let contractForReport = contract;
    let sliceSummary: ReturnType<typeof summarizeSlices> | undefined;
    if (resolvedSliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0)) {
      const updated = updateSliceProgress(
        contract,
        safeReport,
        resolvedSliceIds.length > 0 ? { sliceIds: resolvedSliceIds } : {}
      );
      writeContract(updated, rootDir, { force: true, preserveHoldouts: true });
      contractForReport = updated;
      sliceSummary = summarizeSlices(updated);
    }
    const mergedForHtml: ContractV02 =
      holdouts.length > 0
        ? {
            ...contractForReport,
            invariants: [
              ...contractForReport.invariants,
              ...holdouts.filter((h) => !contractForReport.invariants.some((v) => v.id === h.id))
            ]
          }
        : contractForReport;
    const reportHtmlPath = noReport
      ? undefined
      : writeHtmlReport(rootDir, {
          contract: mergedForHtml,
          report: safeReport,
          history: readRunHistory(rootDir),
          workspaceDir: rootDir
        });
    return {
      ...compactReport(safeReport),
      ...(cacheBypassedReason ? { cacheBypassedReason } : {}),
      ...(impact ? { impact } : {}),
      ...(sliceSummary ? { slices: sliceSummary } : {}),
      ...(reportHtmlPath ? { reportHtmlPath: redactMcpText(reportHtmlPath) } : {})
    };
  }

  function normalizeCompareTargetDomain(domain: string): string {
    const lower = domain.toLowerCase();
    return COMPARE_API_SUB_DOMAINS.has(lower) ? "api" : lower;
  }

  async function toolCompare(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONFIG_INVALID", "vibecode_compare arguments must be an object.");
    }
    if (Object.prototype.hasOwnProperty.call(args, "revealHoldouts")) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "revealHoldouts is CLI-only (--reveal-holdouts) and not permitted over MCP."
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "plugin") ||
      Object.prototype.hasOwnProperty.call(args, "plugins") ||
      Object.prototype.hasOwnProperty.call(args, "pluginRegistry")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Custom local plugin loading is CLI-only and not permitted over MCP; built-in plugins run automatically."
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "allowFixtureCommands") ||
      Object.prototype.hasOwnProperty.call(args, "allowCommandHooks")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Fixture command hooks are CLI-only (--allow-fixture-commands) and not permitted over MCP."
      );
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !ALLOWED_COMPARE_KEYS.has(key)) {
        throw new VibecodeError("CONFIG_INVALID", `Unexpected vibecode_compare argument: ${redactMcpText(key)}`);
      }
    }
    assertNoForbiddenObjectKeysDeep(args, "vibecode_compare", { errorCode: "CONTRACT_INVALID" });

    const rawVars = args.vars !== undefined ? validateRuntimeVarsObject(args.vars) : undefined;
    const vars = rawVars && Object.keys(rawVars).length > 0 ? rawVars : undefined;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        if (k.toUpperCase() === "VIBECODE_VAULT_DIR") {
          throw new VibecodeError("CONTRACT_INVALID", "vars cannot override VIBECODE_VAULT_DIR.");
        }
        assertNoVaultAccessInText(rootDir, v, `vars.${k}`);
      }
    }

    try {
      assertNoForbiddenObjectKeysDeep(args, "vibecode_compare", { errorCode: "CONTRACT_INVALID" });

      let targets: TargetMap | undefined;
      if (args.targets !== undefined) {
        const rawTargets = validateTargetMapObject(args.targets);
        if (Object.keys(rawTargets).length === 0) {
          throw new VibecodeError(
            "TARGET_MISSING",
            "vibecode_compare targets must be a non-empty domain map when provided."
          );
        }
        targets = rawTargets;
        for (const [dom, mappedTarget] of Object.entries(targets)) {
          if (typeof mappedTarget === "string") {
            validateMcpTargetForDomain(
              rootDir,
              normalizeCompareTargetDomain(dom),
              mappedTarget,
              `targets.${dom}`
            );
          }
        }
      }

      const payload = await toolCompareWithRuntime(args, targets, vars);
      return vars ? redactRuntimeVarsDeep(payload, vars) : payload;
    } catch (err: unknown) {
      const rawMsg = errorMessage(err);
      const scrubbedMsg = redactMcpText(vars ? redactRuntimeVars(rawMsg, vars) : rawMsg);
      throw new VibecodeError(errorCode(err) ?? "INTERNAL_ERROR", scrubbedMsg);
    }
  }

  async function toolCompareWithRuntime(
    args: Record<string, unknown>,
    targets?: TargetMap,
    vars?: Record<string, string>
  ) {
    if (typeof args.ref !== "string" || !args.ref.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_compare requires a non-empty ref string.");
    }
    const rawRef = args.ref.trim();

    if (args.target !== undefined && typeof args.target !== "string") {
      throw new VibecodeError("CONFIG_INVALID", "vibecode_compare target must be a string.");
    }
    const trimmedTarget = typeof args.target === "string" ? args.target.trim() : "";
    if (!trimmedTarget && !targets) {
      throw new VibecodeError(
        "TARGET_MISSING",
        "vibecode_compare requires a target command or URL (or a non-empty targets domain map)."
      );
    }

    if (args.domain !== undefined && typeof args.domain !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_compare domain must be a string.");
    }
    const explicitDomain =
      typeof args.domain === "string" && args.domain.trim() ? args.domain.trim() : undefined;

    if (args.name !== undefined && typeof args.name !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_compare name must be a string.");
    }
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;

    if (args.probes !== undefined && !Array.isArray(args.probes)) {
      throw new VibecodeError("CONTRACT_INVALID", "probes must be an array.");
    }
    validateMcpProbes(rootDir, args.probes);

    if (args.routes !== undefined && !Array.isArray(args.routes)) {
      throw new VibecodeError("CONTRACT_INVALID", "routes must be an array.");
    }
    if (args.holdoutRoutes !== undefined && !Array.isArray(args.holdoutRoutes)) {
      throw new VibecodeError("CONTRACT_INVALID", "holdoutRoutes must be an array.");
    }
    const holdoutRoutes = Array.isArray(args.holdoutRoutes)
      ? args.holdoutRoutes.filter((r): r is string => typeof r === "string")
      : [];

    if (args.endpoints !== undefined && args.endpoints !== null && !Array.isArray(args.endpoints)) {
      throw new VibecodeError("CONTRACT_INVALID", "endpoints must be an array.");
    }
    validateMcpRoutesAndEndpoints(rootDir, args.routes, args.endpoints, undefined, holdoutRoutes);

    let crawlDepth: number | undefined;
    if (args.crawlDepth !== undefined) {
      if (
        typeof args.crawlDepth !== "number" ||
        !Number.isInteger(args.crawlDepth) ||
        args.crawlDepth < 1 ||
        args.crawlDepth > 3
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "crawlDepth must be an integer between 1 and 3.");
      }
      crawlDepth = args.crawlDepth;
    }

    let baseUrl: string | undefined;
    if (args.baseUrl !== undefined) {
      if (typeof args.baseUrl !== "string" || !args.baseUrl.trim()) {
        throw new VibecodeError("CONTRACT_INVALID", "baseUrl must be a non-empty HTTP(S) URL.");
      }
      const trimmedBaseUrl = args.baseUrl.trim();
      assertNoVaultAccessInText(rootDir, trimmedBaseUrl, "baseUrl");
      assertNotDisallowedUrlScheme(trimmedBaseUrl, "baseUrl");
      try {
        validateMcpHttpUrl(trimmedBaseUrl, "baseUrl", {
          allowWs: explicitDomain?.toLowerCase() === "api" || explicitDomain?.toLowerCase() === "stream",
          errorCode: "CONTRACT_INVALID"
        });
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `baseUrl: ${redactMcpText(errorMessage(err))}`);
      }
      baseUrl = trimmedBaseUrl;
    }

    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState =
      args.storageState === undefined
        ? undefined
        : resolveMcpContainedInputFile(rootDir, args.storageState, "storageState");
    const device = validateMcpDevice(args.device, "device");
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff") === true;
    const noDefaultProbes = parseMcpBoolean(args.noDefaultProbes, "noDefaultProbes") === true;
    const strict = parseMcpBoolean(args.strict, "strict") === true;
    const save = parseMcpBoolean(args.save, "save") === true;
    const force = parseMcpBoolean(args.force, "force") === true;
    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;
    const noReport = parseMcpBoolean(args.noReport, "noReport") === true;

    let normalize: NormalizeMode[] | undefined;
    if (args.normalize !== undefined) {
      if (!Array.isArray(args.normalize)) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          "normalize must be an array of modes (crlf, ansi, timestamps, paths, trim)."
        );
      }
      normalize = parseNormalizeModes(args.normalize);
    }

    let mode: VerifyMode | undefined;
    if (args.mode !== undefined) {
      if (typeof args.mode !== "string" || !VALID_VERIFY_MODES.has(args.mode.trim())) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Invalid verify mode: ${redactMcpText(String(args.mode))} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
        );
      }
      mode = args.mode.trim() as VerifyMode;
    }

    const wcagLevel = args.wcagLevel !== undefined ? normalizeWcagLevel(args.wcagLevel) : undefined;

    let concurrency: number | undefined;
    if (args.concurrency !== undefined) {
      if (args.concurrency === null) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          "Invalid verify concurrency null: expected an integer between 1 and 8."
        );
      }
      concurrency = normalizeConcurrency(args.concurrency);
    }

    validateMcpSource(rootDir, rawRef, explicitDomain, "ref");

    const effectiveDomain =
      explicitDomain ??
      (Array.isArray(args.endpoints) && args.endpoints.length > 0
        ? "api"
        : detectDomainInWorkspace(rootDir, rawRef));

    if (trimmedTarget) {
      assertNoVaultAccessInText(rootDir, trimmedTarget, "target");
      assertNotDisallowedUrlScheme(trimmedTarget, "target");
      validateMcpTargetForDomain(
        rootDir,
        normalizeCompareTargetDomain(effectiveDomain),
        trimmedTarget,
        "target"
      );
      if (
        effectiveDomain !== "mcp" &&
        effectiveDomain !== "cli" &&
        effectiveDomain !== "script" &&
        effectiveDomain !== "test" &&
        (isPureHttpUrlToken(trimmedTarget, { allowWs: true }) ||
          /^(?:https?|wss?):\/\//i.test(trimmedTarget))
      ) {
        try {
          validateMcpHttpUrl(trimmedTarget, "target", { allowWs: true, errorCode: "CONFIG_INVALID" });
        } catch (err: unknown) {
          throw new VibecodeError("CONFIG_INVALID", `target: ${redactMcpText(errorMessage(err))}`);
        }
      }
    }

    const result = await compareLiveTargets(
      {
        ref: rawRef,
        ...(trimmedTarget ? { target: trimmedTarget } : {}),
        ...(targets ? { targets } : {}),
        ...(explicitDomain ? { domain: explicitDomain } : {}),
        ...(name ? { name } : {}),
        cwd: rootDir,
        ...(Array.isArray(args.probes) ? { probes: args.probes as Array<string | ProbeSpec> } : {}),
        ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
        ...(device !== undefined ? { device } : {}),
        ...(Array.isArray(args.routes) ? { routes: args.routes as Array<string | WebRouteOption> } : {}),
        ...(crawlDepth !== undefined ? { crawlDepth } : {}),
        ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
        ...(Array.isArray(args.endpoints)
          ? { endpoints: args.endpoints as Array<string | ApiEndpointOption> }
          : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(fsDiff ? { fsDiff: true } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(storageState !== undefined ? { storageState } : {}),
        ...(vars ? { vars } : {}),
        ...(normalize && normalize.length > 0 ? { normalize } : {}),
        ...(mode ? { mode } : {}),
        ...(wcagLevel ? { wcagLevel } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        pluginRegistry: undefined,
        strict,
        revealHoldouts: false,
        save,
        force,
        noSpec,
        noReport
      },
      {
        ...(deps.ingestDeps ? { ingestDeps: deps.ingestDeps } : {}),
        ...(deps.verifyDeps ? { verifyDeps: deps.verifyDeps } : {})
      }
    );

    const scrubbedGate = result.gate
      ? {
          ...result.gate,
          reasons: Array.isArray(result.gate.reasons)
            ? result.gate.reasons.map((r) => redactMcpText(r))
            : result.gate.reasons
        }
      : result.gate;

    const scrubbedAntiCheat = result.antiCheat
      ? {
          ...result.antiCheat,
          reasons: Array.isArray(result.antiCheat.reasons)
            ? result.antiCheat.reasons.map((r) => redactMcpText(r))
            : result.antiCheat.reasons
        }
      : undefined;

    const scrubbedWarnings = (result.warnings || []).map((w) =>
      typeof w === "string" ? redactMcpText(w) : redactMcpDiagnostic(w)
    );

    const scrubbedResults = (result.results || []).map((r) =>
      isHoldoutResultRecord(r) ? sanitizeHoldoutResultForMcp(r) : sanitizeVisibleResultForMcp(r)
    );

    return {
      ...result,
      ref: redactMcpText(result.ref),
      target: redactMcpText(result.target),
      ...(result.contractPath ? { contractPath: redactMcpText(result.contractPath) } : {}),
      ...(result.specPath ? { specPath: redactMcpText(result.specPath) } : {}),
      ...(result.reportHtmlPath ? { reportHtmlPath: redactMcpText(result.reportHtmlPath) } : {}),
      gate: scrubbedGate,
      ...(scrubbedAntiCheat ? { antiCheat: scrubbedAntiCheat } : {}),
      warnings: scrubbedWarnings,
      results: scrubbedResults
    };
  }

  async function toolDoctor(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_doctor arguments must be an object.");
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!ALLOWED_DOCTOR_KEYS.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_doctor argument: ${redactMcpText(key)}`);
      }
    }
    let scope: "project" | "global" = "project";
    if (args.scope !== undefined) {
      if (args.scope !== "project" && args.scope !== "global") {
        throw new VibecodeError("CONTRACT_INVALID", 'scope must be "project" or "global".');
      }
      scope = args.scope;
    }
    const strict = parseMcpBoolean(args.strict, "strict") === true;
    let antigravityDir: string | undefined;
    if (args.antigravityDir !== undefined) {
      if (typeof args.antigravityDir !== "string") {
        throw new VibecodeError("CONTRACT_INVALID", "antigravityDir must be a string.");
      }
      const trimmed = args.antigravityDir.trim();
      if (trimmed) {
        assertNoVaultAccessInText(rootDir, trimmed, "antigravityDir");
        antigravityDir = trimmed;
      }
    }
    return runDoctor({
      cwd: rootDir,
      scope,
      ...(antigravityDir ? { antigravityDir } : {}),
      strict
    });
  }

  function toolDiscover(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_discover arguments must be an object.");
    }
    const allowedKeys = new Set(["dir", "maxDepth", "maxFiles"]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_discover argument: ${redactMcpText(key)}`);
      }
    }
    const targetDir = resolveMcpContainedDir(rootDir, args.dir, "dir");
    let maxDepth: number | undefined;
    if (args.maxDepth !== undefined) {
      if (typeof args.maxDepth !== "number" || !Number.isInteger(args.maxDepth) || args.maxDepth < 0 || args.maxDepth > 12) {
        throw new VibecodeError("CONTRACT_INVALID", "maxDepth must be an integer between 0 and 12.");
      }
      maxDepth = args.maxDepth;
    }
    let maxFiles: number | undefined;
    if (args.maxFiles !== undefined) {
      if (typeof args.maxFiles !== "number" || !Number.isInteger(args.maxFiles) || args.maxFiles < 1 || args.maxFiles > 2000) {
        throw new VibecodeError("CONTRACT_INVALID", "maxFiles must be an integer between 1 and 2000.");
      }
      maxFiles = args.maxFiles;
    }
    const report = discoverProject(targetDir, {
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxFiles !== undefined ? { maxFiles } : {})
    });
    return {
      ...report,
      tool: "vibecode_discover",
      warnings: report.warnings.map((w) => redactMcpText(w))
    };
  }

  async function toolLock(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_lock arguments must be an object.");
    }
    const allowedKeys = new Set([
      "check",
      "source",
      "domain",
      "target",
      "name",
      "force",
      "strict",
      "noSpec",
      "noVerify",
      "noDefaultProbes",
      "device",
      "probes",
      "routes",
      "endpoints",
      "baseUrl",
      "headers",
      "storageState",
      "fsDiff",
      "crawlDepth",
      "holdoutRoutes"
    ]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_lock argument: ${redactMcpText(key)}`);
      }
    }
    assertNoForbiddenObjectKeysDeep(args, "vibecode_lock", { errorCode: "CONTRACT_INVALID" });
    const check = parseMcpBoolean(args.check, "check") === true;
    if (check) {
      const status = checkLockStatus(rootDir);
      return {
        ok: status.exists && status.valid && !status.contractTampered,
        tool: "vibecode_lock",
        mode: "check",
        ...status,
        issues: status.issues.map((item) => redactMcpText(item))
      };
    }

    const parseOptStr = (key: string): string | undefined => {
      const val = args[key];
      if (val === undefined) return undefined;
      if (typeof val !== "string" || !val.trim()) {
        throw new VibecodeError("CONTRACT_INVALID", `vibecode_lock ${key} must be a non-empty string.`);
      }
      return val.trim();
    };

    const source = parseOptStr("source");
    const domain = parseOptStr("domain");
    const target = parseOptStr("target");
    const name = parseOptStr("name");
    const baseUrl = parseOptStr("baseUrl");
    if (baseUrl) {
      assertNoVaultAccessInText(rootDir, baseUrl, "baseUrl");
      assertNotDisallowedUrlScheme(baseUrl, "baseUrl");
      try {
        validateMcpHttpUrl(baseUrl, "baseUrl", {
          allowWs: domain?.toLowerCase() === "api" || domain?.toLowerCase() === "stream",
          errorCode: "CONTRACT_INVALID"
        });
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `baseUrl: ${redactMcpText(errorMessage(err))}`);
      }
    }
    const force = parseMcpBoolean(args.force, "force") === true;
    const strict = parseMcpBoolean(args.strict, "strict") === true;
    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;
    const noVerify = parseMcpBoolean(args.noVerify, "noVerify") === true;
    const noDefaultProbes = parseMcpBoolean(args.noDefaultProbes, "noDefaultProbes") === true;
    const device = validateMcpDevice(args.device, "device");
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff") === true;
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState =
      args.storageState === undefined ? undefined : resolveMcpContainedInputFile(rootDir, args.storageState, "storageState");

    let crawlDepth: number | undefined;
    if (args.crawlDepth !== undefined) {
      if (
        typeof args.crawlDepth !== "number" ||
        !Number.isInteger(args.crawlDepth) ||
        args.crawlDepth < 1 ||
        args.crawlDepth > 3
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "crawlDepth must be an integer between 1 and 3");
      }
      crawlDepth = args.crawlDepth;
    }

    if (args.probes !== undefined && !Array.isArray(args.probes)) {
      throw new VibecodeError("CONTRACT_INVALID", "probes must be an array.");
    }
    if (args.routes !== undefined && !Array.isArray(args.routes)) {
      throw new VibecodeError("CONTRACT_INVALID", "routes must be an array.");
    }
    if (args.endpoints !== undefined && args.endpoints !== null && !Array.isArray(args.endpoints)) {
      throw new VibecodeError("CONTRACT_INVALID", "endpoints must be an array.");
    }
    if (args.holdoutRoutes !== undefined && !Array.isArray(args.holdoutRoutes)) {
      throw new VibecodeError("CONTRACT_INVALID", "holdoutRoutes must be an array of strings.");
    }

    if (source) {
      validateMcpSource(rootDir, source, domain, "source");
    }
    if (target) {
      assertNoVaultAccessInText(rootDir, target, "target");
      assertNotDisallowedUrlScheme(target, "target");
    }
    validateMcpProbes(rootDir, args.probes);

    const holdoutRoutes = Array.isArray(args.holdoutRoutes)
      ? args.holdoutRoutes.filter((r): r is string => typeof r === "string")
      : [];
    validateMcpRoutesAndEndpoints(rootDir, args.routes, args.endpoints, undefined, holdoutRoutes);

    let discoverHint: LockDiscoverHint | undefined;
    if (!source) {
      const discovered = discoverProject(rootDir);
      discoverHint = buildMcpLockDiscoverHint(rootDir, discovered, domain, target);
    }

    const effectiveDomain = (
      domain ??
      (source
        ? detectDomainInWorkspace(rootDir, source)
        : discoverHint?.domain ??
          (() => {
            try {
              return autoInferLockTarget(rootDir, {
                ...(domain ? { domain } : {}),
                ...(target ? { target } : {}),
                ...(discoverHint ? { discoverHint } : {})
              }).domain;
            } catch {
              return undefined;
            }
          })())
    )?.toLowerCase();

    if (target) {
      if (effectiveDomain === "repo") {
        resolveMcpContainedDir(rootDir, target, "target");
      } else if (effectiveDomain === "android" || effectiveDomain === "test" || effectiveDomain === "mcp") {
        validateMcpTargetForDomain(rootDir, effectiveDomain, target, "target");
      } else if (effectiveDomain && STRICT_PATH_DOMAINS.has(effectiveDomain) && !isPureHttpUrlToken(target, { allowWs: true })) {
        if (/^file:\/\//i.test(target)) {
          throw new VibecodeError("CONTRACT_INVALID", `target cannot use file:// URLs: ${redactMcpText(target)}`);
        }
        assertMcpPathContainedInWorkspace(rootDir, target, "target");
      } else if (
        effectiveDomain === "web" ||
        effectiveDomain === "url" ||
        effectiveDomain === "api" ||
        effectiveDomain === "stream" ||
        (effectiveDomain !== "cli" &&
          effectiveDomain !== "script" &&
          effectiveDomain !== "test" &&
          effectiveDomain !== "mcp" &&
          (isPureHttpUrlToken(target, { allowWs: true }) || /^(?:https?|wss?):\/\//i.test(target)))
      ) {
        validateMcpTargetForDomain(rootDir, effectiveDomain || "web", target, "target");
      }
    }

    const lockOptions: LockProjectOptions = {
      cwd: rootDir,
      ...(source ? { source } : {}),
      ...(domain ? { domain } : {}),
      ...(target ? { target } : {}),
      ...(name ? { name } : {}),
      force,
      strict,
      noSpec,
      noVerify,
      ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
      ...(device !== undefined ? { device } : {}),
      ...(Array.isArray(args.probes) ? { probes: args.probes as Array<string | ProbeSpec> } : {}),
      ...(Array.isArray(args.routes) ? { routes: args.routes as Array<string | WebRouteOption> } : {}),
      ...(Array.isArray(args.endpoints) ? { endpoints: args.endpoints as Array<string | ApiEndpointOption> } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(storageState !== undefined ? { storageState } : {}),
      ...(fsDiff ? { fsDiff: true } : {}),
      ...(crawlDepth !== undefined ? { crawlDepth } : {}),
      ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
      ...(discoverHint ? { discoverHint } : {})
    };

    const result = await lockProject(lockOptions, {
      ...(deps.verifyDeps ?? {}),
      ...(deps.ingestDeps ? { ingestDeps: deps.ingestDeps } : {})
    });

    const holdoutById = loadHoldoutMap();
    const safeBaselineReport = result.baselineReport
      ? compactReport(sanitizeReportForMcp(result.baselineReport, holdoutById))
      : undefined;

    return {
      ok: result.ok,
      tool: "vibecode_lock",
      mode: "lock",
      manifest: redactMcpValue(result.manifest),
      contractPath: redactMcpText(result.contractPath),
      lockPath: redactMcpText(result.lockPath),
      ...(result.specPath ? { specPath: redactMcpText(result.specPath) } : {}),
      ...(safeBaselineReport ? { baselineReport: safeBaselineReport } : {}),
      warnings: result.warnings.map((w) => redactMcpText(w)),
      nextSteps: result.nextSteps.map((s) => redactMcpText(s))
    };
  }

  function loadHoldoutMap(): Map<string, Invariant> {
    let contract: ContractV02 | null = null;
    try {
      contract = readContract(rootDir);
    } catch (err: unknown) {
      if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
    }
    const holdouts = readHoldouts(rootDir);
    const holdoutById = new Map<string, Invariant>();
    for (const h of holdouts) holdoutById.set(h.id, h);
    if (contract) {
      for (const inv of contract.invariants) {
        if (inv.holdout === true && !holdoutById.has(inv.id)) holdoutById.set(inv.id, inv);
      }
    }
    return holdoutById;
  }

  function toolDiff(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_diff arguments must be an object.");
    }
    const allowedKeys = new Set(["invariantId", "baselinePath", "strict"]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_diff argument: ${redactMcpText(key)}`);
      }
    }
    if (args.invariantId !== undefined && args.baselinePath !== undefined) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        "Cannot combine invariantId and baselinePath in a single vibecode_diff call."
      );
    }
    const strict = parseMcpBoolean(args.strict, "strict") === true;

    if (args.baselinePath !== undefined) {
      const baselineFile = resolveMcpContainedInputFile(rootDir, args.baselinePath, "baselinePath");
      let parsedBaseline: unknown;
      try {
        parsedBaseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
      } catch (err: unknown) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Invalid baselinePath report JSON: ${redactMcpText(errorMessage(err))}`
        );
      }
      if (
        !isPlainObjectSafe(parsedBaseline) ||
        (!Array.isArray(parsedBaseline.results) && !isPlainObjectSafe(parsedBaseline.gate))
      ) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          'baselinePath must contain a ParityReport JSON object with "results" or "gate".'
        );
      }
      const last = readLastReport(rootDir);
      if (!last) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
      }
      const holdoutById = loadHoldoutMap();
      const safeBaseline = sanitizeReportForMcp(parsedBaseline as unknown as ParityReport, holdoutById);
      const safeLast = sanitizeReportForMcp(last, holdoutById);
      const comparison = compareReports(safeBaseline, safeLast, { strict });
      const { ok, ...comparisonFields } = comparison;
      return {
        ok,
        tool: "vibecode_diff",
        mode: "baseline",
        ...comparisonFields,
        markdownSummary: redactMcpText(renderRegressionMarkdown(comparison))
      };
    }

    const id = args.invariantId;
    if (typeof id !== "string" || !id.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_diff requires invariantId or baselinePath");
    }
    const last = readLastReport(rootDir);
    if (!last) {
      throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
    }
    const result = (last.results || []).find((r) => r.id === id);
    if (!result) throw new VibecodeError("NOT_FOUND", `No result for invariant ${redactMcpText(id)} in the last report.`);
    const holdoutById = loadHoldoutMap();
    const holdoutInv = holdoutById.get(result.id);
    const isHoldout = Boolean(holdoutInv) || isHoldoutResultRecord(result);
    return sanitizeResult(
      isHoldout ? sanitizeHoldoutResultForMcp(result, holdoutInv) : sanitizeVisibleResultForMcp(result)
    );
  }

  function toolReport(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_report arguments must be an object.");
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!ALLOWED_REPORT_KEYS.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_report argument: ${redactMcpText(key)}`);
      }
    }
    const outPath = resolveMcpOutputPath(rootDir, args.outPath, "outPath");
    const badgePath = resolveMcpOutputPath(rootDir, args.badgePath, "badgePath");
    const markdownPath = resolveMcpOutputPath(rootDir, args.markdownPath, "markdownPath");
    const sarifPath = resolveMcpOutputPath(rootDir, args.sarifPath, "sarifPath");
    const junitPath = resolveMcpOutputPath(rootDir, args.junitPath, "junitPath");
    const noReport = parseMcpBoolean(args.noReport, "noReport") === true;
    let label: string | undefined;
    if (args.label !== undefined) {
      if (typeof args.label !== "string") {
        throw new VibecodeError("CONTRACT_INVALID", "label must be a string.");
      }
      const trimmedLabel = args.label.trim();
      if (trimmedLabel) label = trimmedLabel;
    }

    const contract = readContract(rootDir);
    const report = readLastReport(rootDir);
    if (!report) {
      throw new VibecodeError("CONTRACT_NOT_FOUND", "Missing .vibecode/last-report.json. Run 'vibecode_verify' first.");
    }

    const holdouts = readHoldouts(rootDir);
    const holdoutById = new Map<string, Invariant>();
    for (const h of holdouts) holdoutById.set(h.id, h);
    for (const inv of contract.invariants) {
      if (inv.holdout === true && !holdoutById.has(inv.id)) holdoutById.set(inv.id, inv);
    }
    const safeReport = sanitizeReportForMcp(report, holdoutById);

    const mergedForHtml: ContractV02 =
      holdouts.length > 0
        ? {
            ...contract,
            invariants: [
              ...contract.invariants,
              ...holdouts.filter((h) => !contract.invariants.some((v) => v.id === h.id))
            ]
          }
        : contract;
    const history = readRunHistory(rootDir);
    const slices = summarizeSlices(contract);

    const writtenReportPath = noReport
      ? undefined
      : writeHtmlReport(rootDir, {
          contract: mergedForHtml,
          report: safeReport,
          history,
          workspaceDir: rootDir,
          ...(outPath ? { outPath } : {})
        });

    const reportTarget = (report as unknown as { target?: unknown }).target;
    const safeTarget =
      typeof reportTarget === "string" && reportTarget.trim() ? redactMcpText(reportTarget.trim()) : undefined;
    const prOptions = {
      contractName: contract.target.name,
      ...(safeTarget ? { target: safeTarget } : {}),
      ...(slices.total > 0 ? { slices } : {}),
      ...(writtenReportPath
        ? { reportHtmlPath: path.relative(rootDir, writtenReportPath).replace(/\\/g, "/") }
        : {}),
      holdoutCount: holdouts.length
    };
    const markdownSummary = redactMcpText(renderPrCommentMarkdown(safeReport, prOptions));
    const writtenMarkdownPath = markdownPath
      ? writePrCommentMarkdown(markdownPath, safeReport, prOptions)
      : undefined;
    const writtenBadgePath = badgePath
      ? writeParityBadgeSvg(badgePath, safeReport, label !== undefined ? { label } : {})
      : undefined;
    const writtenSarifPath = sarifPath
      ? writeSarifReport(safeReport, sarifPath, {
          contractName: redactMcpText(contract.target.name),
          toolVersion: SERVER_VERSION,
          ...(safeTarget ? { target: safeTarget } : {})
        })
      : undefined;
    const writtenJunitPath = junitPath
      ? writeJunitXml(safeReport, junitPath, {
          suiteName: redactMcpText(contract.target.name),
          ...(safeTarget ? { target: safeTarget } : {})
        })
      : undefined;

    return {
      ok: true,
      tool: "vibecode_report",
      gate: safeReport.gate,
      ...(writtenReportPath ? { reportHtmlPath: redactMcpText(writtenReportPath) } : {}),
      ...(writtenBadgePath ? { badgePath: redactMcpText(writtenBadgePath) } : {}),
      ...(writtenMarkdownPath ? { markdownPath: redactMcpText(writtenMarkdownPath) } : {}),
      ...(writtenSarifPath ? { sarifPath: redactMcpText(writtenSarifPath) } : {}),
      ...(writtenJunitPath ? { junitPath: redactMcpText(writtenJunitPath) } : {}),
      markdownSummary
    };
  }

  async function toolDiagnose(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_diagnose arguments must be an object.");
    }
    const allowedKeys = new Set(["includeVisualHeatmap", "maxBriefChars", "briefOnly", "includeStrength"]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key) || !allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_diagnose argument: ${redactMcpText(key)}`);
      }
    }
    const includeVisualHeatmap = parseMcpBoolean(args.includeVisualHeatmap, "includeVisualHeatmap");
    const briefOnly = parseMcpBoolean(args.briefOnly, "briefOnly") === true;
    const includeStrength = parseMcpBoolean(args.includeStrength, "includeStrength") === true;
    let maxBriefChars: number | undefined;
    if (args.maxBriefChars !== undefined) {
      if (
        typeof args.maxBriefChars !== "number" ||
        !Number.isInteger(args.maxBriefChars) ||
        args.maxBriefChars < 200 ||
        args.maxBriefChars > 20000
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "maxBriefChars must be an integer between 200 and 20000.");
      }
      maxBriefChars = args.maxBriefChars;
    }

    const lastReport = readLastReport(rootDir);
    if (!lastReport) {
      throw new VibecodeError("NOT_FOUND", "No .vibecode/last-report.json found. Run vibecode_verify first.");
    }

    let contract: ContractV02 | undefined;
    try {
      contract = readContract(rootDir);
    } catch (err: unknown) {
      if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
    }

    const holdoutById = loadHoldoutMap();
    const safeLastReport = sanitizeReportForMcp(lastReport, holdoutById);
    const safeContract: ContractV02 | undefined = contract
      ? {
          ...contract,
          invariants: contract.invariants.filter((inv) => inv.holdout !== true)
        }
      : undefined;

    const diagnosis = await diagnoseReport(safeLastReport, {
      ...(safeContract ? { contract: safeContract } : {}),
      cwd: rootDir,
      ...(includeVisualHeatmap !== undefined ? { includeVisualHeatmap } : {}),
      ...(maxBriefChars !== undefined ? { maxBriefChars } : {})
    });

    const redactedBrief = redactMcpText(diagnosis.repairBrief);
    const safeBrief =
      maxBriefChars !== undefined && redactedBrief.length > maxBriefChars
        ? redactedBrief.slice(0, maxBriefChars)
        : redactedBrief;
    const safeContractName = redactMcpText(diagnosis.contractName);
    const safeGate = redactMcpText(diagnosis.gate);
    const strength = includeStrength
      ? sanitizeMutationAuditForMcp(
          auditContractStrength((safeContract ?? { invariants: [] }) as ContractV02, {
            holdoutCount: holdoutById.size,
            ...(maxBriefChars !== undefined ? { maxBriefChars } : {})
          })
        )
      : undefined;

    if (briefOnly) {
      return {
        ok: diagnosis.ok,
        tool: "vibecode_diagnose",
        contractName: safeContractName,
        gate: safeGate,
        totalDiagnosed: diagnosis.totalDiagnosed,
        categoryCounts: diagnosis.categoryCounts,
        repairBrief: safeBrief,
        ...(strength ? { strength } : {}),
        generatedAt: diagnosis.generatedAt
      };
    }

    const safeItems = diagnosis.items.map((item) => ({
      invariantId: redactMcpText(item.invariantId),
      type: redactMcpText(item.type),
      severity: redactMcpText(item.severity),
      status: redactMcpText(item.status),
      category: item.category,
      confidence: item.confidence,
      redacted: item.redacted,
      headline: redactMcpText(item.headline),
      evidence: item.redacted ? ["[REDACTED_HOLDOUT]"] : item.evidence.map((e) => redactMcpText(e)),
      suggestedFix: redactMcpText(item.suggestedFix),
      ...(!item.redacted && item.repro ? { repro: redactMcpText(item.repro) } : {}),
      ...(!item.redacted && item.spatialHeatmap
        ? {
            spatialHeatmap: {
              ...item.spatialHeatmap,
              summary: redactMcpText(item.spatialHeatmap.summary),
              asciiGrid: redactMcpText(item.spatialHeatmap.asciiGrid)
            }
          }
        : {}),
      ...(!item.redacted && item.bboxShifts
        ? {
            bboxShifts: item.bboxShifts.map((s) => ({
              ...s,
              refId: redactMcpText(s.refId),
              candId: redactMcpText(s.candId),
              direction: redactMcpText(s.direction)
            }))
          }
        : {})
    }));

    return {
      ok: diagnosis.ok,
      tool: "vibecode_diagnose",
      contractName: safeContractName,
      gate: safeGate,
      totalDiagnosed: diagnosis.totalDiagnosed,
      categoryCounts: diagnosis.categoryCounts,
      items: safeItems,
      repairBrief: safeBrief,
      ...(strength ? { strength } : {}),
      generatedAt: diagnosis.generatedAt
    };
  }

  async function toolFlake(args: Record<string, unknown> = {}) {
    if (!isPlainObjectSafe(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_flake arguments must be an object.");
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "plugin") ||
      Object.prototype.hasOwnProperty.call(args, "plugins") ||
      Object.prototype.hasOwnProperty.call(args, "pluginRegistry")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Custom local plugin loading is CLI-only and not permitted over MCP; built-in plugins run automatically."
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(args, "allowFixtureCommands") ||
      Object.prototype.hasOwnProperty.call(args, "allowCommandHooks")
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Fixture command hooks are CLI-only (--allow-fixture-commands) and not permitted over MCP."
      );
    }
    const allowedKeys = new Set([
      "target",
      "targets",
      "vars",
      "runs",
      "invariantIds",
      "sliceIds",
      "strict",
      "skipFixtures",
      "headers",
      "storageState"
    ]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_flake argument: ${redactMcpText(key)}`);
      }
    }

    const rawTargets = args.targets !== undefined ? validateTargetMapObject(args.targets) : undefined;
    const targets = rawTargets && Object.keys(rawTargets).length > 0 ? rawTargets : undefined;
    if (targets) {
      for (const [domain, mappedTarget] of Object.entries(targets)) {
        if (typeof mappedTarget === "string") {
          validateMcpTargetForDomain(rootDir, domain, mappedTarget, `targets.${domain}`);
        }
      }
    }
    const rawVars = args.vars !== undefined ? validateRuntimeVarsObject(args.vars) : undefined;
    const vars = rawVars && Object.keys(rawVars).length > 0 ? rawVars : undefined;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        if (k.toUpperCase() === "VIBECODE_VAULT_DIR") {
          throw new VibecodeError("CONTRACT_INVALID", "vars cannot override VIBECODE_VAULT_DIR.");
        }
        assertNoVaultAccessInText(rootDir, v, `vars.${k}`);
      }
    }

    const runFlakeWithRuntime = async () => {
      const rawTarget = args.target;
      if (rawTarget !== undefined && typeof rawTarget !== "string") {
        throw new VibecodeError(
          "TARGET_MISSING",
          "vibecode_flake requires a target command or URL (or a targets domain map)."
        );
      }
      const trimmedTarget = typeof rawTarget === "string" && rawTarget.trim() ? rawTarget.trim() : "";
      if (!trimmedTarget && !targets) {
        throw new VibecodeError(
          "TARGET_MISSING",
          "vibecode_flake requires a target command or URL (or a targets domain map)."
        );
      }
      if (trimmedTarget) {
        assertNoVaultAccessInText(rootDir, trimmedTarget, "target");
        assertNotDisallowedUrlScheme(trimmedTarget, "target");
      }

      let runs: number | undefined;
      if (args.runs !== undefined) {
        if (typeof args.runs !== "number" || !Number.isInteger(args.runs) || args.runs < 2 || args.runs > 10) {
          throw new VibecodeError("CONTRACT_INVALID", "runs must be an integer between 2 and 10.");
        }
        runs = args.runs;
      }

      if (
        args.invariantIds !== undefined &&
        (!Array.isArray(args.invariantIds) || args.invariantIds.some((id) => typeof id !== "string" || !id.trim()))
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "invariantIds must be an array of non-empty strings.");
      }
      if (
        args.sliceIds !== undefined &&
        (!Array.isArray(args.sliceIds) || args.sliceIds.some((id) => typeof id !== "string" || !id.trim()))
      ) {
        throw new VibecodeError("CONTRACT_INVALID", "sliceIds must be an array of non-empty strings.");
      }

      const strict = parseMcpBoolean(args.strict, "strict") === true;
      const skipFixtures = parseMcpBoolean(args.skipFixtures, "skipFixtures") === true;
      const headers = parseMcpStringRecord(args.headers, "headers");
      const storageState =
        args.storageState !== undefined
          ? resolveMcpContainedInputFile(rootDir, args.storageState, "storageState")
          : undefined;

      const contract = readContract(rootDir);
      const sliceArgs = Array.isArray(args.sliceIds) ? args.sliceIds.map((s) => String(s).trim()).filter(Boolean) : [];
      const explicitIds = Array.isArray(args.invariantIds)
        ? args.invariantIds.map((s) => String(s).trim()).filter(Boolean)
        : [];
      const invariantIds: string[] = [];
      const seenIds = new Set<string>();
      if (sliceArgs.length > 0) {
        const resolved = resolveSliceInvariants(contract, sliceArgs);
        for (const id of resolved.invariantIds) {
          if (!seenIds.has(id)) {
            seenIds.add(id);
            invariantIds.push(id);
          }
        }
      }
      for (const id of explicitIds) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          invariantIds.push(id);
        }
      }

      if (trimmedTarget) {
        const targetDomains = collectTargetConsumingDomains(rootDir, contract, { invariantIds });
        validateMcpFallbackTargetForContract(rootDir, trimmedTarget, targetDomains, "target", targets);
      }

      const report = await analyzeFlakes(
        contract,
        {
          ...(runs !== undefined ? { runs } : {}),
          cwd: rootDir,
          target: trimmedTarget,
          ...(targets ? { targets } : {}),
          ...(vars ? { vars } : {}),
          ...(skipFixtures ? { skipFixtures: true } : {}),
          strict,
          ...(invariantIds.length > 0 ? { invariantIds } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(storageState !== undefined ? { storageState } : {}),
          revealHoldouts: false
        },
        deps.verifyDeps || {}
      );

      return {
        tool: "vibecode_flake",
        ...report,
        contractName: redactMcpText(report.contractName),
        invariants: report.invariants.map((inv) => ({
          ...inv,
          id: redactMcpText(inv.id),
          type: redactMcpText(inv.type),
          severity: redactMcpText(inv.severity),
          distinctOutputHashes: inv.redacted ? 0 : inv.distinctOutputHashes,
          distinctFailureSignatures: inv.redacted ? 0 : inv.distinctFailureSignatures,
          nondeterminismKinds: inv.redacted ? [] : inv.nondeterminismKinds,
          suggestedRules: inv.redacted
            ? []
            : inv.suggestedRules.map((rule) => ({
                ...rule,
                description: redactMcpText(rule.description),
                contractHint: redactMcpText(rule.contractHint)
              })),
          sampleFailures: inv.redacted ? [] : inv.sampleFailures.map((f) => redactMcpText(f))
        }))
      };
    };

    if (!vars) return runFlakeWithRuntime();
    try {
      return redactRuntimeVarsDeep(await runFlakeWithRuntime(), vars);
    } catch (err: unknown) {
      throw new VibecodeError(errorCode(err) ?? "INTERNAL_ERROR", redactMcpText(redactRuntimeVars(errorMessage(err), vars)));
    }
  }

  function loadPromptContext() {
    let contract: ContractV02 | null = null;
    try {
      contract = readContract(rootDir);
    } catch (err: unknown) {
      if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
    }
    const holdouts = contract ? readHoldouts(rootDir) : [];
    const holdoutById = new Map<string, Invariant>();
    for (const h of holdouts) holdoutById.set(h.id, h);
    if (contract) {
      for (const inv of contract.invariants) {
        if (inv.holdout === true && !holdoutById.has(inv.id)) holdoutById.set(inv.id, inv);
      }
    }
    const rawReport = readLastReport(rootDir);
    const report = rawReport ? sanitizeReportForMcp(rawReport, holdoutById) : null;
    const { specPath } = resolveWorkspace(rootDir);
    let specText: string | null = null;
    if (fs.existsSync(specPath)) {
      try {
        const rawSpec = redactMcpText(fs.readFileSync(specPath, "utf8")).trim();
        if (rawSpec) {
          specText =
            rawSpec.length > MAX_PROMPT_SPEC_CHARS
              ? `${rawSpec.slice(0, MAX_PROMPT_SPEC_CHARS)}\n\n... [truncated; read vibecode://spec for full specification]`
              : rawSpec;
        }
      } catch {
        specText = null;
      }
    }
    return { contract, holdouts, holdoutById, report, specText };
  }

  function buildPromptText(
    promptName: string,
    args: Record<string, unknown>
  ): { ok: true; text: string } | { ok: false; message: string } {
    if (!isPlainObjectSafe(args)) {
      return { ok: false, message: "prompts/get arguments must be a plain object" };
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isForbiddenObjectKey(key)) {
        return { ok: false, message: `prompts/get argument "${redactMcpText(key)}" is not allowed` };
      }
    }
    const parseOptString = (key: string): { ok: true; value?: string } | { ok: false; message: string } => {
      const val = Object.prototype.hasOwnProperty.call(args, key) ? args[key] : undefined;
      if (val === undefined) return { ok: true };
      if (typeof val !== "string") {
        return { ok: false, message: `prompts/get argument "${key}" must be a string` };
      }
      const trimmed = val.trim();
      return { ok: true, ...(trimmed ? { value: trimmed } : {}) };
    };

    const targetRes = parseOptString("target");
    if (!targetRes.ok) return targetRes;
    const safeTarget = targetRes.value ? redactMcpText(targetRes.value) : undefined;

    const { contract, holdouts, holdoutById, report, specText } = loadPromptContext();

    if (promptName === "vibecode_rebuild_slice") {
      const sliceIdRes = parseOptString("sliceId");
      if (!sliceIdRes.ok) return sliceIdRes;
      const requestedSliceId = sliceIdRes.value;

      const lines: string[] = ["# Vibecode Fresh-Context Rebuild Prompt", ""];
      if (!contract) {
        lines.push(
          "No `.vibecode/contract.json` found in this workspace yet.",
          "",
          "## Next Steps",
          "- Run `vibecode_ingest` against your reference source first to create `.vibecode/contract.json` and `.vibecode/SPEC.md`.",
          "- Then call `prompts/get` for `vibecode_rebuild_slice` again to get the slice-scoped rebuild instructions."
        );
        return { ok: true, text: `${lines.join("\n")}\n` };
      }

      const sliceSummary = summarizeSlices(contract);
      const allSlices = getContractSlices(contract);
      let selectedSlice = requestedSliceId
        ? allSlices.find((s) => s.id === requestedSliceId)
        : sliceSummary.nextSlice
          ? allSlices.find((s) => s.id === sliceSummary.nextSlice)
          : allSlices.find((s) => s.status !== "passed");

      if (requestedSliceId && !selectedSlice) {
        const validIds = allSlices.map((s) => s.id);
        return {
          ok: false,
          message: `Unknown sliceId "${redactMcpText(requestedSliceId)}". Valid slice IDs: ${validIds.length > 0 ? validIds.join(", ") : "(none)"}`
        };
      }

      lines.push(`- Contract: \`${redactMcpText(contract.target.name)}\``);
      lines.push(`- Domains: ${contract.target.domains.join(", ")}`);
      if (safeTarget) lines.push(`- Target: \`${safeTarget}\``);
      lines.push(`- Slices Progress: ${sliceSummary.passed}/${sliceSummary.total} passed`);
      if (holdouts.length > 0) {
        lines.push(`- Hidden Holdouts: ${holdouts.length} (details withheld for anti-overfitting integrity)`);
      }
      lines.push("");

      lines.push("## Rules");
      lines.push("- Treat `.vibecode/SPEC.md` and the visible contract invariants as the single source of truth.");
      lines.push("- Do NOT edit `.vibecode/contract.json`, `.vibecode/SPEC.md`, or search for holdout tests.");
      lines.push("- Implement general specification-compliant behavior; never hardcode probe outputs.");
      lines.push("");

      if (sliceSummary.slices.length > 0) {
        lines.push("## Contract Slices");
        for (const s of sliceSummary.slices) {
          const scoreStr = typeof s.lastScore === "number" ? ` (score ${(s.lastScore * 100).toFixed(1)}%)` : "";
          lines.push(`- \`${redactMcpText(s.id)}\` — ${redactMcpText(s.title)} [${s.status}, ${s.invariantCount} invariants]${scoreStr}`);
        }
        lines.push("");
      }

      if (selectedSlice) {
        const invById = new Map(contract.invariants.map((inv) => [inv.id, inv]));
        const visibleSliceInvs = selectedSlice.invariantIds
          .filter((id) => !holdoutById.has(id))
          .map((id) => invById.get(id))
          .filter((inv): inv is Invariant => inv !== undefined && inv.holdout !== true);

        lines.push(`## Target Slice: \`${redactMcpText(selectedSlice.id)}\` (${redactMcpText(selectedSlice.title)})`);
        lines.push(`- Status: \`${selectedSlice.status}\``);
        if (selectedSlice.dependsOn && selectedSlice.dependsOn.length > 0) {
          lines.push(`- Depends On: ${selectedSlice.dependsOn.map((d) => `\`${redactMcpText(d)}\``).join(", ")}`);
        }
        lines.push("");
        if (visibleSliceInvs.length > 0) {
          lines.push("### Visible Invariants in Slice");
          for (const inv of visibleSliceInvs) {
            const desc = inv.description ? ` — ${redactMcpText(inv.description)}` : "";
            lines.push(`- \`${redactMcpText(inv.id)}\` (${inv.severity}, ${inv.type})${desc}`);
          }
          lines.push("");
        }

        if (report) {
          const sliceIdSet = new Set(selectedSlice.invariantIds);
          const sliceFailures = (report.results || []).filter(
            (r) =>
              sliceIdSet.has(r.id) &&
              !holdoutById.has(r.id) &&
              r.metrics?.redacted !== true &&
              (r.status === "fail" || r.status === "error" || r.status === "warn")
          );
          if (sliceFailures.length > 0) {
            lines.push("### Current Failures in This Slice");
            for (const item of sliceFailures) {
              const reason =
                (Array.isArray(item.failures) && item.failures[0]) ||
                item.reason ||
                item.diagnostic?.message ||
                `status=${item.status}`;
              lines.push(`- \`${redactMcpText(item.id)}\` (${item.severity}, ${item.status}): ${redactMcpText(reason)}`);
              if (item.repro) {
                lines.push(`  - Repro: \`${redactMcpText(item.repro)}\``);
              }
            }
            lines.push("");
          }
        }

        lines.push("## Verification");
        const verifyTarget = safeTarget ?? "<your-target-command-or-url>";
        lines.push(
          `- Run MCP \`vibecode_verify\` with \`{ "target": "${verifyTarget}", "sliceIds": ["${redactMcpText(selectedSlice.id)}"] }\`.`
        );
        lines.push("- Use `vibecode_diff` on any failing invariant ID to inspect full metrics and diffs.");
        lines.push("");
      } else {
        lines.push("## All Slices Passed");
        lines.push("- Every contract slice currently has status `passed`.");
        lines.push("- Run a full `vibecode_verify` (without `sliceIds`) to verify all visible and hidden holdout invariants.");
        lines.push("");
      }

      if (specText) {
        lines.push("## Workspace Specification (`.vibecode/SPEC.md`)");
        lines.push("");
        lines.push(specText);
        lines.push("");
      }

      return { ok: true, text: `${lines.join("\n").trimEnd()}\n` };
    }

    if (promptName === "vibecode_fix_failures") {
      const lines: string[] = ["# Vibecode Fresh-Context Fix Failures Prompt", ""];
      if (contract) {
        lines.push(`- Contract: \`${redactMcpText(contract.target.name)}\``);
      }
      if (safeTarget) {
        lines.push(`- Target: \`${safeTarget}\``);
      }
      if (report) {
        lines.push(
          `- Last Gate: \`${report.gate.status}\` (hard ${report.hard.passed}/${report.hard.total}, composite ${(report.compositeScore * 100).toFixed(1)}%)`
        );
        if (report.nextAction && report.nextAction !== "none") {
          lines.push(`- Next Action: \`${report.nextAction}\``);
        }
      }
      lines.push("");

      lines.push("## Rules");
      lines.push("- Read `.vibecode/SPEC.md` (or resource `vibecode://spec`) as the source of truth.");
      lines.push("- Fix ONLY the target implementation so all failing invariants below pass.");
      lines.push("- Do NOT edit `.vibecode/contract.json` or `.vibecode/SPEC.md`, and do NOT search for holdout tests.");
      lines.push("- After fixing, re-run `vibecode_verify` until `gate.passed` is `true`.");
      lines.push("");

      if (!report) {
        lines.push("## Last Parity Report");
        lines.push("No `.vibecode/last-report.json` exists yet. Run `vibecode_verify` first, then request this prompt again.");
        lines.push("");
      } else {
        const issues = (report.results || []).filter(
          (r) => r.status === "fail" || r.status === "error" || r.status === "warn"
        );
        const visibleIssues = issues.filter((r) => !holdoutById.has(r.id) && r.metrics?.redacted !== true);
        const holdoutIssues = issues.filter((r) => holdoutById.has(r.id) || r.metrics?.redacted === true);

        if (visibleIssues.length === 0 && holdoutIssues.length === 0) {
          lines.push("## Failing Invariants");
          lines.push("All evaluated invariants in the last parity report passed.");
          lines.push("");
        } else {
          if (visibleIssues.length > 0) {
            lines.push(`## Visible Failing & Warned Invariants (${visibleIssues.length})`);
            for (const item of visibleIssues) {
              lines.push("", `### \`${redactMcpText(item.id)}\` (${item.severity} | ${item.type} | ${item.status})`);
              const failures =
                Array.isArray(item.failures) && item.failures.length > 0
                  ? item.failures
                  : [item.reason || item.diagnostic?.message || `Invariant ${item.status}`];
              for (const f of failures.slice(0, 8)) {
                lines.push(`- ${redactMcpText(f)}`);
              }
              if (typeof item.repro === "string" && item.repro.trim()) {
                lines.push(`- Repro: \`${redactMcpText(item.repro.trim())}\``);
              }
              const diffExcerpt = formatCompactDiffForPrompt(item.diff);
              if (diffExcerpt) {
                lines.push("- Diff:");
                lines.push("```text");
                lines.push(diffExcerpt);
                lines.push("```");
              }
            }
            lines.push("");
          }

          if (holdoutIssues.length > 0) {
            lines.push(`## Redacted Holdout Failures (${holdoutIssues.length})`);
            lines.push("Expected values, inputs, diffs, and repro commands are withheld for holdout integrity.");
            for (const item of holdoutIssues) {
              const hint =
                Array.isArray(item.failures) && item.failures[0]
                  ? redactMcpText(item.failures[0])
                  : "Holdout invariant failed (expected details redacted)";
              lines.push(`- \`${redactMcpText(item.id)}\` (${item.severity}, ${item.status}) [holdout redacted]: ${hint}`);
            }
            lines.push("");
          }
        }
      }

      if (specText) {
        lines.push("## Workspace Specification (`.vibecode/SPEC.md`)");
        lines.push("");
        lines.push(specText);
        lines.push("");
      }

      return { ok: true, text: `${lines.join("\n").trimEnd()}\n` };
    }

    return { ok: false, message: `Unknown prompt: ${promptName}` };
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case "vibecode_discover":
        return toolDiscover(args);
      case "vibecode_lock":
        return toolLock(args);
      case "vibecode_ingest":
        return toolIngest(args);
      case "vibecode_verify":
        return toolVerify(args);
      case "vibecode_status":
        return statusPayload(args);
      case "vibecode_diff":
        return toolDiff(args);
      case "vibecode_doctor":
        return toolDoctor(args);
      case "vibecode_diagnose":
        return toolDiagnose(args);
      case "vibecode_flake":
        return toolFlake(args);
      case "vibecode_report":
        return toolReport(args);
      case "vibecode_compare":
        return toolCompare(args);
      default:
        throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${name}`);
    }
  }

  function readResource(uri: string) {
    if (uri === "vibecode://contract") {
      const { contractPath } = resolveWorkspace(rootDir);
      if (!fs.existsSync(contractPath) && !lstatExists(contractPath)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/contract.json yet. Run vibecode_ingest first.");
      }
      resolveMcpContainedInputFile(rootDir, path.relative(rootDir, contractPath), "contract");
      const raw = readRawContract(rootDir);
      const safe = sanitizeContractResource(raw);
      return { uri, mimeType: "application/json", text: JSON.stringify(safe, null, 2) };
    }
    if (uri === "vibecode://spec") {
      const { specPath } = resolveWorkspace(rootDir);
      if (!fs.existsSync(specPath) && !lstatExists(specPath)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/SPEC.md yet. Run vibecode_ingest first.");
      }
      const safeSpecPath = resolveMcpContainedInputFile(rootDir, path.relative(rootDir, specPath), "spec");
      const read = readBoundedFileUtf8(safeSpecPath, 8 * 1024 * 1024, { noFollow: true, rejectBinary: false });
      if (!read.ok) {
        throw new VibecodeError("CONTRACT_INVALID", redactMcpText(read.reason));
      }
      return { uri, mimeType: "text/markdown", text: redactMcpText(read.text) };
    }
    if (uri === "vibecode://last-report") {
      const { reportPath } = resolveWorkspace(rootDir);
      if (!fs.existsSync(reportPath) && !lstatExists(reportPath)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
      }
      resolveMcpContainedInputFile(rootDir, path.relative(rootDir, reportPath), "lastReport");
      const report = readLastReport(rootDir);
      if (!report) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
      }
      const holdoutById = loadHoldoutMap();
      const sanitized = sanitizeReportForMcp(report, holdoutById);
      const safeReport: ParityReport = {
        ...sanitized,
        results: (sanitized.results || []).map(sanitizeResult)
      };
      return { uri, mimeType: "application/json", text: JSON.stringify(safeReport, null, 2) };
    }
    if (uri === "vibecode://report") {
      const { reportHtmlPath } = resolveWorkspace(rootDir);
      const htmlTarget = reportHtmlPath || path.join(rootDir, ".vibecode", "report.html");
      if (!fs.existsSync(htmlTarget) && !lstatExists(htmlTarget)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/report.html yet. Run vibecode_verify first.");
      }
      const safeHtmlPath = resolveMcpContainedInputFile(rootDir, path.relative(rootDir, htmlTarget), "report");
      const read = readBoundedFileUtf8(safeHtmlPath, 32 * 1024 * 1024, { noFollow: true, rejectBinary: false });
      if (!read.ok) {
        throw new VibecodeError("CONTRACT_INVALID", redactMcpText(read.reason));
      }
      return { uri, mimeType: "text/html", text: read.text };
    }
    throw new VibecodeError("NOT_FOUND", `Unknown resource: ${uri}`);
  }

  async function handleSingle(msg: unknown): Promise<JsonRpcResponse | null> {
    const isObject = isPlainObjectSafe(msg);
    const rec = isObject ? (msg as Record<string, unknown>) : null;
    const rawId = rec && Object.prototype.hasOwnProperty.call(rec, "id") ? rec.id : undefined;
    const hasId = rawId !== undefined;
    const errorId: string | number | null = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    const invalidRequest = (message: string): JsonRpcResponse => ({
      jsonrpc: "2.0",
      id: errorId,
      error: { code: INVALID_REQUEST, message }
    });
    const fail = (code: number, message: string, data?: unknown): JsonRpcResponse | null =>
      hasId ? { jsonrpc: "2.0", id: errorId, error: { code, message, ...(data !== undefined ? { data } : {}) } } : null;
    const reply = (result: unknown): JsonRpcResponse | null =>
      hasId ? { jsonrpc: "2.0", id: rawId as string | number | null, result } : null;

    if (!rec || typeof rec.method !== "string" || rec.method.length === 0) {
      return invalidRequest("Invalid Request: expected a JSON-RPC 2.0 object with a method");
    }
    for (const key of Object.getOwnPropertyNames(rec)) {
      if (isForbiddenObjectKey(key)) {
        return invalidRequest(`Invalid Request: forbidden property "${redactMcpText(key)}"`);
      }
    }
    if (rec.jsonrpc !== undefined && rec.jsonrpc !== "2.0") {
      return invalidRequest('Invalid Request: jsonrpc must be "2.0"');
    }

    switch (rec.method) {
      case "initialize": {
        const params = isPlainObjectSafe(rec.params)
          ? (rec.params as Record<string, unknown>)
          : null;
        const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
        const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return reply({
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false }
          },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const params = rec.params;
        if (params !== undefined && !isPlainObjectSafe(params)) {
          return fail(INVALID_PARAMS, "tools/call params must be an object");
        }
        const paramsObj = (params as Record<string, unknown> | undefined) || {};
        for (const key of Object.getOwnPropertyNames(paramsObj)) {
          if (isForbiddenObjectKey(key)) {
            return fail(INVALID_PARAMS, `tools/call params contains forbidden key: ${redactMcpText(key)}`);
          }
        }
        const name = paramsObj.name;
        if (typeof name !== "string" || !name) return fail(INVALID_PARAMS, "tools/call requires params.name");
        const rawArgs = paramsObj.arguments;
        if (rawArgs !== undefined && !isPlainObjectSafe(rawArgs)) {
          return fail(INVALID_PARAMS, "tools/call params.arguments must be a plain object");
        }
        const args = (rawArgs as Record<string, unknown> | undefined) || {};
        try {
          const payload = await callTool(name, args);
          return reply(textResult(payload));
        } catch (err: unknown) {
          const diag = redactMcpDiagnostic(toDiagnostic(err));
          log(`tool ${name} failed: ${diag.code} ${diag.message}`);
          return reply(textResult({ ok: false, tool: name, error: diag }, { isError: true }));
        }
      }
      case "resources/list":
        return reply({ resources: RESOURCES });
      case "resources/read": {
        const params = rec.params;
        if (params !== undefined && !isPlainObjectSafe(params)) {
          return fail(INVALID_PARAMS, "resources/read params must be an object");
        }
        const uri = isPlainObjectSafe(params) && Object.prototype.hasOwnProperty.call(params, "uri")
          ? params.uri
          : undefined;
        if (typeof uri !== "string" || !uri) return fail(INVALID_PARAMS, "resources/read requires params.uri");
        try {
          return reply({ contents: [readResource(uri)] });
        } catch (err: unknown) {
          const diag = redactMcpDiagnostic(toDiagnostic(err));
          return fail(RESOURCE_UNAVAILABLE, diag.message, diag);
        }
      }
      case "prompts/list":
        return reply({ prompts: PROMPTS });
      case "prompts/get": {
        const params = rec.params;
        if (!isPlainObjectSafe(params)) {
          return fail(INVALID_PARAMS, "prompts/get params must be an object");
        }
        const paramsObj = params as Record<string, unknown>;
        for (const key of Object.getOwnPropertyNames(paramsObj)) {
          if (isForbiddenObjectKey(key)) {
            return fail(INVALID_PARAMS, `prompts/get params contains forbidden key: ${redactMcpText(key)}`);
          }
        }
        const name = paramsObj.name;
        if (typeof name !== "string" || !name) {
          return fail(INVALID_PARAMS, "prompts/get requires params.name");
        }
        const rawArgs = paramsObj.arguments;
        if (rawArgs !== undefined && !isPlainObjectSafe(rawArgs)) {
          return fail(INVALID_PARAMS, "prompts/get params.arguments must be a plain object");
        }
        const promptDef = PROMPTS.find((p) => p.name === name);
        if (!promptDef) {
          return fail(INVALID_PARAMS, `Unknown prompt: ${redactMcpText(name)}`);
        }
        const promptArgs = (rawArgs as Record<string, unknown> | undefined) || {};
        for (const key of Object.getOwnPropertyNames(promptArgs)) {
          if (isForbiddenObjectKey(key)) {
            return fail(INVALID_PARAMS, `prompts/get arguments contains forbidden key: ${redactMcpText(key)}`);
          }
        }
        try {
          const rendered = buildPromptText(promptDef.name, promptArgs);
          if (!rendered.ok) {
            return fail(INVALID_PARAMS, redactMcpText(rendered.message));
          }
          return reply({
            description: promptDef.description,
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: rendered.text
                }
              }
            ]
          });
        } catch (err: unknown) {
          const diag = redactMcpDiagnostic(toDiagnostic(err));
          log(`prompt ${name} failed: ${diag.code} ${diag.message}`);
          return fail(INTERNAL_ERROR, diag.message, diag);
        }
      }
      default:
        return fail(METHOD_NOT_FOUND, `Method not found: ${rec.method}`);
    }
  }

  async function handleMessage(msg: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid Request: empty batch" } };
      }
      const out: JsonRpcResponse[] = [];
      for (const item of msg) {
        const res = await handleSingle(item);
        if (res) out.push(res);
      }
      return out.length ? out : null;
    }
    return handleSingle(msg);
  }

  async function onLine(line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch (err: unknown) {
      write({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: `Parse error: ${redactMcpText(errorMessage(err))}` } });
      return;
    }
    try {
      const response = await handleMessage(msg);
      if (response) write(response);
    } catch (err: unknown) {
      const id =
        isPlainObjectSafe(msg) &&
        (typeof (msg as Record<string, unknown>).id === "string" || typeof (msg as Record<string, unknown>).id === "number")
          ? (msg as Record<string, unknown>).id
          : null;
      write({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: `Internal error: ${redactMcpText(errorMessage(err))}` } });
    }
  }

  function start(): void {
    let buffer = "";
    let lineQueue = Promise.resolve();
    const enqueue = (line: string): void => {
      lineQueue = lineQueue.then(() => onLine(line)).catch((err: unknown) => log(`line error: ${errorMessage(err)}`));
    };
    if (typeof stdin.setEncoding === "function") stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string | Buffer) => {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        enqueue(line);
      }
    });
    stdin.on("end", () => {
      if (buffer.trim()) enqueue(buffer.replace(/\r$/, ""));
      buffer = "";
      if (stdin === process.stdin) {
        void lineQueue.finally(() => {
          // Pause/unref stdin so Node exits naturally (avoids Windows libuv UV_HANDLE_CLOSING aborts
          // when calling process.exit() immediately after execFileSync + fetch); keep a short unref'd
          // safety timer in case an external ref'd handle lingers.
          if (typeof stdin.pause === "function") stdin.pause();
          const unrefable = stdin as unknown as { unref?: () => void };
          if (typeof unrefable.unref === "function") unrefable.unref();
          const forceTimer = setTimeout(() => process.exit(process.exitCode || 0), 250);
          forceTimer.unref();
        });
      }
    });
    stdin.on("error", (err: Error) => log(`stdin error: ${err.message}`));
    if (typeof stdin.resume === "function") stdin.resume();
    log("started (newline-delimited JSON-RPC 2.0 over stdio)");
  }

  return { start, handleMessage, rootDir };
}
