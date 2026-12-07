#!/usr/bin/env node
/**
 * Independent zero-dependency stdio MCP server matching
 * `@modelcontextprotocol/server-sequential-thinking` v2.2.1
 * (modelcontextprotocol/servers, src/sequentialthinking).
 */

const SERVER_INFO = { name: "sequential-thinking-server", version: "2.2.1" };
const SUPPORTED_PROTOCOLS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_MAX_THOUGHT_HISTORY = 1000;
const MAX_BOX_TEXT_WIDTH = 100;
const MAX_BOX_ROWS = 1000;

const TOOL_DESCRIPTION = `A detailed tool for dynamic and reflective problem-solving through thoughts.
Each thought can build on, question, or revise previous insights as understanding deepens.

When to use this tool:
- Breaking down complex problems into steps
- Planning and design with room for revision
- Analysis that might need course correction
- Problems where the full scope might not be clear initially
- Tasks that need to maintain context over multiple steps
- Situations where irrelevant information needs to be filtered out

You should:
1. Estimate totalThoughts up front and adjust it up or down as you go; thoughtNumber may exceed it
2. Question or revise earlier thoughts (isRevision with revisesThought), or branch (branchFromThought with branchId)
3. Express uncertainty, and ignore information irrelevant to the current step
4. Generate a solution hypothesis, verify it against the earlier steps, and repeat until satisfied
5. Set nextThoughtNeeded to false only when truly done and a satisfactory answer is reached`;

const INT_MIN_1 = (description) => ({
  type: "integer",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  description,
});

const TOOL_DESCRIPTOR = {
  name: "sequentialthinking",
  title: "Sequential Thinking",
  description: TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      thought: { type: "string", description: "Your current thinking step" },
      nextThoughtNeeded: {
        description: "Whether another thought step is needed",
        type: ["boolean", "string"],
      },
      thoughtNumber: INT_MIN_1("Current thought number (numeric value, e.g., 1, 2, 3)"),
      totalThoughts: INT_MIN_1("Estimated total thoughts needed (numeric value, e.g., 5, 10)"),
      isRevision: {
        description: "Whether this revises previous thinking",
        type: ["boolean", "string"],
      },
      revisesThought: INT_MIN_1("Which thought is being reconsidered"),
      branchFromThought: INT_MIN_1("Branching point thought number"),
      branchId: { type: "string", description: "Branch identifier" },
      needsMoreThoughts: {
        description: "If more thoughts are needed",
        type: ["boolean", "string"],
      },
    },
    required: ["thought", "nextThoughtNeeded", "thoughtNumber", "totalThoughts"],
  },
  outputSchema: {
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      thoughtNumber: { type: "number" },
      totalThoughts: { type: "number" },
      nextThoughtNeeded: { type: "boolean" },
      branches: { type: "array", items: { type: "string" } },
      thoughtHistoryLength: { type: "number" },
    },
    required: [
      "thoughtNumber",
      "totalThoughts",
      "nextThoughtNeeded",
      "branches",
      "thoughtHistoryLength",
    ],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

function readMaxThoughtHistory() {
  const raw = (process.env.MAX_THOUGHT_HISTORY ?? "").trim();
  if (raw === "") return DEFAULT_MAX_THOUGHT_HISTORY;
  const value = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= 1) return value;
  process.stderr.write(
    `MAX_THOUGHT_HISTORY must be a positive integer, got "${raw}"; using ${DEFAULT_MAX_THOUGHT_HISTORY}\n`
  );
  return DEFAULT_MAX_THOUGHT_HISTORY;
}

function wrapRow(text, width) {
  const rows = [];
  let start = 0;
  do {
    let end = Math.min(start + width, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    rows.push(text.slice(start, end));
    start = end;
  } while (start < text.length);
  return rows;
}

function formatThoughtBox(data) {
  let label = "💭 Thought";
  let context = "";
  if (data.isRevision) {
    label = "🔄 Revision";
    if (data.revisesThought !== undefined) {
      context = ` (revising thought ${data.revisesThought})`;
    }
  } else if (data.branchFromThought) {
    label = "🌿 Branch";
    context =
      data.branchId !== undefined
        ? ` (from thought ${data.branchFromThought}, ID: ${data.branchId.replace(/[\r\n]/g, (c) => (c === "\r" ? "\\r" : "\\n"))})`
        : ` (from thought ${data.branchFromThought})`;
  }
  const header = `${label} ${data.thoughtNumber}/${data.totalThoughts}${context}`;
  const lines = data.thought.split(/\r\n|\r|\n/);
  const wrapWidth = Math.min(
    MAX_BOX_TEXT_WIDTH,
    lines.reduce((w, line) => Math.max(w, line.length), header.length)
  );
  const headerRows = wrapRow(header.slice(0, MAX_BOX_ROWS * wrapWidth + 1), wrapWidth);
  if (headerRows.length > MAX_BOX_ROWS) {
    headerRows.length = MAX_BOX_ROWS - 1;
    const shown = headerRows.reduce((n, r) => n + r.length, 0);
    headerRows.push(`… ${header.length - shown} more characters not shown`);
  }
  const bodyRows = [];
  let whole = 0;
  for (const line of lines) {
    const wrapped = wrapRow(line, wrapWidth);
    const room = MAX_BOX_ROWS - headerRows.length - bodyRows.length;
    bodyRows.push(...wrapped.slice(0, room));
    if (wrapped.length > room) break;
    whole++;
  }
  const hidden = lines.length - whole;
  const summary = hidden > 0 ? `… ${hidden} more line${hidden === 1 ? "" : "s"} not shown` : "";
  if (summary) bodyRows.push(summary);
  const width = Math.max(wrapWidth, summary.length);
  const border = "─".repeat(width + 4);
  const row = (t) => `│ ${t.padEnd(border.length - 2)} │`;
  return `\n┌${border}┐\n${headerRows.map(row).join("\n")}\n├${border}┤\n${bodyRows.map(row).join("\n")}\n└${border}┘`;
}

function typeLabel(v) {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function parseCoercedBool(val, field, required) {
  if (val === undefined) {
    if (required) return { err: `${field}: Invalid input` };
    return { value: undefined };
  }
  if (typeof val === "boolean") return { value: val };
  if (typeof val === "string") {
    const low = val.toLowerCase();
    if (low === "true") return { value: true };
    if (low === "false") return { value: false };
    return { err: `${field}: Expected boolean or "true"/"false" string, received "${val}"` };
  }
  return { err: `${field}: Invalid input: expected boolean or string, received ${typeLabel(val)}` };
}

function parseCoercedPosInt(val, field, required) {
  if (val === undefined) {
    if (required) return { err: `${field}: Invalid input: expected number, received NaN` };
    return { value: undefined };
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    return { err: `${field}: Invalid input: expected number, received NaN` };
  }
  if (!Number.isInteger(num) || !Number.isSafeInteger(num)) {
    return { err: `${field}: Invalid input: expected int, received number` };
  }
  if (num < 1) {
    return { err: `${field}: Too small: expected number to be >=1` };
  }
  return { value: num };
}

function validateArgs(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const issues = [];

  let thought;
  if (typeof obj.thought !== "string") {
    issues.push(`thought: Invalid input: expected string, received ${typeLabel(obj.thought)}`);
  } else {
    thought = obj.thought;
  }

  const nextThoughtNeeded = parseCoercedBool(obj.nextThoughtNeeded, "nextThoughtNeeded", true);
  if (nextThoughtNeeded.err) issues.push(nextThoughtNeeded.err);

  const thoughtNumber = parseCoercedPosInt(obj.thoughtNumber, "thoughtNumber", true);
  if (thoughtNumber.err) issues.push(thoughtNumber.err);

  const totalThoughts = parseCoercedPosInt(obj.totalThoughts, "totalThoughts", true);
  if (totalThoughts.err) issues.push(totalThoughts.err);

  const isRevision = parseCoercedBool(obj.isRevision, "isRevision", false);
  if (isRevision.err) issues.push(isRevision.err);

  const revisesThought = parseCoercedPosInt(obj.revisesThought, "revisesThought", false);
  if (revisesThought.err) issues.push(revisesThought.err);

  const branchFromThought = parseCoercedPosInt(obj.branchFromThought, "branchFromThought", false);
  if (branchFromThought.err) issues.push(branchFromThought.err);

  let branchId;
  if (obj.branchId !== undefined) {
    if (typeof obj.branchId !== "string") {
      issues.push(`branchId: Invalid input: expected string, received ${typeLabel(obj.branchId)}`);
    } else {
      branchId = obj.branchId;
    }
  }

  const needsMoreThoughts = parseCoercedBool(obj.needsMoreThoughts, "needsMoreThoughts", false);
  if (needsMoreThoughts.err) issues.push(needsMoreThoughts.err);

  if (issues.length > 0) {
    return {
      errorText: `Input validation error: Invalid arguments for tool sequentialthinking: ${issues.join(", ")}`,
    };
  }

  return {
    data: {
      thought,
      nextThoughtNeeded: nextThoughtNeeded.value,
      thoughtNumber: thoughtNumber.value,
      totalThoughts: totalThoughts.value,
      ...(isRevision.value !== undefined ? { isRevision: isRevision.value } : {}),
      ...(revisesThought.value !== undefined ? { revisesThought: revisesThought.value } : {}),
      ...(branchFromThought.value !== undefined ? { branchFromThought: branchFromThought.value } : {}),
      ...(branchId !== undefined ? { branchId } : {}),
      ...(needsMoreThoughts.value !== undefined ? { needsMoreThoughts: needsMoreThoughts.value } : {}),
    },
  };
}

class SequentialThinkingEngine {
  constructor() {
    this.history = [];
    this.branches = Object.create(null);
    this.disableLogging = (process.env.DISABLE_THOUGHT_LOGGING || "").toLowerCase() === "true";
    this.maxHistory = readMaxThoughtHistory();
  }

  process(input) {
    if (input.thoughtNumber > input.totalThoughts) {
      input.totalThoughts = input.thoughtNumber;
    }
    if (!this.disableLogging) {
      process.stderr.write(formatThoughtBox(input) + "\n");
    }
    this.history.push(input);
    if (input.branchFromThought && input.branchId) {
      if (!this.branches[input.branchId]) this.branches[input.branchId] = [];
      this.branches[input.branchId].push(input);
    }
    if (this.history.length > this.maxHistory) {
      const [oldest] = this.history.splice(0, 1);
      if (oldest.branchFromThought && oldest.branchId) {
        const list = this.branches[oldest.branchId];
        list.shift();
        if (list.length === 0) delete this.branches[oldest.branchId];
      }
    }
    const payload = {
      thoughtNumber: input.thoughtNumber,
      totalThoughts: input.totalThoughts,
      nextThoughtNeeded: input.nextThoughtNeeded,
      branches: Object.keys(this.branches),
      thoughtHistoryLength: this.history.length,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }
}

const engine = new SequentialThinkingEngine();
let useContentLength = false;

function send(msg) {
  const body = JSON.stringify(msg);
  if (useContentLength) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  } else {
    process.stdout.write(body + "\n");
  }
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && typeof msg === "object" && Object.hasOwn(msg, "id")) {
      sendError(msg.id ?? null, -32600, "Invalid Request");
    }
    return;
  }

  const isNotification = !Object.hasOwn(msg, "id");
  const { id, method, params } = msg;

  if (isNotification) return;

  switch (method) {
    case "initialize": {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2025-06-18";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    case "ping": {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    case "tools/list": {
      send({ jsonrpc: "2.0", id, result: { tools: [TOOL_DESCRIPTOR] } });
      return;
    }
    case "tools/call": {
      if (!params || typeof params !== "object" || typeof params.name !== "string") {
        const detail = JSON.stringify(
          [{ expected: "string", code: "invalid_type", path: ["params", "name"], message: `Invalid input: expected string, received ${typeLabel(params?.name)}` }],
          null,
          2
        );
        sendError(id, -32602, `Invalid tools/call request: ${detail}`);
        return;
      }
      if (params.name !== "sequentialthinking") {
        sendError(id, -32602, `Tool ${params.name} not found`);
        return;
      }
      const checked = validateArgs(params.arguments);
      if (checked.errorText) {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: checked.errorText }], isError: true },
        });
        return;
      }
      send({ jsonrpc: "2.0", id, result: engine.process(checked.data) });
      return;
    }
    default: {
      sendError(id, -32601, "Method not found");
    }
  }
}

let buf = Buffer.alloc(0);

function drainBuffer() {
  while (buf.length > 0) {
    let lead = 0;
    while (lead < buf.length && (buf[lead] === 0x0a || buf[lead] === 0x0d)) lead++;
    if (lead > 0) {
      buf = buf.subarray(lead);
      if (buf.length === 0) break;
    }
    const nl = buf.indexOf(0x0a);
    if (nl === -1) break;
    const firstLine = buf.subarray(0, nl > 0 && buf[nl - 1] === 0x0d ? nl - 1 : nl).toString("utf8");
    if (/^content-length\s*:/i.test(firstLine)) {
      const crlf = buf.indexOf("\r\n\r\n");
      const lf = buf.indexOf("\n\n");
      const sep = crlf !== -1 && (lf === -1 || crlf < lf) ? { idx: crlf, len: 4 } : lf !== -1 ? { idx: lf, len: 2 } : null;
      if (!sep) break;
      const m = buf.subarray(0, sep.idx).toString("utf8").match(/content-length\s*:\s*(\d+)/i);
      if (!m) {
        buf = buf.subarray(sep.idx + sep.len);
        continue;
      }
      const len = Number(m[1]);
      if (buf.length < sep.idx + sep.len + len) break;
      useContentLength = true;
      const payload = buf.subarray(sep.idx + sep.len, sep.idx + sep.len + len).toString("utf8");
      buf = buf.subarray(sep.idx + sep.len + len);
      dispatchJson(payload);
    } else {
      buf = buf.subarray(nl + 1);
      if (firstLine.trim()) dispatchJson(firstLine);
    }
  }
}

function dispatchJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    process.stderr.write(`Transport error: ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }
  handleMessage(parsed);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  drainBuffer();
});
process.stdin.on("end", () => process.exit(0));
process.stderr.write("Sequential Thinking MCP Server running on stdio\n");
