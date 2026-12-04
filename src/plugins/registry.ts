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
  "command", "web_route", "web_flow", "web_network",
  "image_layout", "image_perceptual", "video_timeline",
  "http", "http_workflow", "http_stream", "ws_protocol", "repo_exports"
]);

export const RESERVED_CORE_DOMAINS: ReadonlySet<string> = new Set([
  "cli", "web", "image", "video", "api", "repo", "script", "url",
  "rea", "cli-anything", "postman", "curl", "graphql", "http-file", "insomnia", "bruno"
]);

const DEFAULT_MAX_LOCAL_PLUGINS = 32;
const HARD_MAX_LOCAL_PLUGINS = 256;
const MAX_REDACT_DEPTH = 16;
const PLUGIN_ID_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const ALLOWED_PLUGIN_EXTS: ReadonlySet<string> = new Set([".mjs", ".js"]);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const VALID_STATUSES: ReadonlySet<InvariantStatus> = new Set(["pass", "fail", "skipped", "warn", "error"]);

interface RegisteredEntry {
  plugin: VibecodePlugin;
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
  if (typeof raw !== "string" || !PLUGIN_ID_RE.test(raw) || FORBIDDEN_KEYS.has(raw)) {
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
  return [...new Set(raw.map((entry) => validateId(label, entry)))];
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactSensitiveText(value);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return redactSensitiveText(safeString(value));
  if (depth >= MAX_REDACT_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const safeKey = redactSensitiveText(key);
      if (FORBIDDEN_KEYS.has(safeKey)) continue;
      out[safeKey] = redactValue((value as Record<string, unknown>)[key], depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactDiagnostic(diag: Diagnostic, pluginName: string): Diagnostic {
  const out: Diagnostic = {
    code: typeof diag.code === "string" && diag.code ? redactSensitiveText(diag.code) : "EXEC_ERROR",
    message: redactSensitiveText(diag.message),
    adapter: diag.adapter ? redactSensitiveText(diag.adapter) : `plugin:${pluginName}`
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
  if (Array.isArray(raw.failures)) outcome.failures = raw.failures.map((f) => redactSensitiveText(safeString(f)));
  if (typeof raw.reason === "string" && raw.reason.length > 0) outcome.reason = redactSensitiveText(raw.reason);
  if (isPlainObject(raw.diff)) outcome.diff = redactValue(raw.diff, 0, new WeakSet<object>()) as Record<string, unknown>;
  outcome.metrics = isPlainObject(raw.metrics)
    ? { ...(redactValue(raw.metrics, 0, new WeakSet<object>()) as Record<string, unknown>), plugin: pluginName }
    : { plugin: pluginName };
  if (isPlainObject(raw.diagnostic) && typeof raw.diagnostic.code === "string" && typeof raw.diagnostic.message === "string") {
    outcome.diagnostic = redactDiagnostic(raw.diagnostic as unknown as Diagnostic, pluginName);
  }
  return outcome;
}

/**
 * Runs a sync/async plugin task with a bounded timeout, unreffing & clearing the timer
 * in settlement so zero timers linger and late rejections never go unhandled.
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
    timer.unref?.();

    let result: Promise<T> | T;
    try {
      result = task();
    } catch (err: unknown) {
      finish(() => reject(err));
      return;
    }

    Promise.resolve(result).then(
      (value) => finish(() => resolve(value)),
      (err: unknown) => finish(() => reject(err))
    );
  });
}

export class PluginRegistry {
  private readonly byName = new Map<string, RegisteredEntry>();
  private readonly ingestors = new Map<string, IngestorPlugin>();
  private readonly oracles = new Map<string, OraclePlugin>();
  private readonly reporters = new Map<string, ReporterPlugin>();

  private targetMapFor(kind: PluginKind): Map<string, VibecodePlugin> {
    if (kind === "ingestor") return this.ingestors as Map<string, VibecodePlugin>;
    if (kind === "oracle") return this.oracles as Map<string, VibecodePlugin>;
    return this.reporters as Map<string, VibecodePlugin>;
  }

  register(plugin: VibecodePlugin, options: RegisterPluginOptions = {}): void {
    if (!isPlainObject(plugin)) throw new VibecodeError("CONFIG_INVALID", "Plugin must be a non-null object");
    const allowOverride = options.allowOverride === true;
    const name = validateId("plugin name", plugin.name);

    if (
      plugin.version !== undefined &&
      (typeof plugin.version !== "string" || !plugin.version.trim() || plugin.version.length > 64 || /[\x00-\x1f\x7f]/.test(plugin.version))
    ) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" has invalid version`);
    }
    if (plugin.timeoutMs !== undefined && (typeof plugin.timeoutMs !== "number" || !Number.isFinite(plugin.timeoutMs) || plugin.timeoutMs <= 0)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" timeoutMs must be a positive finite number`);
    }
    if (!allowOverride && this.byName.has(name)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" is already registered`);
    }

    let targets: string[];
    let reserved: ReadonlySet<string> | null = null;
    if (plugin.kind === "ingestor") {
      if (typeof plugin.ingest !== "function") throw new VibecodeError("CONFIG_INVALID", `Ingestor plugin "${name}" must define ingest()`);
      targets = validateTargetList("domains", plugin.domains);
      reserved = RESERVED_CORE_DOMAINS;
    } else if (plugin.kind === "oracle") {
      if (typeof plugin.verify !== "function") throw new VibecodeError("CONFIG_INVALID", `Oracle plugin "${name}" must define verify()`);
      targets = validateTargetList("invariantTypes", plugin.invariantTypes);
      reserved = RESERVED_CORE_INVARIANT_TYPES;
    } else if (plugin.kind === "reporter") {
      if (typeof plugin.render !== "function") throw new VibecodeError("CONFIG_INVALID", `Reporter plugin "${name}" must define render()`);
      targets = [validateId("reporter format", plugin.format)];
    } else {
      throw new VibecodeError("CONFIG_INVALID", `Plugin "${name}" has unsupported kind "${redactSensitiveText(safeString((plugin as Record<string, unknown>).kind))}"`);
    }

    const targetMap = this.targetMapFor(plugin.kind);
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
    this.byName.set(name, { plugin, targets: Object.freeze([...targets]) });
    for (const target of targets) targetMap.set(target, plugin);
  }

  unregister(name: string): boolean {
    if (typeof name !== "string" || !name) return false;
    const entry = this.byName.get(name);
    if (!entry) return false;
    this.byName.delete(name);
    const targetMap = this.targetMapFor(entry.plugin.kind);
    for (const target of entry.targets) {
      if (targetMap.get(target) === entry.plugin) targetMap.delete(target);
    }
    return true;
  }

  list(): PluginSummary[] {
    const out: PluginSummary[] = [];
    for (const { plugin, targets } of this.byName.values()) {
      const targetMap = this.targetMapFor(plugin.kind);
      out.push({
        kind: plugin.kind,
        name: plugin.name,
        ...(plugin.version ? { version: plugin.version } : {}),
        targets: targets.filter((t) => targetMap.get(t) === plugin)
      });
    }
    return out;
  }

  getIngestor(domain: string): IngestorPlugin | null {
    return typeof domain === "string" && domain ? (this.ingestors.get(domain) ?? null) : null;
  }

  getOracle(invariantType: string): OraclePlugin | null {
    return typeof invariantType === "string" && invariantType ? (this.oracles.get(invariantType) ?? null) : null;
  }

  getReporter(format: string): ReporterPlugin | null {
    return typeof format === "string" && format ? (this.reporters.get(format) ?? null) : null;
  }

  async runOracle(invariant: Invariant, ctx: OracleContext, deps?: VerifyDeps): Promise<OracleInvariantOutcome | null> {
    const plugin = this.getOracle(typeof invariant?.type === "string" ? invariant.type : "");
    if (!plugin) return null;

    const inputTimeout =
      typeof invariant?.input?.timeoutMs === "number" && Number.isFinite(invariant.input.timeoutMs)
        ? invariant.input.timeoutMs
        : undefined;
    const requestedTimeout =
      typeof plugin.timeoutMs === "number" && inputTimeout !== undefined
        ? Math.min(plugin.timeoutMs, inputTimeout)
        : (plugin.timeoutMs ?? inputTimeout);

    try {
      const raw = await runWithPluginTimeout(plugin.name, requestedTimeout, () => plugin.verify(invariant, ctx, deps));
      return normalizeOutcome(raw, plugin.name);
    } catch (err: unknown) {
      const diag = redactDiagnostic(toDiagnostic(err), plugin.name);
      return {
        status: "fail",
        score: 0,
        failures: [redactSensitiveText(`Plugin "${plugin.name}" failed: ${diag.message}`)],
        reason: diag.message,
        diagnostic: diag,
        metrics: { plugin: plugin.name }
      };
    }
  }

  async runReporter(format: string, report: ParityReport, options?: Record<string, unknown>): Promise<string> {
    const plugin = this.getReporter(format);
    if (!plugin) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", `No reporter plugin registered for format "${redactSensitiveText(safeString(format))}"`);
    }
    const raw = await runWithPluginTimeout(plugin.name, plugin.timeoutMs, () => plugin.render(report, options));
    if (typeof raw !== "string") {
      throw new VibecodeError("EXEC_ERROR", `Reporter plugin "${plugin.name}" must return a string`);
    }
    return redactSensitiveText(raw);
  }
}

function assertConfinedPluginPath(candidate: string, baseDir: string, display: string): string {
  if (!isPathWithinDir(candidate, baseDir, { allowEqual: false })) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path escapes workspace: ${display}`);
  }
  if (hasVaultOrHoldoutSegment(candidate) || isInsideVaultDirectory(candidate)) {
    throw new VibecodeError("CONFIG_INVALID", `Plugin path cannot reference vault or holdout files: ${display}`);
  }
  const rel = path.relative(baseDir, candidate);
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
  const trimmed = rawPath.trim();
  const display = redactSensitiveText(trimmed);
  if (hasCrossPlatformPathEscape(trimmed)) throw new VibecodeError("CONFIG_INVALID", `Plugin path escapes workspace: ${display}`);
  if (hasVaultOrHoldoutSegment(trimmed)) throw new VibecodeError("CONFIG_INVALID", `Plugin path cannot reference vault or holdout files: ${display}`);

  const resolved = path.resolve(resolvedCwd, trimmed);
  assertConfinedPluginPath(resolved, resolvedCwd, display);
  if (!fs.existsSync(resolved)) throw new VibecodeError("NOT_FOUND", `Plugin file not found: ${display}`);

  const realPath = fs.realpathSync(resolved);
  const relPost = assertConfinedPluginPath(realPath, realCwd, display);
  if (!fs.statSync(realPath).isFile()) throw new VibecodeError("CONFIG_INVALID", `Plugin path must be a regular file: ${display}`);

  return { realPath, relPath: relPost.replace(/\\/g, "/") };
}

function extractModulePlugins(mod: Record<string, unknown>, relPath: string): VibecodePlugin[] {
  const seen = new Set<unknown>();
  const out: VibecodePlugin[] = [];
  const add = (item: unknown): void => {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item as VibecodePlugin);
    }
  };
  if (mod.default !== undefined) {
    if (Array.isArray(mod.default)) mod.default.forEach(add);
    else add(mod.default);
  }
  if (mod.plugins !== undefined) {
    if (!Array.isArray(mod.plugins)) {
      throw new VibecodeError("CONFIG_INVALID", `Plugin module "${redactSensitiveText(relPath)}" named export "plugins" must be an array`);
    }
    mod.plugins.forEach(add);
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
  if (typeof cwd !== "string" || !cwd.trim()) throw new VibecodeError("CONFIG_INVALID", "Workspace cwd must be a non-empty directory path");
  if (!Array.isArray(pluginPaths)) throw new VibecodeError("CONFIG_INVALID", "pluginPaths must be an array");

  const maxPlugins = options.maxPlugins ?? DEFAULT_MAX_LOCAL_PLUGINS;
  if (typeof maxPlugins !== "number" || !Number.isSafeInteger(maxPlugins) || maxPlugins < 1 || maxPlugins > HARD_MAX_LOCAL_PLUGINS) {
    throw new VibecodeError("CONFIG_INVALID", `maxPlugins must be an integer between 1 and ${HARD_MAX_LOCAL_PLUGINS}`);
  }

  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new VibecodeError("NOT_FOUND", `Workspace directory not found: ${redactSensitiveText(cwd)}`);
  }
  const realCwd = fs.realpathSync(resolvedCwd);
  if (pluginPaths.length > maxPlugins) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to load ${pluginPaths.length} plugin paths (maxPlugins=${maxPlugins})`);
  }

  const registry = options.registry ?? new PluginRegistry();
  const loaded: string[] = [];

  for (const rawPath of pluginPaths) {
    const { realPath, relPath } = resolveSafePluginFile(resolvedCwd, realCwd, rawPath);
    let mod: Record<string, unknown>;
    try {
      const fileUrl = pathToFileURL(realPath).href;
      mod = (await runWithPluginTimeout(`load:${relPath}`, DEFAULT_PLUGIN_TIMEOUT_MS, () => import(fileUrl))) as Record<string, unknown>;
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw new VibecodeError("EXEC_ERROR", `Failed to load plugin "${redactSensitiveText(relPath)}": ${redactSensitiveText(toDiagnostic(err).message)}`);
    }

    const plugins = extractModulePlugins(mod, relPath);
    if (loaded.length + plugins.length > maxPlugins) {
      throw new VibecodeError("CONFIG_INVALID", `Loaded plugin count exceeds maxPlugins (${maxPlugins})`);
    }
    for (const plugin of plugins) {
      registry.register(plugin, { allowOverride: options.allowOverride });
      loaded.push(plugin.name);
    }
  }

  return { registry, loaded };
}
