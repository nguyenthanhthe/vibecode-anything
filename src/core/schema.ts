import { VibecodeError } from "./errors.js";
import type {
  ContractSlice,
  ContractV02,
  Domain,
  Invariant,
  InvariantExpected,
  InvariantInput,
  InvariantSeverity,
  InvariantTolerance,
  InvariantType,
  JsonPathQueryResult,
  JsonSchema,
  ParityThresholds,
  SliceStatus,
  SoftGateMode,
  ValidationError,
  ValidationResult
} from "./types.js";

export const SCHEMA_VERSION = "0.2.0";
export const VALID_SLICE_STATUSES: Set<string> = new Set(["pending", "in_progress", "passed", "failed", "skipped"]);

const VALID_DOMAINS: Set<string> = new Set(["cli", "web", "image", "video", "api", "repo"]);
const VALID_SEVERITIES: Set<string> = new Set(["hard", "soft"]);
const VALID_FS_EFFECT_STATUSES: Set<string> = new Set(["created", "modified", "deleted"]);
const VALID_TYPES: Set<string> = new Set([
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

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function defaultThresholds(d: Record<string, unknown> = {}): ParityThresholds["defaults"] {
  return {
    minSSIM: typeof d.minSSIM === "number" ? d.minSSIM : 0.85,
    maxPixelDiffRatio: typeof d.maxPixelDiffRatio === "number" ? d.maxPixelDiffRatio : 0.1,
    colorDelta: typeof d.colorDelta === "number" ? d.colorDelta : 0.1,
    minLayoutIoU: typeof d.minLayoutIoU === "number" ? d.minLayoutIoU : 0.75,
    minPaletteSimilarity: typeof d.minPaletteSimilarity === "number" ? d.minPaletteSimilarity : 0.8,
    stateMatchFloor: typeof d.stateMatchFloor === "number" ? d.stateMatchFloor : 0.7,
    minMotionRegionIoU: typeof d.minMotionRegionIoU === "number" ? d.minMotionRegionIoU : 0.55
  };
}

function normalizeSlices(rawSlices: unknown[]): ContractSlice[] {
  return rawSlices.map((entry) => {
    const s = isObject(entry) ? entry : {};
    const slice: ContractSlice = {
      id: typeof s.id === "string" ? s.id : "",
      title: typeof s.title === "string" ? s.title : "",
      invariantIds: Array.isArray(s.invariantIds) ? s.invariantIds.map(String) : [],
      status:
        typeof s.status === "string" && VALID_SLICE_STATUSES.has(s.status)
          ? (s.status as SliceStatus)
          : "pending"
    };
    if (typeof s.description === "string") slice.description = s.description;
    if (Array.isArray(s.dependsOn)) slice.dependsOn = s.dependsOn.map(String);
    if (typeof s.lastVerifiedAt === "string") slice.lastVerifiedAt = s.lastVerifiedAt;
    if (typeof s.lastScore === "number" && Number.isFinite(s.lastScore)) slice.lastScore = s.lastScore;
    if (typeof s.notes === "string") slice.notes = s.notes;
    return slice;
  });
}

function normalizeV01(raw: Record<string, unknown>): ContractV02 {
  const rawTarget = isObject(raw.target) ? raw.target : {};
  const rawDomain = typeof rawTarget.domain === "string" && rawTarget.domain ? rawTarget.domain : "cli";
  const rawThresholds = isObject(raw.thresholds) ? raw.thresholds : {};

  const contract: ContractV02 = {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    generator: {
      name: "vibecode-anything",
      version: "0.1.0-migrated",
      adapter: "manual"
    },
    target: {
      name: typeof rawTarget.name === "string" && rawTarget.name ? rawTarget.name : "unknown",
      domains: [rawDomain as Domain],
      sources: [
        {
          id: "src-1",
          kind: rawDomain,
          ref: typeof rawTarget.source === "string" && rawTarget.source ? rawTarget.source : "unknown",
          meta: {}
        }
      ]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: defaultThresholds()
    },
    invariants: [],
    ...(Array.isArray(raw.slices) ? { slices: normalizeSlices(raw.slices) } : {})
  };

  // v0.1 thresholds.behavioralParity maps to hardBehavioralParity
  if (typeof rawThresholds.behavioralParity === "number") {
    contract.thresholds.hardBehavioralParity = rawThresholds.behavioralParity;
  }
  if (typeof rawThresholds.visualSimilarity === "number") {
    contract.thresholds.softPerceptualParity = rawThresholds.visualSimilarity;
  }

  const invs = Array.isArray(raw.invariants) ? raw.invariants : [];
  contract.invariants = invs.map((item, i) => {
    const inv = isObject(item) ? item : {};
    const domain = (typeof inv.domain === "string" && inv.domain ? inv.domain : rawDomain) as Domain;
    const type = (
      typeof inv.type === "string" && inv.type
        ? inv.type
        : domain === "cli"
          ? "command"
          : domain === "api"
            ? "http"
            : "command"
    ) as InvariantType;
    const v2: Invariant = {
      id: typeof inv.id === "string" && inv.id ? inv.id : `inv-${i + 1}`,
      domain,
      type,
      severity: (typeof inv.severity === "string" && inv.severity ? inv.severity : "hard") as InvariantSeverity,
      description: typeof inv.description === "string" ? inv.description : "",
      tags: Array.isArray(inv.tags) ? inv.tags.map(String) : [],
      sourceId: typeof inv.sourceId === "string" && inv.sourceId ? inv.sourceId : "src-1",
      ...(inv.holdout !== undefined ? { holdout: inv.holdout as boolean } : {}),
      ...(inv.holdoutHint !== undefined ? { holdoutHint: inv.holdoutHint as string } : {}),
      input: isObject(inv.input) ? clone(inv.input as InvariantInput) : {},
      expected: isObject(inv.expected) ? clone(inv.expected as InvariantExpected) : {},
      tolerance: isObject(inv.tolerance) ? clone(inv.tolerance as InvariantTolerance) : {}
    };
    // v0.1 top-level args -> input.args
    if (Array.isArray(inv.args) && !Array.isArray(v2.input.args)) {
      v2.input.args = clone(inv.args as string[]);
    }
    return v2;
  });
  return contract;
}

export function normalizeContract(raw: unknown): ContractV02 {
  if (!isObject(raw)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract must be a JSON object");
  }

  // Detect v0.1
  if (raw.version === "0.1.0" || (!raw.schemaVersion && raw.version && String(raw.version).startsWith("0.1"))) {
    return normalizeV01(raw);
  }

  // v0.2+: normalize in-memory without mutating raw
  const c = clone(raw);
  const rawGen = isObject(c.generator) ? c.generator : {};
  const generator = {
    name: typeof rawGen.name === "string" && rawGen.name ? rawGen.name : "vibecode-anything",
    version: typeof rawGen.version === "string" && rawGen.version ? rawGen.version : "0.2.0",
    adapter: typeof rawGen.adapter === "string" && rawGen.adapter ? rawGen.adapter : "manual"
  };

  const rawTarget = isObject(c.target) ? c.target : {};
  const targetName = typeof rawTarget.name === "string" && rawTarget.name ? rawTarget.name : "unknown";
  let domains: Domain[];
  if (Array.isArray(rawTarget.domains)) {
    domains = rawTarget.domains as Domain[];
  } else if (typeof rawTarget.domain === "string") {
    domains = [rawTarget.domain as Domain];
  } else {
    domains = ["cli"];
  }

  let rawSources = Array.isArray(rawTarget.sources) ? rawTarget.sources : [];
  // v0.1 compat: top-level source string
  if (rawSources.length === 0 && typeof rawTarget.source === "string") {
    rawSources = [{ id: "src-1", kind: domains[0] || "cli", ref: rawTarget.source, meta: {} }];
  }
  const sources = rawSources.map((entry, i) => {
    const s = isObject(entry) ? entry : {};
    return {
      id: typeof s.id === "string" && s.id ? s.id : `src-${i + 1}`,
      kind: typeof s.kind === "string" && s.kind ? s.kind : domains[0] || "cli",
      ref: typeof s.ref === "string" ? s.ref : "",
      meta: isObject(s.meta) ? s.meta : {}
    };
  });

  const rawArtifacts = isObject(c.artifacts) ? c.artifacts : {};
  const artifactsFiles: Record<string, string> = {};
  if (isObject(rawArtifacts.files)) {
    for (const [k, v] of Object.entries(rawArtifacts.files)) {
      if (typeof v === "string") artifactsFiles[k] = v;
    }
  }
  const artifacts = {
    root: typeof rawArtifacts.root === "string" && rawArtifacts.root ? rawArtifacts.root : ".vibecode/artifacts",
    files: artifactsFiles
  };

  const t = isObject(c.thresholds) ? c.thresholds : {};
  const d = isObject(t.defaults) ? t.defaults : {};
  const thresholds: ParityThresholds = {
    hardBehavioralParity: t.hardBehavioralParity === undefined ? 1.0 : (t.hardBehavioralParity as number),
    softPerceptualParity: t.softPerceptualParity === undefined ? 0.85 : (t.softPerceptualParity as number),
    softGateMode: (t.softGateMode === undefined ? "warn" : t.softGateMode) as SoftGateMode,
    defaults: defaultThresholds(d)
  };

  const defaultTypeByDomain: Record<string, InvariantType> = {
    cli: "command",
    web: "web_route",
    image: "image_layout",
    video: "video_timeline",
    api: "http",
    repo: "repo_exports"
  };

  const rawInvs = Array.isArray(c.invariants) ? c.invariants : [];
  const invariants: Invariant[] = rawInvs.map((inv, i) => {
    const n = isObject(inv) ? clone(inv) : {};
    const domain = (typeof n.domain === "string" && n.domain ? n.domain : domains[0] || "cli") as Domain;
    const type = (
      typeof n.type === "string" && n.type ? n.type : defaultTypeByDomain[domain] || "command"
    ) as InvariantType;
    const input = isObject(n.input) ? (n.input as InvariantInput) : {};
    // v0.1 compat: top-level args
    if (Array.isArray(n.args) && !Array.isArray(input.args)) {
      input.args = clone(n.args as string[]);
    }
    const out: Invariant = {
      id: typeof n.id === "string" && n.id ? n.id : `inv-${i + 1}`,
      domain,
      type,
      severity: (typeof n.severity === "string" && n.severity ? n.severity : "hard") as InvariantSeverity,
      description: typeof n.description === "string" ? n.description : "",
      tags: Array.isArray(n.tags) ? n.tags.map(String) : [],
      ...(typeof n.sourceId === "string" && n.sourceId ? { sourceId: n.sourceId } : {}),
      ...(n.holdout !== undefined ? { holdout: n.holdout as boolean } : {}),
      ...(n.holdoutHint !== undefined ? { holdoutHint: n.holdoutHint as string } : {}),
      input,
      expected: isObject(n.expected) ? (n.expected as InvariantExpected) : {},
      tolerance: isObject(n.tolerance) ? (n.tolerance as InvariantTolerance) : {}
    };
    return out;
  });

  return {
    schemaVersion: typeof c.schemaVersion === "string" && c.schemaVersion ? c.schemaVersion : SCHEMA_VERSION,
    createdAt: typeof c.createdAt === "string" && c.createdAt ? c.createdAt : new Date().toISOString(),
    generator,
    target: {
      name: targetName,
      domains,
      sources
    },
    artifacts,
    thresholds,
    invariants,
    ...(Array.isArray(c.slices) ? { slices: normalizeSlices(c.slices) } : {})
  };
}

export function validateContract(contract: unknown): ValidationResult {
  const errors: ValidationError[] = [];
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
        if (typeof d !== "string" || !VALID_DOMAINS.has(d)) {
          errors.push({ path: `$.target.domains[${i}]`, message: `Invalid domain: ${String(d)}` });
        }
      });
    }
  }

  if (!isObject(contract.thresholds)) {
    errors.push({ path: "$.thresholds", message: "thresholds must be an object" });
  } else {
    for (const k of ["hardBehavioralParity", "softPerceptualParity"] as const) {
      const v = contract.thresholds[k];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
        errors.push({ path: `$.thresholds.${k}`, message: `${k} must be a number in [0,1]` });
      }
    }
    const mode = contract.thresholds.softGateMode;
    if (mode !== undefined && mode !== null && (typeof mode !== "string" || !["warn", "fail"].includes(mode))) {
      errors.push({ path: "$.thresholds.softGateMode", message: "softGateMode must be 'warn' or 'fail'" });
    }
  }

  if (!Array.isArray(contract.invariants)) {
    errors.push({ path: "$.invariants", message: "invariants must be an array" });
  } else {
    const seen = new Set<string>();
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
      if (typeof inv.domain !== "string" || !VALID_DOMAINS.has(inv.domain)) {
        errors.push({ path: `${p}.domain`, message: `Invalid domain: ${String(inv.domain)}` });
      }
      if (typeof inv.type !== "string" || !VALID_TYPES.has(inv.type)) {
        errors.push({ path: `${p}.type`, message: `Invalid type: ${String(inv.type)}` });
      }
      if (typeof inv.severity !== "string" || !VALID_SEVERITIES.has(inv.severity)) {
        errors.push({ path: `${p}.severity`, message: `Invalid severity: ${String(inv.severity)}` });
      }
      if (!isObject(inv.input)) errors.push({ path: `${p}.input`, message: "input must be an object" });
      if (!isObject(inv.expected)) {
        errors.push({ path: `${p}.expected`, message: "expected must be an object" });
      } else if (inv.expected.fsEffects !== undefined) {
        if (!Array.isArray(inv.expected.fsEffects)) {
          errors.push({ path: `${p}.expected.fsEffects`, message: "fsEffects must be an array" });
        } else {
          inv.expected.fsEffects.forEach((entry, j) => {
            const ep = `${p}.expected.fsEffects[${j}]`;
            if (!isObject(entry)) {
              errors.push({ path: ep, message: "fsEffects entry must be an object" });
              return;
            }
            if (typeof entry.path !== "string" || !entry.path.trim()) {
              errors.push({ path: `${ep}.path`, message: "path must be a non-empty string" });
            }
            if (typeof entry.status !== "string" || !VALID_FS_EFFECT_STATUSES.has(entry.status)) {
              errors.push({ path: `${ep}.status`, message: "status must be 'created', 'modified', or 'deleted'" });
            }
            if (entry.sha256 !== undefined && typeof entry.sha256 !== "string") {
              errors.push({ path: `${ep}.sha256`, message: "sha256 must be a string" });
            }
            if (
              entry.size !== undefined &&
              (typeof entry.size !== "number" || !Number.isFinite(entry.size) || entry.size < 0)
            ) {
              errors.push({ path: `${ep}.size`, message: "size must be a finite number >= 0" });
            }
            if (entry.preview !== undefined && typeof entry.preview !== "string") {
              errors.push({ path: `${ep}.preview`, message: "preview must be a string" });
            }
          });
        }
      }
      if (inv.holdout !== undefined && typeof inv.holdout !== "boolean") {
        errors.push({ path: `${p}.holdout`, message: "holdout must be a boolean" });
      }
      if (inv.holdoutHint !== undefined && typeof inv.holdoutHint !== "string") {
        errors.push({ path: `${p}.holdoutHint`, message: "holdoutHint must be a string" });
      }
    });
  }

  if (contract.slices !== undefined) {
    if (!Array.isArray(contract.slices)) {
      errors.push({ path: "$.slices", message: "slices must be an array" });
    } else {
      const slices = contract.slices as unknown[];
      const knownInvariantIds = new Set<string>();
      if (Array.isArray(contract.invariants)) {
        for (const inv of contract.invariants) {
          if (isObject(inv) && typeof inv.id === "string" && inv.id) knownInvariantIds.add(inv.id);
        }
      }

      const seenSliceIds = new Set<string>();
      const sliceIndexById = new Map<string, number>();
      const dependencyLists: string[][] = [];

      slices.forEach((entry, i) => {
        const p = `$.slices[${i}]`;
        const dependencies: string[] = [];
        dependencyLists.push(dependencies);
        if (!isObject(entry)) {
          errors.push({ path: p, message: "slice must be an object" });
          return;
        }
        if (typeof entry.id !== "string" || !entry.id) {
          errors.push({ path: `${p}.id`, message: "id must be a non-empty string" });
        } else if (seenSliceIds.has(entry.id)) {
          errors.push({ path: `${p}.id`, message: `Duplicate slice id: ${entry.id}` });
        } else {
          seenSliceIds.add(entry.id);
          sliceIndexById.set(entry.id, i);
        }
        if (typeof entry.title !== "string" || !entry.title) {
          errors.push({ path: `${p}.title`, message: "title must be a non-empty string" });
        }
        if (!Array.isArray(entry.invariantIds)) {
          errors.push({ path: `${p}.invariantIds`, message: "invariantIds must be an array of strings" });
        } else {
          entry.invariantIds.forEach((id, j) => {
            if (typeof id !== "string" || !id) {
              errors.push({ path: `${p}.invariantIds[${j}]`, message: "invariant id must be a non-empty string" });
              return;
            }
            if (Array.isArray(contract.invariants) && !knownInvariantIds.has(id)) {
              errors.push({ path: `${p}.invariantIds[${j}]`, message: `Unknown invariant id: ${id}` });
            }
          });
        }
        if (entry.status === undefined) {
          // Missing status is allowed; normalization supplies "pending".
        } else if (typeof entry.status !== "string" || !VALID_SLICE_STATUSES.has(entry.status)) {
          errors.push({ path: `${p}.status`, message: `Invalid slice status: ${String(entry.status)}` });
        }
        if (entry.lastScore !== undefined) {
          const score = entry.lastScore;
          if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
            errors.push({ path: `${p}.lastScore`, message: "lastScore must be a finite number in [0,1]" });
          }
        }
        if (entry.dependsOn !== undefined) {
          if (!Array.isArray(entry.dependsOn)) {
            errors.push({ path: `${p}.dependsOn`, message: "dependsOn must be an array of strings" });
          } else {
            entry.dependsOn.forEach((dep, j) => {
              if (typeof dep !== "string" || !dep) {
                errors.push({ path: `${p}.dependsOn[${j}]`, message: "dependency id must be a non-empty string" });
                return;
              }
              dependencies.push(dep);
            });
          }
        }
      });

      dependencyLists.forEach((dependencies, i) => {
        const entry = slices[i];
        if (!isObject(entry) || !Array.isArray(entry.dependsOn)) return;
        for (const dep of dependencies) {
          if (!sliceIndexById.has(dep)) {
            errors.push({ path: `$.slices[${i}].dependsOn`, message: `Unknown slice dependency: ${dep}` });
          }
        }
      });

      const visiting = new Map<string, number>();
      const stack: string[] = [];
      const reportedCycles = new Set<string>();
      const visit = (id: string): void => {
        visiting.set(id, 1);
        stack.push(id);
        const index = sliceIndexById.get(id);
        for (const dep of index === undefined ? [] : (dependencyLists[index] || [])) {
          if (!sliceIndexById.has(dep)) continue;
          const state = visiting.get(dep) ?? 0;
          if (state === 0) {
            visit(dep);
          } else if (state === 1) {
            const start = stack.indexOf(dep);
            const cycle = start >= 0 ? [...stack.slice(start), dep] : [dep, dep];
            const key = [...new Set(cycle)].sort().join("|");
            if (!reportedCycles.has(key)) {
              reportedCycles.add(key);
              const at = sliceIndexById.get(id) ?? 0;
              errors.push({
                path: `$.slices[${at}].dependsOn`,
                message: `Dependency cycle detected: ${cycle.join(" -> ")}`
              });
            }
          }
        }
        stack.pop();
        visiting.set(id, 2);
      };
      for (const id of sliceIndexById.keys()) {
        if ((visiting.get(id) ?? 0) === 0) visit(id);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertValidContract(contract: unknown): ContractV02 {
  const res = validateContract(contract);
  if (!res.ok) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract invalid: ${res.errors[0].path} ${res.errors[0].message}`, { details: res.errors });
  }
  return contract as ContractV02;
}

export function validateJsonSchema(value: unknown, schema: unknown, path = "$"): ValidationError[] {
  const errors: ValidationError[] = [];
  if (!isObject(schema)) return errors;
  const s = schema as JsonSchema;
  const p = path;

  if (s.const !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(s.const)) {
      errors.push({ path: p, message: `Expected const ${JSON.stringify(s.const)}` });
    }
    return errors;
  }
  if (Array.isArray(s.enum)) {
    const ok = s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value));
    if (!ok) errors.push({ path: p, message: `Expected one of ${JSON.stringify(s.enum)}` });
  }

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const matches = types.some((t) => typeMatches(value, t));
    if (!matches) {
      errors.push({ path: p, message: `Expected type ${types.join("|")}, got ${jsType(value)}` });
      return errors; // further checks likely meaningless
    }
  }

  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) errors.push({ path: p, message: `minLength ${s.minLength}` });
    if (typeof s.maxLength === "number" && value.length > s.maxLength) errors.push({ path: p, message: `maxLength ${s.maxLength}` });
    if (typeof s.pattern === "string") {
      try {
        if (!new RegExp(s.pattern).test(value)) errors.push({ path: p, message: `pattern ${s.pattern}` });
      } catch {
        errors.push({ path: p, message: `invalid pattern ${s.pattern}` });
      }
    }
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) errors.push({ path: p, message: `minimum ${s.minimum}` });
    if (typeof s.maximum === "number" && value > s.maximum) errors.push({ path: p, message: `maximum ${s.maximum}` });
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errors.push({ path: p, message: `minItems ${s.minItems}` });
    if (isObject(s.items)) {
      const itemSchema = s.items;
      value.forEach((item, i) => {
        errors.push(...validateJsonSchema(item, itemSchema, `${p}[${i}]`));
      });
    }
  }
  if (isObject(value)) {
    if (Array.isArray(s.required)) {
      for (const k of s.required) {
        if (!(k in value)) errors.push({ path: `${p}.${k}`, message: "required" });
      }
    }
    if (isObject(s.properties)) {
      for (const [k, subSchema] of Object.entries(s.properties)) {
        if (k in value) errors.push(...validateJsonSchema(value[k], subSchema, `${p}.${k}`));
      }
    }
  }

  return errors;
}

function jsType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function typeMatches(v: unknown, t: string): boolean {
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

export function queryJsonPath(obj: unknown, expr: string): JsonPathQueryResult {
  if (typeof expr !== "string" || !expr.startsWith("$")) return { found: false, value: undefined };
  let cur: unknown = obj;
  // Tokenize: .key, ["key"], [0]
  const tokens: Array<string | number> = [];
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
      cur = (cur as Record<string, unknown>)[t];
    }
  }
  return { found: true, value: cur };
}

export function makeDefaultContract({
  name,
  domain = "cli",
  source = "unknown"
}: { name?: string; domain?: Domain | string; source?: string } = {}): ContractV02 {
  const dom = (VALID_DOMAINS.has(domain) ? domain : "cli") as Domain;
  return {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    generator: { name: "vibecode-anything", version: "0.2.0", adapter: dom },
    target: {
      name: name || "unknown",
      domains: [dom],
      sources: [{ id: "src-1", kind: dom, ref: source, meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: defaultThresholds()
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
