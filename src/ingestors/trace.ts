import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import {
  defineOwnProp,
  isForbiddenObjectKey,
  isPlainObjectSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  redactSensitiveText
} from "../core/security.js";
import { ingest as ingestCli } from "./cli.js";
import type {
  CliProbeSpec,
  Domain,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  JsonSchema,
  WebLandmark
} from "../core/types.js";
import type { StreamEventExpectation } from "../oracles/stream.js";

export const SENSITIVE_HEADER_NAMES: Set<string> = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "proxy-authorization",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token"
]);

const HAR_MAX_ENTRIES = 40;
const HAR_MAX_BODY_BYTES = 128 * 1024;
const MAX_JSON_SCHEMA_DEPTH = 16;
const MAX_JSON_SCHEMA_KEYS = 200;
const HAR_STATIC_ASSET_RE = /\.(css|js|mjs|map|png|jpg|jpeg|gif|webp|svg|ico|woff|woff2|ttf|eot)$/i;
const SENSITIVE_QUERY_PARAM_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)$/i;
const HTML_LANDMARK_TAGS = ["header", "nav", "main", "footer", "h1", "h2", "form", "table", "ul"];
const INTERPRETER_NAMES = new Set([
  "node",
  "python",
  "python3",
  "py",
  "tsx",
  "ts-node",
  "npx",
  "deno",
  "bun",
  "ruby",
  "perl",
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
  "php",
  "java"
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(String(name).trim().toLowerCase());
}

export function isSensitiveQueryParam(name: string): boolean {
  return SENSITIVE_QUERY_PARAM_RE.test(String(name).trim());
}

function redactUrlSearch(parsedUrl: URL): { safeSearch: string; safeQuery: Record<string, string> } {
  const safeParams = new URLSearchParams();
  const safeQuery: Record<string, string> = {};
  for (const [rawKey, rawVal] of parsedUrl.searchParams.entries()) {
    const key = rawKey.trim();
    if (!key || isSensitiveQueryParam(key)) continue;
    safeParams.append(rawKey, rawVal);
    safeQuery[rawKey] = rawVal;
  }
  const serialized = safeParams.toString();
  return {
    safeSearch: serialized ? `?${serialized}` : "",
    safeQuery
  };
}

export function redactHeaders(
  headers: Record<string, string> | undefined,
  mode: "strip" | "mask" = "strip"
): Record<string, string> {
  if (!isObject(headers)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (isSensitiveHeader(key)) {
      if (mode === "mask") out[key] = "[REDACTED]";
      continue;
    }
    out[key] = String(rawVal);
  }
  return out;
}

export function filterRuntimeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!isObject(headers)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal);
    if (val.trim() === "[REDACTED]") continue;
    out[key] = val;
  }
  return out;
}

export function mergeHeaders(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  const keyByLower = new Map<string, string>();
  for (const source of [filterRuntimeHeaders(base), filterRuntimeHeaders(override)]) {
    for (const [key, val] of Object.entries(source)) {
      const lower = key.toLowerCase();
      const prevKey = keyByLower.get(lower);
      if (prevKey && prevKey !== key) {
        delete out[prevKey];
      }
      keyByLower.set(lower, key);
      out[key] = val;
    }
  }
  return out;
}

export function applyHoldoutPartition(invariants: Invariant[], hintPrefix: string): Invariant[] {
  if (invariants.length < 2) return invariants.slice();
  const count = Math.max(1, Math.floor(invariants.length * 0.2));
  const existing = invariants.filter((inv) => inv.holdout === true).length;
  const needed = Math.max(0, count - existing);
  if (needed === 0) return invariants.slice();

  const chosen = new Set<number>();
  for (let i = invariants.length - 1; i >= 1 && chosen.size < needed; i--) {
    if (invariants[i]?.holdout === true) continue;
    chosen.add(i);
  }

  const usedIds = new Set(invariants.map((inv) => inv.id));
  let seq = 0;
  return invariants.map((inv, idx) => {
    if (!chosen.has(idx)) return inv;
    seq += 1;
    const prefix = inv.id.startsWith("inv-har-")
      ? "inv-har-holdout"
      : inv.id.startsWith("inv-cmd-") || inv.id.startsWith("inv-cli-")
        ? "inv-cmd-holdout"
        : "inv-trace-holdout";
    let opaqueId = `${prefix}-${seq}`;
    let n = seq;
    while (usedIds.has(opaqueId)) {
      n += 1;
      opaqueId = `${prefix}-${n}`;
    }
    usedIds.add(opaqueId);
    const tags = Array.isArray(inv.tags)
      ? (inv.tags.includes("holdout") ? [...inv.tags] : [...inv.tags, "holdout"])
      : ["holdout"];
    return {
      ...inv,
      id: opaqueId,
      holdout: true,
      holdoutHint: `${hintPrefix} probe #${seq}`,
      tags
    };
  });
}

function isInterpreterToken(token: string | undefined): boolean {
  if (!token) return false;
  const base = path.basename(token).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  return INTERPRETER_NAMES.has(base);
}

function quoteToken(token: string): string {
  if (token.length === 0 || /[\s"]/.test(token)) {
    return `"${token.replace(/"/g, '\\"')}"`;
  }
  return token;
}

function tokensStartWith(tokens: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || tokens.length < prefix.length) return false;
  return prefix.every((tok, idx) => tokens[idx] === tok);
}

function longestCommonNonFlagPrefix(lines: readonly string[][]): string[] {
  if (lines.length === 0) return [];
  const first = lines[0];
  const prefix: string[] = [];
  for (let i = 0; i < first.length; i++) {
    const tok = first[i];
    if (!tok || tok.startsWith("-")) break;
    if (lines.every((line) => line[i] === tok)) {
      prefix.push(tok);
    } else {
      break;
    }
  }
  return prefix;
}

export async function ingestFromCommands(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.fromCommands !== "string" || !options.fromCommands.trim()) {
    throw new VibecodeError("TARGET_MISSING", "Command trace ingestor requires --from-commands <file>");
  }
  const cwd = options.cwd || process.cwd();
  const filePath = path.resolve(cwd, options.fromCommands.trim());
  if (!fs.existsSync(filePath)) {
    throw new VibecodeError("TARGET_MISSING", `Command trace file not found: ${options.fromCommands}`);
  }

  let rawText: string;
  try {
    if (!fs.statSync(filePath).isFile()) {
      throw new Error("path is not a file");
    }
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    throw new VibecodeError("CONTRACT_INVALID", `Failed to read command trace file ${options.fromCommands}: ${errorMessage(err)}`);
  }

  const parsedLines: string[][] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = splitCommand(trimmed);
    if (tokens.length > 0) parsedLines.push(tokens);
  }
  if (parsedLines.length === 0) {
    throw new VibecodeError("CONTRACT_INVALID", `Command trace file contains no valid commands: ${options.fromCommands}`);
  }

  let source: string;
  let sourceTokens: string[];
  if (typeof options.source === "string" && options.source.trim()) {
    source = options.source.trim();
    sourceTokens = splitCommand(source);
  } else {
    const lcp = longestCommonNonFlagPrefix(parsedLines);
    const first = parsedLines[0];
    if (parsedLines.length === 1) {
      sourceTokens = isInterpreterToken(first[0]) && first.length >= 2 && !first[1].startsWith("-")
        ? [first[0], first[1]]
        : [first[0]];
    } else if (lcp.length >= 2 && isInterpreterToken(lcp[0]) && !lcp[1].startsWith("-")) {
      sourceTokens = [lcp[0], lcp[1]];
    } else if (lcp.length >= 1) {
      sourceTokens = [lcp[0]];
    } else {
      sourceTokens = isInterpreterToken(first[0]) && first.length >= 2 && !first[1].startsWith("-")
        ? [first[0], first[1]]
        : [first[0]];
    }
    source = sourceTokens.map(quoteToken).join(" ");
  }

  const probeArgsList = parsedLines.map((tokens) =>
    tokensStartWith(tokens, sourceTokens) ? tokens.slice(sourceTokens.length) : tokens
  );

  const probes: CliProbeSpec[] = probeArgsList.map((args, idx) => ({
    name: `trace-${idx + 1}`,
    args,
    ...(options.env ? { env: { ...options.env } } : {})
  }));

  const cliResult = await ingestCli(
    {
      ...options,
      domain: "cli",
      source,
      probes,
      ...(options.env ? { env: options.env } : {}),
      ...(options.fsDiff !== undefined ? { fsDiff: options.fsDiff } : {})
    },
    deps
  );

  const invariants = applyHoldoutPartition(cliResult.invariants, "Holdout CLI trace");

  return {
    domain: "cli",
    sources: [
      {
        id: "src-1",
        kind: "cli",
        ref: source,
        meta: {
          command: source,
          fromCommands: options.fromCommands,
          traceCommandCount: probeArgsList.length
        }
      }
    ],
    artifacts: cliResult.artifacts,
    invariants,
    warnings: cliResult.warnings
  };
}

function stripHtmlTags(html: unknown): string {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractHtmlTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripHtmlTags(m[1]) : "";
}

function extractHtmlLandmarks(html: string): WebLandmark[] {
  const landmarks: WebLandmark[] = [];
  for (const tag of HTML_LANDMARK_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = re.exec(html);
    if (!m) continue;
    const entry: WebLandmark = { tag, required: true };
    const text = stripHtmlTags(m[1]).slice(0, 80);
    if (text && (tag === "h1" || tag === "h2" || tag === "main")) entry.textContains = text;
    landmarks.push(entry);
  }
  return landmarks;
}

function synthesizeJsonSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= MAX_JSON_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length ? synthesizeJsonSchema(value[0], depth + 1) : {} };
  }
  if (isObject(value)) {
    const entries = Object.entries(value).slice(0, MAX_JSON_SCHEMA_KEYS);
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      if (isForbiddenObjectKey(k)) continue;
      defineOwnProp(properties, k, synthesizeJsonSchema(v, depth + 1));
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

function slugifyHar(text: string): string {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "root";
}

function uniqueHarId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let n = 2;
  while (usedIds.has(`${baseId}-${n}`)) n += 1;
  const unique = `${baseId}-${n}`;
  usedIds.add(unique);
  return unique;
}

function collectHarHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (!isObject(item) || typeof item.name !== "string") continue;
      const name = item.name.trim();
      if (!name || name.startsWith(":")) continue;
      if (item.value === undefined || item.value === null) continue;
      out[name] = String(item.value);
    }
    return out;
  }
  if (isObject(rawHeaders)) {
    for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
      const name = rawKey.trim();
      if (!name || name.startsWith(":")) continue;
      if (rawVal === undefined || rawVal === null) continue;
      out[name] = String(rawVal);
    }
  }
  return out;
}

function findHeaderIgnoreCase(headers: Record<string, string>, target: string): string {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return "";
}

function decodeHarResponseText(content: Record<string, unknown> | undefined): { text: string; truncated: boolean } {
  if (!content || typeof content.text !== "string") return { text: "", truncated: false };
  const isBase64 = String(content.encoding || "").toLowerCase() === "base64";
  const maxRawLen = isBase64 ? Math.ceil((HAR_MAX_BODY_BYTES * 4) / 3) + 4 : HAR_MAX_BODY_BYTES;
  if (content.text.length > maxRawLen) {
    if (isBase64) {
      try {
        const sliced = content.text.slice(0, maxRawLen - (maxRawLen % 4));
        return { text: Buffer.from(sliced, "base64").toString("utf8").slice(0, HAR_MAX_BODY_BYTES), truncated: true };
      } catch {
        return { text: content.text.slice(0, HAR_MAX_BODY_BYTES), truncated: true };
      }
    }
    return { text: content.text.slice(0, HAR_MAX_BODY_BYTES), truncated: true };
  }
  if (isBase64) {
    try {
      const decoded = Buffer.from(content.text, "base64").toString("utf8");
      if (decoded.length > HAR_MAX_BODY_BYTES) {
        return { text: decoded.slice(0, HAR_MAX_BODY_BYTES), truncated: true };
      }
      return { text: decoded, truncated: false };
    } catch {
      return { text: content.text, truncated: false };
    }
  }
  return { text: content.text, truncated: false };
}

export async function ingestFromHar(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.fromHar !== "string" || !options.fromHar.trim()) {
    throw new VibecodeError("TARGET_MISSING", "HAR ingestor requires --from-har <file>");
  }
  const cwd = options.cwd || process.cwd();
  const filePath = path.resolve(cwd, options.fromHar.trim());
  if (!fs.existsSync(filePath)) {
    throw new VibecodeError("TARGET_MISSING", `HAR file not found: ${options.fromHar}`);
  }

  let doc: unknown;
  try {
    if (!fs.statSync(filePath).isFile()) {
      throw new Error("path is not a file");
    }
    doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err: unknown) {
    throw new VibecodeError("CONTRACT_INVALID", `Malformed HAR JSON in ${options.fromHar}: ${errorMessage(err)}`);
  }

  if (!isObject(doc) || !isObject(doc.log) || !Array.isArray(doc.log.entries)) {
    throw new VibecodeError("CONTRACT_INVALID", `HAR file ${options.fromHar} must contain log.entries array`);
  }

  const warnings: IngestResult["warnings"] = [];
  const invariants: Invariant[] = [];
  const seenRequests = new Set<string>();
  const usedIds = new Set<string>();
  let firstOrigin = "";

  for (const rawEntry of doc.log.entries) {
    if (invariants.length >= HAR_MAX_ENTRIES) break;
    if (!isObject(rawEntry) || !isObject(rawEntry.request)) continue;
    const req = rawEntry.request;
    if (typeof req.url !== "string" || !req.url.trim()) continue;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url.trim());
    } catch {
      continue;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") continue;

    const pathname = parsedUrl.pathname || "/";
    if (pathname === "/favicon.ico" || HAR_STATIC_ASSET_RE.test(pathname)) continue;
    if (!firstOrigin) firstOrigin = parsedUrl.origin;

    const method = String(req.method || "GET").trim().toUpperCase() || "GET";
    const { safeSearch, safeQuery } = redactUrlSearch(parsedUrl);
    const dedupeKey = `${method} ${pathname}${safeSearch}`;
    if (seenRequests.has(dedupeKey)) continue;
    seenRequests.add(dedupeKey);

    const rawReqHeaders = collectHarHeaders(req.headers);
    const safeHeaders = redactHeaders(rawReqHeaders, "strip");

    const query: Record<string, string> = { ...safeQuery };
    if (Object.keys(query).length === 0 && Array.isArray(req.queryString)) {
      for (const item of req.queryString) {
        if (isObject(item) && typeof item.name === "string" && item.name) {
          if (isSensitiveQueryParam(item.name)) continue;
          query[item.name] = item.value === undefined || item.value === null ? "" : String(item.value);
        }
      }
    }

    let reqBody: unknown = undefined;
    if (isObject(req.postData) && typeof req.postData.text === "string" && req.postData.text.length > 0) {
      if (req.postData.text.length <= HAR_MAX_BODY_BYTES) {
        try {
          reqBody = JSON.parse(req.postData.text);
        } catch {
          reqBody = req.postData.text;
        }
      } else {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Omitted oversized HAR request body (${req.postData.text.length} bytes) for ${method} ${pathname}.`
        });
      }
    }

    const res = isObject(rawEntry.response) ? rawEntry.response : {};
    const rawStatus = res.status;
    const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) && rawStatus > 0 ? rawStatus : 200;
    const content = isObject(res.content) ? res.content : undefined;
    const rawRespHeaders = collectHarHeaders(res.headers);
    const mimeType = String(content?.mimeType || findHeaderIgnoreCase(rawRespHeaders, "content-type") || "");
    const { text: respText, truncated: respTruncated } = decodeHarResponseText(content);

    if (/text\/event-stream|ndjson|jsonl|json-seq/i.test(mimeType)) {
      const { parseSseText, parseNdjsonText } = await import("../oracles/stream.js");
      const streamFmt: "sse" | "ndjson" = mimeType.toLowerCase().includes("text/event-stream") ? "sse" : "ndjson";
      type CollectedHarEv = { event: string; data: string; hasJson: boolean; json: unknown };
      let complete: CollectedHarEv[] = [];
      let isCleanEnd = false;
      if (streamFmt === "sse") {
        const parsedSse = parseSseText(respText);
        complete = parsedSse
          .filter((e) => !e.truncated)
          .map((e) => ({
            event: e.event,
            data: e.data,
            hasJson: Object.prototype.hasOwnProperty.call(e, "json"),
            json: e.json
          }));
        isCleanEnd = !respTruncated && parsedSse.length > 0 && !parsedSse[parsedSse.length - 1].truncated;
      } else {
        let ndInput = respText;
        if (respTruncated) {
          const lastNl = ndInput.lastIndexOf("\n");
          ndInput = lastNl >= 0 ? ndInput.slice(0, lastNl + 1) : "";
        }
        const parsedNd = parseNdjsonText(ndInput);
        complete = parsedNd.items.map((item) => ({
          event: "message",
          data: JSON.stringify(item),
          hasJson: true,
          json: item
        }));
        isCleanEnd = !respTruncated && complete.length > 0;
      }

      const scrubHarObj = (val: unknown, depth = 0): unknown => {
        if (depth > 16 || val === null || typeof val === "boolean" || typeof val === "number") return val;
        if (typeof val === "string") return redactSensitiveText(val);
        if (Array.isArray(val)) return val.map((item) => scrubHarObj(item, depth + 1));
        if (isPlainObjectSafe(val)) {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val)) {
            if (isForbiddenObjectKey(k) || isSensitiveKeyName(k) || isSensitiveHeaderName(k)) continue;
            const cleaned = scrubHarObj(v, depth + 1);
            if (cleaned !== undefined) defineOwnProp(out, k, cleaned);
          }
          return Object.keys(out).length > 0 ? out : undefined;
        }
        return undefined;
      };
      const buildHarEvExp = (ev: CollectedHarEv): StreamEventExpectation => {
        const rule: StreamEventExpectation = {};
        if (streamFmt === "sse" && ev.event) rule.event = redactSensitiveText(ev.event);
        if (ev.hasJson && (isObject(ev.json) || Array.isArray(ev.json))) {
          rule.jsonSchema = synthesizeJsonSchema(ev.json);
          if (isObject(ev.json)) {
            const sub = scrubHarObj(ev.json);
            if (isObject(sub)) rule.jsonSubset = sub;
          }
        } else {
          rule.dataExact = redactSensitiveText(ev.data);
        }
        return rule;
      };
      const isHarTerminal = (ev: CollectedHarEv): boolean => {
        if (ev.data.trim() === "[DONE]") return true;
        const name = ev.event.trim().toLowerCase();
        if (name === "done" || name === "end" || name === "complete") return true;
        if (isObject(ev.json)) {
          if (ev.json.done === true || ev.json.finished === true) return true;
          if (ev.json.type === "done" || ev.json.status === "done") return true;
        }
        return false;
      };

      const streamExpected: InvariantExpected = {
        status,
        headers: redactHeaders({ "content-type": mimeType }, "strip"),
        ...(complete.length > 0 ? { minEvents: complete.length } : {}),
        forbidMalformedEvents: true,
        ...(complete.length > 0 ? { orderedEvents: complete.slice(0, 3).map(buildHarEvExp) } : {})
      };
      if (isCleanEnd && complete.length > 0 && isHarTerminal(complete[complete.length - 1])) {
        streamExpected.terminalEvent = buildHarEvExp(complete[complete.length - 1]);
      }

      invariants.push({
        id: uniqueHarId(`inv-har-${method.toLowerCase()}-${slugifyHar(pathname)}`, usedIds),
        domain: "api",
        type: "http_stream",
        severity: "hard",
        description: `HAR ${method} ${pathname} preserves ${streamFmt.toUpperCase()} stream contract`,
        tags: ["api", "http_stream", "hard", "har"],
        sourceId: "src-1",
        input: {
          method,
          path: pathname,
          ...(Object.keys(query).length > 0 ? { query } : {}),
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          ...(reqBody !== undefined ? { body: reqBody } : {}),
          format: streamFmt
        },
        expected: streamExpected,
        tolerance: {}
      });
    } else if (mimeType.toLowerCase().includes("text/html")) {
      const title = extractHtmlTitle(respText);
      const landmarks = extractHtmlLandmarks(respText);
      const routePath = `${pathname}${safeSearch}`;
      invariants.push({
        id: uniqueHarId(`inv-har-web-${slugifyHar(routePath)}`, usedIds),
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: `HAR route ${routePath} preserves status and HTML landmarks`,
        tags: ["web", "route", "hard", "har"],
        sourceId: "src-1",
        input: {
          path: routePath,
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {})
        },
        expected: {
          status,
          ...(title ? { titleContains: title } : {}),
          ...(landmarks.length > 0 ? { landmarks } : {}),
          noPageErrors: true,
          noServerErrors: true
        },
        tolerance: {}
      });
    } else {
      let jsonSchema: JsonSchema | undefined;
      let jsonSubset: unknown = undefined;
      const trimmedResp = respText.trim();
      if (!respTruncated && trimmedResp && (mimeType.toLowerCase().includes("json") || /^[{[]/.test(trimmedResp))) {
        try {
          const parsedJson: unknown = JSON.parse(trimmedResp);
          if (isObject(parsedJson) || Array.isArray(parsedJson)) {
            jsonSchema = synthesizeJsonSchema(parsedJson);
            jsonSubset = parsedJson;
          }
        } catch {
          // ignore non-JSON body despite MIME hint
        }
      } else if (respTruncated) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Skipped oversized HAR response body schema extraction for ${method} ${pathname}.`
        });
      }
      invariants.push({
        id: uniqueHarId(`inv-har-${method.toLowerCase()}-${slugifyHar(pathname)}`, usedIds),
        domain: "api",
        type: "http",
        severity: "hard",
        description: `HAR ${method} ${pathname} preserves HTTP response contract`,
        tags: ["api", "http", "hard", "har"],
        sourceId: "src-1",
        input: {
          method,
          path: pathname,
          ...(Object.keys(query).length > 0 ? { query } : {}),
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          ...(reqBody !== undefined ? { body: reqBody } : {})
        },
        expected: {
          status,
          ...(jsonSchema ? { jsonSchema } : {}),
          ...(jsonSubset !== undefined ? { jsonSubset } : {})
        },
        tolerance: {}
      });
    }
  }

  const partitioned = applyHoldoutPartition(invariants, "Holdout trace request");
  if (partitioned.length === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "HAR trace produced no non-static HTTP(S) invariants." });
  }

  const baseUrl =
    (typeof options.baseUrl === "string" && options.baseUrl.trim()) ||
    firstOrigin ||
    (typeof options.source === "string" && options.source.trim()) ||
    "http://localhost";

  const domain: Domain =
    partitioned.length > 0 && partitioned.every((inv) => inv.type === "web_route") ? "web" : "api";

  return {
    domain,
    sources: [
      {
        id: "src-1",
        kind: domain,
        ref: baseUrl,
        meta: {
          baseUrl,
          fromHar: options.fromHar,
          entryCount: partitioned.length
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants: partitioned,
    warnings
  };
}
