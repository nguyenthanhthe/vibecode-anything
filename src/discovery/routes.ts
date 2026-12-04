/**
 * Zero-dependency, linear-time (ReDoS-safe) static route & endpoint extractor.
 *
 * Supports:
 * - JS/TS HTTP routers: Express, Fastify, Hono, Koa (including multiline chains,
 *   TypeScript generic route calls, `.route(path).get().post()`, and Fastify `.route({ method, url })`)
 * - Next.js App Router (`app/**\/route.{ts,js,mts,mjs}`, `app/**\/page.{tsx,jsx,ts,js}`)
 *   and Pages Router (`pages/api/**`, `pages/**` excluding `_app`, `_document`, `_error`)
 * - Python FastAPI & Flask decorators (`@app.get`, `@router.post`, `@bp.delete`, `@app.route(..., methods=[...])`)
 */

import fs from "node:fs";
import path from "node:path";

/** Maximum file size (256 KiB) scanned for route definitions to keep discovery fast and bounded. */
export const MAX_ROUTE_FILE_BYTES = 256 * 1024;

export type RouteKind = "api" | "web";

export interface DiscoveredRoute {
  method: string;
  path: string;
  source: string;
  line?: number;
  kind: RouteKind;
  framework?: string;
}

const VALID_HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "ALL"
]);

const JS_METHOD_MAP: Readonly<Record<string, string>> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  del: "DELETE",
  head: "HEAD",
  options: "OPTIONS",
  all: "ALL"
};

const PY_DIRECT_METHOD_MAP: Readonly<Record<string, string>> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  head: "HEAD",
  options: "OPTIONS"
};

const PY_MULTI_ROUTE_METHODS = new Set(["route", "api_route", "add_api_route"]);

const JS_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const PY_EXTS = new Set([".py"]);

const NON_ROUTER_RECEIVERS = new Set([
  "headers",
  "searchparams",
  "urlsearchparams",
  "params",
  "cookies",
  "localstorage",
  "sessionstorage",
  "storage",
  "map",
  "weakmap",
  "cache",
  "set",
  "weakset",
  "formdata",
  "reflect",
  "object",
  "array",
  "process",
  "fs",
  "path",
  "url",
  "document",
  "window",
  "console",
  "math",
  "json",
  "intl",
  "promise",
  "symbol",
  "env",
  "store",
  "state",
  "config",
  "flags",
  "options",
  "opts",
  "args",
  "argv",
  "query",
  "body",
  "req",
  "request",
  "res",
  "response",
  "ctx",
  "context",
  "reply",
  "meta",
  "registry",
  "redis",
  "db",
  "knex",
  "prisma",
  "mongoose",
  "axios",
  "got",
  "ky",
  "superagent",
  "fetch",
  "http",
  "https",
  "client",
  "httpclient",
  "apiclient"
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "else",
  "do"
]);

const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">"
]);

const NEXT_EXCLUDED_PAGES = new Set(["_app", "_document", "_error", "_middleware"]);
const NEXT_APP_ROUTE_RE = /^(?:src\/)?app\/(?:(.+)\/)?route\.(?:ts|js|mts|mjs)$/;
const NEXT_APP_PAGE_RE = /^(?:src\/)?app\/(?:(.+)\/)?page\.(?:tsx|jsx|ts|js|mts|mjs)$/;
const NEXT_PAGES_RE = /^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js|mts|mjs)$/;
const IGNORED_TEST_FILE_RE = /\.(?:test|spec|stories|d)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/i;

const BINARY_PROBE_BYTES = 8192;
const MAX_ROUTE_PATH_LENGTH = 512;
const MAX_GENERIC_TOKENS = 64;

type JsTokenKind = "ident" | "string" | "template" | "punct" | "other";

interface JsToken {
  kind: JsTokenKind;
  value: string;
  line: number;
}

type PyTokenKind = "ident" | "string" | "punct" | "other";

interface PyToken {
  kind: PyTokenKind;
  value: string;
  line: number;
}

function normalizePosixPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  return normalized.startsWith("/") ? normalized.slice(1) : normalized;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57); // 0-9
}

function isRoutePathLiteral(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ROUTE_PATH_LENGTH) return false;
  if (value !== "*" && !value.startsWith("/")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

function joinRoutePrefix(prefix: string, routePath: string): string {
  if (!prefix) return routePath;
  const cleanPrefix = prefix.endsWith("/") && prefix.length > 1 ? prefix.slice(0, -1) : prefix;
  if (routePath === "/") return cleanPrefix || "/";
  if (routePath.startsWith("/")) {
    return `${cleanPrefix === "/" ? "" : cleanPrefix}${routePath}`;
  }
  return `${cleanPrefix}/${routePath}`;
}

function containsNullByte(text: string): boolean {
  const limit = Math.min(text.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 0) return true;
  }
  return false;
}

/**
 * Safely read a UTF-8 text file up to `maxBytes` (default 256 KiB).
 * Returns `null` for missing, non-regular, oversized, unreadable, or binary files.
 */
export function safeReadTextFile(filePath: string, maxBytes: number = MAX_ROUTE_FILE_BYTES): string | null {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_ROUTE_FILE_BYTES;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > cap) return null;

    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(cap + 1);
    const bytesRead = fs.readSync(fd, buf, 0, cap + 1, 0);
    if (bytesRead > cap) return null;

    const probeLen = Math.min(bytesRead, BINARY_PROBE_BYTES);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return null;
    }

    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function detectJsFrameworkHint(content: string): string {
  // Linear indexOf checks over bounded source string.
  if (content.includes("fastify")) return "fastify";
  if (content.includes("hono")) return "hono";
  if (content.includes("@koa/router") || content.includes("koa-router") || content.includes("from 'koa'") || content.includes('from "koa"') || content.includes("require('koa')") || content.includes('require("koa")')) {
    return "koa";
  }
  if (content.includes("express")) return "express";
  return "http-router";
}

function detectPythonFrameworkHint(content: string, decoratorName: string): string {
  if (content.includes("fastapi") || content.includes("FastAPI") || content.includes("APIRouter")) {
    return "fastapi";
  }
  if (content.includes("flask") || content.includes("Flask") || content.includes("Blueprint")) {
    return "flask";
  }
  return decoratorName === "route" ? "flask" : "fastapi";
}

function canStartJsRegex(prev: JsToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "punct" || prev.kind === "other") {
    return REGEX_PREV_PUNCT.has(prev.value);
  }
  if (prev.kind === "ident") {
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  return false;
}

/**
 * Single-pass O(N) JS/TS tokenizer that skips comments, handles regex literals and
 * template literals without backtracking, and tracks 1-based line numbers.
 */
function tokenizeJsTs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = source.charCodeAt(i);

    // Whitespace
    if (ch === 32 || ch === 9 || ch === 13 || ch === 12 || ch === 11) {
      i++;
      continue;
    }
    if (ch === 10) {
      line++;
      i++;
      continue;
    }

    // Comments or regex literal or division
    if (ch === 47) {
      const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
      if (next === 47) {
        // Line comment //
        i += 2;
        while (i < len && source.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        // Block comment /* ... */
        i += 2;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 10) line++;
          if (c === 42 && i + 1 < len && source.charCodeAt(i + 1) === 47) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (canStartJsRegex(tokens[tokens.length - 1])) {
        // Regex literal /.../flags (cannot span lines)
        const startLine = line;
        i++;
        let inClass = false;
        let closed = false;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 10 || c === 13) break;
          if (c === 92) {
            // Backslash escape
            i += 2;
            continue;
          }
          if (c === 91) {
            inClass = true;
          } else if (c === 93) {
            inClass = false;
          } else if (c === 47 && !inClass) {
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (closed) {
          while (i < len && isIdentStart(source.charCodeAt(i))) i++;
        }
        tokens.push({ kind: "other", value: "/", line: startLine });
        continue;
      }
      tokens.push({ kind: "other", value: "/", line });
      i++;
      continue;
    }

    // Single or double quoted string
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const startLine = line;
      i++;
      let out = "";
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const escaped = source.charCodeAt(i + 1);
          if (escaped === 10) {
            line++;
          } else {
            out += source[i + 1];
          }
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === 10) {
          line++;
          i++;
          break;
        }
        out += source[i];
        i++;
      }
      tokens.push({ kind: "string", value: out, line: startLine });
      continue;
    }

    // Template literal `...`
    if (ch === 96) {
      const startLine = line;
      i++;
      let out = "";
      let hasExpr = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const escaped = source.charCodeAt(i + 1);
          if (escaped === 10) line++;
          else if (!hasExpr) out += source[i + 1];
          i += 2;
          continue;
        }
        if (c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
          // Interpolation ${ ... } — skip balanced braces linearly
          hasExpr = true;
          i += 2;
          let braceDepth = 1;
          while (i < len && braceDepth > 0) {
            const ic = source.charCodeAt(i);
            if (ic === 10) line++;
            else if (ic === 92) {
              i += 2;
              continue;
            } else if (ic === 34 || ic === 39) {
              const q = ic;
              i++;
              while (i < len) {
                const sc = source.charCodeAt(i);
                if (sc === 92) {
                  i += 2;
                  continue;
                }
                if (sc === 10) line++;
                if (sc === q) {
                  i++;
                  break;
                }
                i++;
              }
              continue;
            } else if (ic === 123) {
              braceDepth++;
            } else if (ic === 125) {
              braceDepth--;
            }
            i++;
          }
          continue;
        }
        if (c === 96) {
          i++;
          break;
        }
        if (c === 10) line++;
        if (!hasExpr) out += source[i];
        i++;
      }
      tokens.push({
        kind: hasExpr ? "template" : "string",
        value: hasExpr ? "" : out,
        line: startLine
      });
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }

    // Numbers (consume so `.` in `1.5` is not treated as property access)
    if (ch >= 48 && ch <= 57) {
      const start = i;
      i++;
      while (i < len) {
        const nc = source.charCodeAt(i);
        if ((nc >= 48 && nc <= 57) || nc === 46 || nc === 95 || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122)) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "other", value: source.slice(start, i), line });
      continue;
    }

    // Punctuation relevant to call/object/generic syntax
    const s = source[i];
    if (
      s === "." ||
      s === "(" ||
      s === ")" ||
      s === "{" ||
      s === "}" ||
      s === "[" ||
      s === "]" ||
      s === "," ||
      s === ";" ||
      s === ":" ||
      s === "<" ||
      s === ">"
    ) {
      tokens.push({ kind: "punct", value: s, line });
    } else {
      tokens.push({ kind: "other", value: s, line });
    }
    i++;
  }

  return tokens;
}

/**
 * Optionally skip balanced TypeScript type arguments `<...>` between a method name and `(`.
 * Bounded to `MAX_GENERIC_TOKENS` so malformed `<` comparisons never scan far.
 */
function skipOptionalTypeArgs(tokens: readonly JsToken[], startIndex: number): number {
  if (startIndex >= tokens.length || tokens[startIndex].kind !== "punct" || tokens[startIndex].value !== "<") {
    return startIndex;
  }
  let depth = 0;
  const limit = Math.min(tokens.length, startIndex + MAX_GENERIC_TOKENS);
  for (let idx = startIndex; idx < limit; idx++) {
    const tok = tokens[idx];
    if (tok.kind === "punct") {
      if (tok.value === ";") return startIndex;
      if (tok.value === "<") depth++;
      else if (tok.value === ">") {
        depth--;
        if (depth === 0) return idx + 1;
      }
    }
  }
  return startIndex;
}

function parseFastifyRouteObject(
  tokens: readonly JsToken[],
  openBraceIndex: number
): { methods: string[]; path: string | null } {
  let depth = 0;
  let routePath: string | null = null;
  const methods: string[] = [];

  for (let i = openBraceIndex; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct") {
      if (tok.value === "{") {
        depth++;
        continue;
      }
      if (tok.value === "}") {
        depth--;
        if (depth <= 0) break;
        continue;
      }
    }
    if (depth !== 1) continue;

    if ((tok.kind === "ident" || tok.kind === "string") && i + 2 < tokens.length) {
      const colon = tokens[i + 1];
      if (colon.kind !== "punct" || colon.value !== ":") continue;

      const key = tok.value.toLowerCase();
      const val = tokens[i + 2];
      if ((key === "url" || key === "path") && val.kind === "string" && isRoutePathLiteral(val.value)) {
        routePath = val.value;
      } else if (key === "method") {
        if (val.kind === "string") {
          const upper = val.value.trim().toUpperCase();
          if (VALID_HTTP_METHODS.has(upper)) methods.push(upper);
        } else if (val.kind === "punct" && val.value === "[") {
          for (let j = i + 3; j < tokens.length; j++) {
            const item = tokens[j];
            if (item.kind === "punct" && item.value === "]") break;
            if (item.kind === "string") {
              const upper = item.value.trim().toUpperCase();
              if (VALID_HTTP_METHODS.has(upper)) methods.push(upper);
            }
          }
        }
      }
    }
  }

  return { methods, path: routePath };
}

function isAllowedJsReceiver(prev: JsToken | undefined): boolean {
  if (!prev) return false;
  if (prev.kind === "punct" && (prev.value === ")" || prev.value === "]")) return true;
  if (prev.kind === "ident") {
    return !NON_ROUTER_RECEIVERS.has(prev.value.toLowerCase());
  }
  return false;
}

function extractJsTsRoutes(content: string, relPath: string): DiscoveredRoute[] {
  const tokens = tokenizeJsTs(content);
  const framework = detectJsFrameworkHint(content);
  const routes: DiscoveredRoute[] = [];

  let parenDepth = 0;
  let routeChain: { path: string; baseDepth: number; state: "before_open" | "in_call" | "after_call" | "await_method" } | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Track paren depth for `.route("/path").get(...).post(...)` chains
    if (tok.kind === "punct" && tok.value === "(") {
      if (routeChain && routeChain.state === "before_open" && parenDepth === routeChain.baseDepth) {
        routeChain.state = "in_call";
      }
      parenDepth++;
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      if (routeChain && routeChain.state === "in_call" && parenDepth === routeChain.baseDepth) {
        routeChain.state = "after_call";
      }
      continue;
    }

    if (routeChain && routeChain.state === "after_call" && parenDepth === routeChain.baseDepth) {
      if (tok.kind === "punct" && tok.value === ".") {
        routeChain.state = "await_method";
      } else {
        routeChain = null;
      }
    }

    // Look for `.method(...)` or `.route(...)`
    if (tok.kind !== "punct" || tok.value !== ".") continue;
    const methodTok = tokens[i + 1];
    if (!methodTok || methodTok.kind !== "ident") {
      if (routeChain && routeChain.state === "await_method") routeChain = null;
      continue;
    }

    const receiverTok = i > 0 ? tokens[i - 1] : undefined;
    const methodLower = methodTok.value.toLowerCase();
    const afterGeneric = skipOptionalTypeArgs(tokens, i + 2);
    const openParen = tokens[afterGeneric];

    if (!openParen || openParen.kind !== "punct" || openParen.value !== "(") {
      if (routeChain && routeChain.state === "await_method") routeChain = null;
      continue;
    }

    const firstArg = tokens[afterGeneric + 1];

    // Handle `.route("/path")` (Express/Hono chain) or `.route({ method, url })` (Fastify)
    if (methodLower === "route" && isAllowedJsReceiver(receiverTok)) {
      if (firstArg && firstArg.kind === "string" && isRoutePathLiteral(firstArg.value)) {
        routeChain = {
          path: firstArg.value,
          baseDepth: parenDepth,
          state: "before_open"
        };
      } else if (firstArg && firstArg.kind === "punct" && firstArg.value === "{") {
        const parsed = parseFastifyRouteObject(tokens, afterGeneric + 1);
        if (parsed.path && parsed.methods.length > 0) {
          for (const method of parsed.methods) {
            routes.push({
              method,
              path: parsed.path,
              source: relPath,
              line: methodTok.line,
              kind: "api",
              framework: framework === "http-router" ? "fastify" : framework
            });
          }
        }
        routeChain = null;
      } else {
        routeChain = null;
      }
      continue;
    }

    // Handle HTTP verb method calls: `.get(...)`, `.post(...)`, etc.
    const httpMethod = JS_METHOD_MAP[methodLower];
    if (!httpMethod) {
      if (routeChain && routeChain.state === "await_method") routeChain = null;
      continue;
    }

    if (routeChain && routeChain.state === "await_method" && parenDepth === routeChain.baseDepth) {
      const explicitPath =
        firstArg && firstArg.kind === "string" && isRoutePathLiteral(firstArg.value) ? firstArg.value : null;
      routes.push({
        method: httpMethod,
        path: explicitPath ?? routeChain.path,
        source: relPath,
        line: methodTok.line,
        kind: "api",
        framework
      });
      routeChain.state = "before_open";
      continue;
    }

    if (!isAllowedJsReceiver(receiverTok)) continue;

    if (firstArg && firstArg.kind === "string" && isRoutePathLiteral(firstArg.value)) {
      routes.push({
        method: httpMethod,
        path: firstArg.value,
        source: relPath,
        line: methodTok.line,
        kind: "api",
        framework
      });
    }
  }

  return routes;
}

/**
 * Single-pass O(N) Python tokenizer that skips `#` comments and consumes
 * triple-quoted and single/double-quoted strings cleanly.
 */
function tokenizePython(source: string): PyToken[] {
  const tokens: PyToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = source.charCodeAt(i);

    if (ch === 32 || ch === 9 || ch === 13 || ch === 12) {
      i++;
      continue;
    }
    if (ch === 10) {
      line++;
      i++;
      continue;
    }

    // Line comment #
    if (ch === 35) {
      while (i < len && source.charCodeAt(i) !== 10) i++;
      continue;
    }

    // Optional string prefix (r, u, b, f, rb, br, rf, fr) followed by quote
    let prefixLen = 0;
    if (isIdentStart(ch)) {
      let j = i;
      while (j < len && j - i < 2) {
        const lower = source[j].toLowerCase();
        if (lower === "r" || lower === "u" || lower === "b" || lower === "f") {
          j++;
        } else {
          break;
        }
      }
      if (j > i && j < len && (source.charCodeAt(j) === 34 || source.charCodeAt(j) === 39)) {
        prefixLen = j - i;
      }
    }

    const quotePos = i + prefixLen;
    const quoteChar = quotePos < len ? source.charCodeAt(quotePos) : 0;
    if (quoteChar === 34 || quoteChar === 39) {
      const startLine = line;
      const isTriple =
        quotePos + 2 < len &&
        source.charCodeAt(quotePos + 1) === quoteChar &&
        source.charCodeAt(quotePos + 2) === quoteChar;

      i = quotePos + (isTriple ? 3 : 1);
      let out = "";
      if (isTriple) {
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len) {
            if (source.charCodeAt(i + 1) === 10) line++;
            i += 2;
            continue;
          }
          if (
            c === quoteChar &&
            i + 2 < len &&
            source.charCodeAt(i + 1) === quoteChar &&
            source.charCodeAt(i + 2) === quoteChar
          ) {
            i += 3;
            break;
          }
          if (c === 10) line++;
          i++;
        }
        // Triple-quoted strings are usually docstrings, not route paths.
        tokens.push({ kind: "other", value: '"""', line: startLine });
      } else {
        const isRaw = prefixLen > 0 && source.slice(i - prefixLen - 1, i - 1).toLowerCase().includes("r");
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len && !isRaw) {
            const esc = source.charCodeAt(i + 1);
            if (esc === 10) line++;
            else out += source[i + 1];
            i += 2;
            continue;
          }
          if (c === 92 && i + 1 < len && isRaw) {
            out += source[i] + source[i + 1];
            i += 2;
            continue;
          }
          if (c === quoteChar) {
            i++;
            break;
          }
          if (c === 10) {
            line++;
            i++;
            break;
          }
          out += source[i];
          i++;
        }
        tokens.push({ kind: "string", value: out, line: startLine });
      }
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }

    const s = source[i];
    if (
      s === "@" ||
      s === "." ||
      s === "(" ||
      s === ")" ||
      s === "[" ||
      s === "]" ||
      s === "," ||
      s === "="
    ) {
      tokens.push({ kind: "punct", value: s, line });
    } else {
      tokens.push({ kind: "other", value: s, line });
    }
    i++;
  }

  return tokens;
}

function collectPythonRouterPrefixes(tokens: readonly PyToken[]): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (let i = 0; i + 4 < tokens.length; i++) {
    const varTok = tokens[i];
    const eqTok = tokens[i + 1];
    if (varTok.kind !== "ident" || eqTok.kind !== "punct" || eqTok.value !== "=") continue;

    // Match `router = APIRouter(prefix="/v1")` or `bp = Blueprint("users", __name__, url_prefix="/users")`
    let ctorIdx = i + 2;
    while (
      ctorIdx + 1 < tokens.length &&
      tokens[ctorIdx].kind === "ident" &&
      tokens[ctorIdx + 1].kind === "punct" &&
      tokens[ctorIdx + 1].value === "."
    ) {
      ctorIdx += 2;
    }
    const ctorTok = tokens[ctorIdx];
    const openTok = tokens[ctorIdx + 1];
    if (!ctorTok || ctorTok.kind !== "ident" || !openTok || openTok.kind !== "punct" || openTok.value !== "(") {
      continue;
    }
    if (ctorTok.value !== "APIRouter" && ctorTok.value !== "Blueprint") continue;

    let depth = 0;
    for (let j = ctorIdx + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.kind === "punct" && t.value === "(") {
        depth++;
        continue;
      }
      if (t.kind === "punct" && t.value === ")") {
        depth--;
        if (depth <= 0) break;
        continue;
      }
      if (depth === 1 && t.kind === "ident" && (t.value === "prefix" || t.value === "url_prefix")) {
        const eq = tokens[j + 1];
        const val = tokens[j + 2];
        if (eq && eq.kind === "punct" && eq.value === "=" && val && val.kind === "string" && isRoutePathLiteral(val.value)) {
          prefixes.set(varTok.value, val.value);
          break;
        }
      }
    }
  }
  return prefixes;
}

function extractPythonRoutes(content: string, relPath: string): DiscoveredRoute[] {
  const tokens = tokenizePython(content);
  const prefixes = collectPythonRouterPrefixes(tokens);
  const routes: DiscoveredRoute[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "punct" || tok.value !== "@") continue;

    // Parse dotted decorator target: `@app.get`, `@router.post`, `@api.bp.route`
    const chain: string[] = [];
    let cursor = i + 1;
    if (cursor < tokens.length && tokens[cursor].kind === "ident") {
      chain.push(tokens[cursor].value);
      cursor++;
      while (
        cursor + 1 < tokens.length &&
        tokens[cursor].kind === "punct" &&
        tokens[cursor].value === "." &&
        tokens[cursor + 1].kind === "ident"
      ) {
        chain.push(tokens[cursor + 1].value);
        cursor += 2;
      }
    }

    if (chain.length < 2) continue;
    const openParen = tokens[cursor];
    if (!openParen || openParen.kind !== "punct" || openParen.value !== "(") continue;

    const methodName = chain[chain.length - 1].toLowerCase();
    const directMethod = PY_DIRECT_METHOD_MAP[methodName];
    const isMultiRoute = PY_MULTI_ROUTE_METHODS.has(methodName);
    if (!directMethod && !isMultiRoute) continue;

    // Scan decorator arguments at paren depth 1
    let depth = 0;
    let argIndex = 0;
    let routePath: string | null = null;
    const explicitMethods: string[] = [];
    let endIdx = cursor;

    for (let j = cursor; j < tokens.length; j++) {
      const argTok = tokens[j];
      if (argTok.kind === "punct" && argTok.value === "(") {
        depth++;
        continue;
      }
      if (argTok.kind === "punct" && argTok.value === ")") {
        depth--;
        if (depth <= 0) {
          endIdx = j;
          break;
        }
        continue;
      }
      if (depth !== 1) continue;

      if (argTok.kind === "punct" && argTok.value === ",") {
        argIndex++;
        continue;
      }

      // First positional string argument is the route path
      if (argIndex === 0 && routePath === null && argTok.kind === "string" && isRoutePathLiteral(argTok.value)) {
        routePath = argTok.value;
        continue;
      }

      // Named `path="/..."` or `rule="/..."`
      if (
        argTok.kind === "ident" &&
        (argTok.value === "path" || argTok.value === "rule") &&
        j + 2 < tokens.length &&
        tokens[j + 1].kind === "punct" &&
        tokens[j + 1].value === "=" &&
        tokens[j + 2].kind === "string" &&
        isRoutePathLiteral(tokens[j + 2].value)
      ) {
        routePath = tokens[j + 2].value;
        j += 2;
        continue;
      }

      // Named `methods=["GET", "POST"]` or `methods=("POST",)` or `methods="POST"`
      if (
        isMultiRoute &&
        argTok.kind === "ident" &&
        argTok.value === "methods" &&
        j + 2 < tokens.length &&
        tokens[j + 1].kind === "punct" &&
        tokens[j + 1].value === "="
      ) {
        const rhs = tokens[j + 2];
        if (rhs.kind === "string") {
          const upper = rhs.value.trim().toUpperCase();
          if (VALID_HTTP_METHODS.has(upper)) explicitMethods.push(upper);
          j += 2;
        } else if (rhs.kind === "punct" && (rhs.value === "[" || rhs.value === "(")) {
          const closeBracket = rhs.value === "[" ? "]" : ")";
          let k = j + 3;
          while (k < tokens.length) {
            const item = tokens[k];
            if (item.kind === "punct" && item.value === closeBracket) break;
            if (item.kind === "string") {
              const upper = item.value.trim().toUpperCase();
              if (VALID_HTTP_METHODS.has(upper)) explicitMethods.push(upper);
            }
            k++;
          }
          j = k;
        }
      }
    }

    if (routePath) {
      const receiverName = chain[chain.length - 2];
      const prefix = prefixes.get(receiverName) ?? "";
      const fullPath = joinRoutePrefix(prefix, routePath);
      const framework = detectPythonFrameworkHint(content, methodName);
      const methods = directMethod ? [directMethod] : explicitMethods.length > 0 ? explicitMethods : ["GET"];
      for (const method of methods) {
        routes.push({
          method,
          path: fullPath,
          source: relPath,
          line: tok.line,
          kind: "api",
          framework
        });
      }
    }

    i = endIdx;
  }

  return routes;
}

function normalizeNextSegment(segment: string): string | null {
  // Route groups `(marketing)` and parallel slots `@modal` do not add URL path segments.
  if (segment.startsWith("(") && segment.endsWith(")")) return null;
  if (segment.startsWith("@")) return null;

  // Optional catch-all `[[...slug]]` or catch-all `[...slug]`
  if (segment.startsWith("[[...") && segment.endsWith("]]")) {
    const param = segment.slice(5, -2).trim();
    return param ? `*${param}` : "*";
  }
  if (segment.startsWith("[...") && segment.endsWith("]")) {
    const param = segment.slice(4, -1).trim();
    return param ? `*${param}` : "*";
  }
  // Dynamic segment `[id]`
  if (segment.startsWith("[") && segment.endsWith("]")) {
    const param = segment.slice(1, -1).trim();
    return param ? `:${param}` : ":param";
  }
  return segment;
}

function buildNextAppUrlPath(rawSegmentPath: string | undefined): string | null {
  if (!rawSegmentPath) return "/";
  const parts = rawSegmentPath.split("/").filter(Boolean);
  const urlParts: string[] = [];
  for (const part of parts) {
    // Next.js App Router ignores private folders prefixed with `_`.
    if (part.startsWith("_")) return null;
    const mapped = normalizeNextSegment(part);
    if (mapped) urlParts.push(mapped);
  }
  return urlParts.length === 0 ? "/" : `/${urlParts.join("/")}`;
}

function buildNextPagesUrlPath(segments: readonly string[]): string {
  const mapped: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i === segments.length - 1 && seg === "index") continue;
    const normalized = normalizeNextSegment(seg);
    if (normalized) mapped.push(normalized);
  }
  return mapped.length === 0 ? "/" : `/${mapped.join("/")}`;
}

/**
 * Extract exported Next.js App Router HTTP handler verbs (`GET`, `POST`, etc.)
 * using the linear-time JS/TS tokenizer (ignores comments and string literals).
 */
function extractNextAppExportedMethods(content: string): Array<{ method: string; line: number }> {
  if (Buffer.byteLength(content, "utf8") > MAX_ROUTE_FILE_BYTES || containsNullByte(content)) {
    return [];
  }
  const tokens = tokenizeJsTs(content);
  const found: Array<{ method: string; line: number }> = [];
  const seen = new Set<string>();

  const record = (name: string, line: number): void => {
    if (name !== "ALL" && VALID_HTTP_METHODS.has(name) && !seen.has(name)) {
      seen.add(name);
      found.push({ method: name, line });
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "ident" && tok.value === "export") {
      const next = tokens[i + 1];
      if (!next) continue;

      // `export async function GET(...)`
      if (
        next.kind === "ident" &&
        next.value === "async" &&
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 2].value === "function" &&
        tokens[i + 3]?.kind === "ident"
      ) {
        record(tokens[i + 3].value, tokens[i + 3].line);
        continue;
      }

      // `export function GET(...)` / `export const GET = ...` / `export let GET = ...` / `export var GET = ...`
      if (
        next.kind === "ident" &&
        (next.value === "function" || next.value === "const" || next.value === "let" || next.value === "var") &&
        tokens[i + 2]?.kind === "ident"
      ) {
        record(tokens[i + 2].value, tokens[i + 2].line);
        continue;
      }

      // `export { GET, postHandler as POST }`
      if (next.kind === "punct" && next.value === "{") {
        for (let j = i + 2; j < tokens.length; j++) {
          const inner = tokens[j];
          if (inner.kind === "punct" && inner.value === "}") {
            i = j;
            break;
          }
          if (inner.kind !== "ident") continue;
          if (tokens[j + 1]?.kind === "ident" && tokens[j + 1].value === "as" && tokens[j + 2]?.kind === "ident") {
            record(tokens[j + 2].value, tokens[j + 2].line);
            j += 2;
          } else {
            record(inner.value, inner.line);
          }
        }
        continue;
      }
    }

    // CommonJS fallback: `exports.GET = ...`
    if (
      tok.kind === "ident" &&
      tok.value === "exports" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.kind === "ident"
    ) {
      record(tokens[i + 2].value, tokens[i + 2].line);
    }
  }

  return found;
}

/**
 * Inspect a Next.js Pages Router `pages/api/**` file for explicit `req.method` checks.
 * Falls back to `["ALL"]` when handlers accept any method without a static check.
 */
function extractNextPagesApiMethods(content: string | null): string[] {
  if (!content || Buffer.byteLength(content, "utf8") > MAX_ROUTE_FILE_BYTES || containsNullByte(content)) {
    return ["ALL"];
  }
  const tokens = tokenizeJsTs(content);
  const methods: string[] = [];
  const seen = new Set<string>();

  const addMethod = (raw: string): void => {
    const upper = raw.trim().toUpperCase();
    if (upper !== "ALL" && VALID_HTTP_METHODS.has(upper) && !seen.has(upper)) {
      seen.add(upper);
      methods.push(upper);
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    // Pattern: `.method === "POST"` / `.method == "GET"` / `.method !== "POST"`
    if (tok.kind === "punct" && tok.value === "." && tokens[i + 1]?.kind === "ident" && tokens[i + 1].value === "method") {
      // Look ahead up to 4 tokens for a string HTTP method literal (handles `===`, `!==`, `==`, `!=`)
      for (let j = i + 2; j < Math.min(tokens.length, i + 6); j++) {
        const candidate = tokens[j];
        if (candidate.kind === "punct" && (candidate.value === ";" || candidate.value === ")")) break;
        if (candidate.kind === "string") {
          addMethod(candidate.value);
          break;
        }
      }
    }
    // Pattern: `case "DELETE":` inside `switch (req.method)`
    if (
      tok.kind === "ident" &&
      tok.value === "case" &&
      tokens[i + 1]?.kind === "string" &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2].value === ":"
    ) {
      addMethod(tokens[i + 1].value);
    }
  }

  return methods.length > 0 ? methods : ["ALL"];
}

function dedupeAndSortRoutes(routes: readonly DiscoveredRoute[]): DiscoveredRoute[] {
  const seen = new Set<string>();
  const out: DiscoveredRoute[] = [];
  for (const route of routes) {
    const key = `${route.kind}|${route.method}|${route.path}|${route.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
  }
  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.method !== b.method) return a.method.localeCompare(b.method);
    return a.source.localeCompare(b.source);
  });
  return out;
}

/**
 * Extract HTTP routes statically from JS/TS (Express, Fastify, Hono, Koa) or
 * Python (FastAPI, Flask) source text in linear O(N) time.
 */
export function extractRoutesFromSource(content: string, relPath: string): DiscoveredRoute[] {
  if (!content || typeof content !== "string") return [];
  if (Buffer.byteLength(content, "utf8") > MAX_ROUTE_FILE_BYTES) return [];
  if (containsNullByte(content)) return [];

  const normalizedRel = normalizePosixPath(relPath);
  const ext = path.posix.extname(normalizedRel).toLowerCase();

  let raw: DiscoveredRoute[] = [];
  if (JS_EXTS.has(ext)) {
    raw = extractJsTsRoutes(content, normalizedRel);
  } else if (PY_EXTS.has(ext)) {
    raw = extractPythonRoutes(content, normalizedRel);
  }

  return dedupeAndSortRoutes(raw);
}

/**
 * Extract filesystem-based routes for Next.js App Router (`app/**\/route.*`, `app/**\/page.*`)
 * and Pages Router (`pages/api/**`, `pages/**` excluding `_app`, `_document`, `_error`).
 */
export function extractFileSystemRoutes(
  relPaths: string[],
  readText: (relPath: string) => string | null
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];

  for (const rawPath of relPaths) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const norm = normalizePosixPath(rawPath);
    if (IGNORED_TEST_FILE_RE.test(norm)) continue;

    // 1. Next.js App Router API route handler (`app/**/route.{ts,js,mts,mjs}`)
    const appRouteMatch = NEXT_APP_ROUTE_RE.exec(norm);
    if (appRouteMatch) {
      const urlPath = buildNextAppUrlPath(appRouteMatch[1]);
      if (!urlPath) continue;
      const text = readText(rawPath) ?? (norm !== rawPath ? readText(norm) : null);
      if (!text) continue;
      const exported = extractNextAppExportedMethods(text);
      for (const entry of exported) {
        routes.push({
          method: entry.method,
          path: urlPath,
          source: norm,
          line: entry.line,
          kind: "api",
          framework: "nextjs-app"
        });
      }
      continue;
    }

    // 2. Next.js App Router page (`app/**/page.{tsx,jsx,ts,js}`)
    const appPageMatch = NEXT_APP_PAGE_RE.exec(norm);
    if (appPageMatch) {
      const urlPath = buildNextAppUrlPath(appPageMatch[1]);
      if (!urlPath) continue;
      routes.push({
        method: "GET",
        path: urlPath,
        source: norm,
        kind: "web",
        framework: "nextjs-app"
      });
      continue;
    }

    // 3. Next.js Pages Router (`pages/api/**` and `pages/**`)
    const pagesMatch = NEXT_PAGES_RE.exec(norm);
    if (pagesMatch) {
      const segments = pagesMatch[1].split("/").filter(Boolean);
      if (segments.length === 0) continue;
      if (NEXT_EXCLUDED_PAGES.has(segments[0])) continue;
      if (segments.some((seg) => seg.startsWith("_"))) continue;

      const urlPath = buildNextPagesUrlPath(segments);
      if (segments[0] === "api") {
        const text = readText(rawPath) ?? (norm !== rawPath ? readText(norm) : null);
        const methods = extractNextPagesApiMethods(text);
        for (const method of methods) {
          routes.push({
            method,
            path: urlPath,
            source: norm,
            kind: "api",
            framework: "nextjs-pages"
          });
        }
      } else {
        routes.push({
          method: "GET",
          path: urlPath,
          source: norm,
          kind: "web",
          framework: "nextjs-pages"
        });
      }
    }
  }

  return dedupeAndSortRoutes(routes);
}
