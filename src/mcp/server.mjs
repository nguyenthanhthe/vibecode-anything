import path from "node:path";
import { readContract, readRawContract, writeContract, writeLastReport, readLastReport, resolveWorkspace } from "../core/store.mjs";
import { detectDomain, ingest } from "../ingestors/index.mjs";
import { verifyContract } from "../oracles/index.mjs";
import { probeAdapters } from "../core/adapters.mjs";
import { toDiagnostic, VibecodeError } from "../core/errors.mjs";
import { makeDefaultContract, VALID_DOMAINS } from "../core/schema.mjs";

const SERVER_NAME = "vibecode-anything";
const SERVER_VERSION = "0.2.0";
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
        maxFrames: { type: "integer" }
      },
      required: ["source"],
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
        invariantIds: { type: "array", items: { type: "string" } }
      },
      required: ["target"],
      additionalProperties: false
    }
  },
  {
    name: "vibecode_status",
    description: "Contract metadata, hard/soft counts, optional adapter availability, and the last parity summary.",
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
    uri: "vibecode://last-report",
    name: "Last parity report",
    description: "The most recent verify report (.vibecode/last-report.json).",
    mimeType: "application/json"
  }
];

function textResult(payload, { isError = false } = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

function compactReport(report) {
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
    results: (report.results || []).map((r) => ({
      id: r.id,
      type: r.type,
      severity: r.severity,
      status: r.status,
      score: r.score,
      ...(Array.isArray(r.failures) && r.failures.length ? { failures: r.failures.slice(0, 5) } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      durationMs: r.durationMs
    }))
  };
}

export function createMcpServer({ cwd = process.cwd(), stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, deps = {} } = {}) {
  const rootDir = path.resolve(cwd);
  const log = (msg) => {
    if (process.env.VIBECODE_MCP_DEBUG) stderr.write(`[vibecode-anything mcp] ${msg}\n`);
  };

  const write = (message) => {
    stdout.write(JSON.stringify(message) + "\n");
  };

  async function statusPayload() {
    let contract = null;
    let contractError = null;
    try {
      contract = readContract(rootDir);
    } catch (err) {
      if (err.code !== "CONTRACT_NOT_FOUND") contractError = toDiagnostic(err);
    }
    const adapters = await (deps.probeAdapters || probeAdapters)();
    const last = readLastReport(rootDir);
    const hard = contract ? contract.invariants.filter((i) => i.severity === "hard").length : 0;
    const soft = contract ? contract.invariants.filter((i) => i.severity === "soft").length : 0;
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
            invariants: contract.invariants.length,
            hard,
            soft,
            thresholds: contract.thresholds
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

  async function toolIngest(args = {}) {
    const source = args.source;
    if (typeof source !== "string" || !source.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_ingest requires a non-empty source");
    }
    const domain = typeof args.domain === "string" && args.domain.trim() ? args.domain.trim() : detectDomain(source);
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : path.basename(rootDir);
    const result = await ingest(
      {
        domain,
        source,
        name,
        probes: Array.isArray(args.probes) ? args.probes : [],
        routes: Array.isArray(args.routes) ? args.routes : [],
        flow: args.flow !== null && typeof args.flow === "object" && !Array.isArray(args.flow) ? args.flow : undefined,
        endpoints: Array.isArray(args.endpoints) && args.endpoints.length ? args.endpoints : null,
        baseUrl: typeof args.baseUrl === "string" ? args.baseUrl : undefined,
        sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
        maxFrames: typeof args.maxFrames === "number" ? args.maxFrames : undefined,
        cwd: rootDir
      },
      deps.ingestDeps || {}
    );

    const contract = makeDefaultContract({ name, domain: result.domain, source });
    const invDomains = (result.invariants || []).map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
    contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))];
    contract.target.sources = result.sources;
    contract.artifacts = result.artifacts;
    contract.invariants = result.invariants;
    const contractPath = writeContract(contract, rootDir, { force: Boolean(args.force) });

    return {
      ok: true,
      command: "ingest",
      domain: result.domain,
      contractPath,
      invariants: result.invariants.length,
      warnings: result.warnings
    };
  }

  async function toolVerify(args = {}) {
    const target = args.target;
    if (typeof target !== "string" || !target.trim()) {
      throw new VibecodeError("TARGET_MISSING", "vibecode_verify requires a target command or URL");
    }
    const contract = readContract(rootDir);
    const { artifactsDir, cacheDir } = resolveWorkspace(rootDir);
    const report = await verifyContract(
      contract,
      {
        target,
        cwd: rootDir,
        contract,
        artifactsDir,
        cacheDir,
        strict: Boolean(args.strict),
        invariantIds: Array.isArray(args.invariantIds) ? args.invariantIds : [],
        runtimeCache: {}
      },
      deps.verifyDeps || {}
    );
    writeLastReport(report, rootDir);
    return compactReport(report);
  }

  function toolDiff(args = {}) {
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
    return result;
  }

  async function callTool(name, args) {
    switch (name) {
      case "vibecode_ingest":
        return toolIngest(args);
      case "vibecode_verify":
        return toolVerify(args);
      case "vibecode_status":
        return statusPayload();
      case "vibecode_diff":
        return toolDiff(args);
      default:
        throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown tool: ${name}`);
    }
  }

  function readResource(uri) {
    if (uri === "vibecode://contract") {
      const raw = readRawContract(rootDir);
      return { uri, mimeType: "application/json", text: JSON.stringify(raw, null, 2) };
    }
    if (uri === "vibecode://last-report") {
      const report = readLastReport(rootDir);
      if (!report) {
        throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run vibecode_verify first.");
      }
      return { uri, mimeType: "application/json", text: JSON.stringify(report, null, 2) };
    }
    throw new VibecodeError("NOT_FOUND", `Unknown resource: ${uri}`);
  }

  async function handleSingle(msg) {
    const isObject = msg !== null && typeof msg === "object" && !Array.isArray(msg);
    const rawId = isObject && Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : undefined;
    const hasId = rawId !== undefined;
    const errorId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    const invalidRequest = (message) => ({
      jsonrpc: "2.0",
      id: errorId,
      error: { code: INVALID_REQUEST, message }
    });
    const fail = (code, message, data) =>
      hasId ? { jsonrpc: "2.0", id: errorId, error: { code, message, ...(data !== undefined ? { data } : {}) } } : null;
    const reply = (result) => (hasId ? { jsonrpc: "2.0", id: rawId, result } : null);

    if (!isObject || typeof msg.method !== "string" || msg.method.length === 0) {
      return invalidRequest("Invalid Request: expected a JSON-RPC 2.0 object with a method");
    }
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== "2.0") {
      return invalidRequest('Invalid Request: jsonrpc must be "2.0"');
    }

    switch (msg.method) {
      case "initialize": {
        const requested = msg.params && typeof msg.params.protocolVersion === "string" ? msg.params.protocolVersion : null;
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
        const params = msg.params;
        if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
          return fail(INVALID_PARAMS, "tools/call params must be an object");
        }
        const name = params && params.name;
        if (typeof name !== "string" || !name) return fail(INVALID_PARAMS, "tools/call requires params.name");
        const rawArgs = params.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
          return fail(INVALID_PARAMS, "tools/call params.arguments must be a plain object");
        }
        const args = rawArgs || {};
        try {
          const payload = await callTool(name, args);
          return reply(textResult(payload));
        } catch (err) {
          const diag = toDiagnostic(err);
          log(`tool ${name} failed: ${diag.code} ${diag.message}`);
          return reply(textResult({ ok: false, tool: name, error: diag }, { isError: true }));
        }
      }
      case "resources/list":
        return reply({ resources: RESOURCES });
      case "resources/read": {
        const params = msg.params;
        const uri = params && typeof params === "object" && !Array.isArray(params) ? params.uri : undefined;
        if (typeof uri !== "string" || !uri) return fail(INVALID_PARAMS, "resources/read requires params.uri");
        try {
          return reply({ contents: [readResource(uri)] });
        } catch (err) {
          const diag = toDiagnostic(err);
          return fail(RESOURCE_UNAVAILABLE, diag.message, diag);
        }
      }
      default:
        return fail(METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
    }
  }

  async function handleMessage(msg) {
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid Request: empty batch" } };
      }
      const out = [];
      for (const item of msg) {
        const res = await handleSingle(item);
        if (res) out.push(res);
      }
      return out.length ? out : null;
    }
    return handleSingle(msg);
  }

  async function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      write({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: `Parse error: ${err.message}` } });
      return;
    }
    try {
      const response = await handleMessage(msg);
      if (response) write(response);
    } catch (err) {
      const id =
        msg && typeof msg === "object" && !Array.isArray(msg) && (typeof msg.id === "string" || typeof msg.id === "number")
          ? msg.id
          : null;
      write({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: `Internal error: ${err?.message || String(err)}` } });
    }
  }

  function start() {
    let buffer = "";
    let lineQueue = Promise.resolve();
    const enqueue = (line) => {
      lineQueue = lineQueue.then(() => onLine(line)).catch((err) => log(`line error: ${err?.message || err}`));
    };
    if (typeof stdin.setEncoding === "function") stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      buffer += chunk;
      let index;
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
    stdin.on("error", (err) => log(`stdin error: ${err.message}`));
    if (typeof stdin.resume === "function") stdin.resume();
    log("started (newline-delimited JSON-RPC 2.0 over stdio)");
  }

  return { start, handleMessage, rootDir };
}
