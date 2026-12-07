#!/usr/bin/env node
/**
 * Independent cross-language (Python -> Node ESM) zero-dependency stdio MCP server
 * matching `githejie/mcp-server-calculator` v0.2.1 (`mcp==1.4.1` FastMCP).
 *
 * Uses a pure lexer + recursive-descent parser (no eval / no Function) with
 * tagged Python int/float arithmetic semantics and `math.*` functions.
 */

const SERVER_INFO = { name: "calculator", version: "1.4.1" };
const PROTOCOL_VERSION = "2024-11-05";

const TOOL_DESCRIPTOR = {
  name: "calculate",
  description: "Calculates/evaluates the given expression.",
  inputSchema: {
    properties: {
      expression: { title: "Expression", type: "string" },
    },
    required: ["expression"],
    title: "calculateArguments",
    type: "object",
  },
};

const mkInt = (v) => ({ kind: "int", v: v === 0 ? 0 : v });
const mkFloat = (v) => ({ kind: "float", v });
const isBothInt = (a, b) => a.kind === "int" && b.kind === "int";

function formatPythonNumber(n) {
  if (n.kind === "int") {
    return Object.is(n.v, -0) ? "0" : String(n.v);
  }
  const v = n.v;
  if (Number.isNaN(v)) return "nan";
  if (v === Infinity) return "inf";
  if (v === -Infinity) return "-inf";
  if (Object.is(v, -0)) return "-0.0";
  if (Number.isInteger(v) && Math.abs(v) < 1e16) {
    return `${v}.0`;
  }
  const s = String(v);
  return s.replace(/e([+-])(\d)$/, "e$10$2");
}

function factorial(n) {
  if (n.kind !== "int") throw new Error("'float' object cannot be interpreted as an integer");
  if (n.v < 0) throw new Error("factorial() not defined for negative values");
  if (n.v > 170) throw new Error("math range error");
  let acc = 1;
  for (let i = 2; i <= n.v; i++) acc *= i;
  return mkInt(acc);
}

function gcdTwo(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b !== 0) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a;
}

function checkDomain(v, cond) {
  if (!cond || Number.isNaN(v)) throw new Error("math domain error");
  return mkFloat(v);
}

const MATH_CONSTANTS = Object.assign(Object.create(null), {
  pi: mkFloat(Math.PI),
  e: mkFloat(Math.E),
  tau: mkFloat(2 * Math.PI),
  inf: mkFloat(Infinity),
  nan: mkFloat(NaN),
});

const MATH_FUNCS = Object.assign(Object.create(null), {
  sqrt: ([x]) => checkDomain(Math.sqrt(x.v), x.v >= 0),
  cbrt: ([x]) => mkFloat(Math.cbrt(x.v)),
  sin: ([x]) => mkFloat(Math.sin(x.v)),
  cos: ([x]) => mkFloat(Math.cos(x.v)),
  tan: ([x]) => mkFloat(Math.tan(x.v)),
  asin: ([x]) => checkDomain(Math.asin(x.v), x.v >= -1 && x.v <= 1),
  acos: ([x]) => checkDomain(Math.acos(x.v), x.v >= -1 && x.v <= 1),
  atan: ([x]) => mkFloat(Math.atan(x.v)),
  atan2: ([y, x]) => mkFloat(Math.atan2(y.v, x.v)),
  sinh: ([x]) => mkFloat(Math.sinh(x.v)),
  cosh: ([x]) => mkFloat(Math.cosh(x.v)),
  tanh: ([x]) => mkFloat(Math.tanh(x.v)),
  asinh: ([x]) => mkFloat(Math.asinh(x.v)),
  acosh: ([x]) => checkDomain(Math.acosh(x.v), x.v >= 1),
  atanh: ([x]) => checkDomain(Math.atanh(x.v), x.v > -1 && x.v < 1),
  exp: ([x]) => mkFloat(Math.exp(x.v)),
  expm1: ([x]) => mkFloat(Math.expm1(x.v)),
  log: (args) => {
    if (args.length === 1) return checkDomain(Math.log(args[0].v), args[0].v > 0);
    if (args.length === 2) {
      if (args[0].v <= 0 || args[1].v <= 0 || args[1].v === 1) throw new Error("math domain error");
      return mkFloat(Math.log(args[0].v) / Math.log(args[1].v));
    }
    throw new Error(`log expected at most 2 arguments, got ${args.length}`);
  },
  log10: ([x]) => checkDomain(Math.log10(x.v), x.v > 0),
  log2: ([x]) => checkDomain(Math.log2(x.v), x.v > 0),
  log1p: ([x]) => checkDomain(Math.log1p(x.v), x.v > -1),
  pow: ([x, y]) => {
    if (x.v < 0 && !Number.isInteger(y.v)) throw new Error("math domain error");
    if (x.v === 0 && y.v < 0) throw new Error("math domain error");
    return mkFloat(Math.pow(x.v, y.v));
  },
  fabs: ([x]) => mkFloat(Math.abs(x.v)),
  floor: ([x]) => mkInt(Math.floor(x.v)),
  ceil: ([x]) => mkInt(Math.ceil(x.v)),
  trunc: ([x]) => mkInt(Math.trunc(x.v)),
  degrees: ([x]) => mkFloat(x.v * (180 / Math.PI)),
  radians: ([x]) => mkFloat(x.v * (Math.PI / 180)),
  hypot: (args) => mkFloat(Math.hypot(...args.map((a) => a.v))),
  fmod: ([x, y]) => {
    if (y.v === 0) throw new Error("math domain error");
    return mkFloat(x.v % y.v);
  },
  copysign: ([x, y]) => mkFloat(Object.is(y.v, -0) || y.v < 0 ? -Math.abs(x.v) : Math.abs(x.v)),
  factorial: ([x]) => factorial(x),
  isqrt: ([x]) => {
    if (x.kind !== "int") throw new Error("'float' object cannot be interpreted as an integer");
    if (x.v < 0) throw new Error("isqrt() argument must be nonnegative");
    return mkInt(Math.floor(Math.sqrt(x.v)));
  },
  gcd: (args) => {
    let g = 0;
    for (const a of args) {
      if (a.kind !== "int") throw new Error("'float' object cannot be interpreted as an integer");
      g = gcdTwo(g, a.v);
    }
    return mkInt(g);
  },
});

function syntaxErr() {
  return new Error("invalid syntax (<unknown>, line 1)");
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "*" && src[i + 1] === "*") {
      tokens.push({ t: "op", v: "**" });
      i += 2;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      tokens.push({ t: "op", v: "//" });
      i += 2;
      continue;
    }
    if ("+-*/%(),".includes(ch)) {
      tokens.push({ t: ch === "(" || ch === ")" || ch === "," ? ch : "op", v: ch });
      i++;
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(src[i + 1] ?? ""))) {
      const start = i;
      let isFloat = false;
      while (i < src.length && /[\d_]/.test(src[i])) i++;
      if (src[i] === ".") {
        isFloat = true;
        i++;
        while (i < src.length && /[\d_]/.test(src[i])) i++;
      }
      if (src[i] === "e" || src[i] === "E") {
        isFloat = true;
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        if (!/\d/.test(src[i] ?? "")) throw syntaxErr();
        while (i < src.length && /[\d_]/.test(src[i])) i++;
      }
      const raw = src.slice(start, i).replace(/_/g, "");
      const num = Number(raw);
      if (Number.isNaN(num)) throw syntaxErr();
      tokens.push({ t: "num", v: isFloat ? mkFloat(num) : mkInt(num) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) i++;
      tokens.push({ t: "id", v: src.slice(start, i) });
      continue;
    }
    throw syntaxErr();
  }
  tokens.push({ t: "eof", v: "" });
  return tokens;
}

function evaluateExpression(rawExpr) {
  const normalized = rawExpr.replace(/\^/g, "**").replace(/×/g, "*").replace(/÷/g, "/");
  const tokens = tokenize(normalized);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseAddSub() {
    let left = parseMulDiv();
    while (peek().t === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = next().v;
      const right = parseMulDiv();
      const val = op === "+" ? left.v + right.v : left.v - right.v;
      left = isBothInt(left, right) ? mkInt(val) : mkFloat(val);
    }
    return left;
  }

  function parseMulDiv() {
    let left = parseUnary();
    while (peek().t === "op" && (peek().v === "*" || peek().v === "/" || peek().v === "//" || peek().v === "%")) {
      const op = next().v;
      const right = parseUnary();
      if (op === "*") {
        left = isBothInt(left, right) ? mkInt(left.v * right.v) : mkFloat(left.v * right.v);
      } else if (op === "/") {
        if (right.v === 0) throw new Error("division by zero");
        left = mkFloat(left.v / right.v);
      } else if (op === "//") {
        if (right.v === 0) {
          throw new Error(isBothInt(left, right) ? "integer division or modulo by zero" : "float floor division by zero");
        }
        const q = Math.floor(left.v / right.v);
        left = isBothInt(left, right) ? mkInt(q) : mkFloat(q);
      } else {
        if (right.v === 0) {
          throw new Error(isBothInt(left, right) ? "integer division or modulo by zero" : "float modulo");
        }
        const r = ((left.v % right.v) + right.v) % right.v;
        left = isBothInt(left, right) ? mkInt(r) : mkFloat(r);
      }
    }
    return left;
  }

  function parseUnary() {
    if (peek().t === "op" && peek().v === "-") {
      next();
      const operand = parseUnary();
      return operand.kind === "int" ? mkInt(-operand.v) : mkFloat(-operand.v);
    }
    if (peek().t === "op" && peek().v === "+") {
      next();
      parseUnary();
      throw new Error("Unsupported operation: UnaryOp(op=UAdd())");
    }
    return parsePower();
  }

  function parsePower() {
    const base = parseAtom();
    if (peek().t === "op" && peek().v === "**") {
      next();
      const exp = parseUnary();
      if (base.v === 0 && exp.v < 0) throw new Error("0.0 cannot be raised to a negative power");
      const val = Math.pow(base.v, exp.v);
      return isBothInt(base, exp) && exp.v >= 0 ? mkInt(val) : mkFloat(val);
    }
    return base;
  }

  function parseAtom() {
    const tok = peek();
    if (tok.t === "num") {
      next();
      return tok.v;
    }
    if (tok.t === "(") {
      next();
      const inner = parseAddSub();
      if (peek().t !== ")") throw syntaxErr();
      next();
      return inner;
    }
    if (tok.t === "id") {
      next();
      if (peek().t === "(") {
        next();
        const fn = MATH_FUNCS[tok.v];
        if (!fn) {
          if (Object.hasOwn(MATH_CONSTANTS, tok.v)) {
            throw new Error("'float' object is not callable");
          }
          throw new Error(`Unknown identifier: ${tok.v}`);
        }
        const args = [];
        if (peek().t !== ")") {
          args.push(parseAddSub());
          while (peek().t === ",") {
            next();
            if (peek().t === ")") break;
            args.push(parseAddSub());
          }
        }
        if (peek().t !== ")") throw syntaxErr();
        next();
        return fn(args);
      }
      if (Object.hasOwn(MATH_CONSTANTS, tok.v)) {
        return MATH_CONSTANTS[tok.v];
      }
      throw new Error(`Unknown identifier: ${tok.v}`);
    }
    throw syntaxErr();
  }

  const res = parseAddSub();
  if (peek().t !== "eof") throw syntaxErr();
  return formatPythonNumber(res);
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
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            experimental: {},
            prompts: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            tools: { listChanged: false },
          },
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
    case "resources/list": {
      send({ jsonrpc: "2.0", id, result: { resources: [] } });
      return;
    }
    case "prompts/list": {
      send({ jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    }
    case "tools/call": {
      const toolName = params && typeof params === "object" ? params.name : undefined;
      if (typeof toolName !== "string") {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: missing tool name" } });
        return;
      }
      if (toolName !== "calculate") {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Unknown tool: ${toolName}` }], isError: true },
        });
        return;
      }
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      if (!Object.hasOwn(args, "expression")) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: "Error executing tool calculate: 1 validation error for calculateArguments\nexpression\n  Field required [type=missing, input_value={}, input_type=dict]\n    For further information visit https://errors.pydantic.dev/2.10/v/missing",
              },
            ],
            isError: true,
          },
        });
        return;
      }
      if (typeof args.expression !== "string") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Error executing tool calculate: expression must be a string" }],
            isError: true,
          },
        });
        return;
      }
      try {
        const text = evaluateExpression(args.expression);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Error executing tool calculate: ${detail}` }], isError: true },
        });
      }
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
