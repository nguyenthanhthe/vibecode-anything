import { VibecodeError } from "./errors.mjs";

export const SCHEMA_VERSION = "0.2.0";

const VALID_DOMAINS = new Set(["cli", "web", "image", "video", "api", "repo"]);
const VALID_SEVERITIES = new Set(["hard", "soft"]);
const VALID_TYPES = new Set([
  "command",
  "web_route",
  "web_flow",
  "web_network",
  "image_layout",
  "image_perceptual",
  "video_timeline",
  "http",
  "repo_exports"
]);

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function toPosixPath(p) {
  return String(p).replace(/\\/g, "/");
}

function normalizeV01(raw) {
  const contract = {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    generator: {
      name: "vibecode-anything",
      version: "0.1.0-migrated",
      adapter: "manual"
    },
    target: {
      name: raw?.target?.name || "unknown",
      domains: [raw?.target?.domain || "cli"],
      sources: [
        {
          id: "src-1",
          kind: raw?.target?.domain || "cli",
          ref: raw?.target?.source || "unknown",
          meta: {}
        }
      ]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: []
  };

  // v0.1 thresholds.behavioralParity maps to hardBehavioralParity
  if (raw?.thresholds && typeof raw.thresholds.behavioralParity === "number") {
    contract.thresholds.hardBehavioralParity = raw.thresholds.behavioralParity;
  }
  if (raw?.thresholds && typeof raw.thresholds.visualSimilarity === "number") {
    contract.thresholds.softPerceptualParity = raw.thresholds.visualSimilarity;
  }

  const invs = Array.isArray(raw?.invariants) ? raw.invariants : [];
  contract.invariants = invs.map((inv, i) => {
    const domain = inv?.domain || raw?.target?.domain || "cli";
    const type = inv?.type || (domain === "cli" ? "command" : domain === "api" ? "http" : "command");
    const v2 = {
      id: inv?.id || `inv-${i + 1}`,
      domain,
      type,
      severity: inv?.severity || "hard",
      description: inv?.description || "",
      tags: Array.isArray(inv?.tags) ? inv.tags : [],
      sourceId: inv?.sourceId || "src-1",
      input: isObject(inv?.input) ? clone(inv.input) : {},
      expected: isObject(inv?.expected) ? clone(inv.expected) : {},
      tolerance: isObject(inv?.tolerance) ? clone(inv.tolerance) : {}
    };
    // v0.1 top-level args -> input.args
    if (Array.isArray(inv?.args) && !Array.isArray(v2.input.args)) {
      v2.input.args = clone(inv.args);
    }
    return v2;
  });
  return contract;
}

export function normalizeContract(raw) {
  if (!isObject(raw)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract must be a JSON object");
  }

  // Detect v0.1
  if (raw.version === "0.1.0" || (!raw.schemaVersion && raw.version && String(raw.version).startsWith("0.1"))) {
    return normalizeV01(raw);
  }

  // v0.2+: normalize in-memory without mutating raw
  const c = clone(raw);
  c.schemaVersion = c.schemaVersion || SCHEMA_VERSION;
  c.createdAt = c.createdAt || new Date().toISOString();
  c.generator = isObject(c.generator) ? c.generator : { name: "vibecode-anything", version: "0.2.0", adapter: "manual" };
  c.generator.name = c.generator.name || "vibecode-anything";
  c.generator.version = c.generator.version || "0.2.0";
  c.generator.adapter = c.generator.adapter || "manual";

  const target = isObject(c.target) ? c.target : {};
  target.name = target.name || "unknown";
  if (Array.isArray(target.domains)) {
    // ok
  } else if (typeof target.domain === "string") {
    target.domains = [target.domain];
  } else {
    target.domains = ["cli"];
  }
  target.sources = Array.isArray(target.sources) ? target.sources : [];
  // v0.1 compat: top-level source string
  if (target.sources.length === 0 && typeof target.source === "string") {
    target.sources = [{ id: "src-1", kind: target.domains[0] || "cli", ref: target.source, meta: {} }];
  }
  target.sources = target.sources.map((s, i) => ({
    id: s?.id || `src-${i + 1}`,
    kind: s?.kind || target.domains[0] || "cli",
    ref: s?.ref || "",
    meta: isObject(s?.meta) ? s.meta : {}
  }));
  c.target = target;

  c.artifacts = isObject(c.artifacts) ? c.artifacts : {};
  c.artifacts.root = c.artifacts.root || ".vibecode/artifacts";
  c.artifacts.files = isObject(c.artifacts.files) ? c.artifacts.files : {};

  const t = isObject(c.thresholds) ? c.thresholds : {};
  c.thresholds = {
    hardBehavioralParity: t.hardBehavioralParity === undefined ? 1.0 : t.hardBehavioralParity,
    softPerceptualParity: t.softPerceptualParity === undefined ? 0.85 : t.softPerceptualParity,
    softGateMode: t.softGateMode === undefined ? "warn" : t.softGateMode,
    defaults: isObject(t.defaults) ? t.defaults : {}
  };
  const d = c.thresholds.defaults;
  c.thresholds.defaults = {
    minSSIM: typeof d.minSSIM === "number" ? d.minSSIM : 0.85,
    maxPixelDiffRatio: typeof d.maxPixelDiffRatio === "number" ? d.maxPixelDiffRatio : 0.1,
    colorDelta: typeof d.colorDelta === "number" ? d.colorDelta : 0.1,
    minLayoutIoU: typeof d.minLayoutIoU === "number" ? d.minLayoutIoU : 0.75,
    minPaletteSimilarity: typeof d.minPaletteSimilarity === "number" ? d.minPaletteSimilarity : 0.8,
    stateMatchFloor: typeof d.stateMatchFloor === "number" ? d.stateMatchFloor : 0.7,
    minMotionRegionIoU: typeof d.minMotionRegionIoU === "number" ? d.minMotionRegionIoU : 0.55
  };

  const defaultTypeByDomain = {
    cli: "command",
    web: "web_route",
    image: "image_layout",
    video: "video_timeline",
    api: "http",
    repo: "repo_exports"
  };

  c.invariants = (Array.isArray(c.invariants) ? c.invariants : []).map((inv, i) => {
    const n = isObject(inv) ? clone(inv) : {};
    n.id = n.id || `inv-${i + 1}`;
    n.domain = n.domain || target.domains[0] || "cli";
    n.type = n.type || defaultTypeByDomain[n.domain] || "command";
    n.severity = n.severity || "hard";
    n.description = n.description || "";
    n.tags = Array.isArray(n.tags) ? n.tags : [];
    n.input = isObject(n.input) ? n.input : {};
    n.expected = isObject(n.expected) ? n.expected : {};
    n.tolerance = isObject(n.tolerance) ? n.tolerance : {};
    // v0.1 compat: top-level args
    if (Array.isArray(n.args) && !Array.isArray(n.input.args)) {
      n.input.args = clone(n.args);
    }
    return n;
  });

  return c;
}

export function validateContract(contract) {
  const errors = [];
  if (!isObject(contract)) {
    return { ok: false, errors: [{ path: "$", message: "Contract must be an object" }] };
  }

  if (typeof contract.schemaVersion !== "string") {
    errors.push({ path: "$.schemaVersion", message: "schemaVersion must be a string" });
  }
  if (!isObject(contract.target)) {
    errors.push({ path: "$.target", message: "target must be an object" });
  } else {
    if (typeof contract.target.name !== "string") errors.push({ path: "$.target.name", message: "target.name must be a string" });
    if (!Array.isArray(contract.target.domains) || contract.target.domains.length === 0) {
      errors.push({ path: "$.target.domains", message: "target.domains must be a non-empty array" });
    } else {
      contract.target.domains.forEach((d, i) => {
        if (!VALID_DOMAINS.has(d)) errors.push({ path: `$.target.domains[${i}]`, message: `Invalid domain: ${d}` });
      });
    }
  }

  if (!isObject(contract.thresholds)) {
    errors.push({ path: "$.thresholds", message: "thresholds must be an object" });
  } else {
    for (const k of ["hardBehavioralParity", "softPerceptualParity"]) {
      const v = contract.thresholds[k];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
        errors.push({ path: `$.thresholds.${k}`, message: `${k} must be a number in [0,1]` });
      }
    }
    if (contract.thresholds.softGateMode && !["warn", "fail"].includes(contract.thresholds.softGateMode)) {
      errors.push({ path: "$.thresholds.softGateMode", message: "softGateMode must be 'warn' or 'fail'" });
    }
  }

  if (!Array.isArray(contract.invariants)) {
    errors.push({ path: "$.invariants", message: "invariants must be an array" });
  } else {
    const seen = new Set();
    contract.invariants.forEach((inv, i) => {
      const p = `$.invariants[${i}]`;
      if (!isObject(inv)) { errors.push({ path: p, message: "invariant must be an object" }); return; }
      if (typeof inv.id !== "string" || !inv.id) {
        errors.push({ path: `${p}.id`, message: "id must be a non-empty string" });
      } else if (seen.has(inv.id)) {
        errors.push({ path: `${p}.id`, message: `Duplicate invariant id: ${inv.id}` });
      } else {
        seen.add(inv.id);
      }
      if (!VALID_DOMAINS.has(inv.domain)) errors.push({ path: `${p}.domain`, message: `Invalid domain: ${inv.domain}` });
      if (!VALID_TYPES.has(inv.type)) errors.push({ path: `${p}.type`, message: `Invalid type: ${inv.type}` });
      if (!VALID_SEVERITIES.has(inv.severity)) errors.push({ path: `${p}.severity`, message: `Invalid severity: ${inv.severity}` });
      if (!isObject(inv.input)) errors.push({ path: `${p}.input`, message: "input must be an object" });
      if (!isObject(inv.expected)) errors.push({ path: `${p}.expected`, message: "expected must be an object" });
    });
  }

  return { ok: errors.length === 0, errors };
}

export function assertValidContract(contract) {
  const res = validateContract(contract);
  if (!res.ok) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract invalid: ${res.errors[0].path} ${res.errors[0].message}`, { details: res.errors });
  }
  return contract;
}

export function validateJsonSchema(value, schema, path = "$") {
  const errors = [];
  if (!isObject(schema)) return errors;
  const p = path;

  if (schema.const !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      errors.push({ path: p, message: `Expected const ${JSON.stringify(schema.const)}` });
    }
    return errors;
  }
  if (Array.isArray(schema.enum)) {
    const ok = schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value));
    if (!ok) errors.push({ path: p, message: `Expected one of ${JSON.stringify(schema.enum)}` });
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((t) => typeMatches(value, t));
    if (!matches) {
      errors.push({ path: p, message: `Expected type ${types.join("|")}, got ${jsType(value)}` });
      return errors; // further checks likely meaningless
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push({ path: p, message: `minLength ${schema.minLength}` });
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push({ path: p, message: `maxLength ${schema.maxLength}` });
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push({ path: p, message: `pattern ${schema.pattern}` });
      } catch {
        errors.push({ path: p, message: `invalid pattern ${schema.pattern}` });
      }
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push({ path: p, message: `minimum ${schema.minimum}` });
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push({ path: p, message: `maximum ${schema.maximum}` });
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push({ path: p, message: `minItems ${schema.minItems}` });
    if (isObject(schema.items)) {
      value.forEach((item, i) => {
        errors.push(...validateJsonSchema(item, schema.items, `${p}[${i}]`));
      });
    }
  }
  if (isObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const k of schema.required) {
        if (!(k in value)) errors.push({ path: `${p}.${k}`, message: "required" });
      }
    }
    if (isObject(schema.properties)) {
      for (const [k, subSchema] of Object.entries(schema.properties)) {
        if (k in value) errors.push(...validateJsonSchema(value[k], subSchema, `${p}.${k}`));
      }
    }
  }

  return errors;
}

function jsType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function typeMatches(v, t) {
  switch (t) {
    case "null": return v === null;
    case "array": return Array.isArray(v);
    case "object": return isObject(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "string": return typeof v === "string";
    case "boolean": return typeof v === "boolean";
    default: return false;
  }
}

export function queryJsonPath(obj, expr) {
  if (typeof expr !== "string" || !expr.startsWith("$")) return { found: false, value: undefined };
  let cur = obj;
  // Tokenize: .key, ["key"], [0]
  const tokens = [];
  const re = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/g;
  let i = 1; // skip $
  while (i < expr.length) {
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m || m.index !== i) {
      // fallback: unsupported path syntax
      return { found: false, value: undefined };
    }
    if (m[1] !== undefined) tokens.push(m[1]);
    else if (m[2] !== undefined) tokens.push(Number(m[2]));
    else if (m[3] !== undefined) tokens.push(m[3]);
    else if (m[4] !== undefined) tokens.push(m[4]);
    i = re.lastIndex;
  }
  for (const t of tokens) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (typeof t === "number") {
      if (!Array.isArray(cur) || t < 0 || t >= cur.length) return { found: false, value: undefined };
      cur = cur[t];
    } else {
      if (typeof cur !== "object" || !(t in cur)) return { found: false, value: undefined };
      cur = cur[t];
    }
  }
  return { found: true, value: cur };
}

export function makeDefaultContract({ name, domain = "cli", source = "unknown" } = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    generator: { name: "vibecode-anything", version: "0.2.0", adapter: domain },
    target: {
      name: name || "unknown",
      domains: [domain],
      sources: [{ id: "src-1", kind: domain, ref: source, meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      {
        id: "inv-help",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Target responds cleanly to --help",
        tags: [],
        sourceId: "src-1",
        input: { args: ["--help"] },
        expected: { exitCode: 0, stdoutContains: [] },
        tolerance: {}
      }
    ]
  };
}

export { VALID_DOMAINS, VALID_SEVERITIES, VALID_TYPES };