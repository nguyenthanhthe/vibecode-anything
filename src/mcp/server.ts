import fs from "node:fs";
import path from "node:path";
import { readContract, readHoldouts, readRawContract, writeContract, writeLastReport, readLastReport, resolveWorkspace } from "../core/store.js";
import { writeSpecFile } from "../core/spec-writer.js";
import { writeHtmlReport } from "../core/html-report.js";
import { readRunHistory } from "../core/run.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { redactHeaders } from "../ingestors/trace.js";
import { verifyContract } from "../oracles/index.js";
import { probeAdapters } from "../core/adapters.js";
import { resolveSliceInvariants, summarizeSlices, updateSliceProgress } from "../core/slices.js";
import { runDoctor } from "../core/doctor.js";
import { toDiagnostic, VibecodeError, errorCode, errorMessage } from "../core/errors.js";
import { makeDefaultContract, VALID_DOMAINS } from "../core/schema.js";
import type {
  ApiEndpointOption,
  CliProbeSpec,
  ContractV02,
  Diagnostic,
  Domain,
  InvariantResult,
  McpServerInstance,
  McpServerOptions,
  McpToolResult,
  ParityReport,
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

const TOOLS = [
  {
    name: "vibecode_ingest",
    description:
      "Probe a reference and write a v0.2 .vibecode/contract.json. domain is auto-detected from source when omitted.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", enum: ["cli", "script", "web", "url", "api", "repo", "image", "video", "rea", "cli-anything"] },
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
        fromHar: { type: "string" }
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
        target: { type: "string", description: "Command or URL of the build under test." },
        strict: { type: "boolean", description: "Turn soft perceptual mismatches into hard failures." },
        invariantIds: { type: "array", items: { type: "string" } },
        sliceIds: { type: "array", items: { type: "string" }, description: "Incremental contract slice IDs to verify and update." },
        useCache: { type: "boolean", description: "Reuse cached passing non-holdout invariant results when local target inputs match." },
        noReport: { type: "boolean", description: "Skip generating .vibecode/report.html after verification." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        storageState: { type: "string" }
      },
      required: ["target"],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_status",
    description: "Contract metadata, hard/soft counts, optional adapter availability, slice summary, and the last parity summary.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "vibecode_diff",
    description: "Full metrics/failures for one invariant from the last report (keeps agent context lean).",
    inputSchema: {
      type: "object",
      properties: { invariantId: { type: "string" } },
      required: ["invariantId"],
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
  }
];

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

function sanitizeContractResource(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.invariants)) return raw;
  return {
    ...rec,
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

  async function statusPayload() {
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
    return {
      ok: true,
      command: "status",
      contract: contract
        ? {
            exists: true,
            schemaVersion: contract.schemaVersion,
            name: contract.target.name,
            domains: contract.target.domains,
            sources: contract.target.sources,
            invariants: allInvs.length,
            holdouts: holdouts.length,
            hard,
            soft,
            thresholds: contract.thresholds,
            slices: summarizeSlices(contract)
          }
        : { exists: false, ...(contractError ? { error: contractError } : {}) },
      adapters,
      lastReport: last
        ? {
            timestamp: last.timestamp,
            gate: last.gate,
            hard: last.hard,
            soft: last.soft,
            compositeScore: last.compositeScore,
            parity: last.parity,
            nextAction: last.nextAction
          }
        : null
    };
  }

  async function toolIngest(args: Record<string, unknown> = {}) {
    if (args.source !== undefined && typeof args.source !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "vibecode_ingest source must be a string.");
    }
    const rawSource = typeof args.source === "string" ? args.source.trim() : "";
    const fromCommands = parseMcpFilePath(rootDir, args.fromCommands, "fromCommands");
    const fromHar = parseMcpFilePath(rootDir, args.fromHar, "fromHar");
    if (fromCommands && fromHar) {
      throw new VibecodeError("CONTRACT_INVALID", "Cannot combine fromCommands and fromHar in a single vibecode_ingest call.");
    }
    if (!rawSource && !fromCommands && !fromHar) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_ingest requires source, fromCommands, or fromHar");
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
    const noSpec = parseMcpBoolean(args.noSpec, "noSpec") === true;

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
    const target = args.target;
    if (typeof target !== "string" || !target.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL");
    }
    const headers = parseMcpStringRecord(args.headers, "headers");
    const storageState = parseMcpFilePath(rootDir, args.storageState, "storageState");
    const strict = Boolean(args.strict);
    const useCache = parseMcpBoolean(args.useCache, "useCache") === true;
    const noReport = parseMcpBoolean(args.noReport, "noReport") === true;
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

    const report = await verifyContract(
      contract,
      {
        target,
        cwd: rootDir,
        contract,
        artifactsDir,
        cacheDir,
        strict,
        revealHoldouts: false,
        ...(useCache ? { useCache: true } : {}),
        invariantIds,
        ...(headers !== undefined ? { headers } : {}),
        ...(storageState !== undefined ? { storageState } : {}),
        runtimeCache: {}
      },
      deps.verifyDeps || {}
    );
    const holdoutIds = new Set(
      [...readHoldouts(rootDir), ...contract.invariants.filter((i) => i.holdout === true)].map((i) => i.id)
    );
    const escapedTarget = target.replace(/"/g, '\\"');
    const strictSuffix = strict ? " --strict" : "";
    for (const r of report.results || []) {
      if ((r.status === "fail" || r.status === "error") && !holdoutIds.has(r.id) && r.metrics?.redacted !== true) {
        r.repro = `vibecode-anything verify --target "${escapedTarget}" --invariant ${r.id}${strictSuffix}`;
      }
    }
    writeLastReport(report, rootDir);
    let contractForReport = contract;
    let sliceSummary: ReturnType<typeof summarizeSlices> | undefined;
    if (resolvedSliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0)) {
      const updated = updateSliceProgress(
        contract,
        report,
        resolvedSliceIds.length > 0 ? { sliceIds: resolvedSliceIds } : {}
      );
      writeContract(updated, rootDir, { force: true, preserveHoldouts: true });
      contractForReport = updated;
      sliceSummary = summarizeSlices(updated);
    }
    const holdouts = readHoldouts(rootDir);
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
          report,
          history: readRunHistory(rootDir),
          workspaceDir: rootDir
        });
    return {
      ...compactReport(report),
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

  function toolDiff(args: Record<string, unknown> = {}) {
    const id = args.invariantId;
    if (typeof id !== "string" || !id) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_diff requires invariantId");
    }
    const last = readLastReport(rootDir);
    if (!last) {
      throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
    }
    const result = (last.results || []).find((r) => r.id === id);
    if (!result) throw new VibecodeError("NOT_FOUND", `No result for invariant ${id} in the last report.`);
    return sanitizeResult(result);
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case "vibecode_ingest":
        return toolIngest(args);
      case "vibecode_verify":
        return toolVerify(args);
      case "vibecode_status":
        return statusPayload();
      case "vibecode_diff":
        return toolDiff(args);
      case "vibecode_doctor":
        return toolDoctor(args);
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
            resources: { subscribe: false, listChanged: false }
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
          const diag = toDiagnostic(err);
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
        void lineQueue.finally(() => process.exit(process.exitCode || 0));
      }
    });
    stdin.on("error", (err: Error) => log(`stdin error: ${err.message}`));
    if (typeof stdin.resume === "function") stdin.resume();
    log("started (newline-delimited JSON-RPC 2.0 over stdio)");
  }

  return { start, handleMessage, rootDir };
}
