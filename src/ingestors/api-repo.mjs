import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.mjs";

function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function asArray(v) { return Array.isArray(v) ? v : []; }

function synthesizeSchema(value) {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", items: value.length ? synthesizeSchema(value[0]) : {} };
  if (isObject(value)) {
    const properties = {};
    for (const [k, v] of Object.entries(value)) properties[k] = synthesizeSchema(v);
    return { type: "object", required: Object.keys(value), properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

async function fetchJson(url, { method = "GET", headers = {}, body, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
      signal: ctrl.signal
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    const headersObj = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(t);
  }
}

function normalizeEndpoint(ep) {
  if (typeof ep === "string") return { method: "GET", path: ep, headers: {}, body: null, explicit: true };
  if (!isObject(ep)) return null;
  const method = String(ep.method || "GET").toUpperCase();
  const p = ep.path || ep.url || "/";
  const pathOnly = /^https?:\/\//i.test(p) ? new URL(p).pathname + new URL(p).search : p;
  return {
    id: ep.id,
    method,
    path: pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`,
    headers: isObject(ep.headers) ? ep.headers : {},
    query: isObject(ep.query) ? ep.query : undefined,
    body: ep.body ?? null,
    expectedStatus: ep.expectedStatus,
    jsonSchema: ep.jsonSchema,
    jsonPaths: ep.jsonPaths,
    explicit: true
  };
}

function buildApiUrl(base, p, query) {
  const baseUrl = /^https?:\/\//i.test(base) ? base : `http://${base}`;
  const baseObj = new URL(baseUrl);
  let url;
  if (/^https?:\/\//i.test(p)) {
    url = new URL(p);
  } else {
    const pathPart = String(p || "/");
    if (pathPart.startsWith("/")) {
      const basePath = baseObj.pathname.replace(/\/$/, "");
      const merged = `${basePath}${pathPart}` || "/";
      url = new URL(baseObj.origin);
      url.pathname = merged.startsWith("/") ? merged : `/${merged}`;
    } else {
      url = new URL(pathPart, baseObj);
    }
  }
  if (isObject(query)) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

function slugify(text, fallback = "root") {
  const s = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return s || fallback;
}

function uniqueId(base, used) {
  let id = base.startsWith("inv-") ? base : `inv-${base}`;
  id = slugify(id.replace(/^inv-/, ""), "api");
  id = `inv-${id}`;
  if (!used.has(id)) { used.add(id); return id; }
  let n = 2;
  while (used.has(`${id}-${n}`)) n++;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function decodeJsonPointerSegment(seg) {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveJsonPointer(doc, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/").map(decodeJsonPointerSegment);
  let cur = doc;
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

function mergeSchemas(base, extra) {
  if (!isObject(base)) return extra;
  if (!isObject(extra)) return base;
  const out = { ...base, ...extra };
  // merge required
  const req = [...new Set([...(Array.isArray(base.required) ? base.required : []), ...(Array.isArray(extra.required) ? extra.required : [])])];
  if (req.length) out.required = req;
  // merge properties
  if (isObject(base.properties) || isObject(extra.properties)) {
    out.properties = { ...(isObject(base.properties) ? base.properties : {}), ...(isObject(extra.properties) ? extra.properties : {}) };
  }
  // merge items shallowly if both objects
  if (isObject(base.items) && isObject(extra.items)) out.items = mergeSchemas(base.items, extra.items);
  return out;
}

function resolveSchema(schema, doc, stack = [], memo = new Map()) {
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
    const sibling = { ...schema };
    delete sibling.$ref;
    const merged = Object.keys(sibling).length ? mergeSchemas(resolvedTarget, resolveSchema(sibling, doc, stack, memo)) : resolvedTarget;
    memo.set(ref, merged);
    return merged;
  }

  if (Array.isArray(schema.allOf)) {
    let merged = {};
    for (const part of schema.allOf) {
      merged = mergeSchemas(merged, resolveSchema(part, doc, stack, memo));
    }
    const rest = { ...schema };
    delete rest.allOf;
    const resolvedRest = resolveSchema(rest, doc, stack, memo);
    return mergeSchemas(merged, isObject(resolvedRest) ? resolvedRest : {});
  }

  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && isObject(v)) {
      out[k] = {};
      for (const [pk, pv] of Object.entries(v)) out[k][pk] = resolveSchema(pv, doc, stack, memo);
    } else if (k === "items") {
      out[k] = resolveSchema(v, doc, stack, memo);
    } else if (k === "additionalProperties" && isObject(v)) {
      out[k] = resolveSchema(v, doc, stack, memo);
    } else if ((k === "anyOf" || k === "oneOf") && Array.isArray(v)) {
      out[k] = v.map((x) => resolveSchema(x, doc, stack, memo));
    } else {
      out[k] = v;
    }
  }
  return out;
}

function pickParamValue(param) {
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

function substitutePathParams(p, params) {
  return String(p).replace(/\{([^}]+)\}/g, (_, name) => {
    const param = params.find((pr) => pr.in === "path" && pr.name === name);
    const val = pickParamValue(param);
    return encodeURIComponent(String(val ?? "sample"));
  });
}

function collectParams(pathItem, op) {
  const all = [...asArray(pathItem?.parameters), ...asArray(op?.parameters)].filter(isObject);
  // op overrides path-level by name+in
  const map = new Map();
  for (const p of all) {
    const key = `${p.in}:${p.name}`;
    map.set(key, p);
  }
  return [...map.values()];
}

function getResponseSpec(op, doc) {
  const responses = isObject(op?.responses) ? op.responses : {};
  const codes = Object.keys(responses);
  const preferred = ["200", "201", "204", "default", ...codes].find((c) => c in responses);
  if (!preferred) return { status: 200 };
  const resp = responses[preferred] || {};
  const status = preferred === "default" ? 200 : Number(preferred);
  let schema;
  let contentType;
  if (isObject(resp.content)) {
    const jsonKey = Object.keys(resp.content).find((k) => k.toLowerCase().includes("json")) || Object.keys(resp.content)[0];
    if (jsonKey) {
      contentType = jsonKey;
      const media = resp.content[jsonKey];
      if (isObject(media?.schema)) schema = resolveSchema(media.schema, doc);
    }
  } else if (resp.schema) { // swagger 2.0
    schema = resolveSchema(resp.schema, doc);
    contentType = "application/json";
  }
  return { status: Number.isFinite(status) ? status : 200, schema, contentType };
}

function endpointsFromOpenApiDoc(doc, options = {}) {
  const eps = [];
  const paths = isObject(doc?.paths) ? doc.paths : {};
  const includeMutating = options.includeMutating === true;
  const globalConsumes = asArray(doc.consumes);
  const basePath = typeof doc?.basePath === 'string' ? doc.basePath.replace(/\/$/, '') : '';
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
      const query = {};
      const headers = {};
      for (const p of params) {
        if (p.in === "query") {
          const val = pickParamValue(p);
          if (val !== undefined) query[p.name] = val;
        } else if (p.in === "header") {
          const val = pickParamValue(p);
          if (val !== undefined) headers[p.name] = String(val);
        }
      }
      let body = null;
      if (isObject(op.requestBody)) {
        const content = isObject(op.requestBody.content) ? op.requestBody.content : {};
        const jsonKey = Object.keys(content).find((k) => k.toLowerCase().includes("json")) || Object.keys(content)[0];
        if (jsonKey && isObject(content[jsonKey])) {
          const media = content[jsonKey];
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
        headers["content-type"] = ct;
      }
      eps.push({
        id: `openapi-${method.toLowerCase()}-${slugify(rawPath)}`,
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

function exampleFromSchema(schema, depth = 0) {
  if (!isObject(schema) || depth > 8) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    let merged = {};
    for (const p of schema.allOf) merged = mergeSchemas(merged, p);
    return exampleFromSchema(merged, depth + 1);
  }
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (t === "object" || isObject(schema.properties)) {
    const out = {};
    for (const [k, v] of Object.entries(schema.properties || {})) {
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

function pickBaseUrlFromSpec(doc, options) {
  if (typeof options.baseUrl === "string" && options.baseUrl) return options.baseUrl;
  if (Array.isArray(doc?.servers) && doc.servers.length && typeof doc.servers[0]?.url === "string") return doc.servers[0].url;
  if (typeof doc?.host === "string") {
    const scheme = asArray(doc.schemes)[0] || "http";
    const basePath = typeof doc.basePath === "string" ? doc.basePath : "";
    return `${scheme}://${doc.host}${basePath}`;
  }
  return "http://localhost";
}

function isOpenApiDoc(doc) {
  return isObject(doc) && (doc.openapi || doc.swagger) && isObject(doc.paths);
}

function scanExportsFromText(text) {
  const exports = [];
  const push = (name, kind) => { if (name && !exports.some((e) => e.name === name)) exports.push({ name, kind }); };

  // export function foo / export async function foo
  for (const m of text.matchAll(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) push(m[1], "function");
  // export class Foo
  for (const m of text.matchAll(/\bexport\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) push(m[1], "class");
  // export const/let/var foo
  for (const m of text.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) push(m[1], "const");
  // export { a, b as c }
  for (const m of text.matchAll(/\bexport\s*\{([^}]+)\}\s*(?:from\s*['"][^'"]+['"])?/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/i).pop()?.trim();
      if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) push(name, "unknown");
    }
  }
  // export default
  if (/\bexport\s+default\b/.test(text)) push("default", "default");

  // CJS module.exports = { a, b }
  const modObj = text.match(/\bmodule\.exports\s*=\s*\{([\s\S]*?)\}/m);
  if (modObj) {
    for (const part of modObj[1].split(",")) {
      const kv = part.trim().split(":")[0].trim();
      const name = kv.split(/\s+/)[0];
      if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) push(name, "unknown");
    }
  }
  for (const m of text.matchAll(/\bexports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) push(m[1], "unknown");

  return exports;
}

export async function ingestRepo(options = {}, deps = {}) {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Repo ingestor requires --source <repo-dir>");
  }
  const repoDir = path.resolve(options.cwd || process.cwd(), source);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new VibecodeError("TARGET_MISSING", `Repo source not found: ${source}`);
  }

  const warnings = [];
  const pkgPath = path.join(repoDir, "package.json");
  let pkg = null;
  if (fs.existsSync(pkgPath)) {
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")); } catch { warnings.push({ code: "PARSE_WARNING", message: "Could not parse package.json" }); }
  }

  const entryCandidates = [];
  if (pkg?.exports) {
    if (typeof pkg.exports === "string") entryCandidates.push(pkg.exports);
    else if (isObject(pkg.exports)) {
      for (const v of Object.values(pkg.exports)) {
        if (typeof v === "string") entryCandidates.push(v);
        else if (isObject(v)) for (const vv of Object.values(v)) if (typeof vv === "string") entryCandidates.push(vv);
      }
    }
  }
  if (typeof pkg?.module === "string") entryCandidates.push(pkg.module);
  if (typeof pkg?.main === "string") entryCandidates.push(pkg.main);
  for (const c of ["src/index.mjs", "src/index.js", "index.mjs", "index.js"]) entryCandidates.push(c);

  const seen = new Set();
  const filesPresent = [];
  const exports = [];
  for (const rel of entryCandidates) {
    const norm = rel.replace(/^\.\//, "");
    if (seen.has(norm)) continue;
    seen.add(norm);
    const abs = path.join(repoDir, norm);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    filesPresent.push(norm.replace(/\\/g, "/"));
    try {
      const text = fs.readFileSync(abs, "utf8");
      for (const e of scanExportsFromText(text)) {
        if (!exports.some((x) => x.name === e.name)) exports.push(e);
      }
    } catch (err) {
      warnings.push({ code: "READ_WARNING", message: `Failed to scan ${norm}: ${err.message}` });
    }
    if (exports.length >= 50) break;
  }

  if (exports.length === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "No exports detected; emitting filesPresent-only invariant." });
  }

  const invariant = {
    id: "inv-repo-exports",
    domain: "repo",
    type: "repo_exports",
    severity: "hard",
    description: "Public entrypoint preserves exported symbol contract",
    tags: ["repo", "exports"],
    sourceId: "src-1",
    input: { modulePath: filesPresent[0] || "src/index.mjs", language: "js" },
    expected: {
      filesPresent: filesPresent.length ? filesPresent : ["package.json"].filter((f) => fs.existsSync(path.join(repoDir, f))),
      exports
    },
    tolerance: {}
  };

  return {
    domain: "repo",
    sources: [{ id: "src-1", kind: "repo", ref: source, meta: { repoDir } }],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants: [invariant],
    warnings
  };
}

export { scanExportsFromText };

export async function ingestApi(options = {}, deps = {}) {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "API ingestor requires --source <base-url-or-openapi.json>");
  }
  const warnings = [];
  let baseUrl = source;
  let endpoints = [];
  let specDoc = null;
  let specMode = false;

  if (Array.isArray(options.endpoints) && options.endpoints.length) {
    endpoints = options.endpoints.map((e) => normalizeEndpoint(e)).filter(Boolean);
  } else if (typeof options.endpointsFile === "string") {
    const raw = JSON.parse(fs.readFileSync(path.resolve(options.cwd || process.cwd(), options.endpointsFile), "utf8"));
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.endpoints) ? raw.endpoints : []);
    endpoints = arr.map((e) => normalizeEndpoint(e)).filter(Boolean);
  }

  const isUrl = /^https?:\/\//i.test(source);
  if (!isUrl) {
    const abs = path.resolve(options.cwd || process.cwd(), source);
    if (fs.existsSync(abs) && abs.toLowerCase().endsWith(".json")) {
      try {
        const doc = JSON.parse(fs.readFileSync(abs, "utf8"));
        if (isOpenApiDoc(doc)) {
          specDoc = doc;
          baseUrl = pickBaseUrlFromSpec(doc, options);
          if (endpoints.length === 0) {
            endpoints = endpointsFromOpenApiDoc(doc, { includeMutating: options.includeMutating === true });
            specMode = true;
          }
        }
      } catch (err) {
        warnings.push({ code: "BRIDGE_FORMAT_WARNING", message: `Failed to parse OpenAPI source: ${err.message}` });
      }
    }
  }

  if (!specDoc && typeof options.baseUrl === "string" && options.baseUrl) baseUrl = options.baseUrl;
  if (endpoints.length === 0) {
    endpoints = [{ method: "GET", path: "/health" }, { method: "GET", path: "/" }];
  }

  const usedIds = new Set();
  const invariants = [];
  for (const ep of endpoints.slice(0, 25)) {
    const method = String(ep.method || "GET").toUpperCase();
    const url = buildApiUrl(baseUrl, ep.path, ep.query);
    let observed = null;
    let probeFailed = null;
    const shouldProbe = !(options.offline === true && specMode);
    if (shouldProbe) {
      try {
        observed = await (deps.fetchJson || fetchJson)(url, { method, headers: ep.headers || {}, body: ep.body ?? null, timeoutMs: ep.timeoutMs || 10000 });
      } catch (err) {
        probeFailed = err;
      }
    }
    const canUseSpecFallback = specMode && (options.offline === true || !!probeFailed);
    if (!observed && !canUseSpecFallback) {
      if (probeFailed) warnings.push({ code: "EXEC_ERROR", message: `Failed to probe ${method} ${ep.path}: ${probeFailed.message}` });
      continue;
    }
    if (!observed && canUseSpecFallback) {
      const msg = options.offline === true
        ? `Offline spec-only mode: emitted ${method} ${ep.path} from OpenAPI spec`
        : `Live probe failed for ${method} ${ep.path}; fell back to OpenAPI spec: ${probeFailed?.message || "unknown error"}`;
      warnings.push({ code: options.offline === true ? "ADAPTER_DEGRADED" : "EXEC_ERROR", message: msg });
    }

    const expected = {};
    if (observed) {
      expected.status = ep.expectedStatus ?? observed.status;
      if (ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      else if (observed.json !== null && isObject(observed.json)) expected.jsonSchema = synthesizeSchema(observed.json);
      else if (Array.isArray(observed.json)) expected.jsonSchema = synthesizeSchema(observed.json);
      if (observed.json !== null && isObject(observed.json)) expected.jsonSubset = observed.json;
      if (ep.jsonPaths) expected.jsonPaths = ep.jsonPaths;
      if (specMode && ep.fromSpec && ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      if (specMode && ep.fromSpec && ep.expectedContentType) {
        expected.headers = { ...(isObject(expected.headers) ? expected.headers : {}), "content-type": ep.expectedContentType };
      }
    } else {
      expected.status = ep.expectedStatus ?? 200;
      if (ep.jsonSchema) expected.jsonSchema = ep.jsonSchema;
      if (ep.jsonPaths) expected.jsonPaths = ep.jsonPaths;
      if (ep.expectedContentType) expected.headers = { "content-type": ep.expectedContentType };
    }

    const baseId = ep.id || `inv-api-${method.toLowerCase()}-${slugify(ep.path)}`;
    const id = uniqueId(baseId, usedIds);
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
        headers: isObject(ep.headers) ? ep.headers : {},
        ...(ep.query ? { query: ep.query } : {}),
        body: ep.body ?? null,
        timeoutMs: ep.timeoutMs || 10000
      },
      expected,
      tolerance: {}
    });
  }

  return {
    domain: "api",
    sources: [{ id: "src-1", kind: specDoc ? "openapi" : "api", ref: source, meta: { baseUrl, spec: Boolean(specDoc) } }],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}



