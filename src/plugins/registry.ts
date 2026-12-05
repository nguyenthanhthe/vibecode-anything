/**
 * Zero-dependency, typed local Plugin SDK registry & confined ESM loader.
 *
 * Strict erasable TypeScript (no enum, no namespace, no constructor parameter properties).
 * Map-backed (zero prototype pollution) with timeout isolation and secret/vault redaction.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VibecodeError, toDiagnostic } from "../core/errors.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  redactSensitiveText
} from "../core/security.js";
import type {
  ContractV02,
  Diagnostic,
  IngestOptions,
  Invariant,
  InvariantStatus,
  OracleContext,
  OracleInvariantOutcome,
  ParityReport,
  VerifyDeps
} from "../core/types.js";

export type PluginKind = "ingestor" | "oracle" | "reporter";

export interface IngestorPlugin {
  kind: "ingestor";
  name: string;
  version?: string;
  domains: readonly string[];
  timeoutMs?: number;
  ingest(source: string, options?: IngestOptions): Promise<ContractV02> | ContractV02;
}

export interface OraclePlugin {
  kind: "oracle";
  name: string;
  version?: string;
  invariantTypes: readonly string[];
  timeoutMs?: number;
  verify(invariant: Invariant, ctx: OracleContext, deps?: VerifyDeps): Promise<OracleInvariantOutcome> | OracleInvariantOutcome;
}

export interface ReporterPlugin {
  kind: "reporter";
  name: string;
  version?: string;
  format: string;
  timeoutMs?: number;
  render(report: ParityReport, options?: Record<string, unknown>): Promise<string> | string;
}

export type VibecodePlugin = IngestorPlugin | OraclePlugin | ReporterPlugin;

export interface PluginSummary {
  kind: PluginKind;
  name: string;
  version?: string;
  targets: string[];
}

export interface RegisterPluginOptions {
  allowOverride?: boolean;
}

export interface PluginRegistryOptions {
  maxPlugins?: number;
}

export interface LoadLocalPluginsOptions {
  registry?: PluginRegistry;
  allowOverride?: boolean;
  maxPlugins?: number;
}

export interface LoadLocalPluginsResult {
  registry: PluginRegistry;
  loaded: string[];
}

export const DEFAULT_PLUGIN_TIMEOUT_MS = 10_000;
export const MIN_PLUGIN_TIMEOUT_MS = 50;
export const MAX_PLUGIN_TIMEOUT_MS = 60_000;

export const RESERVED_CORE_INVARIANT_TYPES: ReadonlySet<string> = new Set([
  "command", "web_route", "web_flow", "web_network", "web_ui_states",
  "image_layout", "image_perceptual", "video_timeline",
  "http", "http_workflow", "http_stream", "ws_protocol", "perf_budget", "repo_exports"
]);

export const RESERVED_CORE_DOMAINS: ReadonlySet<string> = new Set([
  "cli", "web", "image", "video", "api", "repo", "script", "url",
  "rea", "cli-anything", "postman", "curl", "graphql", "http-file", "insomnia", "bruno", "asyncapi", "proto", "openrpc"
]);

const DEFAULT_MAX_LOCAL_PLUGINS = 32;
const HARD_MAX_LOCAL_PLUGINS = 256;
const MAX_TARGETS_PER_PLUGIN = 64;
const MAX_REDACT_DEPTH = 16;
const MAX_REDACT_NODES = 2048;
const MAX_OUTCOME_FAILURES = 256;
const PLUGIN_ID_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const ALLOWED_PLUGIN_EXTS: ReadonlySet<string> = new Set([".mjs", ".js"]);
const FORBIDDEN_IDS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring"
]);
const SENSITIVE_OBJECT_KEY_RE =
  /^(?:authorization|proxy-authorization|set-cookie|cookie|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|(?:[a-z0-9_-]*[_-])?(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|credential|auth[_-]?token))$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const VALID_STATUSES: ReadonlySet<InvariantStatus> = new Set(["pass", "fail", "skipped", "warn", "error"]);

interface RegisteredEntry {
  plugin: VibecodePlugin;
  kind: PluginKind;
  name: string;
  version?: string;
  timeoutMs?: number;
  targets: readonly string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "symbol") return value.toString();
  try {
    return String(value);
  } catch {
    try { return JSON.stringify(value) ?? "[Object]"; } catch { return "[Unserializable]"; }
  }
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return DEFAULT_PLUGIN_TIMEOUT_MS;
  return Math.min(MAX_PLUGIN_TIMEOUT_MS, Math.max(MIN_PLUGIN_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function validateId(label: string, raw: unknown): string {
  if (typeof raw !== "string" || !PLUGIN_ID_RE.test(raw) || FORBIDDEN_IDS.has(raw.toLowerCase())) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid ${label}: "${redactSensitiveText(safeString(raw))}" (must match ${PLUGIN_ID_RE.source})`
    );
  }
  return raw;
}

function validateTargetList(label: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin ${label} must be a non-empty array`);
  }
  if (raw.length > MAX_TARGETS_PER_PLUGIN) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin ${label} exceeds maximum target count (${MAX_TARGETS_PER_PLUGIN})`);
  }
  return [...new Set(raw.map((entry) => validateId(label, entry)))];
}

function redactValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { remaining: number },
  cache: Map<string, string>,
  forceRedactString = false
): unknown {
  if (budget.remaining <= 0) return "[Truncated]";
  budget.remaining--;
  if (typeof value === "string") {
    if (forceRedactString && value.length > 0) return "[REDACTED]";
    const cached = cache.get(value);
    if (cached !== undefined) return cached;
    const redacted = redactSensitiveText(value);
    if (cache.size < MAX_REDACT_NODES) cache.set(value, redacted);
    return redacted;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return redactSensitiveText(safeString(value));
  if (depth >= MAX_REDACT_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const outArr: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (budget.remaining <= 0) {
          outArr.push("[Truncated]");
          break;
        }
        outArr.push(redactValue(value[i], depth + 1, seen, budget, cache, forceRedactString));
      }
      return outArr;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (budget.remaining <= 0) {
        Object.defineProperty(out, "_truncated", { value: true, enumerable: true, writable: true, configurable: true });
        break;
      }
      if (isForbiddenObjectKey(key)) continue;
      let safeKey = cache.get(key);
      if (safeKey === undefined) {
        safeKey = redactSensitiveText(key);
        if (cache.size < MAX_REDACT_NODES) cache.set(key, safeKey);
      }
      if (isForbiddenObjectKey(safeKey)) continue;
      const sensitiveField = forceRedactString || SENSITIVE_OBJECT_KEY_RE.test(key);
      const child = redactValue((value as Record<string, unknown>)[key], depth + 1, seen, budget, cache, sensitiveField);
      Object.defineProperty(out, safeKey, { value: child, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function safeToDiagnostic(err: unknown): Diagnostic {
  try {
    const diag = toDiagnostic(err);
    return {
      code: typeof diag.code === "string" && diag.code ? diag.code : "INTERNAL_ERROR",
      message: safeString(diag.message),
      ...(typeof diag.adapter === "string" && diag.adapter ? { adapter: diag.adapter } : {}),
      ...(typeof diag.installHint === "string" && diag.installHint ? { installHint: diag.installHint } : {}),
      ...(typeof diag.fallbackHint === "string" && diag.fallbackHint ? { fallbackHint: diag.fallbackHint } : {})
    };
  } catch {
    return { code: "INTERNAL_ERROR", message: safeString(err) || "Unknown plugin error" };
  }
}

function redactDiagnostic(diag: Diagnostic, pluginName: string): Diagnostic {
  const out: Diagnostic = {
    code: typeof diag.code === "string" && diag.code ? redactSensitiveText(diag.code) : "EXEC_ERROR",
    message: redactSensitiveText(safeString(diag.message)),
    adapter: typeof diag.adapter === "string" && diag.adapter ? redactSensitiveText(diag.adapter) : `plugin:${pluginName}`
  };
  if (typeof diag.installHint === "string" && diag.installHint) out.installHint = redactSensitiveText(diag.installHint);
  if (typeof diag.fallbackHint === "string" && diag.fallbackHint) out.fallbackHint = redactSensitiveText(diag.fallbackHint);
  return out;
}

function normalizeOutcome(raw: unknown, pluginName: string): OracleInvariantOutcome {
  if (!isPlainObject(raw)) {
    const message = redactSensitiveText(`Plugin "${pluginName}" returned a malformed outcome (expected object)`);
    return {
      status: "fail",
      score: 0,
      failures: [message],
      reason: message,
      diagnostic: { code: "EXEC_ERROR", message, adapter: `plugin:${pluginName}` },
      metrics: { plugin: pluginName }
    };
  }
  const rawStatus = raw.status;
  if (typeof rawStatus !== "string" || !VALID_STATUSES.has(rawStatus as InvariantStatus)) {
    const message = `Plugin "${pluginName}" returned invalid outcome status "${redactSensitiveText(safeString(rawStatus))}"`;
    return {
      status: "fail",
      score: 0,
      failures: [message],
      reason: message,
      diagnostic: { code: "EXEC_ERROR", message, adapter: `plugin:${pluginName}` },
      metrics: { plugin: pluginName }
    };
  }
  const status = rawStatus as InvariantStatus;
  const score =
    typeof raw.score === "number" && Number.isFinite(raw.score)
      ? Math.max(0, Math.min(1, raw.score))
      : (status === "pass" ? 1 : 0);

  const outcome: OracleInvariantOutcome = { status, score };
  if (Array.isArray(raw.failures)) {
    const capped = raw.failures.length > MAX_OUTCOME_FAILURES ? raw.failures.slice(0, MAX_OUTCOME_FAILURES) : raw.failures;
    outcome.failures = capped.map((f) => redactSensitiveText(safeString(f)));
  }
  if (typeof raw.reason === "string" && raw.reason.length > 0) outcome.reason = redactSensitiveText(raw.reason);
  if (isPlainObject(raw.diff)) {
    outcome.diff = redactValue(
      raw.diff,
      0,
      new WeakSet<object>(),
      { remaining: MAX_REDACT_NODES },
      new Map<string, string>()
    ) as Record<string, unknown>;
  }
  outcome.metrics = isPlainObject(raw.metrics)
    ? {
        ...(redactValue(
          raw.metrics,
          0,
          new WeakSet<object>(),
          { remaining: MAX_REDACT_NODES },
          new Map<string, string>()
        ) as Record<string, unknown>),
        plugin: pluginName
      }
    : { plugin: pluginName };
  if (isPlainObject(raw.diagnostic) && typeof raw.diagnostic.code === "string" && typeof raw.diagnostic.message === "string") {
    outcome.diagnostic = redactDiagnostic(raw.diagnostic as unknown as Diagnostic, pluginName);
  }
  return outcome;
}

/**
 * Runs a sync/async plugin task with a bounded timeout, clearing the timer on
 * settlement so zero timers linger and late rejections never go unhandled.
 * The timeout timer intentionally stays ref'd until settlement so an unresolved
 * promise with no active I/O handles (e.g. `new Promise(() => {})`) still triggers
 * `EXEC_TIMEOUT` cleanly instead of letting Node 22 exit the event loop early.
 */
export async function runWithPluginTimeout<T>(
  label: string,
  timeoutMs: number | undefined,
  task: () => Promise<T> | T
): Promise<T> {
  const effectiveMs = clampTimeout(timeoutMs);
  const safeLabel = redactSensitiveText(safeString(label) || "plugin");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  return new Promise<T>((resolve, reject) => {
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      cb();
    };

    timer = setTimeout(() => {
      finish(() =>
        reject(
          new VibecodeError("EXEC_TIMEOUT", `Plugin "${safeLabel}" timed out after ${effectiveMs}ms`, {
            adapter: `plugin:${safeLabel}`,
            details: { plugin: safeLabel, timeoutMs: effectiveMs }
          })
        )
      );
    }, effectiveMs);

    let result: Promise<T> | T;
    try {
      result = task();
    } catch (err: unknown) {
      finish(() => reject(err));
      return;
    }

    try {
      Promise.resolve(result).then(
        (value) => finish(() => resolve(value)),
        (err: unknown) => finish(() => reject(err))
      );
    } catch (err: unknown) {
      finish(() => reject(err));
    }
  });
}

export class PluginRegistry {
  private readonly maxPlugins: number;
  private readonly byName = new Map<string, RegisteredEntry>();
  private readonly ingestors = new Map<string, RegisteredEntry>();
  private readonly oracles = new Map<string, RegisteredEntry>();
  private readonly reporters = new Map<string, RegisteredEntry>();

  constructor(options: PluginRegistryOptions = {}) {
    const maxPlugins = options?.maxPlugins ?? HARD_MAX_LOCAL_PLUGINS;
    if (typeof maxPlugins !== "number" || !Number.isSafeInteger(maxPlugins) || maxPlugins < 1 || maxPlugins > HARD_MAX_LOCAL_PLUGINS) {
      throw new VibecodeError("CONFIG_INVALID", `maxPlugins must be an integer between 1 and ${HARD_MAX_LOCAL_PLUGINS}`);
    }
    this.maxPlugins = maxPlugins;
  }

  private targetMapFor(kind: PluginKind): Map<string, RegisteredEntry> {
    if (kind === "ingestor") return this.ingestors;
    if (kind === "oracle") return this.oracles;
    return this.reporters;
  }

  register(plugin: VibecodePlugin, options: RegisterPluginOptions = {}): void {
    if (!isPlainObject(plugin)) throw new VibecodeError("CONFIG_INVALID", "Plugin must be a non-null object");
    const allowOverride = options?.allowOverride === true;

    let rawName: unknown;
    let rawVersion: unknown;
    let rawTimeoutMs: unknown;
    let rawKind: unknown;
    try {
      rawName = plugin.name;
      rawVersion = plugin.version;
      rawTimeoutMs = plugin.timeoutMs;
      rawKind = (plugin as Record<string, unknown>).kind;
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", `Failed to inspect plugin metadata: ${redactSensitiveText(safeToDiagnostic(err).message)}`);
    }

    const name = validateId("plugin name", rawName);

    if (
      rawVersion !== undefined &&
      (typeof rawVersion !== "string" || !rawVersion.trim() || rawVersion.length > 64 || UNSAFE_CONTROL_RE.test(rawVersion))
    ) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" has invalid version`);
    }
    if (rawTimeoutMs !== undefined && (typeof rawTimeoutMs !== "number" || !Number.isFinite(rawTimeoutMs) || rawTimeoutMs <= 0)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" timeoutMs must be a positive finite number`);
    }
    if (!allowOverride && this.byName.has(name)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" is already registered`);
    }
    if (!this.byName.has(name) && this.byName.size >= this.maxPlugins) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin registry limit reached (maxPlugins=${this.maxPlugins})`);
    }

    let kind: PluginKind;
    let targets: string[];
    let reserved: ReadonlySet<string> | null = null;
    try {
      if (rawKind === "ingestor") {
        kind = "ingestor";
        if (typeof (plugin as IngestorPlugin).ingest !== "function") {
          throw new VibecodeError("CONFIG_INVALID", `Ingestor plugin "${name}" must define ingest()`);
        }
        targets = validateTargetList("domains", (plugin as IngestorPlugin).domains);
        reserved = RESERVED_CORE_DOMAINS;
      } else if (rawKind === "oracle") {
        kind = "oracle";
        if (typeof (plugin as OraclePlugin).verify !== "function") {
          throw new VibecodeError("CONFIG_INVALID", `Oracle plugin "${name}" must define verify()`);
        }
        targets = validateTargetList("invariantTypes", (plugin as OraclePlugin).invariantTypes);
        reserved = RESERVED_CORE_INVARIANT_TYPES;
      } else if (rawKind === "reporter") {
        kind = "reporter";
        if (typeof (plugin as ReporterPlugin).render !== "function") {
          throw new VibecodeError("CONFIG_INVALID", `Reporter plugin "${name}" must define render()`);
        }
        targets = [validateId("reporter format", (plugin as ReporterPlugin).format)];
      } else {
        throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" has unsupported kind "${redactSensitiveText(safeString(rawKind))}"`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" failed validation: ${redactSensitiveText(safeToDiagnostic(err).message)}`);
    }

    const targetMap = this.targetMapFor(kind);
    if (!allowOverride) {
      for (const target of targets) {
        if (reserved?.has(target)) {
          throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" cannot override reserved core target "${target}" without allowOverride`);
        }
        const existing = targetMap.get(target);
        if (existing && existing.name !== name) {
          throw new VibecodeError("CONFIG_INVALID", `Target "${target}" is already registered by plugin "${existing.name}"`);
        }
      }
    }

    if (this.byName.has(name)) this.unregister(name);
    const entry: RegisteredEntry = {
      plugin,
      kind,
      name,
      ...(typeof rawVersion === "string" ? { version: rawVersion } : {}),
      ...(typeof rawTimeoutMs === "number" ? { timeoutMs: rawTimeoutMs } : {}),
      targets: Object.freeze([...targets])
    };
    this.byName.set(name, entry);
    for (const target of targets) targetMap.set(target, entry);
  }

  unregister(name: string): boolean {
    if (typeof name !== "string" || !name) return false;
    const entry = this.byName.get(name);
    if (!entry) return false;
    this.byName.delete(name);
    const targetMap = this.targetMapFor(entry.kind);
    for (const target of entry.targets) {
      if (targetMap.get(target) === entry) targetMap.delete(target);
    }
    return true;
  }

  list(): PluginSummary[] {
    const out: PluginSummary[] = [];
    for (const entry of this.byName.values()) {
      const targetMap = this.targetMapFor(entry.kind);
      out.push({
        kind: entry.kind,
        name: entry.name,
        ...(entry.version ? { version: entry.version } : {}),
        targets: entry.targets.filter((t) => targetMap.get(t) === entry)
      });
    }
    return out;
  }

  getIngestor(domain: string): IngestorPlugin | null {
    if (typeof domain !== "string" || !domain) return null;
    const entry = this.ingestors.get(domain);
    return entry ? (entry.plugin as IngestorPlugin) : null;
  }

  getOracle(invariantType: string): OraclePlugin | null {
    if (typeof invariantType !== "string" || !invariantType) return null;
    const entry = this.oracles.get(invariantType);
    return entry ? (entry.plugin as OraclePlugin) : null;
  }

  getReporter(format: string): ReporterPlugin | null {
    if (typeof format !== "string" || !format) return null;
    const entry = this.reporters.get(format);
    return entry ? (entry.plugin as ReporterPlugin) : null;
  }

  async runOracle(invariant: Invariant, ctx: OracleContext, deps?: VerifyDeps): Promise<OracleInvariantOutcome | null> {
    const typeKey = typeof invariant?.type === "string" ? invariant.type : "";
    const entry = typeKey ? this.oracles.get(typeKey) : undefined;
    if (!entry) return null;
    const plugin = entry.plugin as OraclePlugin;
    const pluginName = entry.name;

    const inputTimeout =
      typeof invariant?.input?.timeoutMs === "number" && Number.isFinite(invariant.input.timeoutMs) && invariant.input.timeoutMs > 0
        ? invariant.input.timeoutMs
        : undefined;
    const requestedTimeout =
      typeof entry.timeoutMs === "number" && inputTimeout !== undefined
        ? Math.min(entry.timeoutMs, inputTimeout)
        : (entry.timeoutMs ?? inputTimeout);

    try {
      const raw = await runWithPluginTimeout(pluginName, requestedTimeout, () => plugin.verify(invariant, ctx, deps));
      return normalizeOutcome(raw, pluginName);
    } catch (err: unknown) {
      const diag = redactDiagnostic(safeToDiagnostic(err), pluginName);
      return {
        status: "fail",
        score: 0,
        failures: [redactSensitiveText(`Plugin "${pluginName}" failed: ${diag.message}`)],
        reason: diag.message,
        diagnostic: diag,
        metrics: { plugin: pluginName }
      };
    }
  }

  async runReporter(format: string, report: ParityReport, options?: Record<string, unknown>): Promise<string> {
    const entry = typeof format === "string" && format ? this.reporters.get(format) : undefined;
    if (!entry) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", `No reporter plugin registered for format "${redactSensitiveText(safeString(format))}"`);
    }
    const plugin = entry.plugin as ReporterPlugin;
    const pluginName = entry.name;

    let raw: unknown;
    try {
      raw = await runWithPluginTimeout(pluginName, entry.timeoutMs, () => plugin.render(report, options));
    } catch (err: unknown) {
      if (err instanceof VibecodeError && err.code === "EXEC_TIMEOUT") throw err;
      const diag = redactDiagnostic(safeToDiagnostic(err), pluginName);
      throw new VibecodeError("EXEC_ERROR", redactSensitiveText(`Reporter plugin "${pluginName}" failed: ${diag.message}`), {
        adapter: diag.adapter
      });
    }
    if (typeof raw !== "string") {
      throw new VibecodeError("EXEC_ERROR", `Reporter plugin "${pluginName}" must return a string`);
    }
    return redactSensitiveText(raw);
  }
}

function hasUnsafeRelativeSegment(relPath: string): boolean {
  for (const seg of relPath.split(/[/\\]+/)) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.includes(":")) return true;
    if (seg.endsWith(".") || seg.endsWith(" ")) return true;
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) return true;
  }
  return false;
}

function assertConfinedPluginPath(candidate: string, baseDir: string, display: string): string {
  if (!isPathWithinDir(candidate, baseDir, { allowEqual: false })) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path escapes workspace: ${display}`);
  }
  if (hasVaultOrHoldoutSegment(candidate) || isInsideVaultDirectory(candidate)) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path cannot reference vault or holdout files: ${display}`);
  }
  const rel = path.relative(baseDir, candidate);
  if (hasUnsafeRelativeSegment(rel)) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path contains unsafe segment: ${display}`);
  }
  if (isSecretRelativePath(rel)) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path cannot target secret files: ${display}`);
  }
  if (!ALLOWED_PLUGIN_EXTS.has(path.extname(candidate).toLowerCase())) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin file must have .mjs or .js extension: ${display}`);
  }
  return rel;
}

function resolveSafePluginFile(resolvedCwd: string, realCwd: string, rawPath: string): { realPath: string; relPath: string } {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new VibecodeError("CONFIG_INVALID", "Plugin path must be a non-empty string");
  }
  const display = redactSensitiveText(rawPath.trim());
  if (hasCrossPlatformPathEscape(rawPath)) throw new VibecodeError("CONFIG_INVALID", `Plugin path escapes workspace: ${display}`);
  const trimmed = rawPath.trim();
  if (hasVaultOrHoldoutSegment(trimmed)) throw new VibecodeError("CONFIG_INVALID", `Plugin path cannot reference vault or holdout files: ${display}`);

  const resolved = path.resolve(resolvedCwd, trimmed);
  assertConfinedPluginPath(resolved, resolvedCwd, display);

  // Detect dangling symlinks escaping workspace or pointing to vault/secret before existsSync.
  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved));
      assertConfinedPluginPath(linkTarget, resolvedCwd, display);
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    // ENOENT or inaccessible handled below
  }

  if (!fs.existsSync(resolved)) throw new VibecodeError("NOT_FOUND", `Plugin file not found: ${display}`);

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch (err: unknown) {
    throw new VibecodeError("CONFIG_INVALID", `Failed to resolve plugin path ${display}: ${redactSensitiveText(safeToDiagnostic(err).message)}`);
  }
  const relPost = assertConfinedPluginPath(realPath, realCwd, display);
  if (!fs.statSync(realPath).isFile()) throw new VibecodeError("CONFIG_INVALID", `Plugin path must be a regular file: ${display}`);

  return { realPath, relPath: relPost.replace(/\\/g, "/") };
}

function extractModulePlugins(mod: Record<string, unknown>, relPath: string, remainingBudget: number): VibecodePlugin[] {
  const seen = new Set<unknown>();
  const out: VibecodePlugin[] = [];
  const maxRawScan = Math.max(remainingBudget * 4, HARD_MAX_LOCAL_PLUGINS * 2);
  const add = (item: unknown): void => {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item as VibecodePlugin);
      if (out.length > remainingBudget) {
        throw new VibecodeError("CONFIG_INVALID", `Loaded plugin count exceeds maxPlugins`);
      }
    }
  };
  if (mod.default !== undefined) {
    if (Array.isArray(mod.default)) {
      if (mod.default.length > maxRawScan) {
        throw new VibecodeError("CONFIG_INVALID", `Plugin module "${redactSensitiveText(relPath)}" default export array exceeds maxPlugins`);
      }
      for (const item of mod.default) add(item);
    } else {
      add(mod.default);
    }
  }
  if (mod.plugins !== undefined) {
    if (!Array.isArray(mod.plugins)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin module "${redactSensitiveText(relPath)}" named export "plugins" must be an array`);
    }
    if (mod.plugins.length > maxRawScan) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin module "${redactSensitiveText(relPath)}" plugins export exceeds maxPlugins`);
    }
    for (const item of mod.plugins) add(item);
  }
  if (out.length === 0) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin module "${redactSensitiveText(relPath)}" exported no plugins`);
  }
  return out;
}

/** Loads and registers local ESM `.mjs`/`.js` plugins strictly confined to `cwd`. */
export async function loadLocalPlugins(
  cwd: string,
  pluginPaths: readonly string[],
  options: LoadLocalPluginsOptions = {}
): Promise<LoadLocalPluginsResult> {
  if (typeof cwd !== "string" || !cwd.trim() || UNSAFE_CONTROL_RE.test(cwd)) {
    throw new VibecodeError("CONFIG_INVALID", "Workspace cwd must be a non-empty directory path");
  }
  if (!Array.isArray(pluginPaths)) throw new VibecodeError("CONFIG_INVALID", "pluginPaths must be an array");

  const maxPlugins = options?.maxPlugins ?? DEFAULT_MAX_LOCAL_PLUGINS;
  if (typeof maxPlugins !== "number" || !Number.isSafeInteger(maxPlugins) || maxPlugins < 1 || maxPlugins > HARD_MAX_LOCAL_PLUGINS) {
    throw new VibecodeError("CONFIG_INVALID", `maxPlugins must be an integer between 1 and ${HARD_MAX_LOCAL_PLUGINS}`);
  }
  if (options?.registry !== undefined && !(options.registry instanceof PluginRegistry)) {
    throw new VibecodeError("CONFIG_INVALID", "registry must be a PluginRegistry instance");
  }

  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new VibecodeError("NOT_FOUND", `Workspace directory not found: ${redactSensitiveText(cwd)}`);
  }
  const realCwd = fs.realpathSync(resolvedCwd);
  if (pluginPaths.length > maxPlugins) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to load ${pluginPaths.length} plugin paths (maxPlugins=${maxPlugins})`);
  }

  const registry = options?.registry ?? new PluginRegistry();
  const loaded: string[] = [];

  for (const rawPath of pluginPaths) {
    const { realPath, relPath } = resolveSafePluginFile(resolvedCwd, realCwd, rawPath);
    let mod: Record<string, unknown>;
    try {
      const fileUrl = pathToFileURL(realPath).href;
      mod = (await runWithPluginTimeout(`load:${relPath}`, DEFAULT_PLUGIN_TIMEOUT_MS, () => import(fileUrl))) as Record<string, unknown>;
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw new VibecodeError("EXEC_ERROR", `Failed to load plugin "${redactSensitiveText(relPath)}": ${redactSensitiveText(safeToDiagnostic(err).message)}`);
    }

    const plugins = extractModulePlugins(mod, relPath, maxPlugins - loaded.length);
    if (loaded.length + plugins.length > maxPlugins) {
      throw new VibecodeError("CONFIG_INVALID", `Loaded plugin count exceeds maxPlugins (${maxPlugins})`);
    }
    for (const plugin of plugins) {
      registry.register(plugin, { allowOverride: options?.allowOverride });
      const registered = registry.list();
      const last = registered[registered.length - 1];
      if (last) loaded.push(last.name);
    }
  }

  return { registry, loaded };
}
