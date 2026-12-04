import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders, redactHeaders } from "./trace.js";
import type {
  Diagnostic,
  HttpResponseObservation,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonSchema
} from "../core/types.js";

const CURL_MAX_INVARIANTS = 50;
const MAX_JSON_SCHEMA_DEPTH = 16;
const MAX_JSON_SCHEMA_KEYS = 200;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const EXTRA_SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  "x-csrf-token",
  "x-xsrf-token",
  "csrf-token"
]);

const SHORT_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "s", "S", "L", "i", "I", "k", "v", "f", "G", "g", "N", "O", "4", "6", "0"
]);
const SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "X", "H", "d", "u", "U", "b", "A", "e", "o", "w", "m", "x", "c", "F", "T"
]);

const LONG_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--compressed",
  "--silent",
  "--show-error",
  "--location",
  "--location-trusted",
  "--include",
  "--head",
  "--insecure",
  "--verbose",
  "--fail",
  "--fail-with-body",
  "--get",
  "--globoff",
  "--raw",
  "--no-buffer",
  "--remote-name",
  "--ipv4",
  "--ipv6",
  "--http1.0",
  "--http1.1",
  "--http2",
  "--http3",
  "--tr-encoding",
  "--tcp-nodelay",
  "--no-keepalive"
]);

const LONG_SKIP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--referer",
  "--output",
  "--write-out",
  "--max-time",
  "--connect-timeout",
  "--proxy",
  "--cookie-jar",
  "--resolve",
  "--cacert",
  "--cert",
  "--key",
  "--retry",
  "--retry-delay",
  "--interface",
  "--ciphers",
  "--tls-max",
  "--proto",
  "--max-redirs",
  "--upload-file"
]);

export interface ParsedCurlRequest {
  method: string;
  url: string;
  origin: string;
  pathname: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  redactedSecrets: boolean;
}

interface InternalParsedCurl {
  request: ParsedCurlRequest;
  runtimeHeaders: Record<string, string>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isCurlSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return isSensitiveHeader(lower) || EXTRA_SENSITIVE_HEADERS.has(lower);
}

function stripSensitiveHeaders(headers: Record<string, string> | undefined): {
  safe: Record<string, string>;
  redacted: boolean;
} {
  if (!isObject(headers)) return { safe: {}, redacted: false };
  const candidate: Record<string, string> = {};
  let redacted = false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (isCurlSensitiveHeader(key)) {
      redacted = true;
      continue;
    }
    candidate[key] = String(rawVal);
  }
  const safe = redactHeaders(candidate, "strip");
  if (Object.keys(safe).length < Object.keys(candidate).length) {
    redacted = true;
  }
  return { safe, redacted };
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function isCurlCommandToken(token: string | undefined): boolean {
  if (!token) return false;
  const base = path.posix.basename(token.replace(/\\/g, "/")).toLowerCase();
  return base === "curl" || base === "curl.exe";
}

function decodeAnsiCEscape(text: string, startIndex: number): { char: string; nextIndex: number } {
  const ch = text[startIndex];
  if (ch === undefined) return { char: "\\", nextIndex: startIndex };
  switch (ch) {
    case "n": return { char: "\n", nextIndex: startIndex + 1 };
    case "r": return { char: "\r", nextIndex: startIndex + 1 };
    case "t": return { char: "\t", nextIndex: startIndex + 1 };
    case "'": return { char: "'", nextIndex: startIndex + 1 };
    case '"': return { char: '"', nextIndex: startIndex + 1 };
    case "\\": return { char: "\\", nextIndex: startIndex + 1 };
    case "b": return { char: "\b", nextIndex: startIndex + 1 };
    case "f": return { char: "\f", nextIndex: startIndex + 1 };
    case "v": return { char: "\v", nextIndex: startIndex + 1 };
    case "a": return { char: "\x07", nextIndex: startIndex + 1 };
    case "e":
    case "E": return { char: "\x1b", nextIndex: startIndex + 1 };
    case "x": {
      const m = /^[0-9a-fA-F]{1,2}/.exec(text.slice(startIndex + 1));
      if (m) {
        return { char: String.fromCharCode(parseInt(m[0], 16)), nextIndex: startIndex + 1 + m[0].length };
      }
      return { char: "\\x", nextIndex: startIndex + 1 };
    }
    case "u": {
      const m = /^[0-9a-fA-F]{1,4}/.exec(text.slice(startIndex + 1));
      if (m) {
        return { char: String.fromCharCode(parseInt(m[0], 16)), nextIndex: startIndex + 1 + m[0].length };
      }
      return { char: "\\u", nextIndex: startIndex + 1 };
    }
    case "U": {
      const m = /^[0-9a-fA-F]{1,8}/.exec(text.slice(startIndex + 1));
      if (m) {
        const code = parseInt(m[0], 16);
        if (code <= 0x10ffff) {
          return { char: String.fromCodePoint(code), nextIndex: startIndex + 1 + m[0].length };
        }
      }
      return { char: "\\U", nextIndex: startIndex + 1 };
    }
    default: {
      if (ch >= "0" && ch <= "7") {
        const m = /^[0-7]{1,3}/.exec(text.slice(startIndex));
        if (m) {
          return { char: String.fromCharCode(parseInt(m[0], 8) & 0xff), nextIndex: startIndex + m[0].length };
        }
      }
      return { char: `\\${ch}`, nextIndex: startIndex + 1 };
    }
  }
}

/**
 * Single-pass shell tokenizer that joins POSIX (`\`) and Windows cmd (`^`) line
 * continuations, splits multi-command scripts on unquoted `;`, `&&`, `||`, `|`,
 * and newlines, and decodes `'...'`, `"..."`, `$'...'`, and cmd `^"...^"` quotes.
 */
function tokenizeShellCommands(rawText: string): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const commands: string[][] = [];
  let currentCmd: string[] = [];
  let currentTok = "";
  let inToken = false;

  const flushToken = (): void => {
    if (inToken) {
      currentCmd.push(currentTok);
      currentTok = "";
      inToken = false;
    }
  };

  const flushCommand = (): void => {
    flushToken();
    if (currentCmd.length > 0) {
      commands.push(currentCmd);
      currentCmd = [];
    }
  };

  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    // Comments (only when not mid-token)
    if (!inToken && ch === "#") {
      while (i < len && text[i] !== "\n") i += 1;
      continue;
    }

    // POSIX line continuation: `\` + `\r?\n`
    if (ch === "\\") {
      if (text[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (i + 1 < len) {
        currentTok += text[i + 1];
        inToken = true;
        i += 2;
        continue;
      }
      currentTok += "\\";
      inToken = true;
      i += 1;
      continue;
    }

    // Windows cmd line continuation: `^` + `[ \t]*\r?\n`
    if (ch === "^") {
      let k = i + 1;
      while (k < len && (text[k] === " " || text[k] === "\t")) k += 1;
      if (text[k] === "\n") {
        i = k + 1;
        continue;
      }
      if (text[k] === "\r" && text[k + 1] === "\n") {
        i = k + 2;
        continue;
      }
      // Chrome DevTools "Copy as cURL (cmd)" caret-quoted string: `^"...^"`
      if (text[i + 1] === '"') {
        inToken = true;
        i += 2;
        while (i < len) {
          if (text.startsWith('^\\^"', i)) {
            currentTok += '"';
            i += 4;
            continue;
          }
          if (text[i] === "^" && text[i + 1] === '"') {
            i += 2;
            break;
          }
          if (text[i] === "^") {
            let ck = i + 1;
            while (ck < len && (text[ck] === " " || text[ck] === "\t")) ck += 1;
            if (text[ck] === "\n") {
              i = ck + 1;
              continue;
            }
            if (text[ck] === "\r" && text[ck + 1] === "\n") {
              i = ck + 2;
              continue;
            }
            if (i + 1 < len) {
              currentTok += text[i + 1];
              i += 2;
              continue;
            }
          }
          currentTok += text[i];
          i += 1;
        }
        continue;
      }
    }

    // Command boundary separators (outside quotes)
    if (ch === "\n" || ch === "\r") {
      flushCommand();
      i += 1;
      continue;
    }
    if (ch === ";") {
      flushCommand();
      i += 1;
      continue;
    }
    if (ch === "&" && text[i + 1] === "&") {
      flushCommand();
      i += 2;
      continue;
    }
    if (ch === "|") {
      flushCommand();
      i += text[i + 1] === "|" ? 2 : 1;
      continue;
    }

    // Horizontal whitespace
    if (ch === " " || ch === "\t") {
      flushToken();
      i += 1;
      continue;
    }

    // ANSI-C quoting: `$'...'`
    if (ch === "$" && text[i + 1] === "'") {
      inToken = true;
      i += 2;
      while (i < len && text[i] !== "'") {
        if (text[i] === "\\") {
          const decoded = decodeAnsiCEscape(text, i + 1);
          currentTok += decoded.char;
          i = decoded.nextIndex;
        } else {
          currentTok += text[i];
          i += 1;
        }
      }
      if (i < len && text[i] === "'") i += 1;
      continue;
    }

    // Single quotes: `'...'`
    if (ch === "'") {
      inToken = true;
      i += 1;
      while (i < len && text[i] !== "'") {
        currentTok += text[i];
        i += 1;
      }
      if (i < len && text[i] === "'") i += 1;
      continue;
    }

    // Double quotes: `"..."`
    if (ch === '"') {
      inToken = true;
      i += 1;
      while (i < len && text[i] !== '"') {
        if (text[i] === "\\") {
          if (text[i + 1] === "\n") {
            i += 2;
            continue;
          }
          if (text[i + 1] === "\r" && text[i + 2] === "\n") {
            i += 3;
            continue;
          }
          const next = text[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            currentTok += next;
            i += 2;
            continue;
          }
        }
        currentTok += text[i];
        i += 1;
      }
      if (i < len && text[i] === '"') i += 1;
      continue;
    }

    // Ordinary character
    currentTok += ch;
    inToken = true;
    i += 1;
  }

  flushCommand();
  return commands;
}

function encodeDataUrlencodePart(raw: string): string {
  const eqIdx = raw.indexOf("=");
  if (eqIdx === 0) {
    return encodeURIComponent(raw.slice(1));
  }
  if (eqIdx > 0) {
    const key = raw.slice(0, eqIdx);
    const val = raw.slice(eqIdx + 1);
    return `${key}=${encodeURIComponent(val)}`;
  }
  return encodeURIComponent(raw);
}

function parseSingleCurlTokens(tokens: readonly string[]): InternalParsedCurl | null {
  if (tokens.length < 2 || !isCurlCommandToken(tokens[0])) {
    return null;
  }

  let explicitMethod: string | null = null;
  let isHead = false;
  let useGet = false;
  let hasData = false;
  let hasJsonFlag = false;
  let hasFormFlag = false;
  let rawUrl = "";
  let redactedSecrets = false;

  const dataParts: string[] = [];
  const rawHeaders: Record<string, string> = {};
  let basicUser: string | null = null;
  let cookieFlagVal: string | null = null;
  let afterDoubleDash = false;

  const applyHeader = (headerLine: string): void => {
    const colonIdx = headerLine.indexOf(":");
    if (colonIdx <= 0) return;
    const name = headerLine.slice(0, colonIdx).trim();
    const value = headerLine.slice(colonIdx + 1).trim();
    if (!name) return;
    if (isCurlSensitiveHeader(name)) {
      redactedSecrets = true;
    }
    if (value === "") {
      deleteHeaderCaseInsensitive(rawHeaders, name);
      return;
    }
    setHeaderCaseInsensitive(rawHeaders, name, value);
  };

  let idx = 1;
  const takeNext = (): string | undefined => {
    if (idx + 1 < tokens.length) {
      idx += 1;
      return tokens[idx];
    }
    return undefined;
  };

  for (; idx < tokens.length; idx += 1) {
    const arg = tokens[idx];

    if (afterDoubleDash) {
      if (!rawUrl && /^https?:\/\//i.test(arg)) rawUrl = arg;
      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    // Long options (`--...`)
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
      const inlineVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;
      const getVal = (): string | undefined => (inlineVal !== undefined ? inlineVal : takeNext());

      if (flag === "--request") {
        const val = getVal();
        if (val && val.trim()) explicitMethod = val.trim().toUpperCase();
        continue;
      }
      if (flag === "--header") {
        const val = getVal();
        if (val !== undefined) applyHeader(val);
        continue;
      }
      if (flag === "--data" || flag === "--data-raw" || flag === "--data-binary" || flag === "--data-ascii") {
        const val = getVal();
        if (val !== undefined) {
          dataParts.push(val);
          hasData = true;
        }
        continue;
      }
      if (flag === "--data-urlencode") {
        const val = getVal();
        if (val !== undefined) {
          dataParts.push(encodeDataUrlencodePart(val));
          hasData = true;
        }
        continue;
      }
      if (flag === "--json") {
        const val = getVal();
        if (val !== undefined) {
          dataParts.push(val);
          hasData = true;
          hasJsonFlag = true;
        }
        continue;
      }
      if (flag === "--get") {
        useGet = true;
        continue;
      }
      if (flag === "--head") {
        isHead = true;
        continue;
      }
      if (flag === "--user") {
        const val = getVal();
        if (val !== undefined) {
          basicUser = val;
          redactedSecrets = true;
        }
        continue;
      }
      if (flag === "--proxy-user" || flag === "--oauth2-bearer") {
        const val = getVal();
        if (val !== undefined) redactedSecrets = true;
        continue;
      }
      if (flag === "--cookie") {
        const val = getVal();
        if (val !== undefined) {
          cookieFlagVal = val;
          redactedSecrets = true;
        }
        continue;
      }
      if (flag === "--user-agent") {
        const val = getVal();
        if (val !== undefined && val.trim()) {
          setHeaderCaseInsensitive(rawHeaders, "User-Agent", val);
        }
        continue;
      }
      if (flag === "--url") {
        const val = getVal();
        if (val && val.trim()) rawUrl = val.trim();
        continue;
      }
      if (flag === "--form" || flag === "--form-string") {
        getVal();
        hasFormFlag = true;
        continue;
      }
      if (LONG_BOOL_FLAGS.has(flag)) {
        continue;
      }
      if (LONG_SKIP_VALUE_FLAGS.has(flag)) {
        getVal();
        continue;
      }
      // Unknown long option: skip without consuming a positional URL
      continue;
    }

    // Short options (`-X`, `-sSL`, `-XPOST`, etc.)
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const c = arg[j];
        if (SHORT_BOOL_FLAGS.has(c)) {
          if (c === "I") isHead = true;
          if (c === "G") useGet = true;
          continue;
        }
        if (SHORT_VALUE_FLAGS.has(c)) {
          const val = j + 1 < arg.length ? arg.slice(j + 1) : takeNext();
          if (val !== undefined) {
            if (c === "X") {
              if (val.trim()) explicitMethod = val.trim().toUpperCase();
            } else if (c === "H") {
              applyHeader(val);
            } else if (c === "d") {
              dataParts.push(val);
              hasData = true;
            } else if (c === "u") {
              basicUser = val;
              redactedSecrets = true;
            } else if (c === "U") {
              redactedSecrets = true;
            } else if (c === "b") {
              cookieFlagVal = val;
              redactedSecrets = true;
            } else if (c === "A") {
              if (val.trim()) setHeaderCaseInsensitive(rawHeaders, "User-Agent", val);
            } else if (c === "F") {
              hasFormFlag = true;
            }
          }
          break;
        }
        // Unknown short flag char: stop parsing this flag cluster
        break;
      }
      continue;
    }

    // Positional URL argument (`http://` or `https://`)
    if (!rawUrl && /^https?:\/\//i.test(arg)) {
      rawUrl = arg;
    }
  }

  if (!rawUrl) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return null;
  }

  // Strip URL userinfo (`https://user:pass@host`)
  let urlUserinfoAuth: string | null = null;
  if (parsedUrl.username || parsedUrl.password) {
    redactedSecrets = true;
    try {
      const decUser = decodeURIComponent(parsedUrl.username);
      const decPass = decodeURIComponent(parsedUrl.password);
      urlUserinfoAuth = `${decUser}:${decPass}`;
    } catch {
      urlUserinfoAuth = `${parsedUrl.username}:${parsedUrl.password}`;
    }
    parsedUrl.username = "";
    parsedUrl.password = "";
  }

  // Resolve HTTP method
  let method: string;
  if (explicitMethod) {
    method = explicitMethod;
  } else if (useGet) {
    method = "GET";
  } else if (isHead) {
    method = "HEAD";
  } else if (hasData || hasFormFlag) {
    method = "POST";
  } else {
    method = "GET";
  }

  // Collect and sanitize URL query params (and `-G -d` data params)
  const safeSearchParams = new URLSearchParams();
  const safeQuery: Record<string, string> = {};

  const addQueryParam = (rawKey: string, rawVal: string): void => {
    const key = rawKey.trim();
    if (!key) return;
    if (isSensitiveQueryParam(key)) {
      redactedSecrets = true;
      return;
    }
    safeSearchParams.append(rawKey, rawVal);
    safeQuery[rawKey] = rawVal;
  };

  for (const [k, v] of parsedUrl.searchParams.entries()) {
    addQueryParam(k, v);
  }

  let body: unknown = undefined;
  if (hasData) {
    const joinedData = dataParts.join("&");
    if (useGet) {
      const dataParams = new URLSearchParams(joinedData);
      for (const [k, v] of dataParams.entries()) {
        addQueryParam(k, v);
      }
    } else {
      const trimmedBody = joinedData.trim();
      if (trimmedBody.length > 0) {
        try {
          body = JSON.parse(trimmedBody);
        } catch {
          body = joinedData;
        }
      } else {
        body = joinedData;
      }
    }
  }

  if (hasJsonFlag && !hasHeaderCaseInsensitive(rawHeaders, "content-type")) {
    setHeaderCaseInsensitive(rawHeaders, "content-type", "application/json");
  }

  const { safe: safeHeaders, redacted: headersRedacted } = stripSensitiveHeaders(rawHeaders);
  if (headersRedacted) redactedSecrets = true;

  // Ephemeral runtime headers for live probing ONLY — NEVER persisted!
  const runtimeHeaders: Record<string, string> = { ...rawHeaders };
  const authCreds = basicUser ?? urlUserinfoAuth;
  if (authCreds !== null && !hasHeaderCaseInsensitive(runtimeHeaders, "authorization")) {
    const encoded = Buffer.from(authCreds, "utf8").toString("base64");
    setHeaderCaseInsensitive(runtimeHeaders, "Authorization", `Basic ${encoded}`);
  }
  if (cookieFlagVal !== null && cookieFlagVal.includes("=") && !hasHeaderCaseInsensitive(runtimeHeaders, "cookie")) {
    setHeaderCaseInsensitive(runtimeHeaders, "Cookie", cookieFlagVal);
  }

  const pathname = parsedUrl.pathname || "/";
  const origin = parsedUrl.origin;
  const serializedSearch = safeSearchParams.toString();
  const sanitizedUrl = `${origin}${pathname}${serializedSearch ? `?${serializedSearch}` : ""}`;

  return {
    request: {
      method,
      url: sanitizedUrl,
      origin,
      pathname,
      query: safeQuery,
      headers: safeHeaders,
      body,
      redactedSecrets
    },
    runtimeHeaders
  };
}

function parseCurlCommandsInternal(text: string): InternalParsedCurl[] {
  const commandTokenLists = tokenizeShellCommands(text);
  const parsed: InternalParsedCurl[] = [];
  for (const tokens of commandTokenLists) {
    if (!isCurlCommandToken(tokens[0])) continue;
    const item = parseSingleCurlTokens(tokens);
    if (item) parsed.push(item);
  }
  return parsed;
}

export function isCurlCommandText(text: unknown): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  return parseCurlCommandsInternal(text).length > 0;
}

export function parseCurlCommands(text: string): ParsedCurlRequest[] {
  if (typeof text !== "string" || !text.trim()) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "cURL input is empty or not a string");
  }
  const items = parseCurlCommandsInternal(text);
  if (items.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "No valid cURL commands with HTTP(S) URLs found");
  }
  return items.map((item) => item.request);
}

function synthesizeSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= MAX_JSON_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length ? synthesizeSchema(value[0], depth + 1) : {} };
  }
  if (isObject(value)) {
    const entries = Object.entries(value).slice(0, MAX_JSON_SCHEMA_KEYS);
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      properties[k] = synthesizeSchema(v, depth + 1);
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

async function fetchJson(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const upperMethod = method.toUpperCase();
  const canHaveBody = upperMethod !== "GET" && upperMethod !== "HEAD";
  const serializedBody =
    !canHaveBody || body === undefined || body === null
      ? undefined
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
  try {
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: serializedBody,
      signal: ctrl.signal
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // ignore non-JSON body
    }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(t);
  }
}

function buildProbeUrl(baseUrl: string, pathname: string, query: Record<string, string>): string {
  const normalizedBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
  const baseObj = new URL(normalizedBase);
  baseObj.username = "";
  baseObj.password = "";
  const basePath = baseObj.pathname.replace(/\/$/, "");
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const url = new URL(baseObj.origin);
  url.pathname = `${basePath}${cleanPath}` || "/";
  for (const [k, v] of Object.entries(query)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

function sanitizeBaseUrl(rawBase: string): string {
  try {
    const normalized = /^https?:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`;
    const u = new URL(normalized);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const basePath = u.pathname.replace(/\/+$/, "");
    return `${u.origin}${basePath}`;
  } catch {
    return "";
  }
}

function slugify(text: string, fallback = "root"): string {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = slugify(base, "inv");
  if (!id.startsWith("inv-")) id = `inv-${id}`;
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let n = 2;
  while (used.has(`${id}-${n}`)) n += 1;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function validateInvariantsOrThrow(invariants: Invariant[]): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: { name: "curl", domains: ["api"], sources: [{ id: "src-1", kind: "curl", ref: "inline", meta: {} }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  };
  const res = validateContract(contract);
  if (!res.ok) {
    const err = res.errors[0];
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `curl ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

export async function ingestCurl(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError("TARGET_MISSING", "cURL ingestor requires --source <file.curl-or-curl-command>");
  }

  const cwd = options.cwd || process.cwd();
  const rawSource = options.source;
  const trimmedSource = rawSource.trim();
  let rawText = "";
  let isFileSource = false;

  if (!/[\r\n]/.test(trimmedSource)) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    let isRegularFile = false;
    try {
      isRegularFile = fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile();
    } catch {
      isRegularFile = false;
    }
    if (isRegularFile) {
      isFileSource = true;
      try {
        rawText = fs.readFileSync(candidatePath, "utf8");
      } catch (err: unknown) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Failed to read cURL file ${trimmedSource}: ${errorMessage(err)}`);
      }
    }
  }

  if (!isFileSource) {
    if (!isCurlCommandText(rawSource)) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        "Source is neither an existing file nor valid cURL command text"
      );
    }
    rawText = rawSource;
  }

  const parsedEntries = parseCurlCommandsInternal(rawText);
  if (parsedEntries.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "No valid cURL commands with HTTP(S) URLs found");
  }

  const includeMutating = options.includeMutating === true;
  const offline = options.offline === true;
  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const baseUrlOverride =
    typeof options.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : "";
  const timeoutMs = typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = deps.fetchJson || fetchJson;

  const warnings: Diagnostic[] = [];
  const filtered: InternalParsedCurl[] = [];
  let skippedMutatingCount = 0;

  for (const entry of parsedEntries) {
    if (!SAFE_METHODS.has(entry.request.method) && !includeMutating) {
      skippedMutatingCount += 1;
      continue;
    }
    filtered.push(entry);
  }

  if (skippedMutatingCount > 0) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Skipped ${skippedMutatingCount} mutating cURL request(s) (POST/PUT/PATCH/DELETE); pass includeMutating: true to include them.`,
      details: { skippedMutatingCount }
    });
  }

  let selected = filtered;
  if (filtered.length > CURL_MAX_INVARIANTS) {
    selected = filtered.slice(0, CURL_MAX_INVARIANTS);
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `cURL input exceeded maximum of ${CURL_MAX_INVARIANTS} emitted invariants; remaining requests were skipped.`
    });
  }

  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];
  const firstOrigin = parsedEntries[0]?.request.origin || "";
  const anyRedactedSecrets = parsedEntries.some((entry) => entry.request.redactedSecrets);

  for (const entry of selected) {
    const req = entry.request;
    const probeHeaders = mergeHeaders(entry.runtimeHeaders, globalHeaders);
    const persistedHeaders = stripSensitiveHeaders(mergeHeaders(req.headers, globalHeaders)).safe;
    const probeUrl = baseUrlOverride ? buildProbeUrl(baseUrlOverride, req.pathname, req.query) : req.url;

    let observed: HttpResponseObservation | null = null;
    let probeFailed: unknown = null;

    if (!offline) {
      try {
        observed = await doFetch(probeUrl, {
          method: req.method,
          headers: probeHeaders,
          body: req.body,
          timeoutMs
        });
      } catch (err: unknown) {
        probeFailed = err;
      }
    }

    const expected: InvariantExpected = {};
    if (observed) {
      expected.status = observed.status;
      if (observed.json !== null && (isObject(observed.json) || Array.isArray(observed.json))) {
        expected.jsonSchema = synthesizeSchema(observed.json);
      }
      if (observed.json !== null && isObject(observed.json)) {
        expected.jsonSubset = observed.json;
      }
    } else {
      expected.status = 200;
      if (offline) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Offline spec-only mode: emitted ${req.method} ${req.pathname} without live HTTP probe.`
        });
      } else {
        warnings.push({
          code: "EXEC_ERROR",
          message: `Live probe failed for ${req.method} ${req.pathname}; fell back to spec-only status 200: ${probeFailed ? errorMessage(probeFailed) : "unknown error"}`
        });
      }
    }

    const input: InvariantInput = {
      method: req.method,
      path: req.pathname,
      ...(Object.keys(req.query).length > 0 ? { query: { ...req.query } } : {}),
      ...(Object.keys(persistedHeaders).length > 0 ? { headers: persistedHeaders } : {}),
      ...(req.body !== undefined ? { body: req.body } : {})
    };

    invariants.push({
      id: uniqueId(`inv-curl-${req.method.toLowerCase()}-${slugify(req.pathname)}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description: `cURL ${req.method} ${req.pathname} matches ${observed ? "observed" : "spec-only"} HTTP contract`,
      tags: ["api", "http", "curl", observed ? "observed" : "spec-only"],
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  validateInvariantsOrThrow(invariants);

  const safeBaseUrl = (baseUrlOverride ? sanitizeBaseUrl(baseUrlOverride) : "") || firstOrigin || undefined;

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "curl",
        ref: isFileSource ? trimmedSource : (safeBaseUrl || "inline"),
        meta: {
          ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
          commandCount: parsedEntries.length,
          ...(anyRedactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
