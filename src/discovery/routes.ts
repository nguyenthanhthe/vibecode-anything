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

export type StreamHintKind = "sse" | "ndjson" | "websocket";

export interface DiscoveredRoute {
  method: string;
  path: string;
  source: string;
  line?: number;
  kind: RouteKind;
  framework?: string;
}

export interface DiscoveredStreamHint {
  kind: StreamHintKind;
  pattern: string;
  path?: string;
  source: string;
  line?: number;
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

const JS_METHOD_MAP: ReadonlyMap<string, string> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["del", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"],
  ["all", "ALL"]
]);

const PY_DIRECT_METHOD_MAP: ReadonlyMap<string, string> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"]
]);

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

const MAX_ROUTE_PATH_LENGTH = 512;
const MAX_GENERIC_TOKENS = 64;
const MAX_METHOD_LIST_TOKENS = 32;
const MAX_UNCLOSED_EXPORT_TOKENS = 64;

const ROUTE_QUERY_SECRET_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;
const ROUTE_URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]{0,24}:\/\/)([^@\s"'`<>/?#]{1,512})(@)/gi;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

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

function stripLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sanitizeRoutePath(routePath: string): string {
  let out = routePath;
  if (out.includes("://")) {
    out = out.replace(ROUTE_URL_USERINFO_RE, "$1[REDACTED]$3");
  }
  if (out.includes("?") || out.includes("&")) {
    out = out.replace(ROUTE_QUERY_SECRET_RE, "$1[REDACTED]");
  }
  return out;
}

function containsNullByte(text: string): boolean {
  return text.indexOf("\0") !== -1;
}

/**
 * Compute O(N) matching closer indices for balanced punctuation (`{`/`}`, `(`/`)`, `[`/`]`).
 * Returns an Int32Array where `match[openIdx] = closeIdx`, or `-1` when unclosed.
 */
function computeMatchingClosers(
  tokens: ReadonlyArray<{ kind: string; value: string }>,
  openChar: string,
  closeChar: string
): Int32Array {
  const match = new Int32Array(tokens.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "punct") continue;
    if (tok.value === openChar) {
      stack.push(i);
    } else if (tok.value === closeChar && stack.length > 0) {
      const openIdx = stack.pop()!;
      match[openIdx] = i;
    }
  }
  return match;
}

/**
 * Safely read a UTF-8 text file up to `maxBytes` (default 256 KiB).
 * Returns `null` for missing, non-regular, oversized, unreadable, or binary files.
 */
export function safeReadTextFile(filePath: string, maxBytes: number = MAX_ROUTE_FILE_BYTES): string | null {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return null;
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_ROUTE_FILE_BYTES;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > cap) return null;

    const buf = Buffer.allocUnsafe(cap + 1);
    const bytesRead = fs.readSync(fd, buf, 0, cap + 1, 0);
    if (bytesRead > cap) return null;

    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return null;

    return stripLeadingBom(slice.toString("utf8"));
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
    if (ch === 32 || ch === 9 || ch === 12 || ch === 11) {
      i++;
      continue;
    }
    if (ch === 13) {
      line++;
      i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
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
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 10 || c === 13) break;
          i++;
        }
        continue;
      }
      if (next === 42) {
        // Block comment /* ... */
        i += 2;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            continue;
          }
          if (c === 10) {
            line++;
            i++;
            continue;
          }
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
            // Backslash escape (cannot escape a line terminator)
            if (i + 1 >= len) {
              i++;
              break;
            }
            const nextChar = source.charCodeAt(i + 1);
            if (nextChar === 10 || nextChar === 13) {
              i++;
              break;
            }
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
          if (escaped === 13) {
            line++;
            i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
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
        if (c === 13) {
          line++;
          i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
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
          if (escaped === 13) {
            line++;
            i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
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
            if (ic === 13) {
              line++;
              i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
              continue;
            }
            if (ic === 10) {
              line++;
              i++;
              continue;
            }
            if (ic === 92) {
              i += 2;
              continue;
            }
            if (ic === 34 || ic === 39) {
              const q = ic;
              i++;
              while (i < len) {
                const sc = source.charCodeAt(i);
                if (sc === 92) {
                  i += 2;
                  continue;
                }
                if (sc === 13) {
                  line++;
                  i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
                  break;
                }
                if (sc === 10) {
                  line++;
                  i++;
                  break;
                }
                if (sc === q) {
                  i++;
                  break;
                }
                i++;
              }
              continue;
            }
            if (ic === 123) {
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
        if (c === 13) {
          line++;
          i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
          if (!hasExpr) out += "\n";
          continue;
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
  openBraceIndex: number,
  matchingBrace: Int32Array,
  matchingBracket: Int32Array
): { methods: string[]; path: string | null } {
  const closeBraceIndex = matchingBrace[openBraceIndex];
  if (closeBraceIndex <= openBraceIndex) {
    return { methods: [], path: null };
  }

  let routePath: string | null = null;
  const methods: string[] = [];

  for (let i = openBraceIndex + 1; i < closeBraceIndex; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === "{") {
      const nestedClose = matchingBrace[i];
      if (nestedClose > i && nestedClose < closeBraceIndex) {
        i = nestedClose;
        continue;
      }
      break;
    }

    if ((tok.kind === "ident" || tok.kind === "string") && i + 2 < closeBraceIndex) {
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
          const closeBracket = matchingBracket[i + 2];
          const listEnd =
            closeBracket > i + 2
              ? Math.min(closeBracket, i + 3 + MAX_METHOD_LIST_TOKENS)
              : Math.min(closeBraceIndex, i + 3 + MAX_METHOD_LIST_TOKENS);
          for (let j = i + 3; j < listEnd; j++) {
            const item = tokens[j];
            if (item.kind === "punct" && item.value === "]") break;
            if (item.kind === "string") {
              const upper = item.value.trim().toUpperCase();
              if (VALID_HTTP_METHODS.has(upper)) methods.push(upper);
            }
          }
          if (closeBracket > i + 2 && closeBracket < closeBraceIndex) {
            i = closeBracket;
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
  // Every JS/TS route path requires a string or template literal; skip tokenizing quote-free files.
  if (!content.includes('"') && !content.includes("'") && !content.includes("`")) {
    return [];
  }
  const tokens = tokenizeJsTs(content);
  const matchingBrace = computeMatchingClosers(tokens, "{", "}");
  const matchingBracket = computeMatchingClosers(tokens, "[", "]");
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
          path: sanitizeRoutePath(firstArg.value),
          baseDepth: parenDepth,
          state: "before_open"
        };
      } else if (firstArg && firstArg.kind === "punct" && firstArg.value === "{") {
        const parsed = parseFastifyRouteObject(tokens, afterGeneric + 1, matchingBrace, matchingBracket);
        if (parsed.path && parsed.methods.length > 0) {
          const safePath = sanitizeRoutePath(parsed.path);
          for (const method of parsed.methods) {
            routes.push({
              method,
              path: safePath,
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
    const httpMethod = JS_METHOD_MAP.get(methodLower);
    if (!httpMethod) {
      if (routeChain && routeChain.state === "await_method") routeChain = null;
      continue;
    }

    if (routeChain && routeChain.state === "await_method" && parenDepth === routeChain.baseDepth) {
      const explicitPath =
        firstArg && firstArg.kind === "string" && isRoutePathLiteral(firstArg.value)
          ? sanitizeRoutePath(firstArg.value)
          : null;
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
        path: sanitizeRoutePath(firstArg.value),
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

    if (ch === 32 || ch === 9 || ch === 12) {
      i++;
      continue;
    }
    if (ch === 13) {
      line++;
      i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (ch === 10) {
      line++;
      i++;
      continue;
    }

    // Line comment #
    if (ch === 35) {
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 10 || c === 13) break;
        i++;
      }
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
            const esc = source.charCodeAt(i + 1);
            if (esc === 13) {
              line++;
              i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
              continue;
            }
            if (esc === 10) line++;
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
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            continue;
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
            if (esc === 13) {
              line++;
              i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
              continue;
            }
            if (esc === 10) line++;
            else out += source[i + 1];
            i += 2;
            continue;
          }
          if (c === 92 && i + 1 < len && isRaw) {
            const esc = source.charCodeAt(i + 1);
            if (esc === 13) {
              line++;
              i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
              continue;
            }
            if (esc === 10) {
              line++;
              i += 2;
              continue;
            }
            out += source[i] + source[i + 1];
            i += 2;
            continue;
          }
          if (c === quoteChar) {
            i++;
            break;
          }
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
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

function collectPythonRouterPrefixes(
  tokens: readonly PyToken[],
  matchingParen: Int32Array
): Map<string, string> {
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

    const closeIdx = matchingParen[ctorIdx + 1];
    if (closeIdx <= ctorIdx + 1) continue;

    for (let j = ctorIdx + 2; j < closeIdx; j++) {
      const t = tokens[j];
      if (t.kind === "punct" && t.value === "(") {
        const nestedClose = matchingParen[j];
        if (nestedClose > j && nestedClose < closeIdx) {
          j = nestedClose;
          continue;
        }
        break;
      }
      if (t.kind === "ident" && (t.value === "prefix" || t.value === "url_prefix") && j + 2 < closeIdx) {
        const eq = tokens[j + 1];
        const val = tokens[j + 2];
        if (eq && eq.kind === "punct" && eq.value === "=" && val && val.kind === "string" && isRoutePathLiteral(val.value)) {
          prefixes.set(varTok.value, sanitizeRoutePath(val.value));
          break;
        }
      }
    }
  }
  return prefixes;
}

function extractPythonRoutes(content: string, relPath: string): DiscoveredRoute[] {
  const tokens = tokenizePython(content);
  const matchingParen = computeMatchingClosers(tokens, "(", ")");
  const matchingBracket = computeMatchingClosers(tokens, "[", "]");
  const prefixes = collectPythonRouterPrefixes(tokens, matchingParen);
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
    const directMethod = PY_DIRECT_METHOD_MAP.get(methodName);
    const isMultiRoute = PY_MULTI_ROUTE_METHODS.has(methodName);
    if (!directMethod && !isMultiRoute) continue;

    const closeIdx = matchingParen[cursor];
    if (closeIdx <= cursor) continue;

    // Scan decorator arguments at paren depth 1 in strict O(N) by jumping nested `(...)` in O(1)
    let argIndex = 0;
    let routePath: string | null = null;
    const explicitMethods: string[] = [];

    for (let j = cursor + 1; j < closeIdx; j++) {
      const argTok = tokens[j];
      if (argTok.kind === "punct" && argTok.value === "(") {
        const nestedClose = matchingParen[j];
        if (nestedClose > j && nestedClose < closeIdx) {
          j = nestedClose;
          continue;
        }
        break;
      }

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
        j + 2 < closeIdx &&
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
        j + 2 < closeIdx &&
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
          const matched = rhs.value === "[" ? matchingBracket[j + 2] : matchingParen[j + 2];
          const listEnd =
            matched > j + 2
              ? Math.min(matched, j + 3 + MAX_METHOD_LIST_TOKENS)
              : Math.min(closeIdx, j + 3 + MAX_METHOD_LIST_TOKENS);
          for (let k = j + 3; k < listEnd; k++) {
            const item = tokens[k];
            if (item.kind === "punct" && item.value === closeBracket) break;
            if (item.kind === "string") {
              const upper = item.value.trim().toUpperCase();
              if (VALID_HTTP_METHODS.has(upper)) explicitMethods.push(upper);
            }
          }
          j = matched > j + 2 && matched < closeIdx ? matched : listEnd - 1;
        }
      }
    }

    if (routePath) {
      const receiverName = chain[chain.length - 2];
      const prefix = prefixes.get(receiverName) ?? "";
      const fullPath = sanitizeRoutePath(joinRoutePrefix(prefix, routePath));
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
      i = closeIdx;
    }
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
    if (part === "." || part === "..") return null;
    // Next.js App Router ignores private folders prefixed with `_`.
    if (part.startsWith("_")) return null;
    const mapped = normalizeNextSegment(part);
    if (mapped) urlParts.push(mapped);
  }
  return urlParts.length === 0 ? "/" : `/${urlParts.join("/")}`;
}

function buildNextPagesUrlPath(segments: readonly string[]): string | null {
  const mapped: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "." || seg === "..") return null;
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
  const tokens = tokenizeJsTs(stripLeadingBom(content));
  const matchingBrace = computeMatchingClosers(tokens, "{", "}");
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
        const closeBrace = matchingBrace[i + 1];
        const end =
          closeBrace > i + 1
            ? closeBrace
            : Math.min(tokens.length, i + 2 + MAX_UNCLOSED_EXPORT_TOKENS);
        for (let j = i + 2; j < end; j++) {
          const inner = tokens[j];
          if (inner.kind === "punct" && inner.value === "}") break;
          if (inner.kind !== "ident") continue;
          if (
            j + 2 < end &&
            tokens[j + 1]?.kind === "ident" &&
            tokens[j + 1].value === "as" &&
            tokens[j + 2]?.kind === "ident"
          ) {
            record(tokens[j + 2].value, tokens[j + 2].line);
            j += 2;
          } else {
            record(inner.value, inner.line);
          }
        }
        if (closeBrace > i + 1) i = closeBrace;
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
  const tokens = tokenizeJsTs(stripLeadingBom(content));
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

  const cleanContent = stripLeadingBom(content);
  const normalizedRel = normalizePosixPath(relPath);
  const ext = path.posix.extname(normalizedRel).toLowerCase();

  let raw: DiscoveredRoute[] = [];
  if (JS_EXTS.has(ext)) {
    raw = extractJsTsRoutes(cleanContent, normalizedRel);
  } else if (PY_EXTS.has(ext)) {
    raw = extractPythonRoutes(cleanContent, normalizedRel);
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
    if (CONTROL_CHAR_RE.test(rawPath) || WINDOWS_DRIVE_PREFIX_RE.test(rawPath.trim())) continue;
    const norm = normalizePosixPath(rawPath);
    if (!norm || norm.split("/").includes("..")) continue;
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
      if (segments.some((seg) => seg.startsWith("_") || seg === "." || seg === "..")) continue;

      const urlPath = buildNextPagesUrlPath(segments);
      if (!urlPath) continue;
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

const STREAM_SSE_MIMES: ReadonlyArray<string> = ["text/event-stream"];
const STREAM_NDJSON_MIMES: ReadonlyArray<string> = [
  "application/x-ndjson",
  "application/ndjson",
  "application/jsonl",
  "application/json-seq"
];
const HEADER_SETTER_METHODS = new Set(["setheader", "set", "header"]);

function classifyStreamMime(raw: string): "sse" | "ndjson" | null {
  const lower = raw.toLowerCase();
  for (const mime of STREAM_SSE_MIMES) {
    if (lower.includes(mime)) return "sse";
  }
  for (const mime of STREAM_NDJSON_MIMES) {
    if (lower.includes(mime)) return "ndjson";
  }
  return null;
}

function extractStreamPathCandidate(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isRoutePathLiteral(trimmed)) {
    return sanitizeRoutePath(trimmed);
  }
  if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return sanitizeRoutePath(parsed.pathname || "/");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findObjectPropertyStringValue(
  tokens: readonly JsToken[],
  braceOpenIdx: number,
  braceCloseIdx: number,
  matchingBrace: Int32Array,
  matchingParen: Int32Array,
  propNames: ReadonlySet<string>
): string | undefined {
  for (let i = braceOpenIdx + 1; i < braceCloseIdx; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === "{") {
      const nestedClose = matchingBrace[i];
      if (nestedClose > i && nestedClose < braceCloseIdx) {
        i = nestedClose;
        continue;
      }
      break;
    }
    if (tok.kind === "punct" && tok.value === "(") {
      const nestedClose = matchingParen[i];
      if (nestedClose > i && nestedClose < braceCloseIdx) {
        i = nestedClose;
        continue;
      }
      break;
    }
    if (
      (tok.kind === "ident" || tok.kind === "string") &&
      propNames.has(tok.value.toLowerCase()) &&
      i + 2 < braceCloseIdx &&
      tokens[i + 1].kind === "punct" &&
      tokens[i + 1].value === ":"
    ) {
      const valTok = tokens[i + 2];
      if (valTok.kind === "string" || valTok.kind === "template") {
        return valTok.value;
      }
    }
  }
  return undefined;
}

function findStreamContentTypeInHeaderObject(
  tokens: readonly JsToken[],
  braceOpenIdx: number,
  braceCloseIdx: number,
  matchingBrace: Int32Array,
  matchingParen: Int32Array
): "sse" | "ndjson" | null {
  const raw = findObjectPropertyStringValue(
    tokens,
    braceOpenIdx,
    braceCloseIdx,
    matchingBrace,
    matchingParen,
    new Set(["content-type"])
  );
  return raw ? classifyStreamMime(raw) : null;
}

function extractJsTsStreamHints(content: string, relPath: string): DiscoveredStreamHint[] {
  const tokens = tokenizeJsTs(content);
  const matchingParen = computeMatchingClosers(tokens, "(", ")");
  const matchingBrace = computeMatchingClosers(tokens, "{", "}");
  const hints: DiscoveredStreamHint[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // 1. `new WebSocketServer(...)` / `new ws.WebSocketServer(...)` / `new ws.Server(...)` / `new WebSocket(...)` / `new EventSource(...)` / `new Response(..., { headers: { "content-type": ... } })`
    if (tok.kind === "ident" && tok.value === "new") {
      let cursor = i + 1;
      const chain: string[] = [];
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
      if (cursor < tokens.length && tokens[cursor].kind === "punct" && tokens[cursor].value === "<") {
        let depth = 1;
        cursor++;
        let steps = 0;
        while (cursor < tokens.length && depth > 0 && steps < MAX_GENERIC_TOKENS) {
          const gt = tokens[cursor];
          if (gt.kind === "punct" && gt.value === "<") depth++;
          else if (gt.kind === "punct" && gt.value === ">") depth--;
          cursor++;
          steps++;
        }
      }
      const openParen = tokens[cursor];
      if (!openParen || openParen.kind !== "punct" || openParen.value !== "(") continue;
      const closeParen = matchingParen[cursor];
      if (closeParen <= cursor) continue;

      const ctorName = chain[chain.length - 1];
      const fullCtor = chain.join(".");
      if (ctorName === "WebSocketServer" || fullCtor === "ws.Server") {
        let wsPath: string | undefined;
        for (let j = cursor + 1; j < closeParen; j++) {
          if (tokens[j].kind === "punct" && tokens[j].value === "{") {
            const closeBrace = matchingBrace[j];
            if (closeBrace > j && closeBrace < closeParen) {
              const rawPath = findObjectPropertyStringValue(
                tokens,
                j,
                closeBrace,
                matchingBrace,
                matchingParen,
                new Set(["path"])
              );
              if (rawPath) wsPath = extractStreamPathCandidate(rawPath);
              break;
            }
          }
        }
        hints.push({
          kind: "websocket",
          pattern: "new WebSocketServer",
          ...(wsPath ? { path: wsPath } : {}),
          source: relPath,
          line: tok.line
        });
        continue;
      }
      if (ctorName === "WebSocket") {
        const firstArg = tokens[cursor + 1];
        const wsPath =
          firstArg && (firstArg.kind === "string" || firstArg.kind === "template")
            ? extractStreamPathCandidate(firstArg.value)
            : undefined;
        hints.push({
          kind: "websocket",
          pattern: "new WebSocket",
          ...(wsPath ? { path: wsPath } : {}),
          source: relPath,
          line: tok.line
        });
        continue;
      }
      if (ctorName === "EventSource") {
        const firstArg = tokens[cursor + 1];
        const ssePath =
          firstArg && (firstArg.kind === "string" || firstArg.kind === "template")
            ? extractStreamPathCandidate(firstArg.value)
            : undefined;
        hints.push({
          kind: "sse",
          pattern: "new EventSource",
          ...(ssePath ? { path: ssePath } : {}),
          source: relPath,
          line: tok.line
        });
        continue;
      }
      if (ctorName === "Response") {
        for (let j = cursor + 1; j < closeParen; j++) {
          if (
            (tokens[j].kind === "ident" || tokens[j].kind === "string") &&
            tokens[j].value.toLowerCase() === "headers" &&
            j + 2 < closeParen &&
            tokens[j + 1].kind === "punct" &&
            tokens[j + 1].value === ":" &&
            tokens[j + 2].kind === "punct" &&
            tokens[j + 2].value === "{"
          ) {
            const closeHdr = matchingBrace[j + 2];
            if (closeHdr > j + 2 && closeHdr < closeParen) {
              const mimeKind = findStreamContentTypeInHeaderObject(
                tokens,
                j + 2,
                closeHdr,
                matchingBrace,
                matchingParen
              );
              if (mimeKind) {
                hints.push({
                  kind: mimeKind,
                  pattern: "Response(content-type)",
                  source: relPath,
                  line: tok.line
                });
              }
              break;
            }
          }
        }
        continue;
      }
    }

    // 2. Method calls: `<receiver>.<method>(...)`
    if (
      tok.kind === "ident" &&
      i + 3 < tokens.length &&
      tokens[i + 1].kind === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2].kind === "ident"
    ) {
      const receiver = tok.value.toLowerCase();
      const methodRaw = tokens[i + 2].value;
      const method = methodRaw.toLowerCase();
      let parenIdx = i + 3;
      if (parenIdx < tokens.length && tokens[parenIdx].kind === "punct" && tokens[parenIdx].value === "<") {
        let depth = 1;
        parenIdx++;
        let steps = 0;
        while (parenIdx < tokens.length && depth > 0 && steps < MAX_GENERIC_TOKENS) {
          if (tokens[parenIdx].kind === "punct" && tokens[parenIdx].value === "<") depth++;
          else if (tokens[parenIdx].kind === "punct" && tokens[parenIdx].value === ">") depth--;
          parenIdx++;
          steps++;
        }
      }
      if (parenIdx >= tokens.length || tokens[parenIdx].kind !== "punct" || tokens[parenIdx].value !== "(") {
        continue;
      }
      const closeParen = matchingParen[parenIdx];
      if (closeParen <= parenIdx) continue;

      // 2a. `<router>.ws("/path", ...)`
      if (method === "ws" && !NON_ROUTER_RECEIVERS.has(receiver)) {
        const firstArg = tokens[parenIdx + 1];
        if (firstArg && (firstArg.kind === "string" || firstArg.kind === "template") && isRoutePathLiteral(firstArg.value)) {
          hints.push({
            kind: "websocket",
            pattern: ".ws()",
            path: sanitizeRoutePath(firstArg.value),
            source: relPath,
            line: tok.line
          });
        }
        continue;
      }

      // 2b. Fastify route `{ websocket: true }`
      if (JS_METHOD_MAP.has(method) && !NON_ROUTER_RECEIVERS.has(receiver)) {
        const firstArg = tokens[parenIdx + 1];
        if (firstArg && (firstArg.kind === "string" || firstArg.kind === "template") && isRoutePathLiteral(firstArg.value)) {
          for (let j = parenIdx + 2; j < closeParen; j++) {
            if (tokens[j].kind === "punct" && tokens[j].value === "{") {
              const closeOpts = matchingBrace[j];
              if (closeOpts > j && closeOpts < closeParen) {
                for (let k = j + 1; k + 2 < closeOpts; k++) {
                  if (
                    (tokens[k].kind === "ident" || tokens[k].kind === "string") &&
                    tokens[k].value === "websocket" &&
                    tokens[k + 1].kind === "punct" &&
                    tokens[k + 1].value === ":" &&
                    tokens[k + 2].kind === "ident" &&
                    tokens[k + 2].value === "true"
                  ) {
                    hints.push({
                      kind: "websocket",
                      pattern: "websocket: true",
                      path: sanitizeRoutePath(firstArg.value),
                      source: relPath,
                      line: tok.line
                    });
                    break;
                  }
                }
                j = closeOpts;
                continue;
              }
            }
            if (tokens[j].kind === "punct" && tokens[j].value === "(") {
              const nestedClose = matchingParen[j];
              if (nestedClose > j && nestedClose < closeParen) j = nestedClose;
              else break;
            }
          }
        }
      }

      // 2c. `<res>.writeHead(status, { "content-type": "<stream-mime>" })`
      if (method === "writehead") {
        for (let j = parenIdx + 1; j < closeParen; j++) {
          if (tokens[j].kind === "punct" && tokens[j].value === "{") {
            const closeBrace = matchingBrace[j];
            if (closeBrace > j && closeBrace < closeParen) {
              const mimeKind = findStreamContentTypeInHeaderObject(
                tokens,
                j,
                closeBrace,
                matchingBrace,
                matchingParen
              );
              if (mimeKind) {
                hints.push({
                  kind: mimeKind,
                  pattern: "writeHead(content-type)",
                  source: relPath,
                  line: tok.line
                });
              }
              break;
            }
          }
        }
        continue;
      }

      // 2d. `<res>.setHeader("content-type", "<stream-mime>")` / `.set(...)` / `.header(...)`
      if (HEADER_SETTER_METHODS.has(method) && parenIdx + 3 < closeParen) {
        const arg1 = tokens[parenIdx + 1];
        const comma = tokens[parenIdx + 2];
        const arg2 = tokens[parenIdx + 3];
        if (
          arg1.kind === "string" &&
          arg1.value.toLowerCase() === "content-type" &&
          comma.kind === "punct" &&
          comma.value === "," &&
          (arg2.kind === "string" || arg2.kind === "template")
        ) {
          const mimeKind = classifyStreamMime(arg2.value);
          if (mimeKind) {
            hints.push({
              kind: mimeKind,
              pattern: `${methodRaw}(content-type)`,
              source: relPath,
              line: tok.line
            });
          }
        }
        continue;
      }

      // 2e. `<reply>.type("text/event-stream")`
      if (method === "type" && parenIdx + 1 < closeParen) {
        const arg1 = tokens[parenIdx + 1];
        if (
          (arg1.kind === "string" || arg1.kind === "template") &&
          (parenIdx + 2 === closeParen || (tokens[parenIdx + 2].kind === "punct" && tokens[parenIdx + 2].value === ","))
        ) {
          const mimeKind = classifyStreamMime(arg1.value);
          if (mimeKind) {
            hints.push({
              kind: mimeKind,
              pattern: "type(content-type)",
              source: relPath,
              line: tok.line
            });
          }
        }
      }
    }
  }

  return hints;
}

function extractPythonStreamHints(content: string, relPath: string): DiscoveredStreamHint[] {
  const tokens = tokenizePython(content);
  const matchingParen = computeMatchingClosers(tokens, "(", ")");
  const hints: DiscoveredStreamHint[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === "@") {
      let cursor = i + 1;
      const chain: string[] = [];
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
      const openParen = tokens[cursor];
      if (chain.length >= 2 && chain[chain.length - 1] === "websocket" && openParen?.kind === "punct" && openParen.value === "(") {
        const closeParen = matchingParen[cursor];
        const firstArg = closeParen > cursor ? tokens[cursor + 1] : undefined;
        const wsPath = firstArg?.kind === "string" && isRoutePathLiteral(firstArg.value) ? sanitizeRoutePath(firstArg.value) : undefined;
        hints.push({
          kind: "websocket",
          pattern: "@websocket",
          ...(wsPath ? { path: wsPath } : {}),
          source: relPath,
          line: tok.line
        });
      }
      continue;
    }

    if (tok.kind === "ident" && tok.value === "EventSourceResponse" && tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
      hints.push({
        kind: "sse",
        pattern: "EventSourceResponse",
        source: relPath,
        line: tok.line
      });
      continue;
    }

    if (tok.kind === "ident" && tok.value === "StreamingResponse" && tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
      const closeParen = matchingParen[i + 1];
      if (closeParen > i + 1) {
        for (let j = i + 2; j + 2 < closeParen; j++) {
          if (
            tokens[j].kind === "ident" &&
            tokens[j].value === "media_type" &&
            tokens[j + 1].kind === "punct" &&
            tokens[j + 1].value === "=" &&
            tokens[j + 2].kind === "string"
          ) {
            const mimeKind = classifyStreamMime(tokens[j + 2].value);
            if (mimeKind) {
              hints.push({
                kind: mimeKind,
                pattern: "StreamingResponse(media_type)",
                source: relPath,
                line: tok.line
              });
            }
            break;
          }
        }
      }
      continue;
    }

    if (
      tok.kind === "ident" &&
      tok.value === "websockets" &&
      i + 3 < tokens.length &&
      tokens[i + 1].kind === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2].kind === "ident" &&
      tokens[i + 2].value === "serve" &&
      tokens[i + 3].kind === "punct" &&
      tokens[i + 3].value === "("
    ) {
      hints.push({
        kind: "websocket",
        pattern: "websockets.serve",
        source: relPath,
        line: tok.line
      });
    }
  }

  return hints;
}

function dedupeAndSortStreamHints(hints: readonly DiscoveredStreamHint[]): DiscoveredStreamHint[] {
  const seen = new Set<string>();
  const out: DiscoveredStreamHint[] = [];
  for (const h of hints) {
    const key = `${h.kind}|${h.pattern}|${h.path ?? ""}|${h.source}|${h.line ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    if ((a.path ?? "") !== (b.path ?? "")) return (a.path ?? "").localeCompare(b.path ?? "");
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    return (a.line ?? 0) - (b.line ?? 0);
  });
  return out;
}

/**
 * Statically extract live stream (SSE/NDJSON) and WebSocket usage hints from JS/TS or Python
 * source text in linear O(N) time, ignoring comments, regex literals, and bare parser strings.
 */
export function extractStreamHintsFromSource(content: string, sourceFile: string): DiscoveredStreamHint[] {
  if (!content || typeof content !== "string") return [];
  if (Buffer.byteLength(content, "utf8") > MAX_ROUTE_FILE_BYTES) return [];
  if (containsNullByte(content)) return [];

  const cleanContent = stripLeadingBom(content);
  const normalizedRel = normalizePosixPath(sourceFile);
  const ext = path.posix.extname(normalizedRel).toLowerCase();

  let raw: DiscoveredStreamHint[] = [];
  if (JS_EXTS.has(ext) || !ext) {
    raw = extractJsTsStreamHints(cleanContent, normalizedRel);
  } else if (PY_EXTS.has(ext)) {
    raw = extractPythonStreamHints(cleanContent, normalizedRel);
  }

  return dedupeAndSortStreamHints(raw);
}
