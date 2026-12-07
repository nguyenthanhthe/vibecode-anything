import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { allocateUniqueId, buildSafeProbeUrl, safeFetchBounded, slugifyId } from "../core/http-client.js";
import { validateHttpUrlNoSsrf } from "../core/net-security.js";
import {
  assertNoForbiddenObjectKeysDeep,
  defineOwnProp,
  isForbiddenObjectKey,
  isPlainObjectSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactSensitiveText
} from "../core/security.js";
import { parseYaml } from "../core/yaml.js";
import { mergeHeaders, redactHeaders } from "./trace.js";
import type {
  ApiEndpointOption,
  Diagnostic,
  HttpResponseObservation,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonPathAssertion,
  JsonSchema,
  RepoExportEntry
} from "../core/types.js";
import type { StreamEventExpectation } from "../oracles/stream.js";

interface NormalizedEndpoint {
  id?: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body: unknown;
  expectedStatus?: number | number[];
  jsonSchema?: JsonSchema;
  jsonPaths?: JsonPathAssertion[];
  expectedContentType?: string;
  format?: "sse" | "ndjson" | "auto";
  maxEvents?: number;
  timeoutMs?: number;
  explicit?: boolean;
  fromSpec?: boolean;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function synthesizeSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= 16) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return {
      type: "array",
      ...(value.length > 0 ? { minItems: 1 } : {}),
      items: value.length ? synthesizeSchema(value[0], depth + 1) : {}
    };
  }
  if (isObject(value)) {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenObjectKey(k)) continue;
      defineOwnProp(properties, k, synthesizeSchema(v, depth + 1));
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

async function fetchJson(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = 10000 }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const res = await safeFetchBounded(url, {
    method,
    headers,
    body,
    timeoutMs,
    redirectPolicy: "same-origin"
  });
  return { status: res.status, headers: res.headers, text: res.text, json: res.json };
}

function normalizeEndpoint(ep: string | ApiEndpointOption): NormalizedEndpoint | null {
  if (typeof ep === "string") return { method: "GET", path: ep, headers: {}, body: null, explicit: true };
  if (!ep || typeof ep !== "object" || Array.isArray(ep)) return null;
  const method = String(ep.method || "GET").toUpperCase();
  const p = String(ep.path || ep.url || "/");
  const pathOnly = /^https?:\/\//i.test(p) ? new URL(p).pathname + new URL(p).search : p;
  const headers: Record<string, string> = {};
  if (isObject(ep.headers)) {
    for (const [k, v] of Object.entries(ep.headers)) headers[k] = String(v);
  }
  const query = isObject(ep.query) ? (ep.query as Record<string, string | number | boolean>) : undefined;
  return {
    id: typeof ep.id === "string" ? ep.id : undefined,
    method,
    path: pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`,
    headers,
    query,
    body: ep.body ?? null,
    expectedStatus: ep.expectedStatus,
    jsonSchema: isObject(ep.jsonSchema) ? (ep.jsonSchema as JsonSchema) : undefined,
    jsonPaths: Array.isArray(ep.jsonPaths) ? ep.jsonPaths : undefined,
    ...(ep.format === "sse" || ep.format === "ndjson" || ep.format === "auto" ? { format: ep.format } : {}),
    ...(typeof ep.maxEvents === "number" && Number.isFinite(ep.maxEvents) && ep.maxEvents > 0 ? { maxEvents: Math.floor(ep.maxEvents) } : {}),
    ...(typeof ep.timeoutMs === "number" && Number.isFinite(ep.timeoutMs) && ep.timeoutMs > 0 ? { timeoutMs: Math.floor(ep.timeoutMs) } : {}),
    explicit: true
  };
}

function buildApiUrl(base: string, p: string, query?: Record<string, string | number | boolean>): string {
  const queryRecord: Record<string, string> | undefined = isObject(query)
    ? Object.fromEntries(
        Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => [k, String(v)])
      )
    : undefined;
  if (/^https?:\/\//i.test(p)) {
    const url = validateHttpUrlNoSsrf(p, { label: "API URL" });
    if (queryRecord) {
      for (const [k, v] of Object.entries(queryRecord)) url.searchParams.set(k, v);
    }
    return url.toString();
  }
  return buildSafeProbeUrl(base, p, queryRecord);
}

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveJsonPointer(doc: Record<string, unknown>, ref: string): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/").map(decodeJsonPointerSegment);
  let cur: unknown = doc;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(p);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (isObject(cur)) {
      if (!(p in cur)) return undefined;
      cur = cur[p];
    } else {
      return undefined;
    }
  }
  return cur;
}

function mergeSchemas(base: unknown, extra: unknown): Record<string, unknown> {
  if (!isObject(base)) return isObject(extra) ? extra : {};
  if (!isObject(extra)) return base;
  const out: Record<string, unknown> = { ...base, ...extra };
  // merge required
  const req = [...new Set([...(Array.isArray(base.required) ? base.required.map(String) : []), ...(Array.isArray(extra.required) ? extra.required.map(String) : [])])];
  if (req.length) out.required = req;
  // merge properties
  if (isObject(base.properties) || isObject(extra.properties)) {
    out.properties = { ...(isObject(base.properties) ? base.properties : {}), ...(isObject(extra.properties) ? extra.properties : {}) };
  }
  // merge items shallowly if both objects
  if (isObject(base.items) && isObject(extra.items)) out.items = mergeSchemas(base.items, extra.items);
  return out;
}

function resolveSchema(
  schema: unknown,
  doc: Record<string, unknown>,
  stack: string[] = [],
  memo = new Map<string, Record<string, unknown> | null>()
): unknown {
  if (!isObject(schema) && !Array.isArray(schema)) return schema;
  if (Array.isArray(schema)) return schema.map((v) => resolveSchema(v, doc, stack, memo));
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (stack.includes(ref)) return { $ref: ref };
    if (memo.has(ref)) {
      // cycle-safe: return memoized shallow result; if not ready, return ref marker
      return memo.get(ref) || { $ref: ref };
    }
    const target = resolveJsonPointer(doc, ref);
    if (target === undefined) return { $ref: ref };
    memo.set(ref, null);
    const resolvedTarget = resolveSchema(target, doc, [...stack, ref], memo);
    const sibling: Record<string, unknown> = { ...schema };
    delete sibling.$ref;
    const merged = Object.keys(sibling).length
      ? mergeSchemas(resolvedTarget, resolveSchema(sibling, doc, stack, memo))
      : (isObject(resolvedTarget) ? resolvedTarget : { value: resolvedTarget });
    memo.set(ref, merged);
    return merged;
  }

  if (Array.isArray(schema.allOf)) {
    let merged: Record<string, unknown> = {};
    for (const part of schema.allOf) {
      merged = mergeSchemas(merged, resolveSchema(part, doc, stack, memo));
    }
    const rest: Record<string, unknown> = { ...schema };
    delete rest.allOf;
    const resolvedRest = resolveSchema(rest, doc, stack, memo);
    return mergeSchemas(merged, isObject(resolvedRest) ? resolvedRest : {});
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && isObject(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = resolveSchema(pv, doc, stack, memo);
      out[k] = props;
    } else if (k === "items") {
      out[k] = resolveSchema(v, doc, stack, memo);
    } else if (k === "additionalProperties" && isObject(v)) {
      out[k] = resolveSchema(v, doc, stack, memo);
    } else if (k === "not" && isObject(v)) {
      out[k] = resolveSchema(v, doc, stack, memo);
    } else if ((k === "anyOf" || k === "oneOf") && Array.isArray(v)) {
      out[k] = v.map((x) => resolveSchema(x, doc, stack, memo));
    } else {
      out[k] = v;
    }
  }
  return out;
}

function resolveSchemaObject(schema: unknown, doc: Record<string, unknown>): JsonSchema | undefined {
  const resolved = resolveSchema(schema, doc);
  return isObject(resolved) ? (resolved as JsonSchema) : undefined;
}

function pickParamValue(param: Record<string, unknown> | undefined): unknown {
  if (!isObject(param)) return undefined;
  if (param.example !== undefined) return param.example;
  if (isObject(param.examples)) {
    for (const ex of Object.values(param.examples)) {
      if (isObject(ex) && ex.value !== undefined) return ex.value;
      if (ex !== undefined) return ex;
    }
  }
  const schema = isObject(param.schema) ? param.schema : param;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (t === "integer" || t === "number") return 1;
  if (t === "boolean") return true;
  return "sample";
}

function substitutePathParams(p: string, params: readonly Record<string, unknown>[]): string {
  return String(p).replace(/\{([^}]+)\}/g, (_, name: string) => {
    const param = params.find((pr) => pr.in === "path" && pr.name === name);
    const val = pickParamValue(param);
    return encodeURIComponent(String(val ?? "sample"));
  });
}

function collectParams(pathItem: Record<string, unknown>, op: Record<string, unknown>): Record<string, unknown>[] {
  const all = [...asArray(pathItem?.parameters), ...asArray(op?.parameters)].filter(isObject);
  // op overrides path-level by name+in
  const map = new Map<string, Record<string, unknown>>();
  for (const p of all) {
    const key = `${String(p.in)}:${String(p.name)}`;
    map.set(key, p);
  }
  return [...map.values()];
}

function getResponseSpec(op: Record<string, unknown>, doc: Record<string, unknown>): {
  status: number;
  schema?: JsonSchema;
  contentType?: string;
} {
  const responses = isObject(op?.responses) ? op.responses : {};
  const codes = Object.keys(responses);
  const preferred = ["200", "201", "204", "default", ...codes].find((c) => c in responses);
  if (!preferred) return { status: 200 };
  const rawResp = responses[preferred];
  const resp = isObject(rawResp) ? rawResp : {};
  const status = preferred === "default" ? 200 : Number(preferred);
  let schema: JsonSchema | undefined;
  let contentType: string | undefined;
  if (isObject(resp.content)) {
    const jsonKey = Object.keys(resp.content).find((k) => k.toLowerCase().includes("json")) || Object.keys(resp.content)[0];
    if (jsonKey) {
      contentType = jsonKey;
      const media = resp.content[jsonKey];
      if (isObject(media) && isObject(media.schema)) schema = resolveSchemaObject(media.schema, doc);
    }
  } else if (isObject(resp.schema)) { // swagger 2.0
    schema = resolveSchemaObject(resp.schema, doc);
    contentType = "application/json";
  }
  return { status: Number.isFinite(status) ? status : 200, schema, contentType };
}

function endpointsFromOpenApiDoc(doc: Record<string, unknown>, options: { includeMutating?: boolean } = {}): NormalizedEndpoint[] {
  const eps: NormalizedEndpoint[] = [];
  const paths = isObject(doc?.paths) ? doc.paths : {};
  const includeMutating = options.includeMutating === true;
  const globalConsumes = asArray(doc.consumes);
  const basePath = typeof doc?.basePath === "string" ? doc.basePath.replace(/\/$/, "") : "";
  for (const [rawPath, pathItem] of Object.entries(paths)) {
    if (!isObject(pathItem)) continue;
    for (const [m, op] of Object.entries(pathItem)) {
      const method = m.toUpperCase();
      const allowed = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
      if (!allowed.includes(method)) continue;
      const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
      if (isMutating && !includeMutating) continue;
      if (!isObject(op)) continue;
      const params = collectParams(pathItem, op).map((p) => {
        if (p.schema) return { ...p, schema: resolveSchema(p.schema, doc) };
        return p;
      });
      const substituted = substitutePathParams(rawPath, params);
      const resolvedPath = `${basePath}${substituted.startsWith("/") ? substituted : `/${substituted}`}` || substituted;
      const query: Record<string, string | number | boolean> = {};
      const headers: Record<string, string> = {};
      for (const p of params) {
        const paramName = typeof p.name === "string" ? p.name : "";
        if (!paramName) continue;
        if (p.in === "query") {
          const val = pickParamValue(p);
          if (val !== undefined) query[paramName] = val as string | number | boolean;
        } else if (p.in === "header") {
          const val = pickParamValue(p);
          if (val !== undefined) headers[paramName] = String(val);
        }
      }
      let body: unknown = null;
      if (isObject(op.requestBody)) {
        const content = isObject(op.requestBody.content) ? op.requestBody.content : {};
        const jsonKey = Object.keys(content).find((k) => k.toLowerCase().includes("json")) || Object.keys(content)[0];
        if (jsonKey && isObject(content[jsonKey])) {
          const media = content[jsonKey] as Record<string, unknown>;
          if (media.example !== undefined) body = media.example;
          else if (isObject(media.schema)) body = exampleFromSchema(resolveSchema(media.schema, doc));
        }
      } else {
        const bodyParam = params.find((p) => p.in === "body");
        if (bodyParam) {
          if (bodyParam.example !== undefined) body = bodyParam.example;
          else if (isObject(bodyParam.schema)) body = exampleFromSchema(resolveSchema(bodyParam.schema, doc));
          else body = exampleFromSchema(bodyParam);
        }
      }
      const resp = getResponseSpec(op, doc);
      if (resp.contentType && !headers.accept) headers.accept = resp.contentType;
      if (body !== null && !headers["content-type"]) {
        const opConsumes = asArray(op.consumes);
        const ct = opConsumes[0] || globalConsumes[0] || "application/json";
        headers["content-type"] = String(ct);
      }
      eps.push({
        id: `openapi-${method.toLowerCase()}-${slugifyId(rawPath)}`,
        method,
        path: resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`,
        query: Object.keys(query).length ? query : undefined,
        headers,
        body,
        expectedStatus: resp.status,
        jsonSchema: resp.schema,
        expectedContentType: resp.contentType,
        fromSpec: true
      });
    }
  }
  return eps;
}

function exampleFromSchema(schema: unknown, depth = 0): unknown {
  if (!isObject(schema) || depth > 8) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    let merged: Record<string, unknown> = {};
    for (const p of schema.allOf) merged = mergeSchemas(merged, p);
    return exampleFromSchema(merged, depth + 1);
  }
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (t === "object" || isObject(schema.properties)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(isObject(schema.properties) ? schema.properties : {})) {
      const ex = exampleFromSchema(v, depth + 1);
      if (ex !== undefined) out[k] = ex;
      else if (Array.isArray(schema.required) && schema.required.includes(k)) out[k] = "sample";
    }
    return out;
  }
  if (t === "array") {
    const itemEx = exampleFromSchema(schema.items || {}, depth + 1);
    return itemEx === undefined ? [] : [itemEx];
  }
  if (t === "integer" || t === "number") return 1;
  if (t === "boolean") return true;
  if (t === "null") return null;
  return "sample";
}

function pickBaseUrlFromSpec(doc: Record<string, unknown>, options: IngestOptions): string {
  if (typeof options.baseUrl === "string" && options.baseUrl) return options.baseUrl;
  if (Array.isArray(doc?.servers) && doc.servers.length && isObject(doc.servers[0]) && typeof doc.servers[0].url === "string") {
    return doc.servers[0].url;
  }
  if (typeof doc?.host === "string") {
    const scheme = asArray(doc.schemes)[0] || "http";
    const basePath = typeof doc.basePath === "string" ? doc.basePath : "";
    return `${String(scheme)}://${doc.host}${basePath}`;
  }
  return "http://localhost";
}

function isOpenApiDoc(doc: unknown): doc is Record<string, unknown> {
  return isObject(doc) && Boolean(doc.openapi || doc.swagger) && isObject(doc.paths);
}

const EXPORT_CONDITION_PRIORITY = ["import", "default", "node", "require", "module", "main"] as const;
const FALLBACK_ENTRY_CANDIDATES = [
  "src/index.ts",
  "src/index.mts",
  "src/index.mjs",
  "src/index.js",
  "index.ts",
  "index.mjs",
  "index.js"
] as const;
const MODULE_RESOLVE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".mjs", ".js", ".cjs"] as const;
const MAX_EXTRA_SUBPATH_INVARIANTS = 5;
const DEFAULT_SCAN_MAX_DEPTH = 4;

interface NamedExportSpecifier {
  localName: string;
  exportedName: string;
}

interface ParsedModuleExports {
  direct: RepoExportEntry[];
  starReExports: string[];
  namedReExports: Array<{ specifier: string; specifiers: NamedExportSpecifier[] }>;
}

interface ResolvedRepoEntry {
  subpath: string;
  file: string;
  absPath: string;
}

function isDeclarationFile(filePath: string): boolean {
  return /\.d\.[cm]?ts$/i.test(filePath);
}

function isIgnoredExportTarget(filePath: string): boolean {
  const trimmed = filePath.trim();
  return !trimmed || trimmed.includes("*") || isDeclarationFile(trimmed) || /\.json$/i.test(trimmed);
}

function isExistingFile(absPath: string): boolean {
  try {
    return fs.existsSync(absPath) && fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function canonicalizePath(absPath: string): string {
  let resolved: string;
  try {
    resolved = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(absPath) : fs.realpathSync(absPath);
  } catch {
    resolved = path.resolve(absPath);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function detectModuleLanguage(filePath: string): string {
  return /\.(?:[cm]?ts|tsx)$/i.test(filePath) ? "ts" : "js";
}

function slugifySubpath(subpath: string): string {
  const cleaned = subpath
    .replace(/^\.+\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "subpath";
}

function collectExportConditionCandidates(value: unknown, depth = 0): string[] {
  if (depth > 8 || value === null || value === undefined) return [];
  if (typeof value === "string") {
    return isIgnoredExportTarget(value) ? [] : [value];
  }
  const out: string[] = [];
  const add = (items: string[]): void => {
    for (const item of items) {
      if (!out.includes(item)) out.push(item);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) add(collectExportConditionCandidates(item, depth + 1));
    return out;
  }
  if (isObject(value)) {
    for (const cond of EXPORT_CONDITION_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(value, cond)) {
        add(collectExportConditionCandidates(value[cond], depth + 1));
      }
    }
    for (const [key, val] of Object.entries(value)) {
      if (key === "types" || (EXPORT_CONDITION_PRIORITY as readonly string[]).includes(key)) continue;
      add(collectExportConditionCandidates(val, depth + 1));
    }
  }
  return out;
}

function resolveRepoEntryCandidate(repoDir: string, relCandidate: string): { file: string; absPath: string } | null {
  if (isIgnoredExportTarget(relCandidate)) return null;
  const norm = relCandidate.trim().replace(/^\.\//, "").replace(/\\/g, "/");
  if (!norm || isIgnoredExportTarget(norm)) return null;
  const absPath = path.resolve(repoDir, norm);
  if (!isExistingFile(absPath)) return null;
  return { file: norm, absPath };
}

function resolveRelativeModulePath(fromFileAbs: string, specifier: string): string | null {
  if (!(specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFileAbs), specifier);
  if (!isDeclarationFile(base) && isExistingFile(base)) return base;

  const lower = base.toLowerCase();
  const extOrder: readonly string[] = lower.endsWith(".mjs")
    ? [".mts", ".ts", ".mjs", ".js", ".cts", ".cjs", ".tsx"]
    : lower.endsWith(".cjs")
      ? [".cts", ".ts", ".cjs", ".js", ".mts", ".mjs", ".tsx"]
      : MODULE_RESOLVE_EXTENSIONS;

  const stem = base.replace(/\.(?:[cm]?js|jsx)$/i, "");
  if (stem !== base) {
    for (const ext of extOrder) {
      const candidate = `${stem}${ext}`;
      if (!isDeclarationFile(candidate) && isExistingFile(candidate)) return candidate;
    }
  }

  for (const ext of extOrder) {
    const candidate = `${base}${ext}`;
    if (!isDeclarationFile(candidate) && isExistingFile(candidate)) return candidate;
  }

  for (const ext of extOrder) {
    const indexCandidate = path.join(base, `index${ext}`);
    if (!isDeclarationFile(indexCandidate) && isExistingFile(indexCandidate)) return indexCandidate;
  }

  if (stem !== base) {
    for (const ext of extOrder) {
      const indexCandidate = path.join(stem, `index${ext}`);
      if (!isDeclarationFile(indexCandidate) && isExistingFile(indexCandidate)) return indexCandidate;
    }
  }

  return null;
}

function parseNamedExportSpecifiers(specListRaw: string): NamedExportSpecifier[] {
  const cleaned = specListRaw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, " ");
  const out: NamedExportSpecifier[] = [];
  for (const rawPart of cleaned.split(",")) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    // Skip TypeScript inline type specifiers: `export { type Foo, type Bar as Baz }`
    if (/^type\s+(?!as(?:\s|$))(?:[A-Za-z_$]|['"])/.test(trimmed)) continue;
    const asMatch = trimmed.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (asMatch) {
      out.push({ localName: asMatch[1], exportedName: asMatch[2] });
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
      out.push({ localName: trimmed, exportedName: trimmed });
    }
  }
  return out;
}

function parseExportsFromText(text: string): ParsedModuleExports {
  const direct: RepoExportEntry[] = [];
  const starReExports: string[] = [];
  const namedReExports: Array<{ specifier: string; specifiers: NamedExportSpecifier[] }> = [];

  const pushDirect = (name: string | undefined, kind: string): void => {
    if (!name) return;
    const existing = direct.find((e) => e.name === name);
    if (!existing) direct.push({ name, kind });
    else if (existing.kind === "unknown" && kind !== "unknown") existing.kind = kind;
  };

  // export [async] function [*] foo
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+(?:async[ \t]+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    pushDirect(m[1], "function");
  }
  // export [abstract] class Foo
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+(?:abstract[ \t]+)?class[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    pushDirect(m[1], "class");
  }
  // export const/let/var foo
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+(?:const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    pushDirect(m[1], "const");
  }
  // export * as ns from "./sub.js" (excludes `export type * as ...`)
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+\*[ \t]+as[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]+from[ \t]*(['"])([^'"]+)\2/g)) {
    pushDirect(m[1], "unknown");
  }
  // export * from "./sub.js" (excludes `export type * from ...` and `export * as ...`)
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+\*[ \t]+from[ \t]*(['"])([^'"]+)\1/g)) {
    if (m[2] && !starReExports.includes(m[2])) starReExports.push(m[2]);
  }
  // export { a, b as c } [from "./sub.js"] (excludes `export type { ... }`)
  for (const m of text.matchAll(/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t\r\n]*\{([^}]+)\}(?:[ \t\r\n]*from[ \t\r\n]*(['"])([^'"]+)\2)?/g)) {
    const specifiers = parseNamedExportSpecifiers(m[1]);
    if (specifiers.length === 0) continue;
    if (m[3]) {
      namedReExports.push({ specifier: m[3], specifiers });
    } else {
      for (const spec of specifiers) {
        pushDirect(spec.exportedName, spec.exportedName === "default" ? "default" : "unknown");
      }
    }
  }
  // export default (excludes `export default interface`)
  if (/(?:^|[;}\r\n]|\*\/)[ \t]*export[ \t]+default(?!\s+interface\b)\b/.test(text)) {
    pushDirect("default", "default");
  }

  // CJS module.exports = { a, b }
  const modObj = text.match(/\bmodule\.exports\s*=\s*\{([\s\S]*?)\}/m);
  if (modObj) {
    for (const part of modObj[1].split(",")) {
      const kv = part.trim().split(":")[0].trim();
      const name = kv.split(/\s+/)[0];
      if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) pushDirect(name, "unknown");
    }
  }
  for (const m of text.matchAll(/\bexports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) pushDirect(m[1], "unknown");

  return { direct, starReExports, namedReExports };
}

function scanExportsFromText(text: string): RepoExportEntry[] {
  const parsed = parseExportsFromText(text);
  const exports: RepoExportEntry[] = [];
  const push = (name: string, kind: string): void => {
    const existing = exports.find((e) => e.name === name);
    if (!existing) exports.push({ name, kind });
    else if (existing.kind === "unknown" && kind !== "unknown") existing.kind = kind;
  };
  for (const entry of parsed.direct) push(entry.name, entry.kind);
  for (const re of parsed.namedReExports) {
    for (const spec of re.specifiers) {
      push(spec.exportedName, spec.exportedName === "default" ? "default" : "unknown");
    }
  }
  return exports;
}

function scanExportsFromFileInternal(
  absPath: string,
  depth: number,
  maxDepth: number,
  visitedStack: Set<string>,
  memo: Map<string, RepoExportEntry[]>
): { entries: RepoExportEntry[]; truncatedByCycle: boolean } {
  if (depth > maxDepth) return { entries: [], truncatedByCycle: false };
  const canonical = canonicalizePath(absPath);
  if (visitedStack.has(canonical)) return { entries: [], truncatedByCycle: true };
  if (!isExistingFile(absPath) || isDeclarationFile(absPath)) return { entries: [], truncatedByCycle: false };

  const memoKey = `${canonical}::${maxDepth - depth}`;
  const cached = memo.get(memoKey);
  if (cached) return { entries: cached, truncatedByCycle: false };

  const text = fs.readFileSync(absPath, "utf8");
  const parsed = parseExportsFromText(text);
  const entries: RepoExportEntry[] = [];
  const byName = new Map<string, RepoExportEntry>();
  const push = (entry: RepoExportEntry): void => {
    const existing = byName.get(entry.name);
    if (!existing) {
      const copy = { name: entry.name, kind: entry.kind };
      byName.set(copy.name, copy);
      entries.push(copy);
    } else if (existing.kind === "unknown" && entry.kind !== "unknown") {
      existing.kind = entry.kind;
    }
  };

  for (const entry of parsed.direct) push(entry);

  let truncatedByCycle = false;
  visitedStack.add(canonical);
  try {
    // Named re-exports: `export { a, b as c, default as Foo } from "./sub.js"`
    for (const re of parsed.namedReExports) {
      let targetExports: RepoExportEntry[] | null = null;
      if (depth < maxDepth) {
        const targetAbs = resolveRelativeModulePath(absPath, re.specifier);
        if (targetAbs) {
          const sub = scanExportsFromFileInternal(targetAbs, depth + 1, maxDepth, visitedStack, memo);
          if (sub.truncatedByCycle) truncatedByCycle = true;
          targetExports = sub.entries;
        }
      }
      for (const spec of re.specifiers) {
        const found = targetExports?.find((e) => e.name === spec.localName);
        let kind: string;
        if (spec.exportedName === "default") {
          kind = "default";
        } else if (found && found.kind !== "default") {
          kind = found.kind;
        } else {
          kind = "unknown";
        }
        push({ name: spec.exportedName, kind });
      }
    }

    // Star re-exports: `export * from "./sub.js"` (excludes `default` per ESM spec)
    if (depth < maxDepth) {
      for (const specifier of parsed.starReExports) {
        const targetAbs = resolveRelativeModulePath(absPath, specifier);
        if (!targetAbs) continue;
        const sub = scanExportsFromFileInternal(targetAbs, depth + 1, maxDepth, visitedStack, memo);
        if (sub.truncatedByCycle) truncatedByCycle = true;
        for (const entry of sub.entries) {
          if (entry.name === "default") continue;
          push(entry);
        }
      }
    }
  } finally {
    visitedStack.delete(canonical);
  }

  if (!truncatedByCycle) {
    memo.set(memoKey, entries);
  }
  return { entries, truncatedByCycle };
}

function scanExportsFromFile(absPath: string, maxDepth = DEFAULT_SCAN_MAX_DEPTH): RepoExportEntry[] {
  return scanExportsFromFileInternal(absPath, 0, maxDepth, new Set<string>(), new Map<string, RepoExportEntry[]>()).entries;
}

export async function ingestRepo(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Repo ingestor requires --source <repo-dir>");
  }
  const repoDir = path.resolve(options.cwd || process.cwd(), source);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new VibecodeError("TARGET_MISSING", `Repo source not found: ${source}`);
  }

  const warnings: Diagnostic[] = [];
  const pkgPath = path.join(repoDir, "package.json");
  let pkg: Record<string, unknown> | null = null;
  if (fs.existsSync(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (isObject(parsed)) pkg = parsed;
    } catch {
      warnings.push({ code: "PARSE_WARNING", message: "Could not parse package.json" });
    }
  }

  // 1. Collect prioritized primary (".") runtime candidates and extra subpath candidate lists
  const primaryCandidates: string[] = [];
  const subpathCandidates: Array<{ subpath: string; candidates: string[] }> = [];
  const pushPrimary = (candidates: string[]): void => {
    for (const c of candidates) {
      if (!primaryCandidates.includes(c)) primaryCandidates.push(c);
    }
  };

  if (pkg?.exports !== undefined && pkg?.exports !== null) {
    if (typeof pkg.exports === "string") {
      pushPrimary(collectExportConditionCandidates(pkg.exports));
    } else if (isObject(pkg.exports)) {
      const exportEntries = Object.entries(pkg.exports);
      const isSubpathMap = exportEntries.some(([k]) => k.startsWith("."));
      if (isSubpathMap) {
        if (Object.prototype.hasOwnProperty.call(pkg.exports, ".")) {
          pushPrimary(collectExportConditionCandidates(pkg.exports["."]));
        }
        for (const [subpath, value] of exportEntries) {
          if (subpath === "." || !subpath.startsWith(".") || subpath.includes("*") || /\.json$/i.test(subpath)) {
            continue;
          }
          const cands = collectExportConditionCandidates(value);
          if (cands.length > 0) subpathCandidates.push({ subpath, candidates: cands });
        }
      } else {
        pushPrimary(collectExportConditionCandidates(pkg.exports));
      }
    }
  }
  if (typeof pkg?.module === "string") pushPrimary(collectExportConditionCandidates(pkg.module));
  if (typeof pkg?.main === "string") pushPrimary(collectExportConditionCandidates(pkg.main));
  for (const fallback of FALLBACK_ENTRY_CANDIDATES) pushPrimary([fallback]);

  // 2. Resolve existing runtime files on disk (primary + additional subpaths)
  const seenFiles = new Set<string>();
  let primaryEntry: ResolvedRepoEntry | null = null;
  for (const cand of primaryCandidates) {
    const resolved = resolveRepoEntryCandidate(repoDir, cand);
    if (!resolved) continue;
    primaryEntry = { subpath: ".", ...resolved };
    seenFiles.add(resolved.file);
    break;
  }

  const extraEntries: ResolvedRepoEntry[] = [];
  for (const sub of subpathCandidates) {
    for (const cand of sub.candidates) {
      const resolved = resolveRepoEntryCandidate(repoDir, cand);
      if (!resolved) continue;
      if (seenFiles.has(resolved.file)) break;
      seenFiles.add(resolved.file);
      if (!primaryEntry) {
        primaryEntry = { subpath: sub.subpath, ...resolved };
      } else {
        extraEntries.push({ subpath: sub.subpath, ...resolved });
      }
      break;
    }
  }

  const filesPresent: string[] = [];
  if (primaryEntry) filesPresent.push(primaryEntry.file);
  for (const extra of extraEntries) filesPresent.push(extra.file);

  // 3. Scan ONLY primaryEntry for `inv-repo-exports` (no cross-entrypoint symbol contamination)
  let primaryExports: RepoExportEntry[] = [];
  if (primaryEntry) {
    try {
      primaryExports = scanExportsFromFile(primaryEntry.absPath);
    } catch (err: unknown) {
      warnings.push({ code: "READ_WARNING", message: `Failed to scan ${primaryEntry.file}: ${errorMessage(err)}` });
    }
  }

  const invariants: Invariant[] = [
    {
      id: "inv-repo-exports",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Public entrypoint preserves exported symbol contract",
      tags: ["repo", "exports"],
      sourceId: "src-1",
      input: {
        modulePath: primaryEntry ? primaryEntry.file : "src/index.mjs",
        language: primaryEntry ? detectModuleLanguage(primaryEntry.file) : "js"
      },
      expected: {
        filesPresent: filesPresent.length
          ? filesPresent
          : ["package.json"].filter((f) => fs.existsSync(path.join(repoDir, f))),
        exports: primaryExports
      },
      tolerance: {}
    }
  ];

  // 4. Emit separate `repo_exports` invariants for up to 5 extra subpath entrypoints that export symbols
  const usedIds = new Set<string>(["inv-repo-exports"]);
  let extraEmitted = 0;
  for (const extra of extraEntries) {
    if (extraEmitted >= MAX_EXTRA_SUBPATH_INVARIANTS) break;
    let extraExports: RepoExportEntry[] = [];
    try {
      extraExports = scanExportsFromFile(extra.absPath);
    } catch (err: unknown) {
      warnings.push({ code: "READ_WARNING", message: `Failed to scan ${extra.file}: ${errorMessage(err)}` });
      continue;
    }
    if (extraExports.length === 0) continue;

    const slug = slugifySubpath(extra.subpath);
    let invId = `inv-repo-exports-${slug}`;
    let suffix = 2;
    while (usedIds.has(invId)) {
      invId = `inv-repo-exports-${slug}-${suffix++}`;
    }
    usedIds.add(invId);

    invariants.push({
      id: invId,
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: `Subpath entrypoint ${extra.subpath} preserves exported symbol contract`,
      tags: ["repo", "exports", slug],
      sourceId: "src-1",
      input: {
        modulePath: extra.file,
        language: detectModuleLanguage(extra.file)
      },
      expected: {
        filesPresent: [extra.file],
        exports: extraExports
      },
      tolerance: {}
    });
    extraEmitted++;
  }

  if (primaryExports.length === 0 && extraEmitted === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "No exports detected; emitting filesPresent-only invariant." });
  }

  return {
    domain: "repo",
    sources: [{ id: "src-1", kind: "repo", ref: source, meta: { repoDir } }],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}

export { scanExportsFromText, scanExportsFromFile };

const WORKFLOW_TPL_TOKEN_RE = /\{\{\s*(?:vars|steps|callback)\.[^{}]+\}\}/g;
const WORKFLOW_TPL_ONLY_RE = /^\{\{\s*(?:vars|steps|callback)\.[^{}]+\}\}$/;
const WORKFLOW_AUTH_TPL_RE = /^(?:Bearer|Basic|Token|ApiKey)\s+\{\{\s*(?:vars|steps|callback)\.[^{}]+\}\}$/i;
const WORKFLOW_REDACTED_RE = /^\[REDACTED[^\]]*\]$/i;
const WORKFLOW_SENSITIVE_VAR_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|AUTH_HEADER|AUTHORIZATION|COOKIE)(?:$|_)/i;

function isSafeWorkflowPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return (
    WORKFLOW_TPL_ONLY_RE.test(trimmed) ||
    WORKFLOW_AUTH_TPL_RE.test(trimmed) ||
    WORKFLOW_REDACTED_RE.test(trimmed)
  );
}

function redactPreservingWorkflowTemplates(value: string): { value: string; redacted: boolean } {
  if (!value) return { value, redacted: false };
  if (isSafeWorkflowPlaceholder(value)) return { value, redacted: false };
  WORKFLOW_TPL_TOKEN_RE.lastIndex = 0;
  let lastIdx = 0;
  let out = "";
  let redacted = false;
  let match: RegExpExecArray | null;
  while ((match = WORKFLOW_TPL_TOKEN_RE.exec(value)) !== null) {
    const plain = value.slice(lastIdx, match.index);
    if (plain) {
      const cleaned = redactSensitiveText(plain);
      if (cleaned !== plain) redacted = true;
      out += cleaned;
    }
    out += match[0];
    lastIdx = match.index + match[0].length;
  }
  const tail = value.slice(lastIdx);
  if (tail) {
    const cleaned = redactSensitiveText(tail);
    if (cleaned !== tail) redacted = true;
    out += cleaned;
  }
  return { value: out, redacted };
}

function sanitizeWorkflowHeaders(
  rawHeaders: unknown,
  label: string,
  warnings: Diagnostic[]
): Record<string, string> | undefined {
  if (!isObject(rawHeaders)) return undefined;
  const out: Record<string, string> = {};
  let strippedCount = 0;
  for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
    const key = rawKey.trim();
    if (!key || isForbiddenObjectKey(key) || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    if (isSensitiveHeaderName(key)) {
      if (isSafeWorkflowPlaceholder(strVal)) {
        defineOwnProp(out, key, strVal);
      } else {
        strippedCount++;
      }
      continue;
    }
    const { value: cleaned, redacted } = redactPreservingWorkflowTemplates(strVal);
    if (redacted) strippedCount++;
    defineOwnProp(out, key, cleaned);
  }
  if (strippedCount > 0) {
    warnings.push({
      code: "SECRET_REDACTED",
      message: `Stripped/redacted ${strippedCount} literal secret header(s) in ${label}; use {{vars.*}} placeholders.`
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeWorkflowQuery(
  rawQuery: unknown,
  label: string,
  warnings: Diagnostic[]
): Record<string, string | number | boolean> | undefined {
  if (!isObject(rawQuery)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let strippedCount = 0;
  for (const [rawKey, rawVal] of Object.entries(rawQuery)) {
    if (isForbiddenObjectKey(rawKey) || rawVal === undefined || rawVal === null) continue;
    if (isSensitiveQueryParamName(rawKey) || isSensitiveKeyName(rawKey)) {
      if (typeof rawVal === "string" && isSafeWorkflowPlaceholder(rawVal)) {
        defineOwnProp(out, rawKey, rawVal);
      } else {
        strippedCount++;
      }
      continue;
    }
    if (typeof rawVal === "string") {
      const { value: cleaned, redacted } = redactPreservingWorkflowTemplates(rawVal);
      if (redacted) strippedCount++;
      defineOwnProp(out, rawKey, cleaned);
    } else if (typeof rawVal === "number" || typeof rawVal === "boolean") {
      defineOwnProp(out, rawKey, rawVal);
    }
  }
  if (strippedCount > 0) {
    warnings.push({
      code: "SECRET_REDACTED",
      message: `Stripped/redacted ${strippedCount} literal secret query param(s) in ${label}; use {{vars.*}} placeholders.`
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeWorkflowDeepValue(
  value: unknown,
  label: string,
  warnings: Diagnostic[],
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (depth > 24 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    const { value: cleaned, redacted } = redactPreservingWorkflowTemplates(value);
    if (redacted) {
      warnings.push({
        code: "SECRET_REDACTED",
        message: `Redacted literal secret string in ${label}; use {{vars.*}} placeholders.`
      });
    }
    return cleaned;
  }
  if (typeof value !== "object") return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeWorkflowDeepValue(item, label, warnings, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenObjectKey(k) || v === undefined) continue;
      if (isSensitiveKeyName(k) || isSensitiveHeaderName(k)) {
        if (typeof v === "string") {
          if (isSafeWorkflowPlaceholder(v)) {
            defineOwnProp(out, k, v);
          } else {
            defineOwnProp(out, k, "[REDACTED]");
            warnings.push({
              code: "SECRET_REDACTED",
              message: `Redacted literal secret field "${k}" in ${label}; use {{vars.*}} placeholders.`
            });
          }
          continue;
        }
        if (typeof v === "number" || typeof v === "boolean") {
          defineOwnProp(out, k, "[REDACTED]");
          warnings.push({
            code: "SECRET_REDACTED",
            message: `Redacted literal secret field "${k}" in ${label}; use {{vars.*}} placeholders.`
          });
          continue;
        }
      }
      defineOwnProp(out, k, sanitizeWorkflowDeepValue(v, label, warnings, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeWorkflowHmac(
  rawHmac: unknown,
  label: string,
  warnings: Diagnostic[]
): Record<string, unknown> | undefined {
  if (!isObject(rawHmac)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawHmac)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    if (k === "secret" && typeof v === "string") {
      if (v.trim().length > 0 && !isSafeWorkflowPlaceholder(v)) {
        defineOwnProp(out, "secret", "[REDACTED]");
        warnings.push({
          code: "SECRET_REDACTED",
          message: `Redacted literal secret in ${label}.secret; use secretVar or {{vars.*}} placeholders.`
        });
      } else {
        defineOwnProp(out, "secret", v);
      }
      continue;
    }
    if (k === "secretVar" && typeof v === "string") {
      defineOwnProp(out, "secretVar", v);
      continue;
    }
    if (typeof v === "string") {
      const { value: cleaned } = redactPreservingWorkflowTemplates(v);
      defineOwnProp(out, k, cleaned);
    } else {
      defineOwnProp(out, k, v);
    }
  }
  return out;
}

function sanitizeWorkflowStep(
  rawStep: Record<string, unknown>,
  label: string,
  warnings: Diagnostic[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawStep)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    if (k === "path" && typeof v === "string") {
      const { value: cleaned, redacted } = redactPreservingWorkflowTemplates(v);
      if (redacted) {
        warnings.push({
          code: "SECRET_REDACTED",
          message: `Redacted literal secret in ${label}.path; use {{vars.*}} placeholders.`
        });
      }
      defineOwnProp(out, "path", cleaned);
    } else if (k === "headers") {
      const cleanHeaders = sanitizeWorkflowHeaders(v, `${label}.headers`, warnings);
      if (cleanHeaders) defineOwnProp(out, "headers", cleanHeaders);
    } else if (k === "query") {
      const cleanQuery = sanitizeWorkflowQuery(v, `${label}.query`, warnings);
      if (cleanQuery) defineOwnProp(out, "query", cleanQuery);
    } else if (k === "body") {
      defineOwnProp(out, "body", sanitizeWorkflowDeepValue(v, `${label}.body`, warnings));
    } else if (k === "hmacSign") {
      const cleanHmac = sanitizeWorkflowHmac(v, `${label}.hmacSign`, warnings);
      if (cleanHmac) defineOwnProp(out, "hmacSign", cleanHmac);
    } else if (k === "callback" && isObject(v)) {
      const cbOut: Record<string, unknown> = {};
      for (const [ck, cv] of Object.entries(v)) {
        if (isForbiddenObjectKey(ck) || cv === undefined) continue;
        if (ck === "hmac") {
          const cleanHmac = sanitizeWorkflowHmac(cv, `${label}.callback.hmac`, warnings);
          if (cleanHmac) defineOwnProp(cbOut, "hmac", cleanHmac);
        } else if (ck === "path" && typeof cv === "string") {
          const { value: cleaned } = redactPreservingWorkflowTemplates(cv);
          defineOwnProp(cbOut, "path", cleaned);
        } else {
          defineOwnProp(cbOut, ck, cv);
        }
      }
      defineOwnProp(out, "callback", cbOut);
    } else if (k === "expected" && isObject(v)) {
      const expOut: Record<string, unknown> = {};
      for (const [ek, ev] of Object.entries(v)) {
        if (isForbiddenObjectKey(ek) || ev === undefined) continue;
        if (ek === "headers") {
          const cleanHeaders = sanitizeWorkflowHeaders(ev, `${label}.expected.headers`, warnings);
          if (cleanHeaders) defineOwnProp(expOut, "headers", cleanHeaders);
        } else {
          defineOwnProp(expOut, ek, sanitizeWorkflowDeepValue(ev, `${label}.expected.${ek}`, warnings));
        }
      }
      defineOwnProp(out, "expected", expOut);
    } else {
      defineOwnProp(out, k, v);
    }
  }
  return out;
}

function sanitizeWorkflowVars(
  rawVars: unknown,
  label: string,
  warnings: Diagnostic[]
): Record<string, string> | undefined {
  if (!isObject(rawVars)) return undefined;
  const out: Record<string, string> = {};
  let redactedCount = 0;
  for (const [k, v] of Object.entries(rawVars)) {
    if (isForbiddenObjectKey(k) || v === undefined || v === null) continue;
    const strVal = String(v);
    if (isSafeWorkflowPlaceholder(strVal)) {
      defineOwnProp(out, k, strVal);
    } else if (
      isSensitiveKeyName(k) ||
      isSensitiveHeaderName(k) ||
      isSensitiveQueryParamName(k) ||
      WORKFLOW_SENSITIVE_VAR_RE.test(k)
    ) {
      defineOwnProp(out, k, "[REDACTED]");
      redactedCount++;
    } else {
      const { value: cleaned, redacted } = redactPreservingWorkflowTemplates(strVal);
      if (redacted) redactedCount++;
      defineOwnProp(out, k, cleaned);
    }
  }
  if (redactedCount > 0) {
    warnings.push({
      code: "SECRET_REDACTED",
      message: `Redacted ${redactedCount} literal secret variable(s) in ${label}; supply secrets at runtime via --var or VIBECODE_VAR_*.`
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildWorkflowInvariantFromFlow(
  wf: Record<string, unknown>,
  idx: number,
  totalFlows: number,
  usedIds: Set<string>,
  warnings: Diagnostic[]
): Invariant {
  const rawId = typeof wf.id === "string" && wf.id.trim() ? wf.id.trim() : totalFlows === 1 ? "inv-api-workflow" : `inv-api-workflow-${idx + 1}`;
  const id = allocateUniqueId(rawId, usedIds);
  const label = `flow[${idx}]`;
  const steps = (wf.steps as Record<string, unknown>[]).map((s, j) => sanitizeWorkflowStep(s, `${label}.steps[${j}]`, warnings));
  const finallySteps = Array.isArray(wf.finallySteps)
    ? (wf.finallySteps as Record<string, unknown>[]).map((s, j) => sanitizeWorkflowStep(s, `${label}.finallySteps[${j}]`, warnings))
    : undefined;
  const cleanVars = sanitizeWorkflowVars(wf.vars, `${label}.vars`, warnings);

  const input: Record<string, unknown> = {
    steps
  };
  if (finallySteps && finallySteps.length > 0) input.finallySteps = finallySteps;
  if (cleanVars) input.vars = cleanVars;
  if (typeof wf.cookieJar === "boolean") input.cookieJar = wf.cookieJar;
  if (typeof wf.callbackServer === "boolean") input.callbackServer = wf.callbackServer;
  if (typeof wf.timeoutMs === "number" && Number.isFinite(wf.timeoutMs) && wf.timeoutMs > 0) {
    input.timeoutMs = wf.timeoutMs;
  }

  const extraTags = Array.isArray(wf.tags)
    ? wf.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];
  const tags = [...new Set(["api", "http_workflow", ...extraTags])];

  return {
    id,
    domain: "api",
    type: "http_workflow",
    severity: wf.severity === "soft" ? "soft" : "hard",
    description:
      typeof wf.description === "string" && wf.description.trim()
        ? wf.description.trim()
        : `HTTP workflow ${id} preserves end-to-end state and assertions`,
    tags,
    sourceId: "src-1",
    input: input as InvariantInput,
    expected: {},
    tolerance: {}
  };
}

export async function ingestApi(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const hasFlow = options.flow !== undefined && options.flow !== null;
  let validatedFlows: Record<string, unknown>[] = [];
  if (hasFlow) {
    assertNoForbiddenObjectKeysDeep(options.flow, "flow", { errorCode: "CONTRACT_INVALID" });
    const rawFlows = Array.isArray(options.flow) ? options.flow : [options.flow];
    if (rawFlows.length === 0) {
      throw new VibecodeError("CONTRACT_INVALID", "API flow array must not be empty.");
    }
    for (let i = 0; i < rawFlows.length; i++) {
      const wf = rawFlows[i];
      if (!isPlainObjectSafe(wf) || !Array.isArray(wf.steps) || wf.steps.length === 0) {
        throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}] must be a plain object with a non-empty steps array.`);
      }
      for (let j = 0; j < wf.steps.length; j++) {
        const step = wf.steps[j];
        if (!isPlainObjectSafe(step) || typeof step.id !== "string" || !step.id.trim()) {
          throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}].steps[${j}].id must be a non-empty string.`);
        }
        if (step.poll !== undefined && step.callback !== undefined) {
          throw new VibecodeError("CONTRACT_INVALID", "http_workflow step cannot specify both poll and callback");
        }
        if (step.callback === undefined && typeof step.path !== "string") {
          throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}].steps[${j}].path must be a string.`);
        }
      }
      if (wf.finallySteps !== undefined) {
        if (!Array.isArray(wf.finallySteps)) {
          throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}].finallySteps must be an array.`);
        }
        for (let j = 0; j < wf.finallySteps.length; j++) {
          const step = wf.finallySteps[j];
          if (!isPlainObjectSafe(step) || typeof step.id !== "string" || !step.id.trim()) {
            throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}].finallySteps[${j}].id must be a non-empty string.`);
          }
          if (step.poll !== undefined && step.callback !== undefined) {
            throw new VibecodeError("CONTRACT_INVALID", "http_workflow step cannot specify both poll and callback");
          }
          if (step.callback === undefined && typeof step.path !== "string") {
            throw new VibecodeError("CONTRACT_INVALID", `API flow[${i}].finallySteps[${j}].path must be a string.`);
          }
        }
      }
      validatedFlows.push(wf);
    }
  }

  const rawSource = typeof options.source === "string" ? options.source.trim() : "";
  if (!rawSource && !hasFlow) {
    throw new VibecodeError("TARGET_MISSING", "API ingestor requires --source <base-url-or-openapi.json>");
  }
  const source = rawSource || (typeof options.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : "flow");
  const warnings: Diagnostic[] = [];
  let baseUrl = source;
  let endpoints: NormalizedEndpoint[] = [];
  let specDoc: Record<string, unknown> | null = null;
  let specMode = false;

  const hasExplicitEndpoints =
    (Array.isArray(options.endpoints) && options.endpoints.length > 0) || typeof options.endpointsFile === "string";
  if (Array.isArray(options.endpoints) && options.endpoints.length) {
    endpoints = options.endpoints.map((e) => normalizeEndpoint(e)).filter((e): e is NormalizedEndpoint => e !== null);
  } else if (typeof options.endpointsFile === "string") {
    const raw: unknown = JSON.parse(fs.readFileSync(path.resolve(options.cwd || process.cwd(), options.endpointsFile), "utf8"));
    const arr = Array.isArray(raw) ? raw : (isObject(raw) && Array.isArray(raw.endpoints) ? raw.endpoints : []);
    endpoints = arr
      .map((e) => normalizeEndpoint(e as string | ApiEndpointOption))
      .filter((e): e is NormalizedEndpoint => e !== null);
  }

  const isUrl = /^https?:\/\//i.test(source);
  if (!isUrl && rawSource) {
    const abs = path.resolve(options.cwd || process.cwd(), source);
    const lowerAbs = abs.toLowerCase();
    const isJsonSpec = lowerAbs.endsWith(".json");
    const isYamlSpec = lowerAbs.endsWith(".yaml") || lowerAbs.endsWith(".yml");
    if (fs.existsSync(abs) && (isJsonSpec || isYamlSpec)) {
      try {
        const rawText = fs.readFileSync(abs, "utf8");
        const doc: unknown = isYamlSpec ? parseYaml(rawText) : JSON.parse(rawText);
        if (isOpenApiDoc(doc)) {
          specDoc = doc;
          baseUrl = pickBaseUrlFromSpec(doc, options);
          if (endpoints.length === 0) {
            endpoints = endpointsFromOpenApiDoc(doc, { includeMutating: options.includeMutating === true });
            specMode = true;
          }
        }
      } catch (err: unknown) {
        warnings.push({ code: "BRIDGE_FORMAT_WARNING", message: `Failed to parse OpenAPI source: ${errorMessage(err)}` });
      }
    }
  }

  if (!specDoc && typeof options.baseUrl === "string" && options.baseUrl.trim()) baseUrl = options.baseUrl.trim();
  const skipDefaultProbes =
    hasFlow &&
    !hasExplicitEndpoints &&
    !specDoc &&
    (!/^https?:\/\//i.test(baseUrl) || options.offline === true || options.noDefaultProbes === true);
  if (endpoints.length === 0 && !skipDefaultProbes) {
    if (isUrl && !specDoc && !(typeof options.baseUrl === "string" && options.baseUrl)) {
      try {
        const parsed = new URL(source);
        if ((parsed.pathname && parsed.pathname !== "/") || parsed.search) {
          baseUrl = parsed.origin;
          const queryObj = parsed.search ? Object.fromEntries(parsed.searchParams.entries()) : undefined;
          endpoints = [{ method: "GET", path: parsed.pathname || "/", query: queryObj, headers: {}, body: null }];
        }
      } catch {
        // fall through to default probes
      }
    }
    if (endpoints.length === 0) {
      endpoints = [
        { method: "GET", path: "/health", headers: {}, body: null },
        { method: "GET", path: "/", headers: {}, body: null }
      ];
    }
  }

  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];
  for (const ep of endpoints.slice(0, 25)) {
    const method = String(ep.method || "GET").toUpperCase();
    const probeHeaders = mergeHeaders(ep.headers, globalHeaders);
    let observed: HttpResponseObservation | null = null;
    let probeFailed: unknown = null;
    const shouldProbe = !(options.offline === true && specMode);
    if (shouldProbe && (ep.format === "sse" || ep.format === "ndjson") && !deps.fetchJson) {
      // Incremental streaming probe avoids buffering infinite SSE streams until timeout.
      try {
        const { probeHttpStreamLive } = await import("./stream.js");
        const streamUrl = new URL(buildApiUrl(baseUrl, ep.path, ep.query));
        const obsStream = await probeHttpStreamLive(
          streamUrl,
          method,
          probeHeaders,
          ep.body ?? null,
          ep.format,
          ep.timeoutMs || 10000,
          1024 * 1024,
          typeof ep.maxEvents === "number" && ep.maxEvents > 0 ? ep.maxEvents : 10,
          new Set<string>(),
          {}
        );
        const ctHeader = String(obsStream.headers["content-type"] || (ep.format === "sse" ? "text/event-stream" : "application/x-ndjson"));
        const streamExpected: InvariantExpected = {
          status: ep.expectedStatus ?? obsStream.status,
          headers: redactHeaders({ "content-type": ctHeader }, "strip"),
          ...(obsStream.events.length > 0 ? { minEvents: obsStream.events.length } : {}),
          ...(obsStream.malformedCount === 0 ? { forbidMalformedEvents: true } : {}),
          ...(obsStream.format === "sse" ? { ignoreEmptyKeepalives: true } : {}),
          ...(obsStream.events.length > 0
            ? {
                orderedEvents: obsStream.events.slice(0, 3).map((ev) => ({
                  ...(obsStream.format === "sse" && ev.event ? { event: redactSensitiveText(ev.event) } : {}),
                  ...(ev.hasJson && (isObject(ev.json) || Array.isArray(ev.json))
                    ? { jsonSchema: synthesizeSchema(ev.json) }
                    : { dataExact: redactSensitiveText(ev.data) })
                }))
              }
            : {})
        };
        if (ep.jsonPaths) streamExpected.jsonPaths = ep.jsonPaths;
        const baseId = ep.id || `inv-api-${method.toLowerCase()}-${slugifyId(ep.path)}`;
        const id = allocateUniqueId(baseId || "api", usedIds);
        invariants.push({
          id,
          domain: "api",
          type: "http_stream",
          severity: "hard",
          description: `${method} ${ep.path} preserves ${obsStream.format.toUpperCase()} stream contract`,
          tags: ["api", "http_stream", ep.fromSpec ? "openapi" : "auto-probe", "observed"],
          sourceId: "src-1",
          input: {
            method,
            path: ep.path,
            headers: redactHeaders(probeHeaders, "strip"),
            ...(ep.query ? { query: ep.query } : {}),
            body: ep.body ?? null,
            format: obsStream.format,
            ...(typeof ep.maxEvents === "number" ? { maxEvents: ep.maxEvents } : {}),
            timeoutMs: ep.timeoutMs || 10000
          },
          expected: streamExpected,
          tolerance: {}
        });
        continue;
      } catch (err: unknown) {
        probeFailed = err;
      }
    }
    if (shouldProbe && !probeFailed) {
      try {
        const url = buildApiUrl(baseUrl, ep.path, ep.query);
        observed = await (deps.fetchJson || fetchJson)(url, {
          method,
          headers: probeHeaders,
          body: ep.body ?? null,
          timeoutMs: ep.timeoutMs || 10000
        });
      } catch (err: unknown) {
        probeFailed = err;
      }
    }
    const canUseSpecFallback = specMode && (options.offline === true || Boolean(probeFailed));
    if (!observed && !canUseSpecFallback) {
      if (probeFailed) warnings.push({ code: "EXEC_ERROR", message: `Failed to probe ${method} ${ep.path}: ${errorMessage(probeFailed)}` });
      continue;
    }
    if (!observed && canUseSpecFallback) {
      const msg = options.offline === true
        ? `Offline spec-only mode: emitted ${method} ${ep.path} from OpenAPI spec`
        : `Live probe failed for ${method} ${ep.path}; fell back to OpenAPI spec: ${probeFailed ? errorMessage(probeFailed) : "unknown error"}`;
      warnings.push({ code: options.offline === true ? "ADAPTER_DEGRADED" : "EXEC_ERROR", message: msg });
    }

    const ct = observed ? String(observed.headers?.["content-type"] || "") : "";
    const isStreamObs = Boolean(observed && /text\/event-stream|ndjson|jsonl|json-seq/i.test(ct));
    if (observed && isStreamObs) {
      const { parseSseText, parseNdjsonText } = await import("../oracles/stream.js");
      const streamFmt: "sse" | "ndjson" =
        ep.format === "sse" || ep.format === "ndjson"
          ? ep.format
          : ct.toLowerCase().includes("text/event-stream")
            ? "sse"
            : "ndjson";
      type Collected = { event: string; data: string; hasJson: boolean; json: unknown };
      let complete: Collected[] = [];
      let isCleanTail = false;
      if (streamFmt === "sse") {
        const parsedSse = parseSseText(observed.text || "");
        complete = parsedSse
          .filter((e) => !e.truncated)
          .map((e) => ({
            event: e.event,
            data: e.data,
            hasJson: Object.prototype.hasOwnProperty.call(e, "json"),
            json: e.json
          }));
        isCleanTail = parsedSse.length > 0 && !parsedSse[parsedSse.length - 1].truncated;
      } else {
        let ndText = observed.text || "";
        if (ndText.length > 0 && !ndText.endsWith("\n")) {
          const lastNl = ndText.lastIndexOf("\n");
          const tail = (lastNl >= 0 ? ndText.slice(lastNl + 1) : ndText).trim();
          if (tail) {
            try {
              JSON.parse(tail);
            } catch {
              ndText = lastNl >= 0 ? ndText.slice(0, lastNl + 1) : "";
            }
          }
        }
        const parsedNd = parseNdjsonText(ndText);
        complete = parsedNd.items.map((item) => ({
          event: "message",
          data: JSON.stringify(item),
          hasJson: true,
          json: item
        }));
        isCleanTail = complete.length > 0;
      }

      const scrubStreamObj = (val: unknown, depth = 0): unknown => {
        if (depth > 16 || val === null || typeof val === "boolean" || typeof val === "number") return val;
        if (typeof val === "string") return redactSensitiveText(val);
        if (Array.isArray(val)) return val.map((item) => scrubStreamObj(item, depth + 1));
        if (isPlainObjectSafe(val)) {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val)) {
            if (isForbiddenObjectKey(k) || isSensitiveKeyName(k) || isSensitiveHeaderName(k)) continue;
            const cleaned = scrubStreamObj(v, depth + 1);
            if (cleaned !== undefined) defineOwnProp(out, k, cleaned);
          }
          return Object.keys(out).length > 0 ? out : undefined;
        }
        return undefined;
      };
      const buildEvExp = (ev: Collected): StreamEventExpectation => {
        const rule: StreamEventExpectation = {};
        if (streamFmt === "sse" && ev.event) rule.event = redactSensitiveText(ev.event);
        if (ev.hasJson && (isObject(ev.json) || Array.isArray(ev.json))) {
          rule.jsonSchema = synthesizeSchema(ev.json);
          if (isObject(ev.json)) {
            const sub = scrubStreamObj(ev.json);
            if (isObject(sub)) rule.jsonSubset = sub;
          }
        } else {
          rule.dataExact = redactSensitiveText(ev.data);
        }
        return rule;
      };
      const isTerminalEv = (ev: Collected): boolean => {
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
        status: ep.expectedStatus ?? observed.status,
        headers: redactHeaders({ "content-type": ct }, "strip"),
        ...(complete.length > 0 ? { minEvents: complete.length } : {}),
        forbidMalformedEvents: true,
        ...(complete.length > 0 ? { orderedEvents: complete.slice(0, 3).map(buildEvExp) } : {})
      };
      if (isCleanTail && complete.length > 0 && isTerminalEv(complete[complete.length - 1])) {
        streamExpected.terminalEvent = buildEvExp(complete[complete.length - 1]);
      }
      if (ep.jsonPaths) streamExpected.jsonPaths = ep.jsonPaths;

      const baseId = ep.id || `inv-api-${method.toLowerCase()}-${slugifyId(ep.path)}`;
      const id = allocateUniqueId(baseId || "api", usedIds);
      invariants.push({
        id,
        domain: "api",
        type: "http_stream",
        severity: "hard",
        description: `${method} ${ep.path} preserves ${streamFmt.toUpperCase()} stream contract`,
        tags: ["api", "http_stream", ep.fromSpec ? "openapi" : "auto-probe", "observed"],
        sourceId: "src-1",
        input: {
          method,
          path: ep.path,
          headers: redactHeaders(probeHeaders, "strip"),
          ...(ep.query ? { query: ep.query } : {}),
          body: ep.body ?? null,
          format: ep.format ?? streamFmt,
          ...(typeof ep.maxEvents === "number" ? { maxEvents: ep.maxEvents } : {}),
          timeoutMs: ep.timeoutMs || 10000
        },
        expected: streamExpected,
        tolerance: {}
      });
      continue;
    }

    const expected: InvariantExpected = {};
    const DYNAMIC_MUTATION_KEY_RE = /^(?:id|_id|uuid|guid|createdAt|created_at|updatedAt|updated_at|requestId|request_id|traceId|trace_id|timestamp)$/i;
    const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
    const UUID_STR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const isVolatileGeneratedField = (key: string, val: unknown, reqBodyObj: Record<string, unknown> | null): boolean => {
      if (reqBodyObj && Object.prototype.hasOwnProperty.call(reqBodyObj, key)) return false;
      if (typeof val === "string" && (ISO_TS_RE.test(val) || UUID_STR_RE.test(val))) return true;
      if (DYNAMIC_MUTATION_KEY_RE.test(key) && (method === "POST" || method === "PUT" || method === "PATCH")) {
        return typeof val === "string" || typeof val === "number";
      }
      return false;
    };
    const pruneDynamicSubset = (val: unknown, reqBodyObj: Record<string, unknown> | null, depth = 0): unknown => {
      if (depth > 12 || val === null || val === undefined) return val;
      if (Array.isArray(val)) return val.map((item) => pruneDynamicSubset(item, null, depth + 1));
      if (!isObject(val)) return val;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        if (isForbiddenObjectKey(k)) continue;
        if (isVolatileGeneratedField(k, v, reqBodyObj)) continue;
        defineOwnProp(out, k, pruneDynamicSubset(v, null, depth + 1));
      }
      return out;
    };

    if (observed) {
      expected.status = ep.expectedStatus ?? observed.status;
      if (ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      else if (observed.json !== null && (isObject(observed.json) || Array.isArray(observed.json))) {
        expected.jsonSchema = synthesizeSchema(observed.json);
      }
      if (observed.json !== null && (isObject(observed.json) || Array.isArray(observed.json))) {
        const reqBodyObj = isObject(ep.body) ? ep.body : null;
        const pruned = pruneDynamicSubset(observed.json, reqBodyObj);
        if (Array.isArray(pruned)) {
          expected.jsonSubset = pruned;
        } else if (isObject(pruned) && Object.keys(pruned).length > 0) {
          expected.jsonSubset = pruned;
        }
      } else if (typeof observed.text === "string" && observed.text.length > 0 && observed.text.length <= 2048) {
        const redactedBody = redactSensitiveText(observed.text);
        if (redactedBody === observed.text && !/text\/html/i.test(ct)) {
          expected.bodyExact = observed.text;
        }
      }
      // Capture deterministic content-type header when observed on non-JSON responses.
      const obsCt = typeof observed.headers?.["content-type"] === "string" ? observed.headers["content-type"].split(";")[0].trim() : "";
      if (obsCt && observed.json === null) {
        expected.headers = redactHeaders(
          { ...(isObject(expected.headers) ? expected.headers : {}), "content-type": obsCt },
          "strip"
        );
      }
      if (ep.jsonPaths) expected.jsonPaths = ep.jsonPaths;
      if (specMode && ep.fromSpec && ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      if (specMode && ep.fromSpec && ep.expectedContentType) {
        expected.headers = redactHeaders(
          { ...(isObject(expected.headers) ? expected.headers : {}), "content-type": ep.expectedContentType },
          "strip"
        );
      }
    } else {
      expected.status = ep.expectedStatus ?? 200;
      if (ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      if (ep.jsonPaths) expected.jsonPaths = ep.jsonPaths;
      if (ep.expectedContentType) expected.headers = redactHeaders({ "content-type": ep.expectedContentType }, "strip");
    }

    const baseId = ep.id || `inv-api-${method.toLowerCase()}-${slugifyId(ep.path)}`;
    const id = allocateUniqueId(baseId || "api", usedIds);
    const tags = ["api", "http", ep.fromSpec ? "openapi" : "auto-probe", observed ? "observed" : "spec-only"];
    invariants.push({
      id,
      domain: "api",
      type: "http",
      severity: "hard",
      description: `${method} ${ep.path} matches ${observed ? "observed" : "OpenAPI"} contract`,
      tags,
      sourceId: "src-1",
      input: {
        method,
        path: ep.path,
        headers: redactHeaders(probeHeaders, "strip"),
        ...(ep.query ? { query: ep.query } : {}),
        body: ep.body ?? null,
        timeoutMs: ep.timeoutMs || 10000
      },
      expected,
      tolerance: {}
    });
  }

  for (let i = 0; i < validatedFlows.length; i++) {
    invariants.push(buildWorkflowInvariantFromFlow(validatedFlows[i], i, validatedFlows.length, usedIds, warnings));
  }

  // Synthesize a safe negative 404 holdout probe against live HTTP APIs when not offline/custom-mocked.
  if (
    !options.offline &&
    !options.noDefaultProbes &&
    !deps.fetchJson &&
    baseUrl &&
    /^https?:\/\//i.test(baseUrl) &&
    invariants.length > 0 &&
    !invariants.some((inv) => inv.holdout === true)
  ) {
    try {
      const notFoundPath = "/__vibecode_not_found_probe__";
      const probeUrl = buildApiUrl(baseUrl, notFoundPath);
      const nfObs = await fetchJson(probeUrl, { method: "GET", headers: globalHeaders || {}, timeoutMs: 3000 });
      if (nfObs.status === 404) {
        invariants.push({
          id: allocateUniqueId("inv-api-holdout-404", usedIds),
          domain: "api",
          type: "http",
          severity: "hard",
          holdout: true,
          holdoutHint: "Unknown API endpoint 404 handling",
          description: "GET /__vibecode_not_found_probe__ returns HTTP 404",
          tags: ["api", "http", "holdout", "negative", "404"],
          sourceId: "src-1",
          input: { method: "GET", path: notFoundPath, headers: redactHeaders(globalHeaders || {}, "strip"), body: null, timeoutMs: 5000 },
          expected: { status: 404 },
          tolerance: {}
        });
      }
    } catch {
      // Non-fatal if server rejects or ignores negative probe
    }
  }

  return {
    domain: "api",
    sources: [{ id: "src-1", kind: specDoc ? "openapi" : hasFlow && !rawSource ? "flow" : "api", ref: source, meta: { baseUrl, spec: Boolean(specDoc), flow: hasFlow } }],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
