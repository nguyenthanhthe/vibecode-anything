#!/usr/bin/env node
/**
 * Independent zero-dependency stdio MCP server matching
 * `EthanHenrickson/math-mcp` v0.1.3 (22 mathematical tools:
 * Arithmetic, Statistics, and Trigonometric).
 */

const SERVER_INFO = { name: "math", version: "0.1.1" };
const SUPPORTED_PROTOCOLS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DRAFT_07 = "http://json-schema.org/draft-07/schema#";

const numProp = (description) => ({ type: "number", description });
const numArrayProp = (description, minItems) => ({
  type: "array",
  items: { type: "number" },
  ...(minItems !== undefined ? { minItems } : {}),
  description,
});

const objSchema = (properties, required) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
  $schema: DRAFT_07,
});

const okText = (v) => ({ content: [{ type: "text", text: `${v}` }] });
const divByZero = () => ({ isError: true, content: [{ type: "text", text: "Cannot divide by zero" }] });

const typeName = (v) => {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number" && Number.isNaN(v)) return "nan";
  return typeof v;
};

const TOOLS = [
  {
    name: "add",
    description: "Adds two numbers together",
    inputSchema: objSchema(
      { firstNumber: numProp("The first addend"), secondNumber: numProp("The second addend") },
      ["firstNumber", "secondNumber"]
    ),
    run: ({ firstNumber, secondNumber }) => okText(firstNumber + secondNumber),
  },
  {
    name: "subtract",
    description: "Subtracts the second number from the first number",
    inputSchema: objSchema(
      {
        minuend: numProp("The number to subtract from (minuend)"),
        subtrahend: numProp("The number being subtracted (subtrahend)"),
      },
      ["minuend", "subtrahend"]
    ),
    run: ({ minuend, subtrahend }) => okText(minuend - subtrahend),
  },
  {
    name: "multiply",
    description: "Multiplies two numbers together",
    inputSchema: objSchema(
      { firstNumber: numProp("The first number"), secondNumber: numProp("The second number") },
      ["firstNumber", "secondNumber"]
    ),
    run: ({ firstNumber, secondNumber }) => okText(firstNumber * secondNumber),
  },
  {
    name: "division",
    description: "Divides the first number by the second number",
    inputSchema: objSchema(
      {
        numerator: numProp("The number being divided (numerator)"),
        denominator: numProp("The number to divide by (denominator)"),
      },
      ["numerator", "denominator"]
    ),
    run: ({ numerator, denominator }) => (denominator === 0 ? divByZero() : okText(numerator / denominator)),
  },
  {
    name: "sum",
    description: "Adds any number of numbers together",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to sum", 1) }, ["numbers"]),
    run: ({ numbers }) => okText(numbers.reduce((a, b) => a + b, 0)),
  },
  {
    name: "modulo",
    description: "Divides two numbers and returns the remainder",
    inputSchema: objSchema(
      {
        numerator: numProp("The number being divided (numerator)"),
        denominator: numProp("The number to divide by (denominator)"),
      },
      ["numerator", "denominator"]
    ),
    run: ({ numerator, denominator }) => (denominator === 0 ? divByZero() : okText(numerator % denominator)),
  },
  {
    name: "mean",
    description: "Calculates the arithmetic mean of a list of numbers",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to find the mean of", 1) }, ["numbers"]),
    run: ({ numbers }) => okText(numbers.reduce((a, b) => a + b, 0) / numbers.length),
  },
  {
    name: "median",
    description: "Calculates the median of a list of numbers",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to find the median of", 1) }, ["numbers"]),
    run: ({ numbers }) => {
      const sorted = [...numbers].sort((a, b) => a - b);
      const mid = sorted.length / 2;
      const val = sorted.length % 2 !== 0 ? sorted[Math.floor(mid)] : (sorted[mid] + sorted[mid - 1]) / 2;
      return okText(val);
    },
  },
  {
    name: "mode",
    description: "Finds the most common number in a list of numbers",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to find the mode of") }, ["numbers"]),
    run: ({ numbers }) => {
      const freq = new Map();
      let maxFrequency = 0;
      for (const n of numbers) {
        const count = (freq.get(n) ?? 0) + 1;
        freq.set(n, count);
        if (count > maxFrequency) maxFrequency = count;
      }
      const modeResult = [];
      for (const [k, count] of freq.entries()) {
        if (count === maxFrequency) modeResult.push(k);
      }
      return okText(`Entries (${modeResult.join(", ")}) appeared ${maxFrequency} times`);
    },
  },
  {
    name: "min",
    description: "Finds the minimum value from a list of numbers",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to find the minimum of") }, ["numbers"]),
    run: ({ numbers }) => okText(Math.min(...numbers)),
  },
  {
    name: "max",
    description: "Finds the maximum value from a list of numbers",
    inputSchema: objSchema({ numbers: numArrayProp("Array of numbers to find the maximum of") }, ["numbers"]),
    run: ({ numbers }) => okText(Math.max(...numbers)),
  },
  {
    name: "floor",
    description: "Rounds a number down to the nearest integer",
    inputSchema: objSchema({ number: numProp("The number to round down") }, ["number"]),
    run: ({ number }) => okText(Math.floor(number)),
  },
  {
    name: "ceiling",
    description: "Rounds a number up to the nearest integer",
    inputSchema: objSchema({ number: numProp("The number to round up") }, ["number"]),
    run: ({ number }) => okText(Math.ceil(number)),
  },
  {
    name: "round",
    description: "Rounds a number to the nearest integer",
    inputSchema: objSchema({ number: numProp("The number to round") }, ["number"]),
    run: ({ number }) => okText(Math.round(number)),
  },
  {
    name: "sin",
    description: "Calculates the sine of a number in radians",
    inputSchema: objSchema({ number: numProp("The number in radians to find the sine of") }, ["number"]),
    run: ({ number }) => okText(Math.sin(number)),
  },
  {
    name: "arcsin",
    description: "Calculates the arcsine (in radians) of a number",
    inputSchema: objSchema({ number: numProp("The number to find the arcsine of") }, ["number"]),
    run: ({ number }) => okText(Math.asin(number)),
  },
  {
    name: "cos",
    description: "Calculates the cosine of a number in radians",
    inputSchema: objSchema({ number: numProp("The number in radians to find the cosine of") }, ["number"]),
    run: ({ number }) => okText(Math.cos(number)),
  },
  {
    name: "arccos",
    description: "Calculates the arccosine (in radians) of a number",
    inputSchema: objSchema({ number: numProp("The number to find the arccosine of") }, ["number"]),
    run: ({ number }) => okText(Math.acos(number)),
  },
  {
    name: "tan",
    description: "Calculates the tangent of a number in radians",
    inputSchema: objSchema({ number: numProp("The number in radians to find the tangent of") }, ["number"]),
    run: ({ number }) => okText(Math.tan(number)),
  },
  {
    name: "arctan",
    description: "Calculates the arctangent (in radians) of a number",
    inputSchema: objSchema({ number: numProp("The number to find the arctangent of") }, ["number"]),
    run: ({ number }) => okText(Math.atan(number)),
  },
  {
    name: "radiansToDegrees",
    description: "Converts a radian value to its equivalent in degrees",
    inputSchema: objSchema({ number: numProp("The number in radians to convert to degrees") }, ["number"]),
    run: ({ number }) => okText(number * (180 / Math.PI)),
  },
  {
    name: "degreesToRadians",
    description: "Converts a degree value to its equivalent in radians",
    inputSchema: objSchema({ number: numProp("The number in degrees to convert to radians") }, ["number"]),
    run: ({ number }) => okText(number * (Math.PI / 180)),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
const TOOL_DESCRIPTORS = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

function validateToolArgs(tool, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const issues = [];
  for (const key of tool.inputSchema.required) {
    const spec = tool.inputSchema.properties[key];
    const val = Object.hasOwn(args, key) ? args[key] : undefined;
    if (spec.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        const received = typeName(val);
        issues.push({
          code: "invalid_type",
          expected: "number",
          received,
          path: [key],
          message: val === undefined ? "Required" : `Expected number, received ${received}`,
        });
      }
    } else if (spec.type === "array") {
      if (!Array.isArray(val)) {
        const received = typeName(val);
        issues.push({
          code: "invalid_type",
          expected: "array",
          received,
          path: [key],
          message: val === undefined ? "Required" : `Expected array, received ${received}`,
        });
      } else {
        if (typeof spec.minItems === "number" && val.length < spec.minItems) {
          issues.push({
            code: "too_small",
            minimum: spec.minItems,
            type: "array",
            inclusive: true,
            exact: false,
            message: `Array must contain at least ${spec.minItems} element(s)`,
            path: [key],
          });
        }
        val.forEach((item, idx) => {
          if (typeof item !== "number" || !Number.isFinite(item)) {
            const received = typeName(item);
            issues.push({
              code: "invalid_type",
              expected: "number",
              received,
              path: [key, idx],
              message: `Expected number, received ${received}`,
            });
          }
        });
      }
    }
  }
  if (issues.length > 0) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `MCP error -32602: Input validation error: Invalid arguments for tool ${tool.name}: ${JSON.stringify(issues, null, 2)}`,
        },
      ],
    };
  }
  return null;
}

let useContentLength = false;

function send(msg) {
  const body = JSON.stringify(msg);
  if (useContentLength) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  } else {
    process.stdout.write(body + "\n");
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return;
  }
  if (!Object.hasOwn(msg, "id")) return;
  const { id, method, params } = msg;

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
      send({ jsonrpc: "2.0", id, result: { tools: TOOL_DESCRIPTORS } });
      return;
    }
    case "tools/call": {
      if (!params || typeof params !== "object" || typeof params.name !== "string") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: JSON.stringify(
              [{ expected: "string", code: "invalid_type", path: ["params", "name"], message: `Invalid input: expected string, received ${typeName(params?.name)}` }],
              null,
              2
            ),
          },
        });
        return;
      }
      const tool = TOOL_MAP.get(params.name);
      if (!tool) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `MCP error -32602: Tool ${params.name} not found` }],
            isError: true,
          },
        });
        return;
      }
      const invalid = validateToolArgs(tool, params.arguments);
      if (invalid) {
        send({ jsonrpc: "2.0", id, result: invalid });
        return;
      }
      send({ jsonrpc: "2.0", id, result: tool.run(params.arguments) });
      return;
    }
    default: {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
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
  } catch {
    return;
  }
  handleMessage(parsed);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  drainBuffer();
});
process.stdin.on("end", () => process.exit(0));
process.stderr.write("MCP Server running in stdio mode\n");
