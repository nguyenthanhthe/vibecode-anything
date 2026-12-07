#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorCode, toDiagnostic } from "./core/errors.js";
import {
  HEADER_VALUE_UNSAFE_RE,
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  VALID_DOMAINS,
  assertNoForbiddenObjectKeysDeep,
  isForbiddenObjectKey,
  isHoldoutResultRecord,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  readBoundedFileUtf8,
  redactDeepValue,
  redactSensitiveText,
  resolvePathViaExistingAncestor
} from "./core/security.js";
import { parseRuntimeVarEntries, parseTargetMapEntries, redactRuntimeVars, type TargetMap } from "./core/target-map.js";
import type { LockProjectOptions } from "./discovery/lock.js";
import type { ImpactAnalysisReport } from "./core/impact.js";
import type { PluginRegistry } from "./plugins/registry.js";
import type {
  ApiEndpointOption,
  CommandSpec,
  ContractV02,
  Domain,
  IngestOptions,
  Invariant,
  InvariantResult,
  OracleContext,
  ParityReport,
  ProbeSpec,
  VerifyDeps,
  VerifyMode,
  WcagLevel,
  WebFlowOption,
  WebRouteOption
} from "./core/types.js";

import type { RecordProxyOptions, RecordProxySummary } from "./core/record-proxy.js";
import type { ManagedServeOptions } from "./core/serve.js";
import type { HttpWorkflowInput } from "./oracles/http-workflow.js";
import { PACKAGE_VERSION } from "./core/version.js";
import type { VibecodeConfig } from "./core/config.js";

const VERSION = PACKAGE_VERSION;
const CONTRACT_DIR = ".vibecode";
const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");

type FlagValue = string | boolean;
type FlagsMap = Record<string, FlagValue | FlagValue[]>;

const VALUE_FLAGS = new Set([
  "domain",
  "source",
  "name",
  "target",
  "probe",
  "probes",
  "holdout-probes",
  "route",
  "crawl-depth",
  "holdout-route",
  "flow",
  "endpoints",
  "base-url",
  "invariant",
  "slice",
  "clients",
  "scope",
  "antigravity-dir",
  "env",
  "header",
  "storage-state",
  "from-commands",
  "from-har",
  "agent",
  "max-iterations",
  "max-minutes",
  "out",
  "port",
  "upstream",
  "max-requests",
  "redact-header",
  "mode",
  "wcag-level",
  "concurrency",
  "plugin",
  "target-map",
  "var",
  "config",
  "serve",
  "wait-on",
  "serve-timeout",
  "ref",
  "normalize"
]);
const BOOL_FLAGS = new Set([
  "force",
  "strict",
  "save",
  "dry-run",
  "local",
  "fs-diff",
  "no-spec",
  "no-verify",
  "no-default-probes",
  "allow-degraded",
  "update",
  "check",
  "reveal-holdouts",
  "no-report",
  "no-fixtures",
  "allow-fixture-commands",
  "cache",
  "pretty",
  "brief",
  "verbose",
  "affected",
  "version",
  "v",
  "help",
  "h"
]);

function parseArgs(argv: string[]): { command: string; flags: FlagsMap; positionals: string[] } {
  const [command = "help", ...rest] = argv;
  const flags = Object.create(null) as FlagsMap;
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      let key = token.slice(2);
      let value: FlagValue;
      const eq = key.indexOf("=");
      if (eq >= 0) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (BOOL_FLAGS.has(key)) {
        value = true;
      } else if (VALUE_FLAGS.has(key)) {
        if (i + 1 < rest.length) { value = rest[++i]; }
        else value = true;
      } else {
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) { value = next; i++; }
        else value = true;
      }
      if (isForbiddenObjectKey(key)) continue;
      if (Object.prototype.hasOwnProperty.call(flags, key)) {
        const existing = flags[key];
        if (Array.isArray(existing)) existing.push(value);
        else flags[key] = [existing, value];
      } else {
        flags[key] = value;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, flags, positionals };
}

function flagList(flags: FlagsMap, key: string): FlagValue[] {
  const v = flags[key];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function splitCsvFlags(values: FlagValue[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const piece of value.split(",")) {
      const trimmed = piece.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/** Runtime workflow vars for this process; every stdout/stderr write is scrubbed of their values. */
let outputRuntimeVars: Record<string, string> | undefined;

function scrubOutput(text: string): string {
  return outputRuntimeVars && Object.keys(outputRuntimeVars).length > 0 ? redactRuntimeVars(text, outputRuntimeVars) : text;
}

const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

function scrubJsonValue<T>(obj: T): T {
  if (!outputRuntimeVars || Object.keys(outputRuntimeVars).length === 0) return obj;
  const vars = outputRuntimeVars;
  return redactDeepValue(obj, {
    maxDepth: 32,
    redactText: (s) => redactRuntimeVars(s, vars),
    preserveKeys: PRESERVE_HASH_KEYS
  }) as T;
}

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(scrubJsonValue(obj)) + "\n");
}

function parseEnvFlags(flags: FlagsMap): Record<string, string> | undefined {
  const raw = flagList(flags, "env");
  if (raw.length === 0) return undefined;
  const env = Object.create(null) as Record<string, string>;
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "--env requires a \"KEY=VALUE\" string.");
    }
    const eq = entry.indexOf("=");
    if (eq < 0) {
      throw new VibecodeError("CONTRACT_INVALID", "--env must use \"KEY=VALUE\" format.");
    }
    const key = entry.slice(0, eq).trim();
    if (!key) {
      throw new VibecodeError("CONTRACT_INVALID", "--env key cannot be empty.");
    }
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONTRACT_INVALID", `--env key "${key}" is not allowed.`);
    }
    env[key] = entry.slice(eq + 1);
  }
  return env;
}

function parseHeaderFlags(flags: FlagsMap): Record<string, string> | undefined {
  const raw = flagList(flags, "header");
  if (raw.length === 0) return undefined;
  const headers = Object.create(null) as Record<string, string>;
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "--header requires a \"Name: Value\" string.");
    }
    const colon = entry.indexOf(":");
    if (colon < 0) {
      throw new VibecodeError("CONTRACT_INVALID", "--header must use \"Name: Value\" format.");
    }
    const name = entry.slice(0, colon).trim();
    if (!name) {
      throw new VibecodeError("CONTRACT_INVALID", "--header name cannot be empty.");
    }
    if (isForbiddenObjectKey(name) || !HTTP_HEADER_NAME_RE.test(name)) {
      throw new VibecodeError("CONTRACT_INVALID", "--header name is invalid.");
    }
    const value = entry.slice(colon + 1).trim();
    if (HEADER_VALUE_UNSAFE_RE.test(value)) {
      throw new VibecodeError("CONTRACT_INVALID", "--header value contains unsafe control or newline characters.");
    }
    headers[name] = value;
  }
  return headers;
}

const MAX_JSON_FLAG_FILE_BYTES = 2 * 1024 * 1024;

function parseIntFlag(
  flags: FlagsMap,
  name: string,
  min: number,
  max: number,
  errCode: "CONFIG_INVALID" | "CONTRACT_INVALID" = "CONTRACT_INVALID"
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    throw new VibecodeError(errCode, `--${name} cannot be specified more than once.`);
  }
  const rangeMsg =
    max === Number.MAX_SAFE_INTEGER
      ? `--${name} must be an integer >= ${min}.`
      : `--${name} must be an integer between ${min} and ${max}.`;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new VibecodeError(errCode, rangeMsg);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new VibecodeError(errCode, rangeMsg);
  }
  return parsed;
}

function assertNoIntermediateSymlinks(
  resolved: string,
  flagName: string,
  errCode: "CONTRACT_INVALID" | "CONFIG_INVALID" = "CONTRACT_INVALID"
): void {
  const parentDir = path.dirname(resolved);
  const root = path.parse(resolved).root;
  if (parentDir === resolved || parentDir === root) return;
  const rel = path.relative(root, parentDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  let cursor = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    let segStat: fs.Stats;
    try {
      segStat = fs.lstatSync(cursor);
    } catch (err: unknown) {
      if (errorCode(err) === "ENOENT") break;
      throw new VibecodeError(errCode, `--${flagName} parent path could not be inspected: ${cursor}`);
    }
    if (segStat.isSymbolicLink()) {
      throw new VibecodeError(
        errCode,
        `--${flagName} must not traverse a symbolic link or junction: ${cursor}`
      );
    }
    if (!segStat.isDirectory()) {
      throw new VibecodeError(errCode, `--${flagName} parent path must be a directory: ${cursor}`);
    }
  }
}

function readJsonFlagFile(
  flags: FlagsMap,
  flagName: string,
  options: { errorCode?: "CONTRACT_INVALID" | "CONFIG_INVALID"; missingErrorCode?: "CONTRACT_INVALID" | "NOT_FOUND" } = {}
): unknown {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  const errCode = options.errorCode ?? "CONTRACT_INVALID";
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError(errCode, `--${flagName} requires a valid file path.`);
  }
  const trimmed = raw.trim();
  if (STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError(errCode, `--${flagName} path must not contain control characters.`);
  }
  const resolved = path.resolve(process.cwd(), trimmed);
  if (isInsideVaultDirectory(resolved)) {
    throw new VibecodeError(errCode, `--${flagName} file must not point inside a holdout vault directory.`);
  }
  assertNoIntermediateSymlinks(resolved, flagName, errCode);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolved);
  } catch {
    throw new VibecodeError(
      options.missingErrorCode ?? errCode,
      `--${flagName} file does not exist: ${trimmed}`
    );
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new VibecodeError(errCode, `--${flagName} must point to a regular non-symlink file: ${trimmed}`);
  }
  const viaAncestor = resolvePathViaExistingAncestor(resolved);
  if (!viaAncestor || isInsideVaultDirectory(viaAncestor)) {
    throw new VibecodeError(errCode, `--${flagName} must not resolve through a symlinked or vault directory.`);
  }
  const readRes = readBoundedFileUtf8(resolved, MAX_JSON_FLAG_FILE_BYTES, {
    noFollow: true,
    rejectBinary: true,
    strictUtf8: true,
    stripBom: true
  });
  if (!readRes.ok) {
    throw new VibecodeError(errCode, `--${flagName} file could not be read safely (${readRes.reason}): ${trimmed}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text);
  } catch (err: unknown) {
    throw new VibecodeError(
      errCode,
      `Invalid JSON in --${flagName} file: ${(err as Error)?.message ?? String(err)}`
    );
  }
  assertNoForbiddenObjectKeysDeep(parsed, `--${flagName}`, { errorCode: errCode });
  return parsed;
}

function mergeCliHeaders(flags: FlagsMap, cfg: VibecodeConfig | null): Record<string, string> | undefined {
  const cliHeaders = parseHeaderFlags(flags);
  return cfg?.headers || cliHeaders ? { ...(cfg?.headers || {}), ...(cliHeaders || {}) } : undefined;
}

function resolveScopeInvariantIds(
  contract: ContractV02,
  flags: FlagsMap,
  slicesMod: typeof import("./core/slices.js") | null
): { resolvedSliceIds: string[]; invariantIds: string[] } {
  const sliceArgs = splitCsvFlags(flagList(flags, "slice"));
  const explicitIds = flagList(flags, "invariant").filter((x): x is string => typeof x === "string");
  let resolvedSliceIds: string[] = [];
  const invariantIds: string[] = [];
  const seenIds = new Set<string>();
  if (sliceArgs.length > 0 && slicesMod) {
    const resolved = slicesMod.resolveSliceInvariants(contract, sliceArgs);
    resolvedSliceIds = resolved.slices.map((s) => s.id);
    for (const id of resolved.invariantIds) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        invariantIds.push(id);
      }
    }
  }
  for (const id of explicitIds) {
    if (!seenIds.has(id)) {
      seenIds.add(id);
      invariantIds.push(id);
    }
  }
  return { resolvedSliceIds, invariantIds };
}

function parseFileFlag(
  flags: FlagsMap,
  flagName: string,
  options: { allowDirectory?: boolean; missingErrorCode?: "CONTRACT_INVALID" | "NOT_FOUND" } = {}
): string | undefined {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `--${flagName} requires a valid ${options.allowDirectory ? "file or directory " : "file "}path.`
    );
  }
  const trimmed = raw.trim();
  if (STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not contain control characters.`);
  }
  const resolved = path.resolve(process.cwd(), trimmed);
  if (isInsideVaultDirectory(trimmed) || isInsideVaultDirectory(resolved)) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} must not point inside a holdout vault directory.`);
  }
  assertNoIntermediateSymlinks(resolved, flagName, "CONTRACT_INVALID");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    throw new VibecodeError(
      options.missingErrorCode ?? "CONTRACT_INVALID",
      `--${flagName} ${options.allowDirectory ? "path" : "file"} does not exist: ${trimmed}`
    );
  }
  if (st.isSymbolicLink()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `--${flagName} must not be a symlink: ${trimmed}`
    );
  }
  const viaAncestor = resolvePathViaExistingAncestor(resolved);
  if (!viaAncestor || isInsideVaultDirectory(viaAncestor)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `--${flagName} must not resolve through a symlinked or vault directory.`
    );
  }
  if (!options.allowDirectory && st.isDirectory()) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} must point to a file, not a directory: ${trimmed}`);
  }
  if (!options.allowDirectory && !st.isFile()) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} must point to a regular file: ${trimmed}`);
  }
  return resolved;
}

async function parseVerifyModeFlag(flags: FlagsMap): Promise<VerifyMode | undefined> {
  const raw = flags.mode;
  if (raw === undefined) return undefined;
  const { VALID_VERIFY_MODES } = await import("./core/visual-semantic.js");
  if (typeof raw !== "string" || !VALID_VERIFY_MODES.has(raw.trim())) {
    const display = Array.isArray(raw) ? raw.map(String).join(", ") : String(raw);
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid --mode value: ${display} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
    );
  }
  return raw.trim() as VerifyMode;
}

async function parseWcagLevelFlag(flags: FlagsMap): Promise<WcagLevel | undefined> {
  const raw = flags["wcag-level"];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    throw new VibecodeError("CONFIG_INVALID", "--wcag-level cannot be specified more than once.");
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid --wcag-level value: ${typeof raw === "boolean" ? "(missing value)" : String(raw || "(empty)")} (expected "aa" or "aaa")`
    );
  }
  const { normalizeWcagLevel } = await import("./core/visual-semantic.js");
  return normalizeWcagLevel(raw);
}

async function parseConcurrencyFlag(flags: FlagsMap): Promise<number | undefined> {
  const raw = flags.concurrency;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    const display = Array.isArray(raw) ? raw.map(String).join(", ") : String(raw);
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid --concurrency value: ${display} (expected an integer between 1 and 8)`
    );
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid --concurrency value: ${trimmed || "(empty)"} (expected an integer between 1 and 8)`
    );
  }
  const { normalizeConcurrency } = await import("./core/scheduler.js");
  return normalizeConcurrency(Number.parseInt(trimmed, 10));
}

function parsePluginFlags(flags: FlagsMap): string[] {
  const rawList = flagList(flags, "plugin");
  if (rawList.length === 0) return [];
  const paths: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--plugin requires a non-empty .mjs or .js file path.");
    }
    paths.push(entry.trim());
  }
  return paths;
}

async function loadCliPluginRegistry(
  flags: FlagsMap
): Promise<{ pluginPaths: string[]; pluginRegistry?: PluginRegistry }> {
  const pluginPaths = parsePluginFlags(flags);
  if (pluginPaths.length === 0) return { pluginPaths };
  const [{ createDefaultPluginRegistry }, { loadLocalPlugins }] = await Promise.all([
    import("./plugins/builtins.js"),
    import("./plugins/registry.js")
  ]);
  const registry = createDefaultPluginRegistry();
  await loadLocalPlugins(process.cwd(), pluginPaths, { registry });
  return { pluginPaths, pluginRegistry: registry };
}

interface RuntimeTargetFlags {
  /** Fallback target from --target (undefined when only --target-map was supplied). */
  target?: string;
  targets?: TargetMap;
  vars?: Record<string, string>;
  /** Names passed explicitly via --var (rendered as --var NAME=<REDACTED> in repro). */
  varNames: string[];
}

function stringFlagEntries(flags: FlagsMap, key: string, usage: string): string[] {
  return flagList(flags, key).map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) throw new VibecodeError("CONFIG_INVALID", `--${key} requires ${usage}.`);
    return entry;
  });
}

/** Parse --target-map (repeatable), --var (repeatable) and VIBECODE_VAR_* env; registers vars for output scrubbing. */
function parseRuntimeTargetFlags(flags: FlagsMap): RuntimeTargetFlags {
  const mapEntries = stringFlagEntries(flags, "target-map", "<domain=target> or a JSON object");
  const varEntries = stringFlagEntries(flags, "var", "<KEY=VAL>");
  const targets = mapEntries.length > 0 ? parseTargetMapEntries(mapEntries) : undefined;
  const vars = parseRuntimeVarEntries(varEntries, process.env as Record<string, string | undefined>);
  const hasVars = Object.keys(vars).length > 0;
  if (hasVars) outputRuntimeVars = vars;
  const target = typeof flags.target === "string" && flags.target.trim() ? flags.target : undefined;
  return {
    ...(target ? { target } : {}),
    ...(targets && Object.keys(targets).length > 0 ? { targets } : {}),
    ...(hasVars ? { vars } : {}),
    varNames: [...new Set(varEntries.map((e) => e.slice(0, e.indexOf("="))))]
  };
}

async function resolveCliRuntimeTargets(
  flags: FlagsMap,
  cfg: VibecodeConfig | null
): Promise<{ rt: RuntimeTargetFlags; targetArgv?: string[] }> {
  const rt = parseRuntimeTargetFlags(flags);
  let targetArgv: string[] | undefined;
  if (!rt.target && cfg?.target !== undefined) {
    if (Array.isArray(cfg.target)) {
      targetArgv = [...cfg.target];
      const { formatCommandSpecForDisplay } = await import("./core/config.js");
      rt.target = formatCommandSpecForDisplay(cfg.target);
    } else {
      rt.target = cfg.target;
    }
  }
  if (!rt.targets && cfg?.targets && Object.keys(cfg.targets).length > 0) {
    rt.targets = parseTargetMapEntries([JSON.stringify(cfg.targets)]);
  }
  return { rt, ...(targetArgv ? { targetArgv } : {}) };
}

function requireTargetOrMap(rt: RuntimeTargetFlags, what: string): void {
  if (!rt.target && !rt.targets) {
    throw new VibecodeError("TARGET_MISSING", `Missing --target "<command-or-url>" (or --target-map <domain=target>) for ${what}.`);
  }
}

function quoteArg(value: string): string {
  if (process.platform !== "win32" && value.includes('"') && !value.includes("'")) {
    return `'${value}'`;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** Secret-safe repro command: --var values are always replaced by <REDACTED>. */
function buildVerifyRepro(
  rt: RuntimeTargetFlags,
  result: InvariantResult,
  opts: { strict: boolean; mode?: VerifyMode; wcagLevel?: WcagLevel; pluginPaths: string[] }
): string {
  const parts = ["vibecode-anything verify"];
  if (rt.target) parts.push(`--target ${quoteArg(rt.target)}`);
  for (const [domain, t] of Object.entries(rt.targets ?? {})) if (typeof t === "string") parts.push(`--target-map ${quoteArg(`${domain}=${t}`)}`);
  if (typeof result.type === "string" && result.type.startsWith("plugin_")) {
    for (const p of opts.pluginPaths) parts.push(`--plugin ${quoteArg(p)}`);
  }
  parts.push(`--invariant ${result.id}`);
  if (opts.strict) parts.push("--strict");
  if (opts.mode && opts.mode !== "exact") parts.push(`--mode ${opts.mode}`);
  if (opts.wcagLevel) parts.push(`--wcag-level ${opts.wcagLevel.toLowerCase()}`);
  const head = parts.join(" ");
  // Var placeholders are appended after scrubbing so the literal `<REDACTED>` marker survives.
  const varFlags = rt.varNames.map((name) => ` --var ${name}=<REDACTED>`).join("");
  return (rt.vars ? redactRuntimeVars(head, rt.vars) : head) + varFlags;
}

function sanitizeReportResult(result: InvariantResult): InvariantResult {
  if (result.metrics?.redacted === true && "repro" in result) {
    const copy = { ...result };
    delete copy.repro;
    return copy;
  }
  return result;
}

function fail(err: unknown, fallbackCode = 1): void {
  const diag = toDiagnostic(err);
  const code =
    diag.code === "CONFIG_INVALID" ||
    diag.code === "TARGET_MISSING" ||
    diag.code === "CONTRACT_INVALID" ||
    diag.code === "CONTRACT_NOT_FOUND" ||
    diag.code === "ADAPTER_MISSING" ||
    diag.code === "UNSUPPORTED_FORMAT" ||
    diag.code === "NOT_FOUND"
      ? 2
      : fallbackCode;
  const scrubbedDiag = redactDeepValue(scrubJsonValue(diag), {
    maxDepth: 16,
    redactText: (s) => redactSensitiveText(s)
  });
  process.stderr.write(JSON.stringify({ error: scrubbedDiag }, null, 2) + "\n");
  process.exitCode = code;
}

async function loadCliConfig(flags: FlagsMap): Promise<VibecodeConfig | null> {
  const explicit = typeof flags.config === "string" && flags.config.trim() ? flags.config.trim() : undefined;
  const { loadProjectConfig } = await import("./core/config.js");
  const loaded = loadProjectConfig(process.cwd(), explicit);
  return loaded ? loaded.config : null;
}

type ResolvedCliServeOptions = Pick<ManagedServeOptions, "command" | "waitOn" | "timeoutMs">;

function pickHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function inferWaitOnUrl(
  rt: { target?: string; targets?: TargetMap } | undefined,
  fallbackUrls: Array<string | undefined> = []
): string | undefined {
  if (rt) {
    const direct = pickHttpUrl(rt.target);
    if (direct) return direct;
    if (rt.targets) {
      const web = pickHttpUrl(rt.targets.web);
      if (web) return web;
      const api = pickHttpUrl(rt.targets.api);
      if (api) return api;
      const stream = pickHttpUrl(rt.targets.stream);
      if (stream) return stream;
      for (const value of Object.values(rt.targets)) {
        const candidate = pickHttpUrl(value);
        if (candidate) return candidate;
      }
    }
  }
  for (const fallback of fallbackUrls) {
    const candidate = pickHttpUrl(fallback);
    if (candidate) return candidate;
  }
  return undefined;
}

async function resolveCliServeOptions(
  flags: FlagsMap,
  cfg: VibecodeConfig | null,
  defaults: { inferredWaitOn?: string } = {}
): Promise<ResolvedCliServeOptions | null> {
  let cliServe: string | undefined;
  if (flags.serve !== undefined) {
    if (Array.isArray(flags.serve)) {
      throw new VibecodeError("CONFIG_INVALID", "--serve cannot be specified more than once.");
    }
    if (typeof flags.serve !== "string" || !flags.serve.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--serve requires a non-empty command string.");
    }
    cliServe = flags.serve.trim();
  }

  let cliWaitOn: string | undefined;
  if (flags["wait-on"] !== undefined) {
    if (Array.isArray(flags["wait-on"])) {
      throw new VibecodeError("CONFIG_INVALID", "--wait-on cannot be specified more than once.");
    }
    if (typeof flags["wait-on"] !== "string" || !flags["wait-on"].trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--wait-on requires a non-empty http://, https://, or tcp:// URL.");
    }
    cliWaitOn = flags["wait-on"].trim();
  }

  const cliServeTimeoutMs = parseIntFlag(flags, "serve-timeout", 100, 120_000, "CONFIG_INVALID");

  const serve = cliServe ?? cfg?.serve;
  if ((cliWaitOn !== undefined || cliServeTimeoutMs !== undefined) && serve === undefined) {
    throw new VibecodeError("CONFIG_INVALID", "--wait-on and --serve-timeout require --serve or config.serve.");
  }
  if (serve === undefined) {
    return null;
  }

  const { normalizeServeTimeoutMs, parseWaitOnTargetSyntax, validateServeCommand } = await import("./core/serve.js");
  validateServeCommand(serve);
  const waitOn = cliWaitOn ?? cfg?.waitOn ?? defaults.inferredWaitOn;
  if (waitOn !== undefined) {
    parseWaitOnTargetSyntax(waitOn);
  }
  const timeoutMs = normalizeServeTimeoutMs(cliServeTimeoutMs ?? cfg?.serveTimeoutMs);

  return {
    command: serve,
    ...(waitOn !== undefined ? { waitOn } : {}),
    timeoutMs
  };
}

async function runWithOptionalServe<T>(
  serveOpts: ResolvedCliServeOptions | null,
  extra: { cwd: string; vars?: Record<string, string> },
  fn: () => Promise<T>
): Promise<T> {
  if (!serveOpts) {
    return fn();
  }
  const { withManagedServe } = await import("./core/serve.js");
  return withManagedServe(
    {
      ...serveOpts,
      cwd: extra.cwd,
      ...(extra.vars ? { vars: extra.vars } : {})
    },
    async () => fn()
  );
}

function readFlowFlagFile(
  flags: FlagsMap,
  options: { errorCode: "CONTRACT_INVALID" | "CONFIG_INVALID"; missingErrorCode?: "CONTRACT_INVALID" | "NOT_FOUND" }
): WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | undefined {
  if (flags.flow === undefined) return undefined;
  const parsedFlow = readJsonFlagFile(flags, "flow", options);
  if (Array.isArray(parsedFlow)) {
    if (parsedFlow.length === 0 || !parsedFlow.every((item) => isPlainObjectSafe(item))) {
      throw new VibecodeError(options.errorCode, "--flow file JSON array must contain at least one workflow object");
    }
    return parsedFlow as unknown as Array<WebFlowOption | HttpWorkflowInput>;
  }
  if (isPlainObjectSafe(parsedFlow)) {
    return parsedFlow as unknown as WebFlowOption | HttpWorkflowInput;
  }
  throw new VibecodeError(
    options.errorCode,
    "--flow file must contain a JSON object or non-empty array of workflow objects"
  );
}

async function cmdIngest(flags: FlagsMap): Promise<void> {
  const cfg = await loadCliConfig(flags);
  const { formatCommandSpecForDisplay } = await import("./core/config.js");

  const cliEnv = parseEnvFlags(flags);
  const env = cfg?.env || cliEnv ? { ...(cfg?.env || {}), ...(cliEnv || {}) } : undefined;
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  const noDefaultProbes = flags["no-default-probes"] === true || cfg?.noDefaultProbes === true;
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const fromCommands = parseFileFlag(flags, "from-commands");
  const fromHar = parseFileFlag(flags, "from-har");
  if (fromCommands && fromHar) {
    throw new VibecodeError("CONTRACT_INVALID", "Cannot combine --from-commands and --from-har in a single ingest.");
  }

  const explicitDomain =
    typeof flags.domain === "string" && flags.domain.trim()
      ? flags.domain.trim()
      : cfg?.domain;

  const flow = readFlowFlagFile(flags, { errorCode: "CONTRACT_INVALID" }) ?? null;
  const hasApiFlowSteps =
    Array.isArray(flow) || (isPlainObjectSafe(flow) && Array.isArray((flow as { steps?: unknown }).steps));
  const canOmitSourceForFlow =
    flags.flow !== undefined &&
    (explicitDomain?.toLowerCase() === "api" || (explicitDomain === undefined && hasApiFlowSteps));

  const cliSource = typeof flags.source === "string" ? flags.source.trim() : "";
  const cfgSource = !cliSource && cfg?.source !== undefined ? cfg.source : undefined;
  const sourceArgv = Array.isArray(cfgSource) ? [...cfgSource] : undefined;
  const rawSource = cliSource || (cfgSource !== undefined ? formatCommandSpecForDisplay(cfgSource) : "");
  if (!rawSource && !sourceArgv && !fromCommands && !fromHar && !canOmitSourceForFlow) {
    throw new VibecodeError("TARGET_MISSING", "ingest requires --source <reference>, --from-commands <file>, or --from-har <file>");
  }
  const noSpec = flags["no-spec"] === true;
  const cliTarget = typeof flags.target === "string" && flags.target.trim() ? flags.target.trim() : undefined;
  const baseUrl = typeof flags["base-url"] === "string" ? flags["base-url"] : cfg?.baseUrl;
  const serveOpts = await resolveCliServeOptions(flags, cfg, {
    inferredWaitOn: inferWaitOnUrl(undefined, [rawSource, baseUrl, cliTarget])
  });

  const effectiveSource = rawSource || fromCommands || fromHar || (canOmitSourceForFlow ? baseUrl?.trim() || "flow" : "");

  const probes: Array<string | string[] | ProbeSpec> = flagList(flags, "probe").filter((p): p is string => typeof p === "string");
  if (flags.probes !== undefined) {
    const parsed = readJsonFlagFile(flags, "probes", { errorCode: "CONTRACT_INVALID" });
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--probes file must contain a JSON array");
    for (const p of parsed) probes.push(p as string | string[] | ProbeSpec);
  }
  if (probes.length === 0 && Array.isArray(cfg?.probes)) {
    for (const p of cfg.probes) probes.push(p);
  }
  const holdoutProbes: Array<string | string[] | ProbeSpec> = [];
  if (flags["holdout-probes"] !== undefined) {
    const parsed = readJsonFlagFile(flags, "holdout-probes", { errorCode: "CONTRACT_INVALID" });
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--holdout-probes file must contain a JSON array");
    for (const p of parsed) holdoutProbes.push(p as string | string[] | ProbeSpec);
  }

  const routes: Array<string | WebRouteOption> = flagList(flags, "route").filter((r): r is string => typeof r === "string");

  let endpoints: Array<string | ApiEndpointOption> | null = null;
  if (flags.endpoints !== undefined) {
    const parsed = readJsonFlagFile(flags, "endpoints", { errorCode: "CONTRACT_INVALID" });
    const parsedObj = isPlainObjectSafe(parsed) ? parsed : null;
    endpoints = Array.isArray(parsed)
      ? (parsed as Array<string | ApiEndpointOption>)
      : (parsedObj && Array.isArray(parsedObj.endpoints) ? (parsedObj.endpoints as Array<string | ApiEndpointOption>) : []);
  }

  const crawlDepth = parseIntFlag(flags, "crawl-depth", 1, 3, "CONTRACT_INVALID");

  const holdoutRoutes = flagList(flags, "holdout-route").filter((r): r is string => typeof r === "string");

  const contractName =
    typeof flags.name === "string" && flags.name.trim()
      ? flags.name.trim()
      : (cfg?.name || path.basename(process.cwd()) || path.basename(effectiveSource) || "unknown");

  const [{ detectDomain, ingest }, { makeDefaultContract }, { resolveWorkspace, writeContract }, specMod] = await Promise.all([
    import("./ingestors/index.js"),
    import("./core/schema.js"),
    import("./core/store.js"),
    noSpec ? Promise.resolve(null) : import("./core/spec-writer.js")
  ]);

  if (flags.force !== true && fs.existsSync(resolveWorkspace(process.cwd()).contractPath)) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`);
  }

  const ingestOptions: IngestOptions = {
    ...(explicitDomain
      ? { domain: explicitDomain }
      : (!fromCommands && !fromHar
          ? { domain: canOmitSourceForFlow && !rawSource ? "api" : detectDomain(rawSource) }
          : {})),
    ...(rawSource ? { source: rawSource } : {}),
    ...(sourceArgv ? { sourceArgv } : {}),
    name: contractName,
    ...(flags.force === true ? { force: true } : {}),
    probes,
    ...(holdoutProbes.length > 0 ? { holdoutProbes } : {}),
    ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
    ...(flags["allow-degraded"] === true ? { allowDegraded: true } : {}),
    routes,
    flow,
    endpoints,
    baseUrl,
    noSpec,
    ...(crawlDepth !== undefined ? { crawlDepth } : {}),
    ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(fsDiff ? { fsDiff: true } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(storageState !== undefined ? { storageState } : {}),
    ...(fromCommands !== undefined ? { fromCommands } : {}),
    ...(fromHar !== undefined ? { fromHar } : {}),
    cwd: process.cwd()
  };

  const isStaticIngest = Boolean(fromCommands || fromHar);
  const runIngest = () =>
    ingest(ingestOptions, {
      ...(cfg?.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {})
    });
  const result = !isStaticIngest
    ? await runWithOptionalServe(serveOpts, { cwd: process.cwd() }, runIngest)
    : await runIngest();

  const contract = makeDefaultContract({ name: contractName, domain: result.domain, source: effectiveSource });
  const invDomains = (result.invariants || []).map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
  contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))] as Domain[];
  contract.target.sources = result.sources;
  contract.artifacts = result.artifacts;
  contract.invariants = result.invariants;

  const contractPath = writeContract(contract, process.cwd(), { force: Boolean(flags.force), replaceHoldouts: true });
  const holdoutCount = (result.invariants || []).filter((i) => i.holdout === true).length;
  const visibleCount = result.invariants.length - holdoutCount;
  const specPath = specMod ? specMod.writeSpecFile(process.cwd(), { contract, holdoutCount }) : undefined;
  emit({
    ok: true,
    command: "ingest",
    domain: result.domain,
    contractPath,
    ...(specPath ? { specPath } : {}),
    invariants: result.invariants.length,
    visibleInvariants: visibleCount,
    holdouts: holdoutCount,
    warnings: result.warnings
  });
}

async function cmdVerify(flags: FlagsMap): Promise<void> {
  let mode: VerifyMode | undefined;
  let wcagLevel: WcagLevel | undefined;
  let concurrency: number | undefined;
  let pluginPaths: string[] = [];
  let rt: RuntimeTargetFlags;
  let cfg: VibecodeConfig | null = null;
  let targetArgv: string[] | undefined;
  let serveOpts: ResolvedCliServeOptions | null = null;
  try {
    cfg = await loadCliConfig(flags);
    mode = await parseVerifyModeFlag(flags);
    wcagLevel = await parseWcagLevelFlag(flags);
    concurrency = await parseConcurrencyFlag(flags);
    pluginPaths = parsePluginFlags(flags);
    ({ rt, targetArgv } = await resolveCliRuntimeTargets(flags, cfg));
    serveOpts = await resolveCliServeOptions(flags, cfg, {
      inferredWaitOn: inferWaitOnUrl(rt)
    });
  } catch (err: unknown) {
    fail(err, 2);
    return;
  }
  const [storeMod, oraclesMod, schemaMod] = await Promise.all([
    import("./core/store.js"),
    import("./oracles/index.js"),
    import("./core/schema.js")
  ]);
  const { readContract, readHoldouts, readLastReport, resolveWorkspace, writeContract, writeLastReport } = storeMod;
  const { redactRuntimeVarsDeep, verifyContract } = oraclesMod;
  const { SCHEMA_VERSION } = schemaMod;

  const contract = readContract(process.cwd());
  requireTargetOrMap(rt, "verification");
  const target = rt.target ?? "";
  const device =
    typeof flags.device === "string" && flags.device.trim()
      ? flags.device.trim()
      : cfg?.device;
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  let pluginRegistry: PluginRegistry | undefined;
  if (pluginPaths.length > 0) {
    const [{ createDefaultPluginRegistry }, { loadLocalPlugins }] = await Promise.all([
      import("./plugins/builtins.js"),
      import("./plugins/registry.js")
    ]);
    const registry = createDefaultPluginRegistry();
    try {
      await loadLocalPlugins(process.cwd(), pluginPaths, { registry });
    } catch (err: unknown) {
      fail(err, errorCode(err) === "CONFIG_INVALID" ? 2 : 1);
      return;
    }
    pluginRegistry = registry;
  }

  const { artifactsDir, cacheDir } = resolveWorkspace(process.cwd());
  const sliceArgs = splitCsvFlags(flagList(flags, "slice"));
  const slicesMod =
    sliceArgs.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0)
      ? await import("./core/slices.js")
      : null;
  const { resolvedSliceIds, invariantIds } = resolveScopeInvariantIds(contract, flags, slicesMod);

  const cacheBypassedReason = flags.cache === true && rt.vars ? "runtime_vars_present" : undefined;
  const cacheBypassNote = cacheBypassedReason
    ? `Note: replay cache bypassed (${cacheBypassedReason}) for secret safety.`
    : undefined;

  const holdouts = readHoldouts(process.cwd());
  const holdoutIds = new Set(
    [...holdouts, ...contract.invariants.filter((i) => i.holdout === true)].map((i) => i.id)
  );

  let impact: ImpactAnalysisReport | undefined;
  let impactMod: typeof import("./core/impact.js") | null = null;
  let effectiveInvariantIds = invariantIds;
  if (flags.affected === true) {
    impactMod = await import("./core/impact.js");
    const safeContractForImpact: ContractV02 = {
      ...contract,
      invariants: contract.invariants.filter((inv) => inv.holdout !== true && !holdoutIds.has(inv.id))
    };
    const changedFiles = impactMod.getGitChangedFiles(process.cwd());
    const lastReport = readLastReport(process.cwd());
    const failedIdsFromLastReport = (lastReport?.results ?? [])
      .filter((r) => r.status !== "pass" && r.status !== "skipped" && !holdoutIds.has(r.id) && !isHoldoutResultRecord(r))
      .map((r) => r.id);
    impact = impactMod.analyzeImpact(safeContractForImpact, changedFiles, {
      cwd: process.cwd(),
      previousFailedIds: failedIdsFromLastReport,
      selectAllOnEmpty: false
    });
    if (!impact.fallbackToFull) {
      if (invariantIds.length > 0) {
        const impactedSet = new Set(impact.selectedInvariantIds);
        effectiveInvariantIds = invariantIds.filter((id) => impactedSet.has(id));
      } else {
        effectiveInvariantIds = [...impact.selectedInvariantIds];
      }
      if (effectiveInvariantIds.length === 0) {
        const noImpactReport: ParityReport = {
          schemaVersion: contract.schemaVersion || SCHEMA_VERSION,
          timestamp: new Date().toISOString(),
          passed: 0,
          total: 0,
          parity: 1.0,
          compositeScore: 1.0,
          hard: { passed: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, parity: 1.0 },
          soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1.0, parity: 1.0 },
          gate: {
            passed: true,
            status: "pass",
            exitCode: 0,
            reasons: ["No impacted invariants to re-run"]
          },
          nextAction: "none",
          results: []
        };
        if (flags.pretty === true) {
          const { formatPrettyReport } = await import("./core/format.js");
          const color = Boolean(process.stdout.isTTY);
          const impactText = impactMod.formatPrettyImpact(impact, { color }).trimEnd();
          const reportText = formatPrettyReport(noImpactReport, {
            target: target || Object.entries(rt.targets ?? {}).map(([d, t]) => `${d}=${t}`).join(", "),
            contractName: contract.target.name,
            color
          }).trimEnd();
          const combined = `${impactText}\n\n${reportText}` + (cacheBypassNote ? `\n${cacheBypassNote}` : "");
          process.stdout.write(scrubOutput(combined) + "\n");
        } else {
          emit({
            ...noImpactReport,
            ...(cacheBypassedReason ? { cacheBypassedReason } : {}),
            note: "No impacted invariants to re-run",
            impact
          });
        }
        process.exitCode = 0;
        return;
      }
    }
  }

  const ctx: OracleContext = {
    target,
    ...(targetArgv ? { targetArgv } : {}),
    ...(device ? { device } : {}),
    ...(rt.targets ? { targets: rt.targets } : {}),
    ...(rt.vars ? { vars: rt.vars } : {}),
    cwd: process.cwd(),
    contract,
    artifactsDir,
    cacheDir,
    strict: flags.strict === true || cfg?.strict === true,
    ...(mode ? { mode } : {}),
    ...(wcagLevel ? { wcagLevel } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(pluginRegistry ? { pluginRegistry } : {}),
    revealHoldouts: flags["reveal-holdouts"] === true,
    useCache: flags.cache === true,
    invariantIds: effectiveInvariantIds,
    ...(headers !== undefined ? { headers } : {}),
    ...(storageState !== undefined ? { storageState } : {}),
    ...(fsDiff ? { fsDiff: true } : {}),
    ...(flags["no-fixtures"] === true ? { skipFixtures: true } : {}),
    ...(flags["allow-fixture-commands"] === true ? { allowFixtureCommands: true } : {}),
    runtimeCache: {}
  };

  const verifyStartedAt = Date.now();
  let report: ParityReport;
  try {
    report = await runWithOptionalServe(
      serveOpts,
      { cwd: process.cwd(), ...(rt.vars ? { vars: rt.vars } : {}) },
      () => verifyContract(contract, ctx, {})
    );
  } catch (err: unknown) {
    if (errorCode(err) === "CONFIG_INVALID") {
      fail(err, 2);
      return;
    }
    throw err;
  }
  const totalDurationMs = Math.max(0, Date.now() - verifyStartedAt);
  const safeReproByIndex = new Map<number, string>();
  const strictRepro = flags.strict === true;
  const resultsList = report.results || [];
  for (let i = 0; i < resultsList.length; i++) {
    const r = resultsList[i];
    if ((r.status === "fail" || r.status === "error") && !holdoutIds.has(r.id) && r.metrics?.redacted !== true) {
      const repro = buildVerifyRepro(rt, r, { strict: strictRepro, ...(mode ? { mode } : {}), ...(wcagLevel ? { wcagLevel } : {}), pluginPaths });
      r.repro = repro;
      safeReproByIndex.set(i, repro);
    }
  }

  writeLastReport(report, process.cwd());
  let sliceSummary: ReturnType<typeof import("./core/slices.js").summarizeSlices> | undefined;
  if (slicesMod && (resolvedSliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0))) {
    const updated = slicesMod.updateSliceProgress(
      contract,
      report,
      resolvedSliceIds.length > 0 ? { sliceIds: resolvedSliceIds } : {}
    );
    writeContract(updated, process.cwd(), { force: true, preserveHoldouts: true });
    sliceSummary = slicesMod.summarizeSlices(updated);
  }
  if (flags.pretty === true) {
    const [{ formatPrettyReport }, fixturesMod] = await Promise.all([
      import("./core/format.js"),
      report.fixtureSummary?.applied ? import("./core/fixtures.js") : Promise.resolve(null)
    ]);
    const color = Boolean(process.stdout.isTTY);
    const reportText = formatPrettyReport(report, {
      target: target || Object.entries(rt.targets ?? {}).map(([d, t]) => `${d}=${t}`).join(", "),
      contractName: contract.target.name,
      color,
      ...(sliceSummary ? { slices: sliceSummary } : {})
    }).trimEnd();
    const fixtureBlock =
      report.fixtureSummary?.applied && fixturesMod
        ? `\n\n${fixturesMod.formatPrettyFixtureSummary(report.fixtureSummary, { color }).trimEnd()}`
        : "";
    const combined =
      (impact && impactMod ? `${impactMod.formatPrettyImpact(impact, { color }).trimEnd()}\n\n${reportText}` : reportText) +
      fixtureBlock +
      (cacheBypassNote ? `\n${cacheBypassNote}` : "");
    process.stdout.write(scrubOutput(combined) + "\n");
  } else {
    const verbose = flags.verbose === true;
    const rawWithRepro = (report.results || []).map((r, idx) =>
      safeReproByIndex.has(idx) ? { ...r, repro: safeReproByIndex.get(idx) } : r
    );
    const outResults = verbose ? rawWithRepro : rawWithRepro.filter((r) => r.status !== "pass");
    const payload = scrubJsonValue({
      schemaVersion: report.schemaVersion,
      timestamp: report.timestamp,
      passed: report.passed,
      total: report.total,
      parity: report.parity,
      compositeScore: report.compositeScore,
      hard: report.hard,
      ...(report.soft.total > 0 || verbose ? { soft: report.soft } : {}),
      gate: report.gate,
      nextAction: report.nextAction,
      ...(report.antiCheat ? { antiCheat: report.antiCheat } : {}),
      ...(report.fixtureSummary ? { fixtureSummary: report.fixtureSummary } : {}),
      ...(cacheBypassedReason ? { cacheBypassedReason } : {}),
      ...(impact ? { impact } : {}),
      ...(sliceSummary ? { slices: sliceSummary } : {}),
      results: outResults
    });
    process.stdout.write(JSON.stringify(payload) + "\n");
  }
  process.exitCode = report.gate.exitCode;
}

async function cmdRun(flags: FlagsMap): Promise<void> {
  let cfg: VibecodeConfig | null = null;
  let mode: VerifyMode | undefined;
  let wcagLevel: WcagLevel | undefined;
  let concurrency: number | undefined;
  let pluginRegistry: PluginRegistry | undefined;
  let rt: RuntimeTargetFlags;
  let targetArgv: string[] | undefined;
  let serveOpts: ResolvedCliServeOptions | null = null;
  try {
    cfg = await loadCliConfig(flags);
    mode = await parseVerifyModeFlag(flags);
    wcagLevel = await parseWcagLevelFlag(flags);
    concurrency = await parseConcurrencyFlag(flags);
    ({ pluginRegistry } = await loadCliPluginRegistry(flags));
    ({ rt, targetArgv } = await resolveCliRuntimeTargets(flags, cfg));
    serveOpts = await resolveCliServeOptions(flags, cfg, {
      inferredWaitOn: inferWaitOnUrl(rt)
    });
  } catch (err: unknown) {
    fail(err, errorCode(err) === "CONFIG_INVALID" ? 2 : 1);
    return;
  }
  requireTargetOrMap(rt, "run");
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const maxIterations = parseIntFlag(flags, "max-iterations", 1, Number.MAX_SAFE_INTEGER, "CONTRACT_INVALID");
  let maxMinutes: number | undefined;
  if (flags["max-minutes"] !== undefined) {
    if (typeof flags["max-minutes"] !== "string" || !flags["max-minutes"].trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--max-minutes must be a positive number.");
    }
    maxMinutes = Number(flags["max-minutes"].trim());
    if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) {
      throw new VibecodeError("CONTRACT_INVALID", "--max-minutes must be a positive number.");
    }
  }
  let agent = "auto";
  if (flags.agent !== undefined) {
    if (typeof flags.agent !== "string" || !flags.agent.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--agent requires a non-empty agent specification.");
    }
    agent = flags.agent.trim();
  }
  let sourceArgv: string[] | undefined;
  let source = typeof flags.source === "string" && flags.source.trim() ? flags.source.trim() : undefined;
  if (!source && cfg?.source !== undefined) {
    if (Array.isArray(cfg.source)) {
      sourceArgv = [...cfg.source];
    }
    const { formatCommandSpecForDisplay } = await import("./core/config.js");
    source = formatCommandSpecForDisplay(cfg.source);
  }
  const domain = typeof flags.domain === "string" && flags.domain.trim() ? flags.domain.trim() : cfg?.domain;
  const device = typeof flags.device === "string" && flags.device.trim() ? flags.device.trim() : cfg?.device;
  const cliEnv = parseEnvFlags(flags);
  const env = cfg?.env || cliEnv ? { ...(cfg?.env || {}), ...(cliEnv || {}) } : undefined;
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  const noDefaultProbes = flags["no-default-probes"] === true || cfg?.noDefaultProbes === true;
  const probes: Array<string | string[] | ProbeSpec> = flagList(flags, "probe").filter(
    (p): p is string => typeof p === "string"
  );
  if (flags.probes !== undefined) {
    const parsedProbes = readJsonFlagFile(flags, "probes", { errorCode: "CONTRACT_INVALID" });
    if (!Array.isArray(parsedProbes)) {
      throw new VibecodeError("CONTRACT_INVALID", "--probes file must contain a JSON array");
    }
    for (const p of parsedProbes) probes.push(p as string | string[] | ProbeSpec);
  }
  if (probes.length === 0 && Array.isArray(cfg?.probes)) {
    for (const p of cfg.probes) probes.push(p);
  }
  const sliceIds = splitCsvFlags(flagList(flags, "slice"));
  const dryRun = flags["dry-run"] === true;
  const { runClosedLoop } = await import("./core/run.js");
  const executeRun = () =>
    runClosedLoop({
      ...(rt.target ? { target: rt.target } : {}),
      ...(targetArgv ? { targetArgv } : {}),
      ...(rt.targets ? { targets: rt.targets } : {}),
      ...(rt.vars ? { vars: rt.vars } : {}),
      ...(mode ? { mode } : {}),
      ...(wcagLevel ? { wcagLevel } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(pluginRegistry ? { pluginRegistry } : {}),
      ...(flags["no-fixtures"] === true ? { skipFixtures: true } : {}),
      ...(flags["allow-fixture-commands"] === true ? { allowFixtureCommands: true } : {}),
      cwd: process.cwd(),
      ...(source ? { source } : {}),
      ...(sourceArgv ? { sourceArgv } : {}),
      ...(probes.length > 0 ? { probes } : {}),
      ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
      ...(device ? { device } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(fsDiff ? { fsDiff: true } : {}),
      ...(cfg?.timeoutMs !== undefined ? { ingestTimeoutMs: cfg.timeoutMs } : {}),
      ...(domain ? { domain } : {}),
      agent,
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(maxMinutes !== undefined ? { maxMinutes } : {}),
      ...(sliceIds.length > 0 ? { sliceIds } : {}),
      strict: flags.strict === true || cfg?.strict === true,
      dryRun,
      forceIngest: flags.force === true,
      ...(flags.cache === true ? { useCache: true } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(storageState !== undefined ? { storageState } : {})
    });
  let result: Awaited<ReturnType<typeof runClosedLoop>>;
  try {
    result = !dryRun
      ? await runWithOptionalServe(
          serveOpts,
          { cwd: process.cwd(), ...(rt.vars ? { vars: rt.vars } : {}) },
          executeRun
        )
      : await executeRun();
  } catch (err: unknown) {
    if (errorCode(err) === "CONFIG_INVALID") {
      fail(err, 2);
      return;
    }
    throw err;
  }
  if (flags.pretty === true) {
    const { formatPrettyRun } = await import("./core/format.js");
    process.stdout.write(
      scrubOutput(
        formatPrettyRun(result, {
          color: Boolean(process.stdout.isTTY)
        })
      ) + "\n"
    );
  } else {
    emit({
      command: "run",
      ...result
    });
  }
  process.exitCode = result.ok ? 0 : result.stoppedReason === "adapter_missing" ? 2 : 1;
}

function loadHoldoutMap(
  readContractFn: typeof import("./core/store.js").readContract,
  readHoldoutsFn: typeof import("./core/store.js").readHoldouts,
  cwd: string
): Map<string, Invariant> {
  let contract: ContractV02 | null = null;
  try {
    contract = readContractFn(cwd);
  } catch (err: unknown) {
    if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
  }
  const holdouts = readHoldoutsFn(cwd);
  const holdoutById = new Map<string, Invariant>();
  for (const h of holdouts) holdoutById.set(h.id, h);
  if (contract) {
    for (const inv of contract.invariants) {
      if (inv.holdout === true && !holdoutById.has(inv.id)) holdoutById.set(inv.id, inv);
    }
  }
  return holdoutById;
}

function sanitizeDiffResult(
  result: InvariantResult,
  holdoutById: ReadonlyMap<string, Invariant>,
  revealHoldouts: boolean,
  redactHoldoutResultFn: typeof import("./core/parity.js").redactHoldoutResult,
  redactSensitiveTextFn: typeof import("./core/security.js").redactSensitiveText
): InvariantResult {
  if (revealHoldouts) return sanitizeReportResult(result);
  const holdoutInv = holdoutById.get(result.id);
  const isHoldout = Boolean(holdoutInv) || isHoldoutResultRecord(result);
  if (!isHoldout) return sanitizeReportResult(result);
  if (result.status === "pass" || result.status === "skipped") {
    return {
      id: result.id,
      type: result.type,
      severity: result.severity,
      status: result.status,
      score: result.score,
      metrics: { redacted: true, holdout: true },
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
    };
  }
  if (holdoutInv && (result.status === "fail" || result.status === "error")) {
    const redacted = redactHoldoutResultFn({ ...holdoutInv, holdout: true }, result, false);
    const firstFailure =
      Array.isArray(redacted.failures) && typeof redacted.failures[0] === "string" ? redacted.failures[0] : "";
    const safeFailures =
      firstFailure && !/\[REDACTED_VAULT(?:_PATH)?\]/.test(firstFailure)
        ? [firstFailure]
        : ["Holdout invariant failed (expected details redacted)"];
    return {
      ...redacted,
      failures: safeFailures,
      metrics: { ...(redacted.metrics ?? {}), redacted: true, holdout: true }
    };
  }
  const rawHint =
    holdoutInv && typeof holdoutInv.holdoutHint === "string"
      ? redactSensitiveTextFn(holdoutInv.holdoutHint).trim()
      : "";
  const safeHint = rawHint && !/\[REDACTED_VAULT(?:_PATH)?\]/.test(rawHint) ? rawHint : "";
  const safeFailures =
    safeHint
      ? [safeHint]
      : result.metrics?.redacted === true &&
          Array.isArray(result.failures) &&
          typeof result.failures[0] === "string" &&
          result.failures[0].trim() &&
          !/\.vibecode-vault|holdouts?(?:-[a-f0-9]+)?\.json/i.test(result.failures[0]) &&
          !/\[REDACTED_VAULT(?:_PATH)?\]/.test(redactSensitiveTextFn(result.failures[0].trim()))
        ? [redactSensitiveTextFn(result.failures[0].trim())]
        : ["Holdout invariant failed (expected details redacted)"];
  return {
    id: result.id,
    type: result.type,
    severity: result.severity,
    status: result.status,
    score: result.status === "warn" ? result.score : 0,
    failures: safeFailures,
    metrics: {
      ...(result.metrics?.exitCode !== undefined ? { exitCode: result.metrics.exitCode } : {}),
      redacted: true,
      holdout: true
    },
    ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
  };
}

function sanitizeReportForDisplay(
  report: ParityReport,
  holdoutById: ReadonlyMap<string, Invariant>,
  revealHoldouts: boolean,
  redactHoldoutResultFn: typeof import("./core/parity.js").redactHoldoutResult,
  redactSensitiveTextFn: typeof import("./core/security.js").redactSensitiveText
): ParityReport {
  return {
    ...report,
    ...(typeof report.timestamp === "string" ? { timestamp: redactSensitiveTextFn(report.timestamp) } : {}),
    ...(report.gate
      ? {
          gate: {
            ...report.gate,
            reasons: Array.isArray(report.gate.reasons)
              ? report.gate.reasons.map((r) => redactSensitiveTextFn(r))
              : report.gate.reasons
          }
        }
      : {}),
    ...(report.antiCheat
      ? {
          antiCheat: {
            ...report.antiCheat,
            reasons: Array.isArray(report.antiCheat.reasons)
              ? report.antiCheat.reasons.map((r) => redactSensitiveTextFn(r))
              : report.antiCheat.reasons
          }
        }
      : {}),
    results: (report.results || []).map((r) =>
      sanitizeDiffResult(r, holdoutById, revealHoldouts, redactHoldoutResultFn, redactSensitiveTextFn)
    )
  };
}

const SINGLE_COMPARE_VALUE_FLAGS = [
  "ref",
  "source",
  "target",
  "domain",
  "name",
  "config",
  "mode",
  "wcag-level",
  "concurrency",
  "crawl-depth",
  "base-url",
  "storage-state",
  "flow",
  "endpoints",
  "probes",
  "serve",
  "wait-on",
  "serve-timeout"
];

async function cmdCompare(flags: FlagsMap): Promise<void> {
  for (const key of SINGLE_COMPARE_VALUE_FLAGS) {
    if (Array.isArray(flags[key])) {
      throw new VibecodeError("CONFIG_INVALID", `--${key} cannot be specified more than once.`);
    }
  }

  const cfg = await loadCliConfig(flags);
  const [{ formatCommandSpecForDisplay }, { compareLiveTargets, formatPrettyCompare, parseNormalizeModes }] =
    await Promise.all([import("./core/config.js"), import("./core/compare.js")]);

  const cliRef =
    flags.ref !== undefined
      ? parseOptionalStringFlag(flags, "ref")
      : flags.source !== undefined
        ? parseOptionalStringFlag(flags, "source")
        : undefined;
  const cfgSource = !cliRef && cfg?.source !== undefined ? cfg.source : undefined;
  const refArgv = Array.isArray(cfgSource) ? [...cfgSource] : undefined;
  const rawRef = cliRef || (cfgSource !== undefined ? formatCommandSpecForDisplay(cfgSource) : "");

  if (flags.target !== undefined) {
    parseOptionalStringFlag(flags, "target");
  }
  const { rt, targetArgv } = await resolveCliRuntimeTargets(flags, cfg);

  if (!rawRef && !refArgv) {
    throw new VibecodeError("TARGET_MISSING", 'Missing --ref "<command-or-url>" for live comparison.');
  }
  if (!rt.target && !targetArgv && !rt.targets) {
    throw new VibecodeError(
      "TARGET_MISSING",
      'Missing --target "<command-or-url>" (or --target-map <domain=target>) for live comparison.'
    );
  }

  const domain = parseOptionalStringFlag(flags, "domain") ?? cfg?.domain;
  const name = parseOptionalStringFlag(flags, "name") ?? cfg?.name;
  const baseUrl = parseOptionalStringFlag(flags, "base-url") ?? cfg?.baseUrl;
  const device = parseOptionalStringFlag(flags, "device") ?? cfg?.device;
  const cliEnv = parseEnvFlags(flags);
  const env = cfg?.env || cliEnv ? { ...(cfg?.env || {}), ...(cliEnv || {}) } : undefined;
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  const noDefaultProbes = flags["no-default-probes"] === true || cfg?.noDefaultProbes === true;
  const mode = await parseVerifyModeFlag(flags);
  const wcagLevel = await parseWcagLevelFlag(flags);
  const concurrency = await parseConcurrencyFlag(flags);

  const rawNormalizeList = flagList(flags, "normalize");
  for (const entry of rawNormalizeList) {
    if (typeof entry !== "string") {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "--normalize requires a comma-separated mode list (crlf, ansi, timestamps, paths, trim)."
      );
    }
  }
  const normalizeModes =
    rawNormalizeList.length > 0 ? parseNormalizeModes(rawNormalizeList as string[]) : [];

  const probes: Array<string | string[] | ProbeSpec> = [];
  for (const entry of flagList(flags, "probe")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--probe requires a non-empty argument string.");
    }
    probes.push(entry);
  }
  if (flags.probes !== undefined) {
    const parsed = readJsonFlagFile(flags, "probes", { errorCode: "CONFIG_INVALID", missingErrorCode: "NOT_FOUND" });
    if (!Array.isArray(parsed)) {
      throw new VibecodeError("CONFIG_INVALID", "--probes file must contain a JSON array");
    }
    for (const p of parsed) probes.push(p as string | string[] | ProbeSpec);
  }
  if (probes.length === 0 && Array.isArray(cfg?.probes)) {
    for (const p of cfg.probes) probes.push(p);
  }

  const routes: Array<string | WebRouteOption> = [];
  for (const entry of flagList(flags, "route")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--route requires a non-empty route path.");
    }
    routes.push(entry);
  }
  const holdoutRoutes: string[] = [];
  for (const entry of flagList(flags, "holdout-route")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "--holdout-route requires a non-empty route path.");
    }
    holdoutRoutes.push(entry);
  }

  const crawlDepth = parseIntFlag(flags, "crawl-depth", 1, 3, "CONFIG_INVALID");

  const flow = readFlowFlagFile(flags, { errorCode: "CONFIG_INVALID", missingErrorCode: "NOT_FOUND" });

  let endpoints: Array<string | ApiEndpointOption> | null | undefined;
  if (flags.endpoints !== undefined) {
    const parsed = readJsonFlagFile(flags, "endpoints", { errorCode: "CONFIG_INVALID", missingErrorCode: "NOT_FOUND" });
    const parsedObj = isPlainObjectSafe(parsed) ? parsed : null;
    if (!Array.isArray(parsed) && !(parsedObj && Array.isArray(parsedObj.endpoints))) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "--endpoints file must contain a JSON array or an object with an endpoints array"
      );
    }
    endpoints = Array.isArray(parsed)
      ? (parsed as Array<string | ApiEndpointOption>)
      : (parsedObj!.endpoints as Array<string | ApiEndpointOption>);
  }

  const { pluginRegistry } = await loadCliPluginRegistry(flags);

  const save = flags.save === true;
  const force = flags.force === true;
  if (save && !force) {
    const { resolveWorkspace } = await import("./core/store.js");
    if (fs.existsSync(resolveWorkspace(process.cwd()).contractPath)) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`
      );
    }
  }

  const serveOpts = await resolveCliServeOptions(flags, cfg, {
    inferredWaitOn: inferWaitOnUrl(rt)
  });

  const result = await runWithOptionalServe(
    serveOpts,
    { cwd: process.cwd(), ...(rt.vars ? { vars: rt.vars } : {}) },
    () =>
      compareLiveTargets(
        {
          ...(rawRef ? { ref: rawRef } : {}),
          ...(refArgv ? { refArgv } : {}),
          ...(rt.target ? { target: rt.target } : {}),
          ...(targetArgv ? { targetArgv } : {}),
          ...(rt.targets ? { targets: rt.targets } : {}),
          ...(domain ? { domain } : {}),
          ...(name ? { name } : {}),
          cwd: process.cwd(),
          ...(probes.length > 0 ? { probes } : {}),
          ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
          ...(device ? { device } : {}),
          ...(routes.length > 0 ? { routes } : {}),
          ...(crawlDepth !== undefined ? { crawlDepth } : {}),
          ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
          ...(flow !== undefined ? { flow } : {}),
          ...(endpoints !== undefined ? { endpoints } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(env ? { env } : {}),
          ...(fsDiff ? { fsDiff: true } : {}),
          ...(headers ? { headers } : {}),
          ...(storageState ? { storageState } : {}),
          ...(rt.vars ? { vars: rt.vars } : {}),
          ...(normalizeModes.length > 0 ? { normalize: normalizeModes } : {}),
          ...(mode ? { mode } : {}),
          ...(wcagLevel ? { wcagLevel } : {}),
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(pluginRegistry ? { pluginRegistry } : {}),
          strict: flags.strict === true || cfg?.strict === true,
          revealHoldouts: flags["reveal-holdouts"] === true,
          save,
          force,
          noSpec: flags["no-spec"] === true,
          noReport: flags["no-report"] === true
        },
        cfg?.timeoutMs !== undefined ? { ingestDeps: { timeoutMs: cfg.timeoutMs } } : {}
      )
  );

  if (flags.pretty === true) {
    process.stdout.write(
      scrubOutput(formatPrettyCompare(result, { color: Boolean(process.stdout.isTTY) })) + "\n"
    );
  } else {
    const verbose = flags.verbose === true;
    emit({
      ...result,
      results: verbose ? result.results : result.results.filter((r) => r.status !== "pass")
    });
  }
  process.exitCode =
    result.gate.status === "incomplete"
      ? 2
      : result.gate.passed
        ? 0
        : 1;
}

function parseOptionalStringFlag(flags: FlagsMap, flagName: string): string | undefined {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} requires a non-empty value.`);
  }
  return raw.trim();
}

async function cmdLock(flags: FlagsMap): Promise<void> {
  const cwd = process.cwd();
  const cfg = await loadCliConfig(flags);
  if (flags.check === true) {
    await resolveCliServeOptions(flags, cfg, {});
    const { checkLockStatus, formatPrettyLockCheck } = await import("./discovery/lock.js");
    const status = checkLockStatus(cwd);
    if (flags.pretty === true) {
      process.stdout.write(formatPrettyLockCheck(status, { color: Boolean(process.stdout.isTTY) }) + "\n");
    } else {
      emit(status);
    }
    process.exitCode = !status.exists ? 2 : status.valid && !status.contractTampered ? 0 : 1;
    return;
  }

  const { formatCommandSpecForDisplay } = await import("./core/config.js");

  const cliSource = parseOptionalStringFlag(flags, "source");
  const cfgSource = !cliSource && cfg?.source !== undefined ? cfg.source : undefined;
  const sourceArgv = Array.isArray(cfgSource) ? [...cfgSource] : undefined;
  const source = cliSource || (cfgSource !== undefined ? formatCommandSpecForDisplay(cfgSource) : undefined);

  const domain = parseOptionalStringFlag(flags, "domain") ?? cfg?.domain;

  const cliTarget = parseOptionalStringFlag(flags, "target");
  const cfgTarget = !cliTarget && cfg?.target !== undefined ? cfg.target : undefined;
  const targetArgv = Array.isArray(cfgTarget) ? [...cfgTarget] : undefined;
  const target = cliTarget || (cfgTarget !== undefined ? formatCommandSpecForDisplay(cfgTarget) : undefined);

  const name = parseOptionalStringFlag(flags, "name") ?? cfg?.name;
  const baseUrl = parseOptionalStringFlag(flags, "base-url") ?? cfg?.baseUrl;
  const device = parseOptionalStringFlag(flags, "device") ?? cfg?.device;
  const cliEnv = parseEnvFlags(flags);
  const env = cfg?.env || cliEnv ? { ...(cfg?.env || {}), ...(cliEnv || {}) } : undefined;
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  const noDefaultProbes = flags["no-default-probes"] === true || cfg?.noDefaultProbes === true;

  const probes: Array<string | string[] | ProbeSpec> = flagList(flags, "probe").filter((p): p is string => typeof p === "string");
  if (flags.probes !== undefined) {
    const parsed = readJsonFlagFile(flags, "probes", { errorCode: "CONTRACT_INVALID" });
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--probes file must contain a JSON array");
    for (const p of parsed) probes.push(p as string | string[] | ProbeSpec);
  }
  if (probes.length === 0 && Array.isArray(cfg?.probes)) {
    for (const p of cfg.probes) probes.push(p);
  }

  const routes: Array<string | WebRouteOption> = flagList(flags, "route").filter((r): r is string => typeof r === "string");
  const flow = readFlowFlagFile(flags, { errorCode: "CONTRACT_INVALID" });

  let endpoints: Array<string | ApiEndpointOption> | null | undefined;
  if (flags.endpoints !== undefined) {
    const parsed = readJsonFlagFile(flags, "endpoints", { errorCode: "CONTRACT_INVALID" });
    const parsedObj = isPlainObjectSafe(parsed) ? parsed : null;
    endpoints = Array.isArray(parsed)
      ? (parsed as Array<string | ApiEndpointOption>)
      : (parsedObj && Array.isArray(parsedObj.endpoints) ? (parsedObj.endpoints as Array<string | ApiEndpointOption>) : []);
  }

  const crawlDepth = parseIntFlag(flags, "crawl-depth", 1, 3, "CONTRACT_INVALID");

  const holdoutRoutes = flagList(flags, "holdout-route").filter((r): r is string => typeof r === "string");

  const serveOpts = await resolveCliServeOptions(flags, cfg, {
    inferredWaitOn: inferWaitOnUrl({ target }, [source, baseUrl])
  });

  const [{ lockProject, formatPrettyLock, resolveLockPath }, { resolveWorkspace }] = await Promise.all([
    import("./discovery/lock.js"),
    import("./core/store.js")
  ]);

  if (flags.force !== true) {
    const lockFilePath = resolveLockPath(cwd);
    const contractFilePath = resolveWorkspace(cwd).contractPath;
    if (fs.existsSync(lockFilePath) || fs.existsSync(contractFilePath)) {
      const existing = fs.existsSync(lockFilePath) ? ".vibecode/lock.json" : CONTRACT_FILE;
      const conflictErr = new VibecodeError(
        "CONFIG_INVALID",
        `Refactor lock or contract already exists at ${existing}. Use --force to overwrite.`
      );
      process.stderr.write(JSON.stringify(scrubJsonValue({ error: toDiagnostic(conflictErr) })) + "\n");
      process.exitCode = 1;
      return;
    }
  }

  const holdoutProbes: Array<string | string[] | ProbeSpec> = [];
  if (flags["holdout-probes"] !== undefined) {
    const parsed = readJsonFlagFile(flags, "holdout-probes", { errorCode: "CONTRACT_INVALID" });
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--holdout-probes file must contain a JSON array");
    for (const p of parsed) holdoutProbes.push(p as string | string[] | ProbeSpec);
  }

  const lockOptions: LockProjectOptions = {
    cwd,
    ...(source ? { source } : {}),
    ...(sourceArgv ? { sourceArgv } : {}),
    ...(domain ? { domain } : {}),
    ...(target ? { target } : {}),
    ...(targetArgv ? { targetArgv } : {}),
    ...(name ? { name } : {}),
    force: flags.force === true,
    strict: flags.strict === true || cfg?.strict === true,
    noSpec: flags["no-spec"] === true,
    noVerify: flags["no-verify"] === true,
    ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
    ...(flags["allow-degraded"] === true ? { allowDegraded: true } : {}),
    ...(probes.length > 0 ? { probes } : {}),
    ...(holdoutProbes.length > 0 ? { holdoutProbes } : {}),
    ...(routes.length > 0 ? { routes } : {}),
    ...(flow !== undefined ? { flow } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(storageState !== undefined ? { storageState } : {}),
    ...(fsDiff ? { fsDiff: true } : {}),
    ...(crawlDepth !== undefined ? { crawlDepth } : {}),
    ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
    ...(env !== undefined ? { env } : {})
  };

  const result = await runWithOptionalServe(serveOpts, { cwd }, () =>
    lockProject(lockOptions, {
      ...(cfg?.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {})
    })
  );
  if (flags.pretty === true) {
    process.stdout.write(formatPrettyLock(result, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    const verbose = flags.verbose === true;
    const { baselineReport, ...rest } = result;
    emit({
      ...rest,
      ...(baselineReport
        ? verbose
          ? { baselineReport }
          : {
              baselineSummary: {
                passed: baselineReport.passed,
                total: baselineReport.total,
                gate: baselineReport.gate,
                failures: (baselineReport.results || []).filter((r) => r.status !== "pass")
              }
            }
        : {})
    });
  }
  process.exitCode = result.ok ? 0 : 1;
}

async function cmdRecord(flags: FlagsMap): Promise<void> {
  const cfg = await loadCliConfig(flags);
  const varEntries: string[] = [];
  for (const entry of flagList(flags, "var")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--var requires a non-empty KEY=VALUE string.");
    }
    varEntries.push(entry);
  }
  let vars: Record<string, string>;
  try {
    vars = parseRuntimeVarEntries(varEntries, process.env as Record<string, string | undefined>);
  } catch (err: unknown) {
    fail(err, 2);
    return;
  }
  if (Object.keys(vars).length > 0) {
    outputRuntimeVars = vars;
  }

  const rawUpstream = flags.upstream;
  if (rawUpstream === undefined) {
    throw new VibecodeError("TARGET_MISSING", "Missing --upstream <url> for record.");
  }
  if (Array.isArray(rawUpstream)) {
    throw new VibecodeError("CONTRACT_INVALID", "--upstream cannot be specified more than once.");
  }
  if (typeof rawUpstream !== "string" || !rawUpstream.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", "--upstream requires a non-empty http:// or https:// URL.");
  }

  const port = parseIntFlag(flags, "port", 0, 65535, "CONTRACT_INVALID");

  let outPath: string | undefined;
  const rawOut = flags.out;
  if (rawOut !== undefined) {
    if (Array.isArray(rawOut)) {
      throw new VibecodeError("CONTRACT_INVALID", "--out cannot be specified more than once.");
    }
    if (typeof rawOut !== "string" || !rawOut.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--out requires a non-empty file path.");
    }
    outPath = rawOut;
  }

  const {
    MAX_RECORD_REQUESTS,
    formatPrettyRecordProxy,
    normalizeRoutePrefixes,
    resolveSafeRecordOutPath,
    startRecordingProxy,
    validateUpstreamUrl
  } = await import("./core/record-proxy.js");

  const maxRequests = parseIntFlag(flags, "max-requests", 1, MAX_RECORD_REQUESTS, "CONTRACT_INVALID");

  let maxMinutes: number | undefined;
  const rawMaxMinutes = flags["max-minutes"];
  if (rawMaxMinutes !== undefined) {
    if (Array.isArray(rawMaxMinutes)) {
      throw new VibecodeError("CONTRACT_INVALID", "--max-minutes cannot be specified more than once.");
    }
    if (typeof rawMaxMinutes !== "string" || !rawMaxMinutes.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--max-minutes must be a positive number <= 1440.");
    }
    maxMinutes = Number(rawMaxMinutes.trim());
    if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || maxMinutes > 1440) {
      throw new VibecodeError("CONTRACT_INVALID", "--max-minutes must be > 0 and <= 1440.");
    }
  }

  let name: string | undefined;
  const rawName = flags.name;
  if (rawName !== undefined) {
    if (Array.isArray(rawName)) {
      throw new VibecodeError("CONTRACT_INVALID", "--name cannot be specified more than once.");
    }
    if (typeof rawName !== "string" || !rawName.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--name requires a non-empty string.");
    }
    name = rawName.trim();
  }

  const rawRoutes: string[] = [];
  for (const entry of flagList(flags, "route")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--route requires a non-empty path prefix.");
    }
    rawRoutes.push(entry);
  }
  const routePrefixes = rawRoutes.length > 0 ? normalizeRoutePrefixes(rawRoutes) : undefined;

  const redactHeaders: string[] = [];
  for (const entry of flagList(flags, "redact-header")) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--redact-header requires a non-empty header name.");
    }
    redactHeaders.push(entry.trim());
  }

  const cwd = process.cwd();
  const sanitizedUpstreamUrl = validateUpstreamUrl(rawUpstream).toString();
  resolveSafeRecordOutPath(outPath, cwd);

  const serveOpts = await resolveCliServeOptions(flags, cfg, {
    inferredWaitOn: inferWaitOnUrl(undefined, [sanitizedUpstreamUrl])
  });

  const dryRun = flags["dry-run"] === true;
  const noSpec = flags["no-spec"] === true;
  const strict = flags.strict === true || cfg?.strict === true;
  const pretty = flags.pretty === true;

  const recordOptions: RecordProxyOptions = {
    upstream: rawUpstream,
    cwd,
    ...(port !== undefined ? { port } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    ...(maxMinutes !== undefined ? { maxMinutes } : {}),
    ...(routePrefixes !== undefined ? { routePrefixes } : {}),
    ...(redactHeaders.length > 0 ? { redactHeaders } : {}),
    ...(Object.keys(vars).length > 0 ? { vars } : {}),
    ...(name !== undefined ? { name } : {}),
    noSpec,
    dryRun,
    strict
  };

  const executeRecord = async (): Promise<RecordProxySummary> => {
    const handle = await startRecordingProxy(recordOptions);
    if (dryRun) {
      return handle.finished;
    }
    process.stderr.write(scrubOutput(`[RECORD PROXY] listening on ${handle.url} -> ${handle.upstream}\n`));
    const onSignal = (): void => {
      void handle.close("signal").catch(() => {});
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      return await handle.finished;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  };

  const summary = !dryRun
    ? await runWithOptionalServe(
        serveOpts,
        { cwd, ...(Object.keys(vars).length > 0 ? { vars } : {}) },
        executeRecord
      )
    : await executeRecord();

  if (pretty) {
    process.stdout.write(scrubOutput(formatPrettyRecordProxy(summary, { color: Boolean(process.stdout.isTTY) })) + "\n");
  } else {
    const compactExchanges = summary.exchanges.map((ex) => ({
      id: ex.id,
      startedDateTime: ex.startedDateTime,
      durationMs: ex.durationMs,
      method: ex.method,
      url: ex.url,
      pathname: ex.pathname,
      status: ex.status,
      mimeType: ex.mimeType,
      requestBytes: ex.requestBodySize,
      responseBytes: ex.responseBodySize,
      ...(ex.requestBodyTruncated ? { requestBodyTruncated: true } : {}),
      ...(ex.responseBodyTruncated ? { responseBodyTruncated: true } : {})
    }));
    emit({ command: "record", ...summary, exchanges: compactExchanges });
  }
  process.exitCode = summary.ok ? 0 : 1;
}

async function cmdDiagnose(flags: FlagsMap): Promise<void> {
  const [
    { readContract, readHoldouts, readLastReport },
    { redactHoldoutResult },
    { redactSensitiveText },
    { diagnoseReport, formatPrettyDiagnosis }
  ] = await Promise.all([
    import("./core/store.js"),
    import("./core/parity.js"),
    import("./core/security.js"),
    import("./diagnostics/diagnose.js")
  ]);
  const lastReport = readLastReport(process.cwd());
  if (!lastReport) {
    throw new VibecodeError("NOT_FOUND", "No .vibecode/last-report.json found. Run 'vibecode-anything verify' first.");
  }
  let contract: ContractV02 | undefined;
  try {
    contract = readContract(process.cwd());
  } catch (err: unknown) {
    if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
  }
  const holdoutById = loadHoldoutMap(readContract, readHoldouts, process.cwd());
  const safeLastReport = sanitizeReportForDisplay(lastReport, holdoutById, false, redactHoldoutResult, redactSensitiveText);
  if (typeof flags.invariant === "string" && flags.invariant.trim()) {
    const wantId = flags.invariant.trim();
    const match = (safeLastReport.results || []).find((r) => r.id === wantId);
    if (!match) throw new VibecodeError("NOT_FOUND", `Invariant not found in last report: ${wantId}`);
    emit({ command: "diagnose", ...match });
    process.exitCode = match.status === "pass" ? 0 : 1;
    return;
  }
  const safeContract: ContractV02 | undefined = contract
    ? {
        ...contract,
        invariants: contract.invariants.filter((inv) => inv.holdout !== true && !holdoutById.has(inv.id)),
        ...(Array.isArray(contract.slices)
          ? {
              slices: contract.slices.map((s) => ({
                ...s,
                invariantIds: s.invariantIds.filter((id) => !holdoutById.has(id))
              }))
            }
          : {})
      }
    : undefined;
  const diagnosis = await diagnoseReport(safeLastReport, {
    ...(safeContract ? { contract: safeContract } : {}),
    cwd: process.cwd()
  });
  if (flags.brief === true) {
    process.stdout.write(diagnosis.repairBrief + "\n");
  } else if (flags.pretty === true) {
    process.stdout.write(formatPrettyDiagnosis(diagnosis, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    emit({ command: "diagnose", ...diagnosis });
  }
  process.exitCode = !diagnosis.ok || (flags.strict === true && diagnosis.totalDiagnosed > 0) ? 1 : 0;
}

const SUBCOMMAND_HELP: Record<string, string> = {
  ingest: "ingest --source <ref> [--domain <cli|test|mcp|api|stream|web|repo>] [--probes <file>] [--holdout-probes <file>] [--route <path>] [--holdout-route <path>] [--crawl-depth <1-3>] [--flow <file>] [--endpoints <file>] [--from-har <file>] [--from-commands <file>] [--header <K:V>] [--env <K=V>] [--fs-diff] [--no-default-probes] [--no-spec] [--allow-degraded] [--force]",
  record: "record --upstream <url> [--port <n>] [--out <file.har>] [--max-requests <n>] [--max-minutes <m>] [--route <prefix>] [--redact-header <name>] [--var <K=V>] [--no-spec] [--dry-run] [--strict] [--serve <cmd>] [--wait-on <url>]",
  lock: "lock [--source <ref>] [--domain <d>] [--target <cmd-or-url>] [--probes <file>] [--holdout-probes <file>] [--route <path>] [--endpoints <file>] [--flow <file>] [--fs-diff] [--no-verify] [--no-spec] [--check] [--force] [--verbose] [--pretty]",
  verify: "verify --target <cmd-or-url> [--target-map <d=t>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--invariant <id>] [--slice <id>] [--affected] [--fs-diff] [--strict] [--cache] [--var <K=V>] [--header <K:V>] [--plugin <file>] [--reveal-holdouts] [--verbose] [--pretty] [--serve <cmd>] [--wait-on <url>]",
  compare: "compare --ref <cmd-or-url> --target <cmd-or-url> [--domain <d>] [--probes <file>] [--route <path>] [--endpoints <file>] [--flow <file>] [--normalize <crlf,ansi,timestamps,paths,trim,ids,uuids>] [--mode <m>] [--concurrency <1-8>] [--fs-diff] [--strict] [--save] [--force] [--verbose] [--pretty]",
  run: "run --target <cmd-or-url> [--source <ref>] [--domain <d>] [--agent <auto|claude|codex|agy|opencode|mock:script>] [--max-iterations <n>] [--max-minutes <m>] [--mode <m>] [--concurrency <1-8>] [--slice <id>] [--strict] [--dry-run] [--force] [--pretty]",
  diagnose: "diagnose [--brief] [--invariant <id>] [--strict] [--pretty]",
  setup: "setup [--clients auto|all|claude-code,cursor,antigravity,codex,opencode,windsurf,cline] [--scope project|global] [--update] [--local] [--dry-run] [--antigravity-dir <dir>]",
  mcp: "mcp  (starts stdio JSON-RPC 2.0 server with 6 core tools)"
};

function cmdHelp(subcommand?: string): void {
  if (subcommand && SUBCOMMAND_HELP[subcommand]) {
    process.stdout.write(`vibecode-anything v${VERSION}\nUsage: vibecode-anything ${SUBCOMMAND_HELP[subcommand]}\n`);
    return;
  }
  process.stdout.write(
    `vibecode-anything v${VERSION} — zero-dep agent-first differential verification gate\n\n` +
      `Domains: cli (script), test, mcp, api (OpenAPI/HAR), stream (SSE/NDJSON/WS), web (CDP), repo\n\n` +
      `Commands (9):\n` +
      `  ingest     Probe reference -> .vibecode/contract.json + external vault holdouts\n` +
      `  record     Live HTTP/SSE/NDJSON recording proxy -> HAR + contract + holdouts\n` +
      `  lock       Snapshot baseline + SHA-256 lock.json (--check detects tamper/drift)\n` +
      `  verify     Run differential oracle (compact JSON; --verbose for passing results)\n` +
      `  compare    Zero-residue live A/B comparison (--save to persist contract)\n` +
      `  run        Closed-loop autonomous agent build & verify loop\n` +
      `  diagnose   Triage .vibecode/last-report.json (--brief or --invariant <id>)\n` +
      `  setup      Register MCP server + SKILL.md for coding agents\n` +
      `  mcp        Start stdio JSON-RPC 2.0 MCP server (6 tools)\n\n` +
      `Meta: --version | -v, <command> --help | -h\n` +
      `Exits: 0 pass | 1 fail / antiCheat / tamper | 2 incomplete / invalid input\n`
  );
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));
  try {
    if (command === "--version" || command === "-v") {
      process.stdout.write(`vibecode-anything v${VERSION}\n`);
      return;
    }
    if (flags.help === true || flags.h === true || command === "help" || command === "--help" || command === "-h" || positionals.includes("-h")) {
      const targetSub = command === "help" ? positionals[0] : command;
      cmdHelp(targetSub && SUBCOMMAND_HELP[targetSub] ? targetSub : undefined);
      return;
    }
    if (command === "ingest") await cmdIngest(flags);
    else if (command === "record") await cmdRecord(flags);
    else if (command === "lock") await cmdLock(flags);
    else if (command === "verify") await cmdVerify(flags);
    else if (command === "compare") await cmdCompare(flags);
    else if (command === "run") await cmdRun(flags);
    else if (command === "diagnose") await cmdDiagnose(flags);
    else if (command === "mcp") {
      const { createMcpServer } = await import("./mcp/server.js");
      const server = createMcpServer({ cwd: process.cwd() });
      server.start();
      return;
    } else if (command === "setup") {
      const { runSetup } = await import("./setup/index.js");
      const updateMode = flags.update === true;
      const explicitScope = typeof flags.scope === "string" ? flags.scope : undefined;
      const report = await runSetup({
        clients: flagList(flags, "clients").filter((c): c is string => typeof c === "string"),
        ...(explicitScope !== undefined ? { scope: explicitScope } : !updateMode ? { scope: "project" } : {}),
        local: flags.local === true,
        dryRun: flags["dry-run"] === true,
        update: updateMode,
        antigravityDir: typeof flags["antigravity-dir"] === "string" ? flags["antigravity-dir"] : undefined,
        cwd: process.cwd()
      });
      emit(report);
    } else {
      process.stderr.write(`Unknown command: ${command}\n\n`);
      cmdHelp();
      process.exitCode = 2;
    }
  } catch (err: unknown) {
    fail(err);
  }
}

main();

