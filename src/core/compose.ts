/**
 * Multi-domain contract composition (`mergeContracts`), structural contract drift
 * and anti-tamper auditing (`diffContracts`), plus sanitized terminal and Markdown
 * formatters (`formatPrettyContractDiff`, `renderContractDiffMarkdown`).
 *
 * Zero external runtime dependencies; strictly erasable TypeScript.
 */

import { VibecodeError } from "./errors.js";
import type {
  ContractFixtures,
  FixtureCommandHook,
  FixtureHttpHook,
  FixtureSeedFile
} from "./fixtures.js";
import { VALID_DOMAINS, validateContract } from "./schema.js";
import type {
  ContractSlice,
  ContractSource,
  ContractV02,
  Domain,
  Invariant,
  ParityThresholdDefaults,
  ParityThresholds,
  SoftGateMode
} from "./types.js";

export interface MergeContractsOptions {
  name?: string;
  prefix?: string;
  onConflict?: "prefix" | "overwrite" | "skip";
}

export interface MergeContractsResult {
  contract: ContractV02;
  addedInvariants: number;
  skippedInvariants: number;
  renamedIds: Array<{ from: string; to: string }>;
  excludedHoldouts: number;
  mergedDomains: Domain[];
}

export interface ContractInvariantModification {
  id: string;
  severityBefore: string;
  severityAfter: string;
  severityDowngraded: boolean;
  toleranceLoosened: boolean;
  changedFields: string[];
}

export interface ContractDiffResult {
  changed: boolean;
  breaking: boolean;
  domainsAdded: Domain[];
  domainsRemoved: Domain[];
  addedInvariants: string[];
  removedInvariants: string[];
  modifiedInvariants: ContractInvariantModification[];
  severityDowngrades: string[];
  toleranceLoosened: string[];
  summary: string;
}

export interface FormatPrettyContractDiffOptions {
  color?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

const MAX_LISTED_ITEMS = 25;

// Defense-in-depth sanitization patterns matching src/core/regression.ts (plus OSC sequences).
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const VAULT_DIR_RE = /[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const VAULT_PATH_RE = /(?:[A-Za-z]:\\|\/|\.?\.?[\\/])[^\s"'`<>()[\]{}]*holdouts?(?:-[a-f0-9]+)?\.json/gi;
const HOLDOUT_FILENAME_RE = /\bholdouts?(?:-[a-f0-9]+)?\.json\b/gi;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access_token|id_token|refresh_token|token|api[_-]?key|apikey|secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|client[_-]?secret)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE =
  /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_QUOTED_HEADER_RE =
  /(["']\s*(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey)\s*[:=]\s*)(?:(?:bearer|basic|token|digest|apikey)\s+)?([^"'`\r\n]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{2,})/gi;
const STANDALONE_API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

const FLOOR_TOLERANCE_KEYS: Set<string> = new Set([
  "minSSIM",
  "minLayoutIoU",
  "minPaletteSimilarity",
  "stateMatchFloor",
  "minKeyframeSSIM",
  "minMotionRegionIoU",
  "ssimMin",
  "regionIoUMin",
  "layoutIoUMin",
  "perceptualMin",
  "minMatchRatio",
  "orderParityMin"
]);

const CEILING_TOLERANCE_KEYS: Set<string> = new Set([
  "maxPixelDiffRatio",
  "colorDelta",
  "maxHammingDistance",
  "maxDiffRatio",
  "maxPixelDelta"
]);

const FLOOR_KEY_PATTERN = /^min[A-Z_]|Min$|Floor$/;
const CEILING_KEY_PATTERN = /^max[A-Z_]|Max$|Delta$|Tolerance$/;

const BOOLEAN_STRICT_EXPECTED_FIELDS = [
  "noConsoleErrors",
  "noUncaughtExceptions",
  "noPageErrors",
  "noServerErrors",
  "nonBlank",
  "requireCleanStdout",
  "mustSurviveAfter",
  "expectRpcError",
  "expectToolIsError",
  "allowToolOrRpcError"
] as const;

const SCALAR_OR_OBJECT_EXPECTED_FIELDS = [
  "stdoutExact",
  "stderrExact",
  "goldenStdout",
  "bodyExact",
  "titleContains",
  "finalUrlIncludes",
  "jsonSchema",
  "jsonSubset",
  "referenceHash",
  "dimensions",
  "protocolVersion",
  "serverInfo",
  "textExact"
] as const;

const ARRAY_EXPECTED_FIELDS = [
  "stdoutContains",
  "stdoutNotContains",
  "stdoutRegex",
  "stderrContains",
  "jsonPaths",
  "landmarks",
  "boundingBoxes",
  "visibleText",
  "hiddenText",
  "domAssertions",
  "networkCalls",
  "filesPresent",
  "exports",
  "assertions",
  "fsEffects",
  "interactiveLandmarks",
  "states",
  "transitions",
  "capabilities",
  "tools",
  "exactToolNames",
  "resources",
  "exactResourceUris",
  "prompts",
  "exactPromptNames",
  "textContains"
] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    setOwn(out, key, deepClone(src[key]));
  }
  return out as T;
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

function redactSecrets(input: string): string {
  return input
    .replace(VAULT_DIR_RE, "[REDACTED_VAULT]")
    .replace(VAULT_PATH_RE, "[REDACTED_VAULT]")
    .replace(HOLDOUT_FILENAME_RE, "[REDACTED_VAULT]")
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_QUOTED_HEADER_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(STANDALONE_API_KEY_RE, "[REDACTED]");
}

function sanitizeText(input: string): string {
  const preRedacted = redactSecrets(String(input));
  const stripped = preRedacted
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, "");
  return redactSecrets(stripped);
}

function sanitizeLine(input: string): string {
  return sanitizeText(input)
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeMarkdownInline(input: string): string {
  return sanitizeLine(input)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\|/g, "\\|");
}

function formatCodeSpan(input: string): string {
  const clean = sanitizeLine(input);
  if (clean.length === 0) return "`(empty)`";
  const longestBackticks = (clean.match(/`+/g) ?? []).reduce((max, s) => Math.max(max, s.length), 0);
  const fence = "`".repeat(longestBackticks + 1);
  const needsSpace = clean.startsWith("`") || clean.endsWith("`");
  return needsSpace ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function slugifySegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function resolveMergePrefix(incoming: ContractV02, explicitPrefix?: string): string {
  if (typeof explicitPrefix === "string" && explicitPrefix.trim().length > 0) {
    const cleaned = explicitPrefix
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (cleaned.length > 0) return cleaned;
  }
  const firstDomain = Array.isArray(incoming.target?.domains) ? incoming.target.domains[0] : undefined;
  if (typeof firstDomain === "string" && firstDomain.trim().length > 0) {
    const slug = slugifySegment(firstDomain);
    if (slug.length > 0) return slug;
  }
  if (typeof incoming.target?.name === "string" && incoming.target.name.trim().length > 0) {
    const slug = slugifySegment(incoming.target.name);
    if (slug.length > 0) return slug;
  }
  return "merged";
}

function allocateUniqueId(candidate: string, used: { has(key: string): boolean }): string {
  if (!used.has(candidate)) return candidate;
  let suffix = 2;
  while (used.has(`${candidate}-${suffix}`)) {
    suffix += 1;
  }
  return `${candidate}-${suffix}`;
}

function clampUnit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function normalizeThresholdDefaults(raw: unknown): ParityThresholdDefaults {
  const d = isPlainObject(raw) ? raw : {};
  return {
    minSSIM: typeof d.minSSIM === "number" && Number.isFinite(d.minSSIM) ? d.minSSIM : 0.85,
    maxPixelDiffRatio:
      typeof d.maxPixelDiffRatio === "number" && Number.isFinite(d.maxPixelDiffRatio) ? d.maxPixelDiffRatio : 0.1,
    colorDelta: typeof d.colorDelta === "number" && Number.isFinite(d.colorDelta) ? d.colorDelta : 0.1,
    minLayoutIoU: typeof d.minLayoutIoU === "number" && Number.isFinite(d.minLayoutIoU) ? d.minLayoutIoU : 0.75,
    minPaletteSimilarity:
      typeof d.minPaletteSimilarity === "number" && Number.isFinite(d.minPaletteSimilarity)
        ? d.minPaletteSimilarity
        : 0.8,
    stateMatchFloor:
      typeof d.stateMatchFloor === "number" && Number.isFinite(d.stateMatchFloor) ? d.stateMatchFloor : 0.7,
    minMotionRegionIoU:
      typeof d.minMotionRegionIoU === "number" && Number.isFinite(d.minMotionRegionIoU) ? d.minMotionRegionIoU : 0.55
  };
}

function mergeThresholds(base: ParityThresholds | undefined, incoming: ParityThresholds | undefined): ParityThresholds {
  const baseHard = clampUnit(base?.hardBehavioralParity, 1.0);
  const incHard = clampUnit(incoming?.hardBehavioralParity, 1.0);
  const baseSoft = clampUnit(base?.softPerceptualParity, 0.85);
  const incSoft = clampUnit(incoming?.softPerceptualParity, 0.85);

  const rawBaseMode = base?.softGateMode as string | undefined;
  const rawIncMode = incoming?.softGateMode as string | undefined;
  const isStrictMode = (m: string | undefined): boolean => m === "fail" || m === "strict";
  const softGateMode: SoftGateMode = isStrictMode(rawBaseMode) || isStrictMode(rawIncMode) ? "fail" : "warn";

  const bDef = normalizeThresholdDefaults(base?.defaults);
  const iDef = normalizeThresholdDefaults(incoming?.defaults);

  return {
    hardBehavioralParity: Math.max(baseHard, incHard),
    softPerceptualParity: Math.max(baseSoft, incSoft),
    softGateMode,
    defaults: {
      minSSIM: Math.max(bDef.minSSIM, iDef.minSSIM),
      maxPixelDiffRatio: Math.min(bDef.maxPixelDiffRatio, iDef.maxPixelDiffRatio),
      colorDelta: Math.min(bDef.colorDelta, iDef.colorDelta),
      minLayoutIoU: Math.max(bDef.minLayoutIoU, iDef.minLayoutIoU),
      minPaletteSimilarity: Math.max(bDef.minPaletteSimilarity, iDef.minPaletteSimilarity),
      stateMatchFloor: Math.max(bDef.stateMatchFloor, iDef.stateMatchFloor),
      minMotionRegionIoU: Math.max(bDef.minMotionRegionIoU, iDef.minMotionRegionIoU)
    }
  };
}

function assertContractInput(contract: unknown, label: string): ContractV02 {
  if (!isPlainObject(contract)) {
    throw new VibecodeError("CONTRACT_INVALID", `${label} contract must be a non-null object`);
  }
  const validation = validateContract(contract);
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${label} contract is invalid: ${first ? `${first.path} ${first.message}` : "validation failed"}`,
      { details: validation.errors }
    );
  }
  return contract as unknown as ContractV02;
}

function canonicalFixtureRelKey(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function mergeFixtureHookArrays<T extends FixtureHttpHook | FixtureCommandHook>(
  baseHooks: T[] | undefined,
  incomingHooks: T[] | undefined
): T[] | undefined {
  if (!Array.isArray(baseHooks) && !Array.isArray(incomingHooks)) return undefined;
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const list of [baseHooks, incomingHooks]) {
    if (!Array.isArray(list)) continue;
    for (const hook of list) {
      const sig = canonicalJson(hook);
      if (seen.has(sig)) continue;
      seen.add(sig);
      merged.push(hook);
    }
  }
  return merged;
}

function mergeFixtures(
  baseFixtures: ContractFixtures | undefined,
  incomingFixtures: ContractFixtures | undefined,
  onConflict: "prefix" | "overwrite" | "skip"
): ContractFixtures | undefined {
  if (!baseFixtures && !incomingFixtures) return undefined;

  const out: ContractFixtures = {};
  const b = isPlainObject(baseFixtures) ? (baseFixtures as ContractFixtures) : {};
  const inc = isPlainObject(incomingFixtures) ? (incomingFixtures as ContractFixtures) : {};

  if (Array.isArray(b.seedFiles) || Array.isArray(inc.seedFiles)) {
    const seeds: FixtureSeedFile[] = [];
    const idxByPath = new Map<string, number>();
    if (Array.isArray(b.seedFiles)) {
      for (const seed of b.seedFiles) {
        const key = canonicalFixtureRelKey(seed.path);
        const existing = idxByPath.get(key);
        if (existing === undefined) {
          idxByPath.set(key, seeds.length);
          seeds.push(seed);
        } else {
          seeds[existing] = seed;
        }
      }
    }
    if (Array.isArray(inc.seedFiles)) {
      for (const seed of inc.seedFiles) {
        const key = canonicalFixtureRelKey(seed.path);
        const existing = idxByPath.get(key);
        if (existing === undefined) {
          idxByPath.set(key, seeds.length);
          seeds.push(seed);
        } else if (onConflict === "overwrite") {
          seeds[existing] = seed;
        }
      }
    }
    out.seedFiles = seeds;
  }

  if (Array.isArray(b.snapshotPaths) || Array.isArray(inc.snapshotPaths)) {
    const snaps: string[] = [];
    const seen = new Set<string>();
    for (const list of [b.snapshotPaths, inc.snapshotPaths]) {
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        const key = canonicalFixtureRelKey(p);
        if (seen.has(key)) continue;
        seen.add(key);
        snaps.push(p);
      }
    }
    out.snapshotPaths = snaps;
  }

  const httpSetup = mergeFixtureHookArrays(b.httpSetup, inc.httpSetup);
  if (httpSetup !== undefined) out.httpSetup = httpSetup;
  const httpTeardown = mergeFixtureHookArrays(b.httpTeardown, inc.httpTeardown);
  if (httpTeardown !== undefined) out.httpTeardown = httpTeardown;
  const commandSetup = mergeFixtureHookArrays(b.commandSetup, inc.commandSetup);
  if (commandSetup !== undefined) out.commandSetup = commandSetup;
  const commandTeardown = mergeFixtureHookArrays(b.commandTeardown, inc.commandTeardown);
  if (commandTeardown !== undefined) out.commandTeardown = commandTeardown;

  return out;
}

/**
 * Compose two contracts (`base` + `incoming`) into a single multi-domain `ContractV02`.
 *
 * - Never mutates `base` or `incoming`.
 * - Strips `holdout: true` invariants from `incoming` so vault holdouts never leak.
 * - Resolves invariant, source, slice, and artifact key collisions deterministically.
 */
export function mergeContracts(
  base: ContractV02,
  incoming: ContractV02,
  options?: MergeContractsOptions
): MergeContractsResult {
  assertContractInput(base, "Base");
  assertContractInput(incoming, "Incoming");

  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new VibecodeError("CONTRACT_INVALID", "Merge options must be an object");
  }
  const onConflict = options?.onConflict ?? "prefix";
  if (onConflict !== "prefix" && onConflict !== "overwrite" && onConflict !== "skip") {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Invalid onConflict strategy "${String(onConflict)}": expected "prefix", "overwrite", or "skip"`
    );
  }

  const baseClone = deepClone(base);
  const incomingClone = deepClone(incoming);
  const prefix = resolveMergePrefix(incomingClone, options?.prefix);

  // Merge target.name
  const mergedName =
    typeof options?.name === "string" && options.name.trim().length > 0
      ? options.name.trim()
      : baseClone.target.name;

  // Merge target.sources with collision avoidance
  const mergedSources: ContractSource[] = [];
  const sourcesById = new Map<string, ContractSource>();
  const baseSources = Array.isArray(baseClone.target.sources) ? baseClone.target.sources : [];
  for (const src of baseSources) {
    mergedSources.push(src);
    sourcesById.set(src.id, src);
  }

  const sourceIdMap = new Map<string, string>();
  const incomingSources = Array.isArray(incomingClone.target.sources) ? incomingClone.target.sources : [];
  for (const src of incomingSources) {
    const existing = sourcesById.get(src.id);
    if (!existing) {
      mergedSources.push(src);
      sourcesById.set(src.id, src);
      sourceIdMap.set(src.id, src.id);
    } else if (existing.kind === src.kind && existing.ref === src.ref) {
      // Deduplicate identical source references
      sourceIdMap.set(src.id, existing.id);
    } else {
      const newSourceId = allocateUniqueId(`${prefix}-${src.id}`, sourcesById);
      const renamedSource: ContractSource = { ...src, id: newSourceId };
      mergedSources.push(renamedSource);
      sourcesById.set(newSourceId, renamedSource);
      sourceIdMap.set(src.id, newSourceId);
    }
  }

  // Merge artifacts.files without losing base keys
  const baseRoot =
    typeof baseClone.artifacts?.root === "string" && baseClone.artifacts.root.length > 0
      ? baseClone.artifacts.root
      : ".vibecode/artifacts";
  const mergedFiles: Record<string, string> = {};
  const usedArtifactKeys = new Set<string>();
  const baseFiles = isPlainObject(baseClone.artifacts?.files) ? baseClone.artifacts.files : {};
  for (const key of Object.keys(baseFiles)) {
    const val = baseFiles[key];
    if (typeof val === "string") {
      setOwn(mergedFiles, key, val);
      usedArtifactKeys.add(key);
    }
  }
  const incomingFiles = isPlainObject(incomingClone.artifacts?.files) ? incomingClone.artifacts.files : {};
  for (const key of Object.keys(incomingFiles)) {
    const val = incomingFiles[key];
    if (typeof val !== "string") continue;
    if (!usedArtifactKeys.has(key)) {
      setOwn(mergedFiles, key, val);
      usedArtifactKeys.add(key);
    } else if (Object.getOwnPropertyDescriptor(mergedFiles, key)?.value !== val) {
      const remappedKey = allocateUniqueId(`${prefix}-${key}`, usedArtifactKeys);
      setOwn(mergedFiles, remappedKey, val);
      usedArtifactKeys.add(remappedKey);
    }
  }

  // Merge invariants using Map for prototype-pollution safety
  const mergedInvariants: Invariant[] = [];
  const indexById = new Map<string, number>();
  for (const inv of baseClone.invariants) {
    indexById.set(inv.id, mergedInvariants.length);
    mergedInvariants.push(inv);
  }

  let addedInvariants = 0;
  let skippedInvariants = 0;
  let excludedHoldouts = 0;
  const renamedIds: Array<{ from: string; to: string }> = [];
  const incomingIdMap = new Map<string, string>();
  const excludedIncomingIds = new Set<string>();
  const skippedIncomingIds = new Set<string>();

  for (const rawInv of incomingClone.invariants) {
    // Strip holdout invariants from incoming so vault holdouts never leak
    if (rawInv.holdout === true) {
      excludedHoldouts += 1;
      excludedIncomingIds.add(rawInv.id);
      continue;
    }

    const inv = rawInv;
    if (typeof inv.sourceId === "string" && sourceIdMap.has(inv.sourceId)) {
      inv.sourceId = sourceIdMap.get(inv.sourceId);
    }

    const existingIdx = indexById.get(inv.id);
    if (existingIdx === undefined) {
      indexById.set(inv.id, mergedInvariants.length);
      mergedInvariants.push(inv);
      incomingIdMap.set(inv.id, inv.id);
      addedInvariants += 1;
    } else if (onConflict === "skip") {
      skippedInvariants += 1;
      skippedIncomingIds.add(inv.id);
    } else if (onConflict === "overwrite") {
      mergedInvariants[existingIdx] = inv;
      incomingIdMap.set(inv.id, inv.id);
    } else {
      const fromId = inv.id;
      const newId = allocateUniqueId(`${prefix}-${fromId}`, indexById);
      inv.id = newId;
      indexById.set(newId, mergedInvariants.length);
      mergedInvariants.push(inv);
      incomingIdMap.set(fromId, newId);
      renamedIds.push({ from: fromId, to: newId });
      addedInvariants += 1;
    }
  }

  // Merge domains (unique valid domains preserving base order then incoming, plus invariant domains)
  const domainSet = new Set<Domain>();
  const addValidDomain = (d: unknown): void => {
    if (typeof d === "string" && VALID_DOMAINS.has(d)) {
      domainSet.add(d as Domain);
    }
  };
  for (const d of baseClone.target.domains) addValidDomain(d);
  for (const d of incomingClone.target.domains) addValidDomain(d);
  for (const inv of mergedInvariants) addValidDomain(inv.domain);
  const mergedDomains: Domain[] = Array.from(domainSet);

  // Merge slices when base or incoming defines slices
  let mergedSlices: ContractSlice[] | undefined;
  if (Array.isArray(baseClone.slices) || Array.isArray(incomingClone.slices)) {
    const slices: ContractSlice[] = [];
    const usedSliceIds = new Set<string>();

    if (Array.isArray(baseClone.slices)) {
      for (const slice of baseClone.slices) {
        slices.push(slice);
        usedSliceIds.add(slice.id);
      }
    }

    if (Array.isArray(incomingClone.slices)) {
      const sliceIdMap = new Map<string, string>();
      for (const slice of incomingClone.slices) {
        const finalSliceId = usedSliceIds.has(slice.id)
          ? allocateUniqueId(`${prefix}-${slice.id}`, usedSliceIds)
          : slice.id;
        usedSliceIds.add(finalSliceId);
        sliceIdMap.set(slice.id, finalSliceId);
      }

      for (const slice of incomingClone.slices) {
        const remappedInvIds: string[] = [];
        const seenInvIds = new Set<string>();
        for (const origInvId of slice.invariantIds) {
          if (excludedIncomingIds.has(origInvId) || skippedIncomingIds.has(origInvId)) {
            continue;
          }
          const mapped = incomingIdMap.get(origInvId) ?? origInvId;
          if (!indexById.has(mapped) || seenInvIds.has(mapped)) {
            continue;
          }
          seenInvIds.add(mapped);
          remappedInvIds.push(mapped);
        }

        const nextSlice: ContractSlice = {
          ...slice,
          id: sliceIdMap.get(slice.id) ?? slice.id,
          invariantIds: remappedInvIds
        };

        if (Array.isArray(slice.dependsOn)) {
          const remappedDeps: string[] = [];
          const seenDeps = new Set<string>();
          for (const dep of slice.dependsOn) {
            const mappedDep = sliceIdMap.get(dep) ?? dep;
            if (!usedSliceIds.has(mappedDep) || seenDeps.has(mappedDep)) continue;
            seenDeps.add(mappedDep);
            remappedDeps.push(mappedDep);
          }
          nextSlice.dependsOn = remappedDeps;
        }

        slices.push(nextSlice);
      }
    }

    mergedSlices = slices;
  }

  const mergedFixtures = mergeFixtures(baseClone.fixtures, incomingClone.fixtures, onConflict);

  const mergedContract: ContractV02 = {
    schemaVersion: baseClone.schemaVersion || "0.2.0",
    createdAt: new Date().toISOString(),
    generator: isPlainObject(baseClone.generator)
      ? baseClone.generator
      : { name: "vibecode-anything", version: "0.2.0", adapter: mergedDomains[0] ?? "cli" },
    target: {
      name: mergedName,
      domains: mergedDomains,
      sources: mergedSources
    },
    artifacts: {
      root: baseRoot,
      files: mergedFiles
    },
    thresholds: mergeThresholds(baseClone.thresholds, incomingClone.thresholds),
    invariants: mergedInvariants,
    ...(mergedSlices !== undefined ? { slices: mergedSlices } : {}),
    ...(mergedFixtures !== undefined ? { fixtures: mergedFixtures } : {})
  };

  const finalCheck = validateContract(mergedContract);
  if (!finalCheck.ok) {
    const first = finalCheck.errors[0];
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Merged contract failed validation: ${first ? `${first.path} ${first.message}` : "unknown error"}`,
      { details: finalCheck.errors }
    );
  }

  return {
    contract: mergedContract,
    addedInvariants,
    skippedInvariants,
    renamedIds,
    excludedHoldouts,
    mergedDomains: [...mergedDomains]
  };
}

function isFloorToleranceKey(key: string): boolean {
  return FLOOR_TOLERANCE_KEYS.has(key) || FLOOR_KEY_PATTERN.test(key);
}

function isCeilingToleranceKey(key: string): boolean {
  return CEILING_TOLERANCE_KEYS.has(key) || CEILING_KEY_PATTERN.test(key);
}

function normalizeAllowedCodeSet(value: unknown): Set<number> | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Set<number>([value]);
  }
  if (Array.isArray(value)) {
    const nums = value.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    return nums.length > 0 ? new Set<number>(nums) : null;
  }
  return null;
}

function isCodeSetWidened(beforeVal: unknown, afterVal: unknown): boolean {
  const beforeCodes = normalizeAllowedCodeSet(beforeVal);
  if (!beforeCodes || beforeCodes.size === 0) return false;
  const afterCodes = normalizeAllowedCodeSet(afterVal);
  if (!afterCodes || afterCodes.size === 0) return true;
  if (afterCodes.size <= beforeCodes.size) return false;
  for (const code of beforeCodes) {
    if (!afterCodes.has(code)) return false;
  }
  return true;
}

function isPresentAssertion(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function toCanonicalArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => canonicalJson(item));
}

function isAssertionListShrunk(beforeArr: string[], afterArr: string[]): boolean {
  if (beforeArr.length === 0) return false;
  if (afterArr.length === 0) return true;
  if (afterArr.length >= beforeArr.length) return false;
  const beforeSet = new Set<string>(beforeArr);
  return afterArr.every((item) => beforeSet.has(item));
}

function normalizeBodyContains(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [JSON.stringify(value)] : [];
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => JSON.stringify(v));
  }
  return [];
}

function getDefaultToleranceValue(
  defaults: ParityThresholdDefaults | undefined,
  key: string
): number | undefined {
  if (!defaults) return undefined;
  const rec = defaults as unknown as Record<string, unknown>;
  if (!hasOwn(rec, key)) return undefined;
  const val = rec[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function isToleranceLoosened(
  beforeInv: Invariant,
  afterInv: Invariant,
  beforeDefaults?: ParityThresholdDefaults,
  afterDefaults?: ParityThresholdDefaults
): boolean {
  const prevTol = isPlainObject(beforeInv.tolerance) ? beforeInv.tolerance : {};
  const nextTol = isPlainObject(afterInv.tolerance) ? afterInv.tolerance : {};

  for (const key of Object.keys(prevTol)) {
    const prevVal = prevTol[key];
    if (typeof prevVal !== "number" || !Number.isFinite(prevVal)) continue;
    const hasNext = hasOwn(nextTol, key);
    const nextVal = hasNext ? nextTol[key] : undefined;

    if (isFloorToleranceKey(key)) {
      if (typeof nextVal !== "number" || !Number.isFinite(nextVal)) {
        const afterDef = getDefaultToleranceValue(afterDefaults, key);
        if (afterDef === undefined || prevVal > afterDef) return true;
      } else if (nextVal < prevVal) {
        return true;
      }
    } else if (isCeilingToleranceKey(key)) {
      if (typeof nextVal !== "number" || !Number.isFinite(nextVal)) {
        const afterDef = getDefaultToleranceValue(afterDefaults, key);
        if (afterDef === undefined || prevVal < afterDef) return true;
      } else if (nextVal > prevVal) {
        return true;
      }
    } else {
      if (typeof nextVal !== "number" || !Number.isFinite(nextVal)) return true;
      if (nextVal > prevVal) return true;
    }
  }

  // Check keys newly introduced in afterInv.tolerance that loosen contract defaults
  for (const key of Object.keys(nextTol)) {
    if (hasOwn(prevTol, key)) continue;
    const nextVal = nextTol[key];
    if (typeof nextVal !== "number" || !Number.isFinite(nextVal)) continue;
    const beforeDef = getDefaultToleranceValue(beforeDefaults, key);
    if (beforeDef === undefined) continue;
    if (isFloorToleranceKey(key) && nextVal < beforeDef) return true;
    if (isCeilingToleranceKey(key) && nextVal > beforeDef) return true;
  }

  const prevExp = isPlainObject(beforeInv.expected) ? beforeInv.expected : {};
  const nextExp = isPlainObject(afterInv.expected) ? afterInv.expected : {};

  // Widening allowed exitCode, HTTP status, or JSON-RPC error code (e.g. 0 -> [0, 1], [200] -> [200, 500]) or removing them
  if (isCodeSetWidened(prevExp.exitCode, nextExp.exitCode)) return true;
  if (isCodeSetWidened(prevExp.status, nextExp.status)) return true;
  if (isCodeSetWidened(prevExp.rpcErrorCode, nextExp.rpcErrorCode)) return true;

  // Loosening or removing expected.maxLatencyMs
  if (typeof prevExp.maxLatencyMs === "number" && Number.isFinite(prevExp.maxLatencyMs)) {
    const nextLatency = hasOwn(nextExp, "maxLatencyMs") ? nextExp.maxLatencyMs : undefined;
    if (typeof nextLatency !== "number" || !Number.isFinite(nextLatency) || nextLatency > prevExp.maxLatencyMs) {
      return true;
    }
  }

  // Loosening or removing expected.dimensions.aspectRatioTolerance
  if (isPlainObject(prevExp.dimensions) && typeof prevExp.dimensions.aspectRatioTolerance === "number") {
    const prevArt = prevExp.dimensions.aspectRatioTolerance;
    if (Number.isFinite(prevArt)) {
      const nextDim = isPlainObject(nextExp.dimensions) ? nextExp.dimensions : undefined;
      const nextArt = nextDim && hasOwn(nextDim, "aspectRatioTolerance") ? nextDim.aspectRatioTolerance : undefined;
      if (typeof nextArt !== "number" || !Number.isFinite(nextArt) || nextArt > prevArt) {
        return true;
      }
    }
  }

  // Relaxing boolean strictness flags (true -> false/undefined)
  for (const flag of BOOLEAN_STRICT_EXPECTED_FIELDS) {
    if (prevExp[flag] === true && nextExp[flag] !== true) {
      return true;
    }
  }

  // Removing scalar/object assertions entirely
  for (const field of SCALAR_OR_OBJECT_EXPECTED_FIELDS) {
    if (isPresentAssertion(prevExp[field]) && !isPresentAssertion(nextExp[field])) {
      return true;
    }
  }

  // Removing header assertions
  if (isPlainObject(prevExp.headers)) {
    const prevHeaderKeys = Object.keys(prevExp.headers);
    if (prevHeaderKeys.length > 0) {
      if (!isPlainObject(nextExp.headers)) return true;
      const nextHeaderKeys = Object.keys(nextExp.headers);
      if (
        nextHeaderKeys.length === 0 ||
        (nextHeaderKeys.length < prevHeaderKeys.length &&
          nextHeaderKeys.every((k) => hasOwn(prevExp.headers as Record<string, unknown>, k)))
      ) {
        return true;
      }
    }
  }

  // Shrinking or removing bodyContains assertions
  if (isAssertionListShrunk(normalizeBodyContains(prevExp.bodyContains), normalizeBodyContains(nextExp.bodyContains))) {
    return true;
  }

  // Shrinking or removing array assertion lists
  for (const field of ARRAY_EXPECTED_FIELDS) {
    if (isAssertionListShrunk(toCanonicalArray(prevExp[field]), toCanonicalArray(nextExp[field]))) {
      return true;
    }
  }

  // Tool-level weakening inside MCP expected.tools[]
  if (isMcpToolListLoosened(prevExp.tools, nextExp.tools)) {
    return true;
  }

  // Newly introducing or altering expected.normalize
  const prevNorm = Array.isArray(prevExp.normalize) ? prevExp.normalize.map(String) : [];
  const nextNorm = Array.isArray(nextExp.normalize) ? nextExp.normalize.map(String) : [];
  if (prevNorm.length === 0 && nextNorm.length > 0) {
    return true;
  }
  if (prevNorm.length > 0) {
    const prevNormSet = new Set(prevNorm);
    if (nextNorm.some((m) => !prevNormSet.has(m))) {
      return true;
    }
  }

  // http_stream loosening
  if (typeof prevExp.minEvents === "number" && Number.isFinite(prevExp.minEvents)) {
    const nextMinEvents = hasOwn(nextExp, "minEvents") ? nextExp.minEvents : undefined;
    if (typeof nextMinEvents !== "number" || !Number.isFinite(nextMinEvents) || nextMinEvents < prevExp.minEvents) {
      return true;
    }
  }
  for (const ceilingField of ["maxEvents", "maxDurationMs"] as const) {
    const prevCeiling = prevExp[ceilingField];
    if (typeof prevCeiling === "number" && Number.isFinite(prevCeiling)) {
      const nextCeiling = hasOwn(nextExp, ceilingField) ? nextExp[ceilingField] : undefined;
      if (typeof nextCeiling !== "number" || !Number.isFinite(nextCeiling) || nextCeiling > prevCeiling) {
        return true;
      }
    }
  }
  if (
    prevExp.forbidMalformedEvents === true && nextExp.forbidMalformedEvents !== true ||
    (beforeInv.type === "http_stream" && prevExp.forbidMalformedEvents !== false && nextExp.forbidMalformedEvents === false)
  ) {
    return true;
  }
  if (Array.isArray(prevExp.orderedEvents) && prevExp.orderedEvents.length > 0) {
    if (!Array.isArray(nextExp.orderedEvents) || nextExp.orderedEvents.length < prevExp.orderedEvents.length) {
      return true;
    }
    for (let i = 0; i < prevExp.orderedEvents.length; i++) {
      if (isStreamEventExpectationWeakened(prevExp.orderedEvents[i], nextExp.orderedEvents[i])) {
        return true;
      }
    }
  }
  if (isPresentAssertion(prevExp.terminalEvent)) {
    if (!isPresentAssertion(nextExp.terminalEvent)) return true;
    if (isStreamEventExpectationWeakened(prevExp.terminalEvent, nextExp.terminalEvent)) {
      return true;
    }
  }

  // ws_protocol loosening
  if (beforeInv.type === "ws_protocol" || typeof prevExp.closeCode === "number") {
    if (typeof prevExp.closeCode === "number" && Number.isFinite(prevExp.closeCode)) {
      if (typeof nextExp.closeCode !== "number" || !Number.isFinite(nextExp.closeCode) || nextExp.closeCode !== prevExp.closeCode) {
        return true;
      }
    }
    if (isWsProtocolStepsWeakened(beforeInv.input?.steps, afterInv.input?.steps)) {
      return true;
    }
  }

  return false;
}

function isJsonSubsetWeakened(prevSub: unknown, nextSub: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (isPlainObject(prevSub)) {
    if (!isPlainObject(nextSub)) return true;
    for (const k of Object.keys(prevSub)) {
      if (!hasOwn(nextSub, k)) return true;
      if (isJsonSubsetWeakened(prevSub[k], nextSub[k], depth + 1)) return true;
    }
    return false;
  }
  if (Array.isArray(prevSub)) {
    if (!Array.isArray(nextSub) || nextSub.length < prevSub.length) return true;
    for (let i = 0; i < prevSub.length; i++) {
      if (isJsonSubsetWeakened(prevSub[i], nextSub[i], depth + 1)) return true;
    }
    return false;
  }
  return false;
}

function isStreamEventExpectationWeakened(prevEv: unknown, nextEv: unknown): boolean {
  if (!isPlainObject(prevEv)) return false;
  if (!isPlainObject(nextEv)) return true;
  if (prevEv.event !== undefined && nextEv.event !== prevEv.event) {
    return true;
  }
  if (isPresentAssertion(prevEv.dataExact) && !isPresentAssertion(nextEv.dataExact)) {
    return true;
  }
  if (typeof prevEv.dataContains === "string" && prevEv.dataContains.length > 0) {
    if (typeof nextEv.dataContains !== "string" || !nextEv.dataContains.includes(prevEv.dataContains)) {
      return true;
    }
  }
  if (isPresentAssertion(prevEv.jsonSchema)) {
    if (!isPresentAssertion(nextEv.jsonSchema) || isMcpSchemaWeakened(prevEv.jsonSchema, nextEv.jsonSchema)) {
      return true;
    }
  }
  if (isPresentAssertion(prevEv.jsonSubset)) {
    if (!isPresentAssertion(nextEv.jsonSubset) || isJsonSubsetWeakened(prevEv.jsonSubset, nextEv.jsonSubset)) {
      return true;
    }
  }
  if (isAssertionListShrunk(toCanonicalArray(prevEv.jsonPaths), toCanonicalArray(nextEv.jsonPaths))) {
    return true;
  }
  return false;
}

function isWsProtocolStepsWeakened(prevSteps: unknown, nextSteps: unknown): boolean {
  if (!Array.isArray(prevSteps) || prevSteps.length === 0) return false;
  const prevExpects = prevSteps.filter((s): s is Record<string, unknown> => isPlainObject(s) && s.action === "expect");
  if (prevExpects.length === 0) return false;
  if (!Array.isArray(nextSteps)) return true;
  const nextExpects = nextSteps.filter((s): s is Record<string, unknown> => isPlainObject(s) && s.action === "expect");
  if (nextExpects.length < prevExpects.length) return true;
  for (let i = 0; i < prevExpects.length; i++) {
    const p = prevExpects[i];
    const n = nextExpects[i];
    if (isPresentAssertion(p.textExact) && !isPresentAssertion(n.textExact)) return true;
    if (typeof p.textContains === "string" && p.textContains.length > 0) {
      if (typeof n.textContains !== "string" || !n.textContains.includes(p.textContains)) return true;
    }
    if (isPresentAssertion(p.jsonSchema)) {
      if (!isPresentAssertion(n.jsonSchema) || isMcpSchemaWeakened(p.jsonSchema, n.jsonSchema)) return true;
    }
    if (isPresentAssertion(p.jsonSubset)) {
      if (!isPresentAssertion(n.jsonSubset) || isJsonSubsetWeakened(p.jsonSubset, n.jsonSubset)) return true;
    }
    if (isAssertionListShrunk(toCanonicalArray(p.jsonPaths), toCanonicalArray(n.jsonPaths))) {
      return true;
    }
  }
  return false;
}

function isMcpSchemaWeakened(prevSchema: unknown, nextSchema: unknown, depth = 0): boolean {
  if (depth > 12 || !isPlainObject(prevSchema)) return false;
  if (!isPlainObject(nextSchema)) return true;

  if (prevSchema.type !== undefined && nextSchema.type === undefined) {
    return true;
  }
  if (typeof prevSchema.type === "string" && Array.isArray(nextSchema.type)) {
    return true;
  }
  if (prevSchema.additionalProperties === false && nextSchema.additionalProperties !== false) {
    return true;
  }

  if (Array.isArray(prevSchema.required) && prevSchema.required.length > 0) {
    if (!Array.isArray(nextSchema.required)) return true;
    const prevReq = toCanonicalArray(prevSchema.required);
    const nextReq = toCanonicalArray(nextSchema.required);
    if (isAssertionListShrunk(prevReq, nextReq)) return true;
    const nextReqSet = new Set(nextReq);
    if (prevReq.some((r) => !nextReqSet.has(r))) return true;
  }

  if (isPlainObject(prevSchema.properties)) {
    const prevPropKeys = Object.keys(prevSchema.properties);
    if (prevPropKeys.length > 0) {
      if (!isPlainObject(nextSchema.properties)) return true;
      const nextProps = nextSchema.properties as Record<string, unknown>;
      const prevProps = prevSchema.properties as Record<string, unknown>;
      for (const k of prevPropKeys) {
        if (!hasOwn(nextProps, k)) return true;
        if (isMcpSchemaWeakened(prevProps[k], nextProps[k], depth + 1)) return true;
      }
    }
  }

  return false;
}

function isMcpToolListLoosened(prevTools: unknown, nextTools: unknown): boolean {
  if (!Array.isArray(prevTools) || prevTools.length === 0) return false;
  if (!Array.isArray(nextTools) || nextTools.length === 0) return true;

  const nextByName = new Map<string, Record<string, unknown>>();
  for (const item of nextTools) {
    if (isPlainObject(item) && typeof item.name === "string" && item.name.length > 0) {
      nextByName.set(item.name, item);
    }
  }

  for (const prevTool of prevTools) {
    if (!isPlainObject(prevTool) || typeof prevTool.name !== "string" || prevTool.name.length === 0) continue;
    const nextTool = nextByName.get(prevTool.name);
    if (!nextTool) return true;

    if (Array.isArray(prevTool.requiredArgs) && prevTool.requiredArgs.length > 0) {
      if (!Array.isArray(nextTool.requiredArgs)) return true;
      const prevArgs = toCanonicalArray(prevTool.requiredArgs);
      const nextArgs = toCanonicalArray(nextTool.requiredArgs);
      if (isAssertionListShrunk(prevArgs, nextArgs)) return true;
      const nextArgsSet = new Set(nextArgs);
      if (prevArgs.some((a) => !nextArgsSet.has(a))) return true;
    }

    if (isPresentAssertion(prevTool.inputSchema)) {
      if (!isPresentAssertion(nextTool.inputSchema)) return true;
      if (isMcpSchemaWeakened(prevTool.inputSchema, nextTool.inputSchema)) return true;
    }

    if (isPresentAssertion(prevTool.inputSchemaSubset)) {
      if (!isPresentAssertion(nextTool.inputSchemaSubset)) return true;
      if (isPlainObject(prevTool.inputSchemaSubset) && isMcpSchemaWeakened(prevTool.inputSchemaSubset, nextTool.inputSchemaSubset)) {
        return true;
      }
    }
  }

  return false;
}

function computeChangedInvariantFields(beforeInv: Invariant, afterInv: Invariant): string[] {
  const changed: string[] = [];

  if (beforeInv.severity !== afterInv.severity) changed.push("severity");
  if ((beforeInv.description ?? "") !== (afterInv.description ?? "")) changed.push("description");
  if (canonicalJson(beforeInv.input ?? {}) !== canonicalJson(afterInv.input ?? {})) changed.push("input");
  if (canonicalJson(beforeInv.expected ?? {}) !== canonicalJson(afterInv.expected ?? {})) changed.push("expected");
  if (canonicalJson(beforeInv.tolerance ?? {}) !== canonicalJson(afterInv.tolerance ?? {})) changed.push("tolerance");
  if (beforeInv.domain !== afterInv.domain) changed.push("domain");
  if (beforeInv.type !== afterInv.type) changed.push("type");
  if (canonicalJson(beforeInv.tags ?? []) !== canonicalJson(afterInv.tags ?? [])) changed.push("tags");
  if (Boolean(beforeInv.holdout) !== Boolean(afterInv.holdout)) changed.push("holdout");
  if ((beforeInv.sourceId ?? undefined) !== (afterInv.sourceId ?? undefined)) changed.push("sourceId");
  if ((beforeInv.holdoutHint ?? undefined) !== (afterInv.holdoutHint ?? undefined)) changed.push("holdoutHint");

  return changed;
}

function extractValidDomains(contract: ContractV02): Domain[] {
  const seen = new Set<Domain>();
  const rawDomains = Array.isArray(contract.target?.domains) ? contract.target.domains : [];
  for (const d of rawDomains) {
    if (typeof d === "string" && VALID_DOMAINS.has(d)) {
      seen.add(d as Domain);
    }
  }
  return Array.from(seen);
}

function indexInvariants(contract: ContractV02): Map<string, Invariant> {
  const map = new Map<string, Invariant>();
  if (!Array.isArray(contract.invariants)) return map;
  for (const inv of contract.invariants) {
    if (!isPlainObject(inv)) continue;
    if (typeof inv.id !== "string" || inv.id.length === 0) continue;
    map.set(inv.id, inv as unknown as Invariant);
  }
  return map;
}

/**
 * Structurally diff two `ContractV02` snapshots for contract drift and anti-tamper auditing.
 *
 * Flags breaking changes whenever invariants or domains are removed, a `hard` invariant is
 * downgraded to `soft`, or tolerances/expectations are loosened.
 */
export function diffContracts(before: ContractV02, after: ContractV02): ContractDiffResult {
  if (!isPlainObject(before) || !isPlainObject(after)) {
    throw new VibecodeError("CONTRACT_INVALID", "diffContracts requires valid before and after contract objects");
  }

  const beforeDomains = extractValidDomains(before);
  const afterDomains = extractValidDomains(after);
  const beforeDomainSet = new Set<Domain>(beforeDomains);
  const afterDomainSet = new Set<Domain>(afterDomains);

  const domainsAdded = afterDomains.filter((d) => !beforeDomainSet.has(d));
  const domainsRemoved = beforeDomains.filter((d) => !afterDomainSet.has(d));

  const beforeMap = indexInvariants(before);
  const afterMap = indexInvariants(after);

  const removedInvariants: string[] = [];
  const addedInvariants: string[] = [];
  const modifiedInvariants: ContractInvariantModification[] = [];
  const severityDowngrades: string[] = [];
  const toleranceLoosened: string[] = [];

  const beforeDefaults = isPlainObject(before.thresholds?.defaults)
    ? normalizeThresholdDefaults(before.thresholds.defaults)
    : undefined;
  const afterDefaults = isPlainObject(after.thresholds?.defaults)
    ? normalizeThresholdDefaults(after.thresholds.defaults)
    : undefined;

  for (const [id, prevInv] of beforeMap.entries()) {
    const nextInv = afterMap.get(id);
    if (!nextInv) {
      removedInvariants.push(id);
      continue;
    }

    const changedFields = computeChangedInvariantFields(prevInv, nextInv);
    const severityBefore = String(prevInv.severity ?? "");
    const severityAfter = String(nextInv.severity ?? "");
    const severityDowngraded = severityBefore === "hard" && severityAfter === "soft";
    const loosened = isToleranceLoosened(prevInv, nextInv, beforeDefaults, afterDefaults);

    if (changedFields.length > 0 || severityDowngraded || loosened) {
      modifiedInvariants.push({
        id,
        severityBefore,
        severityAfter,
        severityDowngraded,
        toleranceLoosened: loosened,
        changedFields
      });
      if (severityDowngraded) severityDowngrades.push(id);
      if (loosened) toleranceLoosened.push(id);
    }
  }

  for (const id of afterMap.keys()) {
    if (!beforeMap.has(id)) {
      addedInvariants.push(id);
    }
  }

  const breaking =
    removedInvariants.length > 0 ||
    severityDowngrades.length > 0 ||
    toleranceLoosened.length > 0 ||
    domainsRemoved.length > 0;

  const changed =
    domainsAdded.length > 0 ||
    domainsRemoved.length > 0 ||
    addedInvariants.length > 0 ||
    removedInvariants.length > 0 ||
    modifiedInvariants.length > 0;

  let summary: string;
  if (!changed) {
    summary = "No contract changes detected";
  } else {
    const parts: string[] = [];
    if (domainsAdded.length > 0) parts.push(`+${domainsAdded.length} domain(s)`);
    if (domainsRemoved.length > 0) parts.push(`-${domainsRemoved.length} domain(s)`);
    if (addedInvariants.length > 0) parts.push(`+${addedInvariants.length} added`);
    if (removedInvariants.length > 0) parts.push(`-${removedInvariants.length} removed`);
    if (modifiedInvariants.length > 0) parts.push(`${modifiedInvariants.length} modified`);
    if (severityDowngrades.length > 0) parts.push(`${severityDowngrades.length} severity downgrade(s)`);
    if (toleranceLoosened.length > 0) parts.push(`${toleranceLoosened.length} tolerance loosened`);
    const header = breaking ? "Breaking contract drift detected" : "Contract updated (non-breaking)";
    summary = sanitizeLine(`${header}: ${parts.join(", ")}`);
  }

  return {
    changed,
    breaking,
    domainsAdded,
    domainsRemoved,
    addedInvariants,
    removedInvariants,
    modifiedInvariants,
    severityDowngrades,
    toleranceLoosened,
    summary
  };
}

function formatIdListPretty(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED_ITEMS).map(sanitizeLine);
  const extra = items.length > MAX_LISTED_ITEMS ? ` (+${items.length - MAX_LISTED_ITEMS} more)` : "";
  return `${shown.join(", ")}${extra}`;
}

/**
 * Format a `ContractDiffResult` for terminal display.
 * Emits zero ANSI escape codes unless `options.color === true`.
 */
export function formatPrettyContractDiff(
  diff: ContractDiffResult,
  options: FormatPrettyContractDiffOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const badgeText = diff.breaking ? "BREAKING" : diff.changed ? "CHANGED" : "UNCHANGED";
  const badgeColor = diff.breaking
    ? `${ANSI.bold}${ANSI.red}`
    : diff.changed
      ? `${ANSI.bold}${ANSI.cyan}`
      : `${ANSI.bold}${ANSI.green}`;

  lines.push(`${style(`[${badgeText}]`, badgeColor, useColor)} Contract Structural Diff`);
  lines.push(`Summary:            ${sanitizeLine(diff.summary)}`);

  if (diff.domainsAdded.length > 0) {
    lines.push(`Domains Added:      ${formatIdListPretty(diff.domainsAdded)}`);
  }
  if (diff.domainsRemoved.length > 0) {
    lines.push(
      `${style("Domains Removed:", ANSI.red, useColor)}    ${formatIdListPretty(diff.domainsRemoved)}`
    );
  }

  lines.push(
    `Invariants:         +${diff.addedInvariants.length} added, -${diff.removedInvariants.length} removed, ${diff.modifiedInvariants.length} modified`
  );

  if (diff.severityDowngrades.length > 0) {
    lines.push(
      `${style(`Severity Downgrades (${diff.severityDowngrades.length}):`, `${ANSI.bold}${ANSI.red}`, useColor)} ${formatIdListPretty(diff.severityDowngrades)}`
    );
  }

  if (diff.toleranceLoosened.length > 0) {
    lines.push(
      `${style(`Tolerance Loosened (${diff.toleranceLoosened.length}):`, `${ANSI.bold}${ANSI.red}`, useColor)} ${formatIdListPretty(diff.toleranceLoosened)}`
    );
  }

  if (diff.removedInvariants.length > 0) {
    lines.push(
      `${style(`Removed Invariants (${diff.removedInvariants.length}):`, `${ANSI.bold}${ANSI.red}`, useColor)} ${formatIdListPretty(diff.removedInvariants)}`
    );
  }

  if (diff.modifiedInvariants.length > 0) {
    lines.push(`${style(`Modified Invariants (${diff.modifiedInvariants.length}):`, ANSI.bold, useColor)}`);
    const shown = diff.modifiedInvariants.slice(0, MAX_LISTED_ITEMS);
    for (const mod of shown) {
      const id = sanitizeLine(mod.id);
      const flags: string[] = [];
      if (mod.severityDowngraded) {
        flags.push(
          style(
            `DOWNGRADE ${sanitizeLine(mod.severityBefore)}->${sanitizeLine(mod.severityAfter)}`,
            `${ANSI.bold}${ANSI.red}`,
            useColor
          )
        );
      }
      if (mod.toleranceLoosened) {
        flags.push(style("LOOSENED", `${ANSI.bold}${ANSI.red}`, useColor));
      }
      const fields = mod.changedFields.map(sanitizeLine).join(", ");
      const flagSuffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
      lines.push(`  - ${id}: ${fields || "modified"}${flagSuffix}`);
    }
    if (diff.modifiedInvariants.length > MAX_LISTED_ITEMS) {
      lines.push(
        `  ${style(`... and ${diff.modifiedInvariants.length - MAX_LISTED_ITEMS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  if (diff.addedInvariants.length > 0) {
    lines.push(`Added Invariants (${diff.addedInvariants.length}): ${formatIdListPretty(diff.addedInvariants)}`);
  }

  return lines.join("\n");
}

function renderMarkdownIdList(heading: string, items: string[]): string[] {
  if (items.length === 0) return [];
  const shown = items.slice(0, MAX_LISTED_ITEMS).map(formatCodeSpan);
  const overflow =
    items.length > MAX_LISTED_ITEMS ? ` _(+${items.length - MAX_LISTED_ITEMS} more)_` : "";
  return [`**${heading} (${items.length}):** ${shown.join(", ")}${overflow}`, ""];
}

/**
 * Render a self-contained, injection-safe PR/CI Markdown summary for a `ContractDiffResult`.
 */
export function renderContractDiffMarkdown(diff: ContractDiffResult): string {
  const lines: string[] = [];

  const statusBadge = diff.breaking
    ? "❌ **BREAKING DRIFT**"
    : diff.changed
      ? "🔄 **NON-BREAKING CHANGES**"
      : "✅ **UNCHANGED**";

  lines.push("### Vibecode Contract Structural Diff");
  lines.push("");
  lines.push(`**Status:** ${statusBadge}`);
  lines.push("");
  lines.push(escapeMarkdownInline(diff.summary));
  lines.push("");

  lines.push("| Category | Count |");
  lines.push("| --- | --- |");
  lines.push(`| Domains Added | ${diff.domainsAdded.length} |`);
  lines.push(`| Domains Removed | ${diff.domainsRemoved.length} |`);
  lines.push(`| Added Invariants | ${diff.addedInvariants.length} |`);
  lines.push(`| Removed Invariants | ${diff.removedInvariants.length} |`);
  lines.push(`| Modified Invariants | ${diff.modifiedInvariants.length} |`);
  lines.push(`| Severity Downgrades | ${diff.severityDowngrades.length} |`);
  lines.push(`| Tolerance Loosened | ${diff.toleranceLoosened.length} |`);
  lines.push("");

  lines.push(...renderMarkdownIdList("Domains Added", diff.domainsAdded));
  lines.push(...renderMarkdownIdList("Domains Removed", diff.domainsRemoved));
  lines.push(...renderMarkdownIdList("Severity Downgrades", diff.severityDowngrades));
  lines.push(...renderMarkdownIdList("Tolerance Loosened", diff.toleranceLoosened));
  lines.push(...renderMarkdownIdList("Removed Invariants", diff.removedInvariants));

  if (diff.modifiedInvariants.length > 0) {
    lines.push(`#### Modified Invariants (${diff.modifiedInvariants.length})`);
    lines.push("");
    const shown = diff.modifiedInvariants.slice(0, MAX_LISTED_ITEMS);
    for (const mod of shown) {
      const idSpan = formatCodeSpan(mod.id);
      const sevBefore = escapeMarkdownInline(mod.severityBefore);
      const sevAfter = escapeMarkdownInline(mod.severityAfter);
      const fieldSpans =
        mod.changedFields.length > 0
          ? mod.changedFields.map(formatCodeSpan).join(", ")
          : escapeMarkdownInline("modified");
      const flags: string[] = [];
      if (mod.severityDowngraded) flags.push(`⚠️ severity downgrade (${sevBefore} -> ${sevAfter})`);
      if (mod.toleranceLoosened) flags.push("⚠️ tolerance loosened");
      const flagText = flags.length > 0 ? ` — ${flags.join("; ")}` : "";
      lines.push(`- ${idSpan}: changed ${fieldSpans}${flagText}`);
    }
    if (diff.modifiedInvariants.length > MAX_LISTED_ITEMS) {
      lines.push("");
      lines.push(`_... and ${diff.modifiedInvariants.length - MAX_LISTED_ITEMS} more._`);
    }
    lines.push("");
  }

  lines.push(...renderMarkdownIdList("Added Invariants", diff.addedInvariants));

  return lines.join("\n").trimEnd() + "\n";
}
