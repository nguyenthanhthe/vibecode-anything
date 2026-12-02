import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.mjs";

function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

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

function normalizeEndpoint(ep, base) {
  if (typeof ep === "string") return { method: "GET", path: ep };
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
    expectedStatus: ep.expectedStatus
  };
}

function endpointsFromOpenApi(doc) {
  const eps = [];
  const paths = isObject(doc?.paths) ? doc.paths : {};
  for (const [p, methods] of Object.entries(paths)) {
    if (!isObject(methods)) continue;
    for (const [m, spec] of Object.entries(methods)) {
      const method = m.toUpperCase();
      if (!["GET"].includes(method)) continue; // safe by default
      eps.push({ method, path: p, id: `openapi-${method.toLowerCase()}-${p.replace(/[^A-Za-z0-9]+/g, "-")}` });
    }
  }
  return eps;
}

function buildApiUrl(base, p, query) {
  const url = new URL(p, base);
  if (isObject(query)) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

export async function ingestApi(options = {}, deps = {}) {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "API ingestor requires --source <base-url-or-openapi.json>");
  }
  const warnings = [];
  let baseUrl = source;
  let endpoints = [];

  // endpoints file
  if (Array.isArray(options.endpoints) && options.endpoints.length) {
    endpoints = options.endpoints.map((e) => normalizeEndpoint(e, baseUrl)).filter(Boolean);
  } else if (typeof options.endpointsFile === "string") {
    const raw = JSON.parse(fs.readFileSync(path.resolve(options.cwd || process.cwd(), options.endpointsFile), "utf8"));
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.endpoints) ? raw.endpoints : []);
    endpoints = arr.map((e) => normalizeEndpoint(e, baseUrl)).filter(Boolean);
  }

  // OpenAPI JSON source
  const isUrl = /^https?:\/\//i.test(source);
  if (endpoints.length === 0 && !isUrl) {
    const abs = path.resolve(options.cwd || process.cwd(), source);
    if (fs.existsSync(abs) && abs.toLowerCase().endsWith(".json")) {
      const doc = JSON.parse(fs.readFileSync(abs, "utf8"));
      if (doc.openapi || doc.swagger || doc.paths) {
        endpoints = endpointsFromOpenApi(doc);
        baseUrl = doc.servers?.[0]?.url || options.baseUrl || "http://localhost";
      }
    }
  }

  if (endpoints.length === 0) {
    // Default probe
    endpoints = [{ method: "GET", path: "/health" }, { method: "GET", path: "/" }];
  }

  const invariants = [];
  for (const ep of endpoints.slice(0, 25)) {
    const url = buildApiUrl(baseUrl, ep.path, ep.query);
    let observed;
    try {
      observed = await (deps.fetchJson || fetchJson)(url, { method: ep.method, headers: ep.headers, body: ep.body, timeoutMs: 10000 });
    } catch (err) {
      warnings.push({ code: "EXEC_ERROR", message: `Failed to probe ${ep.method} ${ep.path}: ${err.message}` });
      continue;
    }
    const expected = { status: ep.expectedStatus ?? observed.status };
    if (observed.json !== null && isObject(observed.json)) {
      expected.jsonSchema = synthesizeSchema(observed.json);
      expected.jsonSubset = observed.json;
    } else if (Array.isArray(observed.json)) {
      expected.jsonSchema = synthesizeSchema(observed.json);
    }
    const id = ep.id || `inv-api-${ep.method.toLowerCase()}-${ep.path.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "root"}`;
    invariants.push({
      id,
      domain: "api",
      type: "http",
      severity: "hard",
      description: `${ep.method} ${ep.path} matches observed contract`,
      tags: ["api", "http", "auto-probe"],
      sourceId: "src-1",
      input: { method: ep.method, path: ep.path, headers: ep.headers || {}, ...(ep.query ? { query: ep.query } : {}), body: ep.body ?? null, timeoutMs: 10000 },
      expected,
      tolerance: {}
    });
  }

  return {
    domain: "api",
    sources: [{ id: "src-1", kind: "api", ref: source, meta: { baseUrl } }],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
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
