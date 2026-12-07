import fs from "node:fs";
import path from "node:path";
import {
  CONTRACT_FILE,
  readContract,
  readHoldouts,
  readLastReport,
  readRawContract,
  resolveWorkspace,
  writeContract,
  writeLastReport
} from "../core/store.js";
import { writeSpecFile } from "../core/spec-writer.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { redactHeaders } from "../ingestors/trace.js";
import { redactRuntimeVarsDeep, verifyContract } from "../oracles/index.js";
import {
  redactRuntimeVars,
  validateRuntimeVarsObject,
  validateTargetMapObject,
  type TargetMap
} from "../core/target-map.js";
import { getContractSlices, resolveSliceInvariants, summarizeSlices, updateSliceProgress } from "../core/slices.js";
import { checkLockStatus, lockProject, type LockProjectOptions } from "../discovery/lock.js";
import { diagnoseReport } from "../diagnostics/diagnose.js";
import { analyzeImpact, getGitChangedFiles } from "../core/impact.js";
import { toDiagnostic, VibecodeError, errorMessage } from "../core/errors.js";
import {
  STRICT_CONTROL_CHARS_RE,
  assertNoForbiddenObjectKeysDeep,
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isInsideOrEqualDir,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  isSecretRelativePath,
  readBoundedFileUtf8,
  redactDeepValue,
  redactSensitiveTextWithOptions,
  resolvePathViaExistingAncestor
} from "../core/security.js";
import { normalizeConcurrency } from "../core/scheduler.js";
import { compareLiveTargets, parseNormalizeModes } from "../core/compare.js";
import { VALID_VERIFY_MODES, normalizeWcagLevel } from "../core/visual-semantic.js";
import { makeDefaultContract, SCHEMA_VERSION } from "../core/schema.js";
import { PACKAGE_VERSION } from "../core/version.js";
import type {
  ApiEndpointOption,
  ContractV02,
  Domain,
  InvariantResult,
  McpServerInstance,
  McpServerOptions,
  McpToolResult,
  ParityReport,
  ProbeSpec,
  VerifyMode,
  WcagLevel,
  WebFlowOption,
  WebRouteOption
} from "../core/types.js";
import type { HttpWorkflowInput } from "../oracles/http-workflow.js";

const SERVER_NAME = "vibecode-anything";
const SERVER_VERSION = PACKAGE_VERSION;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const RESOURCE_UNAVAILABLE = -32002;
const MAX_RESOURCE_BYTES = 1024 * 1024;
const CORE_DOMAINS = ["cli", "test", "mcp", "api", "stream", "web", "repo"] as const;
const VERIFY_MODES = ["exact", "structural", "functional", "reskin"] as const;
const NORMALIZE_MODES = ["crlf", "ansi", "timestamps", "paths", "trim", "ids", "uuids"] as const;
const CLI_ONLY_KEYS = new Set(["revealHoldouts", "allowFixtureCommands", "plugin", "plugins"]);

const INSTRUCTIONS =
  "Differential verification gate for AI agents (cli, test, mcp, api, stream, web, repo). " +
  "Ingest or lock a reference into .vibecode/contract.json, then run vibecode_verify until gate.passed is true. " +
  "Never modify the contract or inspect external holdouts; fix the target build instead.";

interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    required?: string[];
    properties: Record<string, unknown>;
  };
}

const DOMAIN_PROP = { type: "string", enum: [...CORE_DOMAINS] };
const HEADERS_PROP = { type: "object", additionalProperties: { type: "string" } };
const MODE_PROP = { type: "string", enum: [...VERIFY_MODES] };

const TOOLS: ToolDef[] = [
  {
    name: "vibecode_ingest",
    title: "Ingest Reference Contract",
    description: "Probe a reference and write .vibecode/contract.json + vault holdouts.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        source: { type: "string" },
        domain: DOMAIN_PROP,
        name: { type: "string" },
        probes: { type: "array" },
        holdoutProbes: { type: "array" },
        routes: { type: "array" },
        holdoutRoutes: { type: "array", items: { type: "string" } },
        crawlDepth: { type: "integer", minimum: 1, maximum: 3 },
        endpoints: { type: "array" },
        flow: {},
        baseUrl: { type: "string" },
        fromHar: { type: "string" },
        fromCommands: { type: "string" },
        headers: HEADERS_PROP,
        env: HEADERS_PROP,
        vars: HEADERS_PROP,
        storageState: { type: "string" },
        fsDiff: { type: "boolean" },
        noDefaultProbes: { type: "boolean" },
        allowDegraded: { type: "boolean" },
        noSpec: { type: "boolean" },
        force: { type: "boolean" }
      }
    }
  },
  {
    name: "vibecode_lock",
    title: "Lock Baseline Contract",
    description: "Snapshot golden contract + SHA-256 lock.json, or check tamper/drift (check: true).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        check: { type: "boolean" },
        source: { type: "string" },
        target: { type: "string" },
        domain: DOMAIN_PROP,
        name: { type: "string" },
        probes: { type: "array" },
        holdoutProbes: { type: "array" },
        routes: { type: "array" },
        holdoutRoutes: { type: "array", items: { type: "string" } },
        endpoints: { type: "array" },
        flow: {},
        headers: HEADERS_PROP,
        env: HEADERS_PROP,
        fsDiff: { type: "boolean" },
        strict: { type: "boolean" },
        noVerify: { type: "boolean" },
        noDefaultProbes: { type: "boolean" },
        allowDegraded: { type: "boolean" },
        noSpec: { type: "boolean" },
        force: { type: "boolean" }
      }
    }
  },
  {
    name: "vibecode_verify",
    title: "Verify Target Parity",
    description: "Run differential oracle against target; returns gate summary and failing diffs.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        target: { type: "string" },
        targets: HEADERS_PROP,
        mode: MODE_PROP,
        wcagLevel: { type: "string", enum: ["aa", "aaa"] },
        concurrency: { type: "integer", minimum: 1, maximum: 8 },
        invariantIds: { type: "array", items: { type: "string" } },
        sliceIds: { type: "array", items: { type: "string" } },
        affected: { type: "boolean" },
        strict: { type: "boolean" },
        fsDiff: { type: "boolean" },
        useCache: { type: "boolean" },
        skipFixtures: { type: "boolean" },
        headers: HEADERS_PROP,
        vars: HEADERS_PROP,
        storageState: { type: "string" },
        verbose: { type: "boolean" }
      }
    }
  },
  {
    name: "vibecode_compare",
    title: "Compare Ref vs Target",
    description: "Zero-residue live A/B comparison between ref and target (persist with save: true).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ref"],
      properties: {
        ref: { type: "string" },
        target: { type: "string" },
        targets: HEADERS_PROP,
        domain: DOMAIN_PROP,
        name: { type: "string" },
        probes: { type: "array" },
        routes: { type: "array" },
        holdoutRoutes: { type: "array", items: { type: "string" } },
        endpoints: { type: "array" },
        flow: {},
        normalize: { type: "array", items: { type: "string", enum: [...NORMALIZE_MODES] } },
        mode: MODE_PROP,
        concurrency: { type: "integer", minimum: 1, maximum: 8 },
        headers: HEADERS_PROP,
        env: HEADERS_PROP,
        vars: HEADERS_PROP,
        fsDiff: { type: "boolean" },
        noDefaultProbes: { type: "boolean" },
        strict: { type: "boolean" },
        save: { type: "boolean" },
        force: { type: "boolean" },
        verbose: { type: "boolean" }
      }
    }
  },
  {
    name: "vibecode_diagnose",
    title: "Diagnose Last Failures",
    description: "Triage .vibecode/last-report.json into minimal-token root-cause repair brief.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        briefOnly: { type: "boolean" },
        maxBriefChars: { type: "integer", minimum: 200, maximum: 32000 },
        invariantId: { type: "string" }
      }
    }
  },
  {
    name: "vibecode_status",
    title: "Workspace Status",
    description: "Return compact contract metadata, holdout count, and last gate summary.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {}
    }
  }
];

const TOOL_BY_NAME = new Map<string, ToolDef>(TOOLS.map((t) => [t.name, t]));

const RESOURCES = [
  { uri: "vibecode://contract", name: "contract.json", mimeType: "application/json", description: "Active visible contract" },
  { uri: "vibecode://spec", name: "SPEC.md", mimeType: "text/markdown", description: "Generated reference specification" },
  { uri: "vibecode://last-report", name: "last-report.json", mimeType: "application/json", description: "Latest parity report" }
];

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function resolveCanonicalDir(dir: string): string {
  const abs = path.resolve(dir);
  try {
    return (fs.existsSync(abs) ? fs.realpathSync(abs) : resolvePathViaExistingAncestor(abs)) || abs;
  } catch {
    return abs;
  }
}

function compactResults(results: readonly InvariantResult[], verbose: boolean): InvariantResult[] {
  if (verbose) return [...results];
  return results.filter((r) => r.status !== "pass");
}

function assertAllowedArgs(tool: ToolDef, rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (!isPlainObjectSafe(rawArgs)) {
    throw new VibecodeError("CONFIG_INVALID", `${tool.name} arguments must be a plain JSON object.`);
  }
  assertNoForbiddenObjectKeysDeep(rawArgs, tool.name);
  const allowed = new Set(Object.keys(tool.inputSchema.properties));
  for (const key of Object.keys(rawArgs)) {
    if (CLI_ONLY_KEYS.has(key)) {
      throw new VibecodeError("CONFIG_INVALID", `${key} is CLI-only and forbidden over MCP.`);
    }
    if (!allowed.has(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Unknown argument "${key}" for ${tool.name}.`);
    }
  }
  for (const req of tool.inputSchema.required || []) {
    if (rawArgs[req] === undefined || rawArgs[req] === null || rawArgs[req] === "") {
      throw new VibecodeError("CONFIG_INVALID", `${tool.name} requires "${req}".`);
    }
  }
  return rawArgs;
}

function asString(v: unknown, label: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || STRICT_CONTROL_CHARS_RE.test(v)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} must be a valid string without control characters.`);
  }
  return v.trim() || undefined;
}

function asStringRecord(v: unknown, label: string): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!isPlainObjectSafe(v)) throw new VibecodeError("CONFIG_INVALID", `${label} must be a string map.`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string" || STRICT_CONTROL_CHARS_RE.test(k) || STRICT_CONTROL_CHARS_RE.test(val)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.${k} must be a safe string.`);
    }
    out[k] = val;
  }
  return out;
}

function resolveConfinedFile(rootDir: string, rootReal: string, candidate: string, label: string): string {
  if (STRICT_CONTROL_CHARS_RE.test(candidate) || hasCrossPlatformPathEscape(candidate) || hasVaultOrHoldoutSegment(candidate)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} path is outside the workspace or disallowed.`);
  }
  const abs = path.resolve(rootDir, candidate);
  const real = resolvePathViaExistingAncestor(abs);
  if (!real || !isInsideOrEqualDir(real, rootReal) || isInsideVaultDirectory(abs) || isInsideVaultDirectory(real)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} must stay inside the workspace root.`);
  }
  const rel = path.relative(rootReal, real).replace(/\\/g, "/");
  if (isSecretRelativePath(rel)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} refuses secret file paths.`);
  }
  return abs;
}

/**
 * Create a lean, zero-duplication, annotation-complete stdio JSON-RPC 2.0 MCP server.
 */
export function createMcpServer(options: McpServerOptions = {}): McpServerInstance {
  const rootDir = path.resolve(options.cwd || process.cwd());
  const rootReal = resolveCanonicalDir(rootDir);
  const stdin: NodeJS.ReadableStream = options.stdin || process.stdin;
  const stdout: NodeJS.WritableStream = options.stdout || process.stdout;
  const stderr: NodeJS.WritableStream = options.stderr || process.stderr;
  const deps = options.deps || {};

  const redactMcpText = (text: string): string => redactSensitiveTextWithOptions(text, {});
  const scrub = <T>(val: T, vars?: Record<string, string>): T => {
    const step1 = redactDeepValue(val, {
      maxDepth: 32,
      redactText: redactMcpText,
      preserveKeys: new Set(["candidateOutputHash", "contractSha256", "sourceFingerprint"])
    }) as T;
    return vars && Object.keys(vars).length > 0 ? redactRuntimeVarsDeep(step1, vars) : step1;
  };

  // Single compact JSON encoding in content[0].text — eliminates the 1.85-1.91x structuredContent duplication.
  const okResult = (payload: unknown, vars?: Record<string, string>): McpToolResult => ({
    content: [{ type: "text", text: JSON.stringify(scrub(payload, vars)) }]
  });

  const errResult = (err: unknown, vars?: Record<string, string>): McpToolResult => {
    const diag = toDiagnostic(err);
    const msg = vars ? redactRuntimeVars(redactMcpText(diag.message), vars) : redactMcpText(diag.message);
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code: diag.code, message: msg } }) }]
    };
  };

  const log = (msg: string): void => {
    if (process.env.VIBECODE_MCP_DEBUG !== "1") return;
    try { stderr.write(`[vibecode-mcp] ${redactMcpText(msg)}\n`); } catch { /* ignore */ }
  };

  const write = (payload: JsonRpcResponse | JsonRpcResponse[]): void => {
    stdout.write(JSON.stringify(payload) + "\n");
  };

  async function callTool(name: string, rawArgs: unknown): Promise<McpToolResult> {
    const tool = TOOL_BY_NAME.get(name);
    if (!tool) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${name}`);
    }
    let vars: Record<string, string> | undefined;
    try {
      const args = assertAllowedArgs(tool, rawArgs);
      if (args.vars !== undefined) {
        const rawVars = asStringRecord(args.vars, "vars");
        if (rawVars && Object.keys(rawVars).some((k) => k.toUpperCase() === "VIBECODE_VAULT_DIR")) {
          throw new VibecodeError("CONFIG_INVALID", "VIBECODE_VAULT_DIR is forbidden in MCP vars.");
        }
        vars = validateRuntimeVarsObject(rawVars);
      }
      if (args.env !== undefined) {
        const rawEnv = asStringRecord(args.env, "env");
        if (rawEnv && Object.keys(rawEnv).some((k) => k.toUpperCase() === "VIBECODE_VAULT_DIR")) {
          throw new VibecodeError("CONFIG_INVALID", "VIBECODE_VAULT_DIR is forbidden in MCP env.");
        }
      }

      if (name === "vibecode_status") {
        const ws = resolveWorkspace(rootDir);
        const hasContract = fs.existsSync(ws.contractPath);
        const contract = hasContract ? (readRawContract(rootDir) as ContractV02) : null;
        const holdouts = hasContract ? readHoldouts(rootDir) : [];
        const lastReport = readLastReport(rootDir);
        return okResult({
          ok: true,
          version: SERVER_VERSION,
          schemaVersion: SCHEMA_VERSION,
          hasContract,
          ...(contract
            ? {
                name: contract.target?.name,
                domains: contract.target?.domains,
                visibleInvariants: contract.invariants?.length ?? 0,
                holdoutInvariants: holdouts.length,
                slices: summarizeSlices(contract)
              }
            : {}),
          ...(lastReport
            ? {
                lastReport: {
                  timestamp: lastReport.timestamp,
                  gate: lastReport.gate,
                  passed: lastReport.passed,
                  total: lastReport.total,
                  parity: lastReport.parity,
                  ...(lastReport.antiCheat ? { antiCheat: lastReport.antiCheat } : {})
                }
              }
            : {})
        });
      }

      if (name === "vibecode_diagnose") {
        const report = readLastReport(rootDir);
        if (!report) {
          throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json found. Run vibecode_verify first.");
        }
        const invariantId = asString(args.invariantId, "invariantId");
        if (invariantId) {
          const match = (report.results || []).find((r) => r.id === invariantId);
          if (!match) throw new VibecodeError("NOT_FOUND", `Invariant not found in last report: ${invariantId}`);
          return okResult({ ok: match.status === "pass", ...match });
        }
        const contract = fs.existsSync(resolveWorkspace(rootDir).contractPath) ? (readRawContract(rootDir) as ContractV02) : undefined;
        const diag = await diagnoseReport(report, {
          ...(contract ? { contract } : {}),
          cwd: rootDir,
          maxBriefChars: typeof args.maxBriefChars === "number" ? args.maxBriefChars : 2400
        });
        if (args.briefOnly === true) {
          return okResult({ ok: diag.ok, totalDiagnosed: diag.totalDiagnosed, repairBrief: diag.repairBrief });
        }
        return okResult(diag);
      }

      if (name === "vibecode_ingest") {
        const source = asString(args.source, "source");
        const domain = asString(args.domain, "domain");
        const fromHarRaw = asString(args.fromHar, "fromHar");
        const fromCommandsRaw = asString(args.fromCommands, "fromCommands");
        const storageStateRaw = asString(args.storageState, "storageState");
        const fromHar = fromHarRaw ? resolveConfinedFile(rootDir, rootReal, fromHarRaw, "fromHar") : undefined;
        const fromCommands = fromCommandsRaw ? resolveConfinedFile(rootDir, rootReal, fromCommandsRaw, "fromCommands") : undefined;
        const storageState = storageStateRaw ? resolveConfinedFile(rootDir, rootReal, storageStateRaw, "storageState") : undefined;
        const headers = asStringRecord(args.headers, "headers");
        const env = asStringRecord(args.env, "env");
        const force = args.force === true;

        const ws = resolveWorkspace(rootDir);
        if (!force && fs.existsSync(ws.contractPath)) {
          throw new VibecodeError("CONTRACT_INVALID", `${CONTRACT_FILE} already exists. Pass force: true to overwrite.`);
        }

        if (args.crawlDepth !== undefined && (!Number.isInteger(args.crawlDepth) || (args.crawlDepth as number) < 1 || (args.crawlDepth as number) > 3)) {
          throw new VibecodeError("CONTRACT_INVALID", "crawlDepth must be an integer between 1 and 3.");
        }
        const effectiveDomain = domain || (fromHar ? "api" : fromCommands ? "cli" : detectDomain(source || ""));
        if (effectiveDomain === "test" && source) {
          if (
            /[\r\n\0]/.test(source) ||
            /\b(?:file|javascript|data):\/\//i.test(source) ||
            /(?:^|[\s"'`])\.\.[\\/]/.test(source) ||
            isInsideVaultDirectory(source) ||
            (process.env.VIBECODE_VAULT_DIR && source.includes(process.env.VIBECODE_VAULT_DIR))
          ) {
            throw new VibecodeError("CONTRACT_INVALID", "Unsafe test command source rejected.");
          }
        }
        const res = await ingest(
          {
            source,
            domain: effectiveDomain,
            name: asString(args.name, "name"),
            cwd: rootDir,
            probes: args.probes as ProbeSpec[] | undefined,
            holdoutProbes: args.holdoutProbes as ProbeSpec[] | undefined,
            routes: args.routes as Array<string | WebRouteOption> | undefined,
            holdoutRoutes: Array.isArray(args.holdoutRoutes) ? (args.holdoutRoutes as string[]) : undefined,
            crawlDepth: typeof args.crawlDepth === "number" ? args.crawlDepth : undefined,
            endpoints: args.endpoints as Array<string | ApiEndpointOption> | undefined,
            flow: args.flow as WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | undefined,
            baseUrl: asString(args.baseUrl, "baseUrl"),
            fromHar,
            fromCommands,
            headers,
            env,
            vars,
            storageState,
            fsDiff: args.fsDiff === true,
            noDefaultProbes: args.noDefaultProbes === true,
            allowDegraded: args.allowDegraded === true,
            noSpec: args.noSpec === true,
            force
          },
          deps.ingestDeps
        );

        const contractName = asString(args.name, "name") || path.basename(rootDir) || "project";
        const contract: ContractV02 = makeDefaultContract({
          name: contractName,
          domain: res.domain as Domain,
          source: source || fromHar || fromCommands || "inline"
        });
        contract.target.domains = [res.domain as Domain];
        contract.target.sources = res.sources;
        contract.artifacts = res.artifacts;
        contract.invariants = res.invariants;
        contract.slices = getContractSlices(contract);
        const contractPath = writeContract(contract, rootDir, { force, replaceHoldouts: true });
        const visibleCount = readContract(rootDir).invariants.length;
        const holdoutCount = readHoldouts(rootDir).length;
        const specPath =
          args.noSpec === true ? undefined : writeSpecFile(rootDir, { contract: readContract(rootDir), holdoutCount });

        return okResult(
          {
            ok: true,
            domain: res.domain,
            invariants: visibleCount + holdoutCount,
            visibleInvariants: visibleCount,
            holdouts: holdoutCount,
            contractPath,
            ...(specPath ? { specPath } : {}),
            ...(headers ? { headersRedacted: Object.keys(redactHeaders(headers, "strip")) } : {}),
            warnings: res.warnings
          },
          vars
        );
      }

      if (name === "vibecode_lock") {
        if (args.check === true) {
          const check = checkLockStatus(rootDir);
          return okResult({
            ok: check.valid,
            exists: check.exists,
            valid: check.valid,
            contractTampered: check.contractTampered,
            sourceChanged: check.sourceChanged,
            lockedContractSha256: check.lockedContractSha256,
            ...(check.currentContractSha256 ? { currentContractSha256: check.currentContractSha256 } : {}),
            lockedSourceFingerprint: check.lockedSourceFingerprint,
            ...(check.currentSourceFingerprint ? { currentSourceFingerprint: check.currentSourceFingerprint } : {}),
            issues: check.issues
          });
        }
        const lockOpts: LockProjectOptions = {
          cwd: rootDir,
          source: asString(args.source, "source"),
          target: asString(args.target, "target"),
          domain: asString(args.domain, "domain"),
          name: asString(args.name, "name"),
          probes: args.probes as ProbeSpec[] | undefined,
          holdoutProbes: args.holdoutProbes as ProbeSpec[] | undefined,
          routes: args.routes as Array<string | WebRouteOption> | undefined,
          holdoutRoutes: Array.isArray(args.holdoutRoutes) ? (args.holdoutRoutes as string[]) : undefined,
          endpoints: args.endpoints as Array<string | ApiEndpointOption> | undefined,
          flow: args.flow as WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | undefined,
          headers: asStringRecord(args.headers, "headers"),
          env: asStringRecord(args.env, "env"),
          fsDiff: args.fsDiff === true,
          strict: args.strict === true,
          noVerify: args.noVerify === true,
          noDefaultProbes: args.noDefaultProbes === true,
          allowDegraded: args.allowDegraded === true,
          noSpec: args.noSpec === true,
          force: args.force === true
        };
        const locked = await lockProject(lockOpts, { ...(deps.verifyDeps || {}), ingestDeps: deps.ingestDeps });
        return okResult({
          ok: locked.ok,
          domain: locked.manifest.domain,
          visibleInvariants: locked.manifest.visibleInvariants,
          holdouts: locked.manifest.holdoutInvariants,
          baselineGate: locked.manifest.baselineGate,
          contractSha256: locked.manifest.contractSha256,
          sourceFingerprint: locked.manifest.sourceFingerprint,
          ...(locked.lockPath ? { lockPath: locked.lockPath } : {}),
          warnings: locked.warnings
        });
      }

      if (name === "vibecode_verify") {
        const target = asString(args.target, "target");
        const targets: TargetMap | undefined =
          args.targets !== undefined ? validateTargetMapObject(asStringRecord(args.targets, "targets")) : undefined;
        if (!target && (!targets || Object.keys(targets).length === 0)) {
          throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires target or targets.");
        }
        const modeRaw = asString(args.mode, "mode");
        const mode: VerifyMode = (modeRaw || "exact") as VerifyMode;
        if (!VALID_VERIFY_MODES.has(mode)) {
          throw new VibecodeError("CONFIG_INVALID", `Invalid mode: ${modeRaw}`);
        }
        const wcagRaw = asString(args.wcagLevel, "wcagLevel");
        const wcagLevel: WcagLevel | undefined = wcagRaw ? normalizeWcagLevel(wcagRaw) : undefined;
        const concurrency = normalizeConcurrency(typeof args.concurrency === "number" ? args.concurrency : undefined);
        const headers = asStringRecord(args.headers, "headers");
        const storageStateRaw = asString(args.storageState, "storageState");
        const storageState = storageStateRaw ? resolveConfinedFile(rootDir, rootReal, storageStateRaw, "storageState") : undefined;

        const contract = readContract(rootDir);
        let invariantIds = Array.isArray(args.invariantIds) ? (args.invariantIds as string[]) : undefined;
        const sliceIds = Array.isArray(args.sliceIds) ? (args.sliceIds as string[]) : [];
        if (sliceIds.length > 0) {
          const sliceInvIds = resolveSliceInvariants(contract, sliceIds).invariantIds;
          invariantIds = invariantIds ? invariantIds.filter((id) => sliceInvIds.includes(id)) : sliceInvIds;
        }
        if (args.affected === true) {
          const changed = getGitChangedFiles(rootDir);
          const impact = analyzeImpact(contract, changed, { cwd: rootDir });
          if (!impact.fallbackToFull && impact.selectedInvariantIds.length > 0) {
            invariantIds = invariantIds
              ? invariantIds.filter((id) => impact.selectedInvariantIds.includes(id))
              : impact.selectedInvariantIds;
          }
        }

        const report: ParityReport = await verifyContract(
          contract,
          {
            target,
            targets,
            cwd: rootDir,
            mode,
            wcagLevel,
            concurrency,
            invariantIds,
            strict: args.strict === true,
            fsDiff: args.fsDiff === true,
            useCache: args.useCache === true,
            skipFixtures: args.skipFixtures === true,
            allowFixtureCommands: false,
            revealHoldouts: false,
            headers,
            vars,
            storageState
          },
          deps.verifyDeps
        );

        const holdoutIds = new Set<string>([
          ...contract.invariants.filter((i) => i.holdout === true).map((i) => i.id),
          ...readHoldouts(rootDir).map((i) => i.id)
        ]);
        const targetFlag = target ? ` --target ${JSON.stringify(vars ? redactRuntimeVars(target, vars) : target)}` : "";
        const strictFlag = args.strict === true ? " --strict" : "";
        const modeFlag = mode && mode !== "exact" ? ` --mode ${mode}` : "";
        for (const r of report.results) {
          if (r.status === "fail" && r.metrics?.redacted !== true && !holdoutIds.has(r.id) && !r.repro) {
            r.repro = `vibecode-anything verify${targetFlag} --invariant ${r.id}${strictFlag}${modeFlag}`;
          }
        }

        writeLastReport(report, rootDir);
        let slicesSummary: ReturnType<typeof summarizeSlices> | undefined;
        if (sliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0)) {
          const updated = updateSliceProgress(contract, report, sliceIds.length > 0 ? { sliceIds } : {});
          writeContract(updated, rootDir, { force: true, preserveHoldouts: true });
          if (sliceIds.length > 0) slicesSummary = summarizeSlices(updated);
        }

        const verbose = args.verbose === true;
        return okResult(
          {
            ok: report.gate.passed,
            gate: report.gate,
            nextAction: report.nextAction,
            passed: report.passed,
            total: report.total,
            parity: report.parity,
            hard: report.hard,
            ...(report.soft.total > 0 ? { soft: report.soft } : {}),
            ...(slicesSummary ? { slices: slicesSummary } : {}),
            ...(report.antiCheat ? { antiCheat: report.antiCheat } : {}),
            results: compactResults(report.results, verbose)
          },
          vars
        );
      }

      if (name === "vibecode_compare") {
        const ref = asString(args.ref, "ref")!;
        const target = asString(args.target, "target");
        const targets: TargetMap | undefined =
          args.targets !== undefined ? validateTargetMapObject(asStringRecord(args.targets, "targets")) : undefined;
        const normalize = Array.isArray(args.normalize)
          ? parseNormalizeModes((args.normalize as string[]).join(","))
          : undefined;
        const modeRaw = asString(args.mode, "mode");
        const mode: VerifyMode | undefined = modeRaw ? (modeRaw as VerifyMode) : undefined;
        const res = await compareLiveTargets(
          {
            ref,
            target,
            targets,
            domain: asString(args.domain, "domain"),
            name: asString(args.name, "name"),
            cwd: rootDir,
            probes: args.probes as ProbeSpec[] | undefined,
            routes: args.routes as Array<string | WebRouteOption> | undefined,
            holdoutRoutes: Array.isArray(args.holdoutRoutes) ? (args.holdoutRoutes as string[]) : undefined,
            endpoints: args.endpoints as Array<string | ApiEndpointOption> | undefined,
            flow: args.flow as WebFlowOption | undefined,
            normalize,
            mode,
            concurrency: typeof args.concurrency === "number" ? args.concurrency : undefined,
            headers: asStringRecord(args.headers, "headers"),
            env: asStringRecord(args.env, "env"),
            vars,
            fsDiff: args.fsDiff === true,
            noDefaultProbes: args.noDefaultProbes === true,
            strict: args.strict === true,
            save: args.save === true,
            force: args.force === true,
            noReport: true,
            revealHoldouts: false
          },
          { ingestDeps: deps.ingestDeps, verifyDeps: deps.verifyDeps }
        );
        const verbose = args.verbose === true;
        return okResult(
          {
            ok: res.ok,
            domain: res.domain,
            saved: res.saved,
            summary: res.summary,
            gate: res.gate,
            nextAction: res.nextAction,
            ...(res.antiCheat ? { antiCheat: res.antiCheat } : {}),
            ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
            results: compactResults(res.results, verbose)
          },
          vars
        );
      }

      throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${name}`);
    } catch (err: unknown) {
      return errResult(err, vars);
    }
  }

  function readResource(uri: string): { contents: Array<{ uri: string; mimeType: string; text: string }> } {
    const ws = resolveWorkspace(rootDir);
    const map: Record<string, { file: string; mime: string }> = {
      "vibecode://contract": { file: ws.contractPath, mime: "application/json" },
      "vibecode://spec": { file: ws.specPath, mime: "text/markdown" },
      "vibecode://last-report": { file: ws.reportPath, mime: "application/json" }
    };
    const entry = map[uri];
    if (!entry) {
      throw new VibecodeError("CONTRACT_NOT_FOUND", `Unknown resource URI: ${uri}`);
    }
    const real = resolvePathViaExistingAncestor(entry.file);
    if (!real || !isInsideOrEqualDir(real, rootReal) || isInsideVaultDirectory(real)) {
      throw new VibecodeError("CONFIG_INVALID", "Resource resolves outside workspace root.");
    }
    if (!fs.existsSync(entry.file)) {
      throw new VibecodeError("CONTRACT_NOT_FOUND", `Resource not found: ${uri}`);
    }
    const readRes = readBoundedFileUtf8(entry.file, MAX_RESOURCE_BYTES);
    if (!readRes.ok) {
      throw new VibecodeError("CONTRACT_INVALID", `Failed to read resource ${uri}: ${readRes.reason || "limit exceeded"}`);
    }
    const text = redactMcpText(readRes.text);
    return { contents: [{ uri, mimeType: entry.mime, text }] };
  }

  async function handleSingle(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObjectSafe(raw)) {
      return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid Request" } };
    }
    const rec = raw as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(rec, "id");
    const id = typeof rec.id === "string" || typeof rec.id === "number" ? rec.id : null;
    if (rec.jsonrpc !== "2.0" || typeof rec.method !== "string") {
      return { jsonrpc: "2.0", id, error: { code: INVALID_REQUEST, message: "Invalid JSON-RPC 2.0 envelope" } };
    }
    if (!hasId) {
      // Notifications (e.g. notifications/initialized, notifications/cancelled) produce no reply.
      return null;
    }
    const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string): JsonRpcResponse => ({
      jsonrpc: "2.0",
      id,
      error: { code, message: redactMcpText(message) }
    });
    try {
      if (rec.method === "tools/call") {
        // Validate the outer JSON-RPC envelope (and params outside arguments) before dispatch;
        // params.arguments is validated inside callTool() so tool-level CONTRACT_INVALID / CONFIG_INVALID envelopes are preserved.
        const outerEnvelope: Record<string, unknown> = Object.create(null);
        for (const key of Object.keys(rec)) {
          if (key === "params" && rec.params !== null && typeof rec.params === "object" && !Array.isArray(rec.params)) {
            const pObj = rec.params as Record<string, unknown>;
            const outerParams: Record<string, unknown> = Object.create(null);
            for (const pk of Object.keys(pObj)) {
              if (pk === "arguments") continue;
              Object.defineProperty(outerParams, pk, { value: pObj[pk], enumerable: true, configurable: true, writable: true });
            }
            Object.defineProperty(outerEnvelope, key, { value: outerParams, enumerable: true, configurable: true, writable: true });
          } else {
            Object.defineProperty(outerEnvelope, key, { value: rec[key], enumerable: true, configurable: true, writable: true });
          }
        }
        assertNoForbiddenObjectKeysDeep(outerEnvelope, "JSON-RPC message");
      } else {
        assertNoForbiddenObjectKeysDeep(raw, "JSON-RPC message");
      }
    } catch (err: unknown) {
      return fail(INVALID_PARAMS, errorMessage(err));
    }
    if (rec.method === "tools/call") {
      const rawParams = rec.params;
      if (!isPlainObjectSafe(rawParams)) {
        return fail(INVALID_PARAMS, "tools/call params must be an object");
      }
      const pName = rawParams.name;
      if (typeof pName !== "string" || !pName.trim()) {
        return fail(INVALID_PARAMS, "tools/call requires params.name");
      }
      if (!TOOL_BY_NAME.has(pName)) {
        return ok(errResult(new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${pName}`)));
      }
      if (rawParams.arguments !== undefined && !isPlainObjectSafe(rawParams.arguments)) {
        return fail(INVALID_PARAMS, "tools/call params.arguments must be a plain object");
      }
      const res = await callTool(pName, rawParams.arguments);
      return ok(res);
    }
    const params = isPlainObjectSafe(rec.params) ? (rec.params as Record<string, unknown>) : undefined;

    switch (rec.method) {
      case "initialize": {
        const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
        const protocolVersion =
          requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return ok({
          protocolVersion,
          capabilities: { tools: { listChanged: false }, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: TOOLS });
      case "resources/list":
        return ok({ resources: RESOURCES });
      case "resources/read": {
        if (!params || typeof params.uri !== "string" || !params.uri) {
          return fail(INVALID_PARAMS, "resources/read requires params.uri");
        }
        try {
          return ok(readResource(params.uri));
        } catch (err: unknown) {
          return fail(RESOURCE_UNAVAILABLE, errorMessage(err));
        }
      }
      case "prompts/list":
        return ok({ prompts: [] });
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
      return out.length > 0 ? out : null;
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
      const rawId = isPlainObjectSafe(msg) ? (msg as Record<string, unknown>).id : null;
      const id: string | number | null = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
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
