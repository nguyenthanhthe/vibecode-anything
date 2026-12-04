import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readContract, readHoldouts, readRawContract, writeContract, writeLastReport, readLastReport, resolveWorkspace } from "../core/store.js";
import { writeSpecFile } from "../core/spec-writer.js";
import { writeHtmlReport } from "../core/html-report.js";
import { renderPrCommentMarkdown, writeParityBadgeSvg, writePrCommentMarkdown } from "../core/badge.js";
import { writeJunitXml, writeSarifReport } from "../core/ci-formats.js";
import { compareReports, renderRegressionMarkdown } from "../core/regression.js";
import { redactHoldoutResult } from "../core/parity.js";
import { readRunHistory } from "../core/run.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { redactHeaders } from "../ingestors/trace.js";
import { redactRuntimeVarsDeep, verifyContract } from "../oracles/index.js";
import { redactRuntimeVars, validateRuntimeVarsObject, validateTargetMapObject, type TargetMap } from "../core/target-map.js";
import { probeAdapters } from "../core/adapters.js";
import { getContractSlices, resolveSliceInvariants, summarizeSlices, updateSliceProgress } from "../core/slices.js";
import { runDoctor } from "../core/doctor.js";
import { discoverProject } from "../discovery/discover.js";
import type { ProjectDiscoveryReport } from "../discovery/discover.js";
import { checkLockStatus, lockProject } from "../discovery/lock.js";
import type { LockDiscoverHint, LockProjectOptions } from "../discovery/lock.js";
import { ingestFromTests } from "../discovery/test-importer.js";
import { diagnoseReport } from "../diagnostics/diagnose.js";
import { analyzeFlakes } from "../diagnostics/flake.js";
import { auditContractStrength, type MutationAuditReport } from "../diagnostics/mutation-audit.js";
import { analyzeTrends, appendTrendEntry, MAX_TREND_ENTRIES, readTrendEntries, type TrendReport } from "../diagnostics/trends.js";
import { analyzeImpact, getGitChangedFiles, type ImpactAnalysisReport } from "../core/impact.js";
import { toDiagnostic, VibecodeError, errorCode, errorMessage } from "../core/errors.js";
import { isForbiddenObjectKey, isSecretRelativePath, redactSensitiveText as redactCoreSensitiveText } from "../core/security.js";
import { normalizeConcurrency } from "../core/scheduler.js";
import { VALID_VERIFY_MODES } from "../core/visual-semantic.js";
import { makeDefaultContract, SCHEMA_VERSION, VALID_DOMAINS } from "../core/schema.js";
import type {
  ApiEndpointOption,
  CliProbeSpec,
  ContractV02,
  Diagnostic,
  Domain,
  FixtureRunSummary,
  Invariant,
  InvariantResult,
  McpServerInstance,
  McpServerOptions,
  McpToolResult,
  ParityReport,
  VerifyMode,
  WebFlowOption,
  WebRouteOption
} from "../core/types.js";

const SERVER_NAME = "vibecode-anything";
const SERVER_VERSION = "0.4.0";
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
  description: "Extra CLI probes: a command string, or {name?, args, stdin?, env?}.",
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
      }
    ]
  }
};

const DOMAIN_ENUM = [
  "cli",
  "script",
  "web",
  "url",
  "api",
  "repo",
  "image",
  "video",
  "rea",
  "cli-anything",
  "postman",
  "curl",
  "graphql",
  "http-file",
  "insomnia",
  "bruno"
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
        force: { type: "boolean", description: "Overwrite an existing contract (default false)." },
        probes: PROBES_SCHEMA,
        routes: { type: "array", items: { type: "string" } },
        flow: { type: "object", description: "Interactive web_flow definition ({ id?, description?, startPath?, viewport?, steps, expected })." },
        endpoints: { type: "array" },
        baseUrl: { type: "string" },
        sceneThreshold: { type: "number" },
        maxFrames: { type: "integer" },
        noSpec: { type: "boolean", description: "Skip generating .vibecode/SPEC.md on ingest (default false)." },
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
        storageState: { type: "string" }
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
        target: { type: "string", description: "Command or URL of the build under test." },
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
      required: ["target"],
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
  }
];

const ALLOWED_VERIFY_KEYS: ReadonlySet<string> = new Set([
  "target",
  "targets",
  "vars",
  "mode",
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
  "revealHoldouts"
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
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be an object mapping strings to strings.`);
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!key || typeof rawVal !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} entries must have non-empty string keys and string values.`);
    }
    out[key] = rawVal;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseMcpFilePath(rootDir: string, raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty file path string.`);
  }
  const resolved = path.resolve(rootDir, raw.trim());
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} file does not exist: ${raw.trim()}`);
  }
  if (st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a file, not a directory: ${raw.trim()}`);
  }
  return resolved;
}

function parseMcpBoolean(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a boolean.`);
  }
  return raw;
}

function isWithinOrEqualDir(targetPath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function hasVaultSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .some((seg) => seg.toLowerCase() === ".vibecode-vault");
}

function hasHoldoutSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .some((seg) => /^holdouts?$/i.test(seg) || /^holdouts?(?:-[a-f0-9]+)?\.json$/i.test(seg));
}

function isInsideVaultDir(targetPath: string): boolean {
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (!envVault) return false;
  const resolvedVault = path.resolve(envVault);
  if (isWithinOrEqualDir(targetPath, resolvedVault)) return true;
  if (fs.existsSync(resolvedVault) && fs.existsSync(targetPath)) {
    try {
      const realVault = fs.realpathSync(resolvedVault);
      const realTarget = fs.realpathSync(targetPath);
      if (isWithinOrEqualDir(realTarget, realVault)) return true;
    } catch {
      // ignore realpath failures
    }
  }
  return false;
}

function hasCrossPlatformTraversalOrDriveEscape(rawPath: string): boolean {
  if (rawPath.startsWith("\\")) return true;
  if (process.platform !== "win32" && /^[A-Za-z]:/.test(rawPath)) return true;
  if (rawPath.includes("\\")) {
    const posixNorm = path.posix.normalize(rawPath.replace(/\\/g, "/"));
    if (posixNorm === ".." || posixNorm.startsWith("../")) return true;
  }
  return false;
}

function resolveMcpOutputPath(rootDir: string, raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty file path string.`);
  }
  if (raw.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (hasCrossPlatformTraversalOrDriveEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const baseRoot = path.resolve(rootDir);
  const resolved = path.resolve(baseRoot, trimmed);
  const rel = path.relative(baseRoot, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  if (hasVaultSegment(rel) || hasHoldoutSegment(rel) || isInsideVaultDir(resolved)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
  }
  if (fs.existsSync(baseRoot)) {
    let realBase: string;
    try {
      realBase = fs.realpathSync(baseRoot);
    } catch {
      realBase = baseRoot;
    }
    let existing = resolved;
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    if (fs.existsSync(existing)) {
      let realExisting: string;
      try {
        realExisting = fs.realpathSync(existing);
      } catch {
        realExisting = existing;
      }
      const realRel = path.relative(realBase, realExisting);
      if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
      }
      if (hasVaultSegment(realRel) || hasHoldoutSegment(realRel) || isInsideVaultDir(realExisting)) {
        throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
      }
    }
  }
  if (fs.existsSync(resolved)) {
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a file, not a directory: ${redactMcpText(trimmed)}`);
    }
  }
  return resolved;
}

function resolveMcpContainedInputFile(rootDir: string, raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty file path string.`);
  }
  if (raw.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (hasCrossPlatformTraversalOrDriveEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const baseRoot = path.resolve(rootDir);
  const resolved = path.resolve(baseRoot, trimmed);
  const rel = path.relative(baseRoot, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  if (hasVaultSegment(rel) || hasHoldoutSegment(rel) || isInsideVaultDir(resolved)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} file does not exist: ${redactMcpText(trimmed)}`);
  }
  if (st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a file, not a directory: ${redactMcpText(trimmed)}`);
  }
  if (fs.existsSync(baseRoot)) {
    let realBase: string;
    try {
      realBase = fs.realpathSync(baseRoot);
    } catch {
      realBase = baseRoot;
    }
    let realResolved: string;
    try {
      realResolved = fs.realpathSync(resolved);
    } catch {
      realResolved = resolved;
    }
    const realRel = path.relative(realBase, realResolved);
    if (!realRel || realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    if (hasVaultSegment(realRel) || hasHoldoutSegment(realRel) || isInsideVaultDir(realResolved)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
    }
  }
  return resolved;
}

function resolveMcpContainedDir(rootDir: string, raw: unknown, fieldName: string): string {
  const baseRoot = path.resolve(rootDir);
  if (raw === undefined) return baseRoot;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty directory path string.`);
  }
  if (raw.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (hasCrossPlatformTraversalOrDriveEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const resolved = path.resolve(baseRoot, trimmed);
  if (isInsideVaultDir(resolved)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths.`);
  }
  if (!isWithinOrEqualDir(resolved, baseRoot)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const rel = path.relative(baseRoot, resolved);
  if (rel && (hasVaultSegment(rel) || hasHoldoutSegment(rel))) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new VibecodeError("NOT_FOUND", `${fieldName} directory does not exist: ${redactMcpText(trimmed)}`);
  }
  if (!st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a directory: ${redactMcpText(trimmed)}`);
  }
  if (fs.existsSync(baseRoot)) {
    let realBase: string;
    try {
      realBase = fs.realpathSync(baseRoot);
    } catch {
      realBase = baseRoot;
    }
    let realResolved: string;
    try {
      realResolved = fs.realpathSync(resolved);
    } catch {
      realResolved = resolved;
    }
    if (!isWithinOrEqualDir(realResolved, realBase)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    const realRel = path.relative(realBase, realResolved);
    if ((realRel && (hasVaultSegment(realRel) || hasHoldoutSegment(realRel))) || isInsideVaultDir(realResolved)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
    }
  }
  return resolved;
}

function resolveMcpContainedInputPath(rootDir: string, raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must be a non-empty file or directory path string.`);
  }
  if (raw.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (hasCrossPlatformTraversalOrDriveEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const baseRoot = path.resolve(rootDir);
  const resolved = path.resolve(baseRoot, trimmed);
  if (isInsideVaultDir(resolved)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
  }
  if (!isWithinOrEqualDir(resolved, baseRoot)) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
  }
  const rel = path.relative(baseRoot, resolved);
  if (rel) {
    if (hasVaultSegment(rel) || hasHoldoutSegment(rel)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
    }
    if (isSecretRelativePath(rel)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access secret or credential files: ${redactMcpText(trimmed)}`);
    }
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} path does not exist: ${redactMcpText(trimmed)}`);
  }
  if (!st.isFile() && !st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must point to a regular file or directory: ${redactMcpText(trimmed)}`);
  }
  if (fs.existsSync(baseRoot)) {
    let realBase: string;
    try {
      realBase = fs.realpathSync(baseRoot);
    } catch {
      realBase = baseRoot;
    }
    let realResolved: string;
    try {
      realResolved = fs.realpathSync(resolved);
    } catch {
      realResolved = resolved;
    }
    if (!isWithinOrEqualDir(realResolved, realBase)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} must stay within the workspace directory: ${redactMcpText(trimmed)}`);
    }
    const realRel = path.relative(realBase, realResolved);
    if ((realRel && (hasVaultSegment(realRel) || hasHoldoutSegment(realRel))) || isInsideVaultDir(realResolved)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access vault or holdout paths: ${redactMcpText(trimmed)}`);
    }
    if (realRel && isSecretRelativePath(realRel)) {
      throw new VibecodeError("CONTRACT_INVALID", `${fieldName} cannot access secret or credential files: ${redactMcpText(trimmed)}`);
    }
  }
  return resolved;
}

const MCP_EXAMPLE_SPEC_PATH_RE = /^(?:examples?|samples?|demos?|docs|tests?|__tests__|fixtures?|benchmarks?)\//i;
const MCP_LOCK_SPEC_PRIORITY: Readonly<Record<string, number>> = {
  openapi: 0,
  graphql: 1,
  postman: 2,
  "http-file": 3
};

function isExistingMcpWorkspaceFile(rootDir: string, relPath: string): boolean {
  try {
    return fs.statSync(path.resolve(rootDir, relPath)).isFile();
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
    .filter((s) => s.kind !== "har" && isExistingMcpWorkspaceFile(rootDir, s.path))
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
  const isHttpTarget = typeof explicitTarget === "string" && /^https?:\/\//i.test(explicitTarget.trim());

  if (explicitDomain) {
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
      explicitDomain === "http-file"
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
  return redactCoreSensitiveText(input).replace(/\[REDACTED_VAULT\]/g, "[REDACTED_VAULT_PATH]");
}

function redactMcpValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactMcpText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 12) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactMcpValue(item, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenObjectKey(k)) continue;
      const safeKey = redactMcpText(k);
      if (isForbiddenObjectKey(safeKey)) continue;
      Object.defineProperty(out, safeKey, {
        value: redactMcpValue(v, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactMcpDiagnostic(diag: Diagnostic): Diagnostic {
  return {
    code: redactMcpText(diag.code),
    message: redactMcpText(diag.message),
    ...(diag.adapter !== undefined ? { adapter: redactMcpText(diag.adapter) } : {}),
    ...(diag.installHint !== undefined ? { installHint: redactMcpText(diag.installHint) } : {}),
    ...(diag.fallbackHint !== undefined ? { fallbackHint: redactMcpText(diag.fallbackHint) } : {})
  };
}

function sanitizeHoldoutResultForMcp(result: InvariantResult, holdoutInv?: Invariant): InvariantResult {
  const isHoldout =
    Boolean(holdoutInv) ||
    result.metrics?.redacted === true ||
    result.metrics?.holdout === true ||
    (result as unknown as Record<string, unknown>).holdout === true;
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
  if (result.diagnostic && typeof result.diagnostic.message === "string") {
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
      const isHoldout =
        Boolean(holdoutInv) ||
        r.metrics?.redacted === true ||
        r.metrics?.holdout === true ||
        (r as unknown as Record<string, unknown>).holdout === true;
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

function sanitizeFixturesResource(rawFixtures: unknown): unknown {
  if (!rawFixtures || typeof rawFixtures !== "object" || Array.isArray(rawFixtures)) return rawFixtures;
  const copy: Record<string, unknown> = { ...(rawFixtures as Record<string, unknown>) };
  for (const key of ["httpSetup", "httpTeardown"] as const) {
    if (Array.isArray(copy[key])) {
      copy[key] = (copy[key] as unknown[]).map((hook) => {
        if (!hook || typeof hook !== "object" || Array.isArray(hook)) return hook;
        const h = { ...(hook as Record<string, unknown>) };
        if (h.headers) h.headers = sanitizeHeadersRecord(h.headers);
        return h;
      });
    }
  }
  return copy;
}

function sanitizeContractResource(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.invariants)) return raw;
  return {
    ...rec,
    ...(rec.fixtures !== undefined ? { fixtures: sanitizeFixturesResource(rec.fixtures) } : {}),
    invariants: rec.invariants
      .filter((inv) => !(inv && typeof inv === "object" && !Array.isArray(inv) && (inv as Record<string, unknown>).holdout === true))
      .map((inv) => {
        if (!inv || typeof inv !== "object" || Array.isArray(inv)) return inv;
        const item = { ...(inv as Record<string, unknown>) };
        if (item.input && typeof item.input === "object" && !Array.isArray(item.input)) {
          const inp = item.input as Record<string, unknown>;
          if (inp.headers) item.input = { ...inp, headers: sanitizeHeadersRecord(inp.headers) };
        }
        if (item.expected && typeof item.expected === "object" && !Array.isArray(item.expected)) {
          const exp = item.expected as Record<string, unknown>;
          if (exp.headers) item.expected = { ...exp, headers: sanitizeHeadersRecord(exp.headers) };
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
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_status arguments must be an object.");
    }
    const allowedKeys = new Set(["includeTrends", "trendWindow"]);
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!allowedKeys.has(key)) {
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
      if (errorCode(err) !== "CONTRACT_NOT_FOUND") contractError = toDiagnostic(err);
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
    if (args.source !== undefined && typeof args.source !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest source must be a string.");
    }
    const rawSource = typeof args.source === "string" ? args.source.trim() : "";
    const fromCommands = parseMcpFilePath(rootDir, args.fromCommands, "fromCommands");
    const fromHar = parseMcpFilePath(rootDir, args.fromHar, "fromHar");
    const fromTests = args.fromTests !== undefined
      ? resolveMcpContainedInputPath(rootDir, args.fromTests, "fromTests")
      : undefined;
    const multiImportCount = [fromCommands, fromHar, fromTests].filter(Boolean).length;
    if (multiImportCount > 1) {
      throw new VibecodeError("CONTRACT_INVALID", "Cannot combine fromCommands, fromHar, and fromTests in a single vibecode_ingest call.");
    }
    if (!rawSource && !fromCommands && !fromHar && !fromTests) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_ingest requires source, fromCommands, fromHar, or fromTests");
    }

    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;
    const force = parseMcpBoolean(args.force, "force") === true;

    if (fromTests) {
      const imported = await ingestFromTests(fromTests, {
        cwd: rootDir,
        ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
        ...(typeof args.baseUrl === "string" && args.baseUrl.trim() ? { baseUrl: args.baseUrl.trim() } : {}),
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
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff");
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState = parseMcpFilePath(rootDir, args.storageState, "storageState");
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
    const holdoutRoutes = Array.isArray(args.holdoutRoutes)
      ? args.holdoutRoutes.filter((r): r is string => typeof r === "string")
      : [];

    const explicitDomain = typeof args.domain === "string" && args.domain.trim() ? args.domain.trim() : undefined;
    const effectiveSource = rawSource || fromCommands || fromHar || "";
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : path.basename(rootDir);
    const result = await ingest(
      {
        ...(explicitDomain ? { domain: explicitDomain } : (!fromCommands && !fromHar ? { domain: detectDomain(rawSource) } : {})),
        ...(rawSource ? { source: rawSource } : {}),
        name,
        probes: Array.isArray(args.probes) ? (args.probes as Array<string | CliProbeSpec>) : [],
        routes: Array.isArray(args.routes) ? (args.routes as Array<string | WebRouteOption>) : [],
        flow: args.flow !== null && typeof args.flow === "object" && !Array.isArray(args.flow) ? (args.flow as WebFlowOption) : undefined,
        endpoints: Array.isArray(args.endpoints) && args.endpoints.length ? (args.endpoints as Array<string | ApiEndpointOption>) : null,
        baseUrl: typeof args.baseUrl === "string" ? args.baseUrl : undefined,
        sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
        maxFrames: typeof args.maxFrames === "number" ? args.maxFrames : undefined,
        noSpec,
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
      contractPath,
      ...(specPath ? { specPath } : {}),
      invariants: result.invariants.length,
      holdouts: holdoutCount,
      warnings: result.warnings
    };
  }

  async function toolVerify(args: Record<string, unknown> = {}) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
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
      if (!ALLOWED_VERIFY_KEYS.has(key)) {
        throw new VibecodeError("CONFIG_INVALID", `Unexpected vibecode_verify argument: ${redactMcpText(key)}`);
      }
    }
    const rawTargets = args.targets !== undefined ? validateTargetMapObject(args.targets) : undefined;
    const targets = rawTargets && Object.keys(rawTargets).length > 0 ? rawTargets : undefined;
    const rawVars = args.vars !== undefined ? validateRuntimeVarsObject(args.vars) : undefined;
    const vars = rawVars && Object.keys(rawVars).length > 0 ? rawVars : undefined;
    if (!vars) return toolVerifyWithRuntime(args, targets);
    try {
      return redactRuntimeVarsDeep(await toolVerifyWithRuntime(args, targets, vars), vars);
    } catch (err: unknown) {
      throw new VibecodeError(errorCode(err) ?? "INTERNAL_ERROR", redactRuntimeVars(errorMessage(err), vars));
    }
  }

  async function toolVerifyWithRuntime(args: Record<string, unknown>, targets?: TargetMap, vars?: Record<string, string>) {
    const rawTarget = args.target;
    if (rawTarget !== undefined && typeof rawTarget !== "string") {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL");
    }
    const target = typeof rawTarget === "string" && rawTarget.trim() ? rawTarget : "";
    if (!target && !targets) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL (or a targets domain map)");
    }
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState = parseMcpFilePath(rootDir, args.storageState, "storageState");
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
    let concurrency: number | undefined;
    if (args.concurrency !== undefined) {
      if (args.concurrency === null) {
        throw new VibecodeError("CONFIG_INVALID", "Invalid verify concurrency null: expected an integer between 1 and 8.");
      }
      concurrency = normalizeConcurrency(args.concurrency);
    }
    const strict = Boolean(args.strict);
    const affected = parseMcpBoolean(args.affected, "affected") === true;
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
        ...(concurrency !== undefined ? { concurrency } : {}),
        revealHoldouts: false,
        ...(useCache ? { useCache: true } : {}),
        invariantIds: effectiveInvariantIds,
        ...(headers !== undefined ? { headers } : {}),
        ...(storageState !== undefined ? { storageState } : {}),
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
    for (const r of report.results || []) {
      if ((r.status === "fail" || r.status === "error") && !holdoutIds.has(r.id) && r.metrics?.redacted !== true) {
        const repro = `${reproPrefix} --invariant ${r.id}${strictSuffix}${modeSuffix}`;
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
      ...(reportHtmlPath ? { reportHtmlPath } : {})
    };
  }

  async function toolDoctor(args: Record<string, unknown> = {}) {
    return runDoctor({
      cwd: rootDir,
      scope: typeof args.scope === "string" ? args.scope : "project",
      ...(typeof args.antigravityDir === "string" ? { antigravityDir: args.antigravityDir } : {}),
      strict: Boolean(args.strict)
    });
  }

  function toolDiscover(args: Record<string, unknown> = {}) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_discover arguments must be an object.");
    }
    const allowedKeys = new Set(["dir", "maxDepth", "maxFiles"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_discover argument: ${key}`);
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
    if (!args || typeof args !== "object" || Array.isArray(args)) {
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
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_lock argument: ${key}`);
      }
    }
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
    const force = parseMcpBoolean(args.force, "force") === true;
    const strict = parseMcpBoolean(args.strict, "strict") === true;
    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;
    const noVerify = parseMcpBoolean(args.noVerify, "noVerify") === true;
    const fsDiff = parseMcpBoolean(args.fsDiff, "fsDiff") === true;
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState = parseMcpFilePath(rootDir, args.storageState, "storageState");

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
    if (args.endpoints !== undefined && !Array.isArray(args.endpoints)) {
      throw new VibecodeError("CONTRACT_INVALID", "endpoints must be an array.");
    }
    if (args.holdoutRoutes !== undefined && !Array.isArray(args.holdoutRoutes)) {
      throw new VibecodeError("CONTRACT_INVALID", "holdoutRoutes must be an array of strings.");
    }

    const holdoutRoutes = Array.isArray(args.holdoutRoutes)
      ? args.holdoutRoutes.filter((r): r is string => typeof r === "string")
      : [];

    let discoverHint: LockDiscoverHint | undefined;
    if (!source) {
      const discovered = discoverProject(rootDir);
      discoverHint = buildMcpLockDiscoverHint(rootDir, discovered, domain, target);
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
      ...(Array.isArray(args.probes) ? { probes: args.probes as Array<string | CliProbeSpec> } : {}),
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
      manifest: result.manifest,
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
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_diff arguments must be an object.");
    }
    const allowedKeys = new Set(["invariantId", "baselinePath", "strict"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_diff argument: ${key}`);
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
        !parsedBaseline ||
        typeof parsedBaseline !== "object" ||
        Array.isArray(parsedBaseline) ||
        (!Array.isArray((parsedBaseline as { results?: unknown }).results) &&
          !(
            (parsedBaseline as { gate?: unknown }).gate &&
            typeof (parsedBaseline as { gate?: unknown }).gate === "object" &&
            !Array.isArray((parsedBaseline as { gate?: unknown }).gate)
          ))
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
      const safeBaseline = sanitizeReportForMcp(parsedBaseline as ParityReport, holdoutById);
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
    if (!result) throw new VibecodeError("NOT_FOUND", `No result for invariant ${id} in the last report.`);
    return sanitizeResult(result);
  }

  function toolReport(args: Record<string, unknown> = {}) {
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
      ...(writtenReportPath ? { reportHtmlPath: writtenReportPath } : {}),
      ...(writtenBadgePath ? { badgePath: writtenBadgePath } : {}),
      ...(writtenMarkdownPath ? { markdownPath: writtenMarkdownPath } : {}),
      ...(writtenSarifPath ? { sarifPath: writtenSarifPath } : {}),
      ...(writtenJunitPath ? { junitPath: writtenJunitPath } : {}),
      markdownSummary
    };
  }

  async function toolDiagnose(args: Record<string, unknown> = {}) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_diagnose arguments must be an object.");
    }
    const allowedKeys = new Set(["includeVisualHeatmap", "maxBriefChars", "briefOnly", "includeStrength"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_diagnose argument: ${key}`);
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
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_flake arguments must be an object.");
    }
    const allowedKeys = new Set(["target", "runs", "invariantIds", "sliceIds", "strict", "headers", "storageState"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        throw new VibecodeError("CONTRACT_INVALID", `Unexpected vibecode_flake argument: ${key}`);
      }
    }

    const target = args.target;
    if (typeof target !== "string" || !target.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_flake requires a target command or URL.");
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

    const report = await analyzeFlakes(
      contract,
      {
        ...(runs !== undefined ? { runs } : {}),
        cwd: rootDir,
        target: target.trim(),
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
    const parseOptString = (key: string): { ok: true; value?: string } | { ok: false; message: string } => {
      const val = args[key];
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
          message: `Unknown sliceId "${requestedSliceId}". Valid slice IDs: ${validIds.length > 0 ? validIds.join(", ") : "(none)"}`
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
      default:
        throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${name}`);
    }
  }

  function readResource(uri: string) {
    if (uri === "vibecode://contract") {
      const raw = readRawContract(rootDir);
      const safe = sanitizeContractResource(raw);
      return { uri, mimeType: "application/json", text: JSON.stringify(safe, null, 2) };
    }
    if (uri === "vibecode://spec") {
      const { specPath } = resolveWorkspace(rootDir);
      if (!fs.existsSync(specPath)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/SPEC.md yet. Run vibecode_ingest first.");
      }
      return { uri, mimeType: "text/markdown", text: fs.readFileSync(specPath, "utf8") };
    }
    if (uri === "vibecode://last-report") {
      const report = readLastReport(rootDir);
      if (!report) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
      }
      const safeReport: ParityReport = {
        ...report,
        results: (report.results || []).map(sanitizeResult)
      };
      return { uri, mimeType: "application/json", text: JSON.stringify(safeReport, null, 2) };
    }
    if (uri === "vibecode://report") {
      const { reportHtmlPath } = resolveWorkspace(rootDir);
      const htmlTarget = reportHtmlPath || path.join(rootDir, ".vibecode", "report.html");
      if (!fs.existsSync(htmlTarget)) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/report.html yet. Run vibecode_verify first.");
      }
      return { uri, mimeType: "text/html", text: fs.readFileSync(htmlTarget, "utf8") };
    }
    throw new VibecodeError("NOT_FOUND", `Unknown resource: ${uri}`);
  }

  async function handleSingle(msg: unknown): Promise<JsonRpcResponse | null> {
    const isObject = msg !== null && typeof msg === "object" && !Array.isArray(msg);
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
    if (rec.jsonrpc !== undefined && rec.jsonrpc !== "2.0") {
      return invalidRequest('Invalid Request: jsonrpc must be "2.0"');
    }

    switch (rec.method) {
      case "initialize": {
        const params = rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)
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
        if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
          return fail(INVALID_PARAMS, "tools/call params must be an object");
        }
        const paramsObj = (params as Record<string, unknown> | undefined) || {};
        const name = paramsObj.name;
        if (typeof name !== "string" || !name) return fail(INVALID_PARAMS, "tools/call requires params.name");
        const rawArgs = paramsObj.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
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
        const uri = params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>).uri
          : undefined;
        if (typeof uri !== "string" || !uri) return fail(INVALID_PARAMS, "resources/read requires params.uri");
        try {
          return reply({ contents: [readResource(uri)] });
        } catch (err: unknown) {
          const diag = toDiagnostic(err);
          return fail(RESOURCE_UNAVAILABLE, diag.message, diag);
        }
      }
      case "prompts/list":
        return reply({ prompts: PROMPTS });
      case "prompts/get": {
        const params = rec.params;
        if (params === null || typeof params !== "object" || Array.isArray(params)) {
          return fail(INVALID_PARAMS, "prompts/get params must be an object");
        }
        const paramsObj = params as Record<string, unknown>;
        const name = paramsObj.name;
        if (typeof name !== "string" || !name) {
          return fail(INVALID_PARAMS, "prompts/get requires params.name");
        }
        const rawArgs = paramsObj.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
          return fail(INVALID_PARAMS, "prompts/get params.arguments must be a plain object");
        }
        const promptDef = PROMPTS.find((p) => p.name === name);
        if (!promptDef) {
          return fail(INVALID_PARAMS, `Unknown prompt: ${name}`);
        }
        const promptArgs = (rawArgs as Record<string, unknown> | undefined) || {};
        try {
          const rendered = buildPromptText(promptDef.name, promptArgs);
          if (!rendered.ok) {
            return fail(INVALID_PARAMS, rendered.message);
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
          const diag = toDiagnostic(err);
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
      write({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: `Parse error: ${errorMessage(err)}` } });
      return;
    }
    try {
      const response = await handleMessage(msg);
      if (response) write(response);
    } catch (err: unknown) {
      const id =
        msg && typeof msg === "object" && !Array.isArray(msg) &&
        (typeof (msg as Record<string, unknown>).id === "string" || typeof (msg as Record<string, unknown>).id === "number")
          ? (msg as Record<string, unknown>).id
          : null;
      write({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: `Internal error: ${errorMessage(err)}` } });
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
