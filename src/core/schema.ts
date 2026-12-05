import path from "node:path";
import { VibecodeError } from "./errors.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isSecretRelativePath
} from "./security.js";
import type {
  ContractFixtures,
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
const VALID_STREAM_FORMATS: Set<string> = new Set(["sse", "ndjson", "auto"]);
const VALID_WS_STEP_ACTIONS: Set<string> = new Set(["send", "expect", "close"]);
const VALID_UI_STATE_CHECK_KINDS: Set<string> = new Set(["hover", "focus", "keyboard_tab", "disabled", "empty_state", "error_state", "storage"]);
const VALID_TYPES: Set<string> = new Set([
  "command",
  "web_route",
  "web_flow",
  "web_network",
  "web_ui_states",
  "image_layout",
  "image_perceptual",
  "video_timeline",
  "http",
  "http_workflow",
  "http_stream",
  "ws_protocol",
  "perf_budget",
  "repo_exports"
]);
const VALID_PERF_BUDGET_KINDS: Set<string> = new Set(["http", "command"]);
const PERF_BUDGET_NONNEG_KEYS = [
  "maxP50Ms",
  "maxP95Ms",
  "maxP99Ms",
  "maxMeanMs",
  "maxDurationMs",
  "maxBytes",
  "minBytes"
] as const;
const PLUGIN_INVARIANT_TYPE_RE = /^plugin_[a-z][a-z0-9_-]{0,47}$/;

function isValidInvariantType(type: unknown): type is InvariantType {
  return typeof type === "string" && (VALID_TYPES.has(type) || PLUGIN_INVARIANT_TYPE_RE.test(type));
}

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
    ...(Array.isArray(raw.slices) ? { slices: normalizeSlices(raw.slices) } : {}),
    ...(raw.fixtures !== undefined ? { fixtures: clone(raw.fixtures) as ContractFixtures } : {})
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
    ...(Array.isArray(c.slices) ? { slices: normalizeSlices(c.slices) } : {}),
    ...(c.fixtures !== undefined ? { fixtures: c.fixtures as ContractFixtures } : {})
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
      if (!isValidInvariantType(inv.type)) {
        errors.push({ path: `${p}.type`, message: `Invalid type: ${String(inv.type)}` });
      }
      if (typeof inv.severity !== "string" || !VALID_SEVERITIES.has(inv.severity)) {
        errors.push({ path: `${p}.severity`, message: `Invalid severity: ${String(inv.severity)}` });
      }
      if (!isObject(inv.input)) {
        errors.push({ path: `${p}.input`, message: "input must be an object" });
      } else {
        if (inv.type === "http_workflow") {
          if (!Array.isArray(inv.input.steps) || inv.input.steps.length === 0) {
            errors.push({ path: `${p}.input.steps`, message: "http_workflow requires a non-empty steps array" });
          } else {
            inv.input.steps.forEach((step, j) => {
              const sp = `${p}.input.steps[${j}]`;
              if (!isObject(step)) {
                errors.push({ path: sp, message: "http_workflow step must be an object" });
                return;
              }
              if (typeof step.id !== "string" || !step.id.trim()) {
                errors.push({ path: `${sp}.id`, message: "http_workflow step.id must be a non-empty string" });
              }
              if (typeof step.path !== "string") {
                errors.push({ path: `${sp}.path`, message: "http_workflow step.path must be a string" });
              }
            });
          }
          if (inv.input.finallySteps !== undefined) {
            if (!Array.isArray(inv.input.finallySteps)) {
              errors.push({ path: `${p}.input.finallySteps`, message: "http_workflow finallySteps must be an array" });
            } else {
              inv.input.finallySteps.forEach((step, j) => {
                const sp = `${p}.input.finallySteps[${j}]`;
                if (!isObject(step)) {
                  errors.push({ path: sp, message: "http_workflow finallyStep must be an object" });
                  return;
                }
                if (typeof step.id !== "string" || !step.id.trim()) {
                  errors.push({ path: `${sp}.id`, message: "http_workflow finallyStep.id must be a non-empty string" });
                }
                if (typeof step.path !== "string") {
                  errors.push({ path: `${sp}.path`, message: "http_workflow finallyStep.path must be a string" });
                }
              });
            }
          }
        } else if (inv.type === "ws_protocol") {
          if (!Array.isArray(inv.input.steps) || inv.input.steps.length === 0) {
            errors.push({ path: `${p}.input.steps`, message: "ws_protocol requires a non-empty steps array" });
          } else {
            inv.input.steps.forEach((step, j) => {
              const sp = `${p}.input.steps[${j}]`;
              if (!isObject(step)) {
                errors.push({ path: sp, message: "ws_protocol step must be an object" });
                return;
              }
              if (typeof step.action !== "string" || !VALID_WS_STEP_ACTIONS.has(step.action)) {
                errors.push({ path: `${sp}.action`, message: "ws_protocol step.action must be 'send', 'expect', or 'close'" });
              }
            });
          }
        } else if (inv.type === "web_ui_states") {
          if (!Array.isArray(inv.input.checks) || inv.input.checks.length === 0) {
            errors.push({ path: `${p}.input.checks`, message: "web_ui_states requires a non-empty checks array" });
          } else {
            inv.input.checks.forEach((check, j) => {
              const cp = `${p}.input.checks[${j}]`;
              if (!isObject(check)) {
                errors.push({ path: cp, message: "web_ui_states check must be an object" });
              } else if (typeof check.kind !== "string" || !VALID_UI_STATE_CHECK_KINDS.has(check.kind)) {
                errors.push({ path: `${cp}.kind`, message: `web_ui_states check.kind must be one of ${[...VALID_UI_STATE_CHECK_KINDS].join(", ")}` });
              }
            });
          }
        } else if (inv.type === "http_stream" && inv.input.format !== undefined) {
          if (typeof inv.input.format !== "string" || !VALID_STREAM_FORMATS.has(inv.input.format)) {
            errors.push({ path: `${p}.input.format`, message: "http_stream format must be 'sse', 'ndjson', or 'auto'" });
          }
        } else if (inv.type === "perf_budget") {
          if (inv.input.kind !== undefined && (typeof inv.input.kind !== "string" || !VALID_PERF_BUDGET_KINDS.has(inv.input.kind))) {
            errors.push({ path: `${p}.input.kind`, message: "perf_budget kind must be 'http' or 'command'" });
          }
          if (
            inv.input.runs !== undefined &&
            (typeof inv.input.runs !== "number" || !Number.isInteger(inv.input.runs) || inv.input.runs < 1)
          ) {
            errors.push({ path: `${p}.input.runs`, message: "perf_budget runs must be an integer >= 1" });
          }
          if (
            inv.input.warmupRuns !== undefined &&
            (typeof inv.input.warmupRuns !== "number" || !Number.isInteger(inv.input.warmupRuns) || inv.input.warmupRuns < 0)
          ) {
            errors.push({ path: `${p}.input.warmupRuns`, message: "perf_budget warmupRuns must be an integer >= 0" });
          }
          if (
            inv.input.timeoutMs !== undefined &&
            (typeof inv.input.timeoutMs !== "number" || !Number.isFinite(inv.input.timeoutMs) || inv.input.timeoutMs <= 0)
          ) {
            errors.push({ path: `${p}.input.timeoutMs`, message: "perf_budget timeoutMs must be a positive finite number" });
          }
        }
      }
      if (!isObject(inv.expected)) {
        errors.push({ path: `${p}.expected`, message: "expected must be an object" });
      } else {
        if (inv.type === "perf_budget") {
          for (const key of PERF_BUDGET_NONNEG_KEYS) {
            const v = inv.expected[key];
            if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
              errors.push({ path: `${p}.expected.${key}`, message: `perf_budget ${key} must be a finite number >= 0` });
            }
          }
          const minB = inv.expected.minBytes;
          const maxB = inv.expected.maxBytes;
          if (
            typeof minB === "number" &&
            Number.isFinite(minB) &&
            minB >= 0 &&
            typeof maxB === "number" &&
            Number.isFinite(maxB) &&
            maxB >= 0 &&
            minB > maxB
          ) {
            errors.push({ path: `${p}.expected.minBytes`, message: `perf_budget minBytes (${minB}) cannot exceed maxBytes (${maxB})` });
          }
          if (
            inv.expected.maxErrorRate !== undefined &&
            (typeof inv.expected.maxErrorRate !== "number" ||
              !Number.isFinite(inv.expected.maxErrorRate) ||
              inv.expected.maxErrorRate < 0 ||
              inv.expected.maxErrorRate > 1)
          ) {
            errors.push({ path: `${p}.expected.maxErrorRate`, message: "perf_budget maxErrorRate must be a finite number in [0, 1]" });
          }
        }
        if (inv.expected.fsEffects !== undefined) {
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

  if (contract.fixtures !== undefined) {
    validateFixturesInSchema(contract.fixtures, errors);
  }

  return { ok: errors.length === 0, errors };
}

const FIXTURE_TOP_KEYS: ReadonlySet<string> = new Set([
  "seedFiles",
  "snapshotPaths",
  "httpSetup",
  "httpTeardown",
  "commandSetup",
  "commandTeardown"
]);
const FIXTURE_SEED_KEYS: ReadonlySet<string> = new Set(["path", "content", "encoding"]);
const FIXTURE_HTTP_KEYS: ReadonlySet<string> = new Set([
  "method",
  "path",
  "headers",
  "body",
  "expectStatus",
  "timeoutMs",
  "targetDomain"
]);
const FIXTURE_CMD_KEYS: ReadonlySet<string> = new Set(["command", "args", "env", "timeoutMs", "expectExitCode"]);
const FIXTURE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const FIXTURE_FORBIDDEN_SEGS: ReadonlySet<string> = new Set([".vibecode", ".git", "node_modules", ".vibecode-vault"]);
const FIXTURE_WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const FIXTURE_WIN_DRIVE_RE = /^[A-Za-z]:/;
const FIXTURE_HTTP_HEADER_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FIXTURE_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const FIXTURE_VAR_RE = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
const FIXTURE_USERINFO_RE = /^\/[^/?#]*:[^/?#]*@/;
// eslint-disable-next-line no-control-regex
const FIXTURE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const FIXTURE_HEADER_VAL_UNSAFE_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function readPlainFixtureMap(raw: unknown, errPath: string, errors: ValidationError[]): Map<string, unknown> | null {
  try {
    if (!isObject(raw)) {
      errors.push({ path: errPath, message: "must be a plain object" });
      return null;
    }
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
      errors.push({ path: errPath, message: "must be a plain object" });
      return null;
    }
    const out = new Map<string, unknown>();
    for (const k of Object.getOwnPropertyNames(raw)) {
      if (isForbiddenObjectKey(k)) {
        errors.push({ path: errPath, message: `forbidden property key ${JSON.stringify(k)}` });
        return null;
      }
      const desc = Object.getOwnPropertyDescriptor(raw, k);
      if (!desc) continue;
      if (!("value" in desc)) {
        errors.push({ path: `${errPath}.${k}`, message: "accessor properties are not allowed" });
        return null;
      }
      out.set(k, desc.value);
    }
    return out;
  } catch {
    errors.push({ path: errPath, message: "object could not be inspected safely" });
    return null;
  }
}

function validateFixtureRelPathInSchema(raw: unknown, errPath: string, errors: ValidationError[]): void {
  if (typeof raw !== "string" || !raw.trim()) {
    errors.push({ path: errPath, message: "path must be a non-empty string" });
    return;
  }
  if (FIXTURE_CTRL_RE.test(raw)) {
    errors.push({ path: errPath, message: "path must not contain NUL or control characters" });
    return;
  }
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    path.isAbsolute(trimmed) ||
    FIXTURE_WIN_DRIVE_RE.test(trimmed) ||
    hasCrossPlatformPathEscape(trimmed)
  ) {
    errors.push({ path: errPath, message: "path must be a relative path inside the workspace without traversal or drive prefixes" });
    return;
  }
  const segs: string[] = [];
  for (const seg of trimmed.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      errors.push({ path: errPath, message: 'path traversal ("..") is not allowed' });
      return;
    }
    if (seg.includes(":") || FIXTURE_WIN_RESERVED_RE.test(seg)) {
      errors.push({ path: errPath, message: `invalid path segment ${JSON.stringify(seg)}` });
      return;
    }
    if (FIXTURE_FORBIDDEN_SEGS.has(seg.toLowerCase())) {
      errors.push({ path: errPath, message: `touching protected directory "${seg}" is not allowed` });
      return;
    }
    segs.push(seg);
  }
  if (segs.length === 0) {
    errors.push({ path: errPath, message: "path must refer to a file or subdirectory inside the workspace" });
    return;
  }
  const norm = segs.join("/");
  if (hasVaultOrHoldoutSegment(norm)) {
    errors.push({ path: errPath, message: "touching vault or holdout paths is not allowed" });
  } else if (isSecretRelativePath(norm)) {
    errors.push({ path: errPath, message: "touching secret or credential files is not allowed" });
  }
}

function validateFixtureHttpHooksInSchema(raw: unknown, errPath: string, errors: ValidationError[]): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    errors.push({ path: errPath, message: "must be an array" });
    return;
  }
  if (raw.length > 20) {
    errors.push({ path: errPath, message: `exceeds maximum length of 20 (got ${raw.length})` });
    return;
  }
  raw.forEach((item, i) => {
    const ip = `${errPath}[${i}]`;
    const m = readPlainFixtureMap(item, ip, errors);
    if (!m) return;
    for (const k of m.keys()) {
      if (!FIXTURE_HTTP_KEYS.has(k)) errors.push({ path: ip, message: `unknown property ${JSON.stringify(k)}` });
    }
    const method = m.get("method");
    if (typeof method !== "string" || !FIXTURE_HTTP_METHODS.has(method.trim().toUpperCase())) {
      errors.push({ path: `${ip}.method`, message: "must be a valid HTTP verb" });
    }
    const hookPath = m.get("path");
    if (typeof hookPath !== "string" || !hookPath || hookPath.length > 4096 || FIXTURE_CTRL_RE.test(hookPath)) {
      errors.push({ path: `${ip}.path`, message: 'path must be a non-empty relative path starting with "/" without control characters' });
    } else if (
      !hookPath.startsWith("/") ||
      hookPath.startsWith("//") ||
      hookPath.includes("\\") ||
      (hookPath.split(/[?#]/, 1)[0] ?? hookPath).includes("://") ||
      FIXTURE_USERINFO_RE.test(hookPath)
    ) {
      errors.push({ path: `${ip}.path`, message: 'path must stay strictly on the target origin starting with "/"' });
    } else {
      try {
        const parsed = new URL(hookPath.replace(FIXTURE_VAR_RE, "placeholder"), "http://fixture.invalid");
        if (parsed.origin !== "http://fixture.invalid" || parsed.username !== "" || parsed.password !== "") {
          errors.push({ path: `${ip}.path`, message: "path must stay on the target origin without userinfo" });
        }
      } catch {
        errors.push({ path: `${ip}.path`, message: "path is not a valid relative URL path" });
      }
    }
    const headers = m.get("headers");
    if (headers !== undefined) {
      const hm = readPlainFixtureMap(headers, `${ip}.headers`, errors);
      if (hm) {
        if (hm.size > 64) errors.push({ path: `${ip}.headers`, message: "exceeds maximum of 64 headers" });
        for (const [hk, hv] of hm) {
          if (!hk.trim() || FIXTURE_CTRL_RE.test(hk) || !FIXTURE_HTTP_HEADER_RE.test(hk.trim())) {
            errors.push({ path: `${ip}.headers`, message: `invalid HTTP header name ${JSON.stringify(hk)}` });
          } else if (typeof hv !== "string" || FIXTURE_HEADER_VAL_UNSAFE_RE.test(hv)) {
            errors.push({ path: `${ip}.headers[${JSON.stringify(hk.trim())}]`, message: "header value must be a string without CRLF/control chars" });
          }
        }
      }
    }
    const expectStatus = m.get("expectStatus");
    if (expectStatus !== undefined) {
      if (typeof expectStatus === "number") {
        if (!Number.isInteger(expectStatus) || expectStatus < 100 || expectStatus > 599) {
          errors.push({ path: `${ip}.expectStatus`, message: "HTTP status must be an integer in 100..599" });
        }
      } else if (Array.isArray(expectStatus)) {
        if (expectStatus.length === 0 || expectStatus.length > 20) {
          errors.push({ path: `${ip}.expectStatus`, message: "array must have 1..20 status codes" });
        } else {
          expectStatus.forEach((s, j) => {
            if (typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599) {
              errors.push({ path: `${ip}.expectStatus[${j}]`, message: "HTTP status must be an integer in 100..599" });
            }
          });
        }
      } else {
        errors.push({ path: `${ip}.expectStatus`, message: "must be an HTTP status integer or array of integers" });
      }
    }
    const timeoutMs = m.get("timeoutMs");
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 30_000)) {
      errors.push({ path: `${ip}.timeoutMs`, message: "timeoutMs must be between 50 and 30000" });
    }
    const targetDomain = m.get("targetDomain");
    if (targetDomain !== undefined && (typeof targetDomain !== "string" || isForbiddenObjectKey(targetDomain) || !VALID_DOMAINS.has(targetDomain.trim()))) {
      errors.push({ path: `${ip}.targetDomain`, message: `invalid domain ${JSON.stringify(String(targetDomain))}` });
    }
  });
}

function validateFixtureCmdHooksInSchema(raw: unknown, errPath: string, errors: ValidationError[]): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    errors.push({ path: errPath, message: "must be an array" });
    return;
  }
  if (raw.length > 20) {
    errors.push({ path: errPath, message: `exceeds maximum length of 20 (got ${raw.length})` });
    return;
  }
  raw.forEach((item, i) => {
    const ip = `${errPath}[${i}]`;
    const m = readPlainFixtureMap(item, ip, errors);
    if (!m) return;
    for (const k of m.keys()) {
      if (!FIXTURE_CMD_KEYS.has(k)) errors.push({ path: ip, message: `unknown property ${JSON.stringify(k)}` });
    }
    const cmd = m.get("command");
    if (typeof cmd !== "string" || !cmd.trim() || FIXTURE_CTRL_RE.test(cmd) || cmd.trim().length > 1024) {
      errors.push({ path: `${ip}.command`, message: "must be a non-empty string <= 1024 chars without control chars" });
    }
    const args = m.get("args");
    if (args !== undefined) {
      if (!Array.isArray(args) || args.length > 64) {
        errors.push({ path: `${ip}.args`, message: "args must be an array of up to 64 strings" });
      } else {
        args.forEach((a, j) => {
          if (typeof a !== "string" || a.includes("\0") || a.length > 8192) {
            errors.push({ path: `${ip}.args[${j}]`, message: "arg must be a string <= 8192 chars without NUL" });
          }
        });
      }
    }
    const env = m.get("env");
    if (env !== undefined) {
      const em = readPlainFixtureMap(env, `${ip}.env`, errors);
      if (em) {
        if (em.size > 64) errors.push({ path: `${ip}.env`, message: "exceeds maximum of 64 env vars" });
        for (const [ek, ev] of em) {
          if (!ek.trim() || ek.includes("=") || FIXTURE_CTRL_RE.test(ek)) {
            errors.push({ path: `${ip}.env`, message: `invalid env key ${JSON.stringify(ek)}` });
          } else if (typeof ev !== "string" || ev.includes("\0") || ev.length > 16_384) {
            errors.push({ path: `${ip}.env.${ek}`, message: "env value must be a string <= 16384 chars without NUL" });
          }
        }
      }
    }
    const timeoutMs = m.get("timeoutMs");
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 30_000)) {
      errors.push({ path: `${ip}.timeoutMs`, message: "timeoutMs must be between 50 and 30000" });
    }
    const exitCode = m.get("expectExitCode");
    if (exitCode !== undefined && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
      errors.push({ path: `${ip}.expectExitCode`, message: "expectExitCode must be an integer in 0..255" });
    }
  });
}

function validateFixturesInSchema(rawFixtures: unknown, errors: ValidationError[]): void {
  const m = readPlainFixtureMap(rawFixtures, "$.fixtures", errors);
  if (!m) return;
  for (const k of m.keys()) {
    if (!FIXTURE_TOP_KEYS.has(k)) {
      errors.push({ path: "$.fixtures", message: `unknown top-level property ${JSON.stringify(k)}` });
    }
  }
  const seedFiles = m.get("seedFiles");
  if (seedFiles !== undefined) {
    if (!Array.isArray(seedFiles)) {
      errors.push({ path: "$.fixtures.seedFiles", message: "must be an array" });
    } else if (seedFiles.length > 50) {
      errors.push({ path: "$.fixtures.seedFiles", message: `exceeds maximum length of 50 (got ${seedFiles.length})` });
    } else {
      seedFiles.forEach((entry, i) => {
        const ip = `$.fixtures.seedFiles[${i}]`;
        const sm = readPlainFixtureMap(entry, ip, errors);
        if (!sm) return;
        for (const k of sm.keys()) {
          if (!FIXTURE_SEED_KEYS.has(k)) errors.push({ path: ip, message: `unknown property ${JSON.stringify(k)}` });
        }
        validateFixtureRelPathInSchema(sm.get("path"), `${ip}.path`, errors);
        const enc = sm.get("encoding");
        if (enc !== undefined && enc !== "utf8" && enc !== "base64") {
          errors.push({ path: `${ip}.encoding`, message: 'encoding must be "utf8" or "base64"' });
        }
        const content = sm.get("content");
        if (typeof content !== "string") {
          errors.push({ path: `${ip}.content`, message: "content must be a string" });
        } else if (enc === "base64") {
          const compact = content.replace(/\s+/g, "");
          if (!FIXTURE_BASE64_RE.test(compact) || Buffer.from(compact, "base64").byteLength > 1024 * 1024) {
            errors.push({ path: `${ip}.content`, message: "invalid base64 or exceeds 1 MiB limit" });
          }
        } else if (Buffer.byteLength(content, "utf8") > 1024 * 1024) {
          errors.push({ path: `${ip}.content`, message: "content exceeds 1 MiB limit" });
        }
      });
    }
  }
  const snapshotPaths = m.get("snapshotPaths");
  if (snapshotPaths !== undefined) {
    if (!Array.isArray(snapshotPaths)) {
      errors.push({ path: "$.fixtures.snapshotPaths", message: "must be an array" });
    } else if (snapshotPaths.length > 50) {
      errors.push({ path: "$.fixtures.snapshotPaths", message: `exceeds maximum length of 50 (got ${snapshotPaths.length})` });
    } else {
      snapshotPaths.forEach((p, i) => validateFixtureRelPathInSchema(p, `$.fixtures.snapshotPaths[${i}]`, errors));
    }
  }
  validateFixtureHttpHooksInSchema(m.get("httpSetup"), "$.fixtures.httpSetup", errors);
  validateFixtureHttpHooksInSchema(m.get("httpTeardown"), "$.fixtures.httpTeardown", errors);
  validateFixtureCmdHooksInSchema(m.get("commandSetup"), "$.fixtures.commandSetup", errors);
  validateFixtureCmdHooksInSchema(m.get("commandTeardown"), "$.fixtures.commandTeardown", errors);
}

export function assertValidContract(contract: unknown): ContractV02 {
  const res = validateContract(contract);
  if (!res.ok) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract invalid: ${res.errors[0].path} ${res.errors[0].message}`, { details: res.errors });
  }
  return contract as ContractV02;
}

const MAX_SCHEMA_DEPTH = 32;
const MULTIPLE_OF_EPSILON = 1e-9;

interface ExtendedJsonSchema extends JsonSchema {
  nullable?: boolean;
  format?: string;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  not?: JsonSchema;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

function isValidEmail(value: string): boolean {
  if (value.length > 254 || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || domain.length < 3) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith("-") || label.endsWith("-")) return false;
    if (!/^[A-Za-z0-9-]+$/.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || /^\d+$/.test(tld)) return false;
  return true;
}

function isValidDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function isValidDateTime(value: string): boolean {
  const m = DATE_TIME_RE.exec(value);
  if (!m) return false;
  if (!isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== undefined) {
    const tzHour = Number(m[8]);
    const tzMinute = Number(m[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}

function isValidUri(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return /^[A-Za-z][A-Za-z0-9+.-]*:$/.test(parsed.protocol);
  } catch {
    return false;
  }
}

function isValidIpv4(value: string): boolean {
  const m = IPV4_RE.exec(value);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const part = m[i];
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function validateStringFormat(value: string, format: string): boolean {
  switch (format) {
    case "email": return isValidEmail(value);
    case "uuid": return UUID_RE.test(value);
    case "date": return isValidDate(value);
    case "date-time": return isValidDateTime(value);
    case "uri": return isValidUri(value);
    case "ipv4": return isValidIpv4(value);
    default: return true;
  }
}

function canonicalJson(v: unknown, seen = new WeakSet<object>()): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : String(v);
  if (typeof v === "undefined") return "undefined";
  if (Array.isArray(v)) {
    if (seen.has(v)) return '"[Circular]"';
    seen.add(v);
    const parts = v.map((item) => (item === undefined ? "null" : canonicalJson(item, seen)));
    seen.delete(v);
    return `[${parts.join(",")}]`;
  }
  if (typeof v === "object") {
    if (seen.has(v)) return '"[Circular]"';
    seen.add(v);
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (obj[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k], seen)}`);
    }
    seen.delete(v);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(v));
}

export function validateJsonSchema(value: unknown, schema: unknown, path = "$"): ValidationError[] {
  return validateJsonSchemaInternal(value, schema, path, 0);
}

function validateJsonSchemaInternal(
  value: unknown,
  schema: unknown,
  path: string,
  depth: number
): ValidationError[] {
  const errors: ValidationError[] = [];
  if (depth > MAX_SCHEMA_DEPTH) {
    errors.push({ path, message: `Maximum schema depth (${MAX_SCHEMA_DEPTH}) exceeded` });
    return errors;
  }
  if (!isObject(schema)) return errors;
  const s = schema as ExtendedJsonSchema;
  const p = path;

  if (s.nullable === true && value === null) {
    return errors;
  }

  if (s.const !== undefined) {
    if (canonicalJson(value) !== canonicalJson(s.const)) {
      errors.push({ path: p, message: `Expected const ${JSON.stringify(s.const)}` });
    }
    return errors;
  }
  if (Array.isArray(s.enum)) {
    const valCanon = canonicalJson(value);
    const ok = s.enum.some((e) => canonicalJson(e) === valCanon);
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
    if (typeof s.format === "string" && !validateStringFormat(value, s.format)) {
      errors.push({ path: p, message: `Invalid format "${s.format}"` });
    }
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) errors.push({ path: p, message: `minimum ${s.minimum}` });
    if (typeof s.maximum === "number" && value > s.maximum) errors.push({ path: p, message: `maximum ${s.maximum}` });
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) {
      errors.push({ path: p, message: `exclusiveMinimum ${s.exclusiveMinimum}` });
    }
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) {
      errors.push({ path: p, message: `exclusiveMaximum ${s.exclusiveMaximum}` });
    }
    if (typeof s.multipleOf === "number" && Number.isFinite(s.multipleOf) && s.multipleOf > 0) {
      const quotient = value / s.multipleOf;
      if (!Number.isFinite(quotient) || Math.abs(quotient - Math.round(quotient)) > MULTIPLE_OF_EPSILON) {
        errors.push({ path: p, message: `multipleOf ${s.multipleOf}` });
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errors.push({ path: p, message: `minItems ${s.minItems}` });
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errors.push({ path: p, message: `maxItems ${s.maxItems}` });
    if (s.uniqueItems === true) {
      const seenItems = new Set<string>();
      for (const item of value) {
        const key = canonicalJson(item);
        if (seenItems.has(key)) {
          errors.push({ path: p, message: "Array items must be unique" });
          break;
        }
        seenItems.add(key);
      }
    }
    if (isObject(s.items)) {
      const itemSchema = s.items;
      value.forEach((item, i) => {
        errors.push(...validateJsonSchemaInternal(item, itemSchema, `${p}[${i}]`, depth + 1));
      });
    }
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (typeof s.minProperties === "number" && keys.length < s.minProperties) {
      errors.push({ path: p, message: `minProperties ${s.minProperties}` });
    }
    if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) {
      errors.push({ path: p, message: `maxProperties ${s.maxProperties}` });
    }
    if (Array.isArray(s.required)) {
      for (const k of s.required) {
        if (!hasOwn(value, k)) errors.push({ path: `${p}.${k}`, message: "required" });
      }
    }
    const declaredProps = isObject(s.properties) ? s.properties : undefined;
    if (declaredProps) {
      for (const [k, subSchema] of Object.entries(declaredProps)) {
        if (hasOwn(value, k)) {
          errors.push(...validateJsonSchemaInternal(value[k], subSchema, `${p}.${k}`, depth + 1));
        }
      }
    }
    if (s.additionalProperties === false) {
      for (const k of keys) {
        if (!declaredProps || !hasOwn(declaredProps, k)) {
          errors.push({ path: `${p}.${k}`, message: `Unexpected additional property "${k}"` });
        }
      }
    } else if (isObject(s.additionalProperties)) {
      const additionalSchema = s.additionalProperties;
      for (const k of keys) {
        if (!declaredProps || !hasOwn(declaredProps, k)) {
          errors.push(...validateJsonSchemaInternal(value[k], additionalSchema, `${p}.${k}`, depth + 1));
        }
      }
    }
  }

  if (Array.isArray(s.allOf)) {
    for (const subSchema of s.allOf) {
      errors.push(...validateJsonSchemaInternal(value, subSchema, p, depth + 1));
    }
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    const anyMatched = s.anyOf.some((subSchema) => validateJsonSchemaInternal(value, subSchema, p, depth + 1).length === 0);
    if (!anyMatched) {
      errors.push({ path: p, message: `Value did not match any schema in anyOf (${s.anyOf.length} candidates)` });
    }
  }
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    let matchCount = 0;
    for (const subSchema of s.oneOf) {
      if (validateJsonSchemaInternal(value, subSchema, p, depth + 1).length === 0) {
        matchCount++;
      }
    }
    if (matchCount !== 1) {
      errors.push({ path: p, message: `Expected value to match exactly 1 schema in oneOf, matched ${matchCount}` });
    }
  }
  if (isObject(s.not)) {
    const notErrors = validateJsonSchemaInternal(value, s.not, p, depth + 1);
    if (notErrors.length === 0) {
      errors.push({ path: p, message: 'Value must not match "not" schema' });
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

export { VALID_DOMAINS, VALID_SEVERITIES, VALID_TYPES, VALID_TYPES as VALID_INVARIANT_TYPES, VALID_UI_STATE_CHECK_KINDS };
