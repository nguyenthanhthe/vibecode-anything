#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorCode, toDiagnostic } from "./core/errors.js";
import {
  ANSI,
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
  resolvePathViaExistingAncestor,
  styleAnsi
} from "./core/security.js";
import { parseRuntimeVarEntries, parseTargetMapEntries, redactRuntimeVars, type TargetMap } from "./core/target-map.js";
import type { ProjectDiscoveryReport } from "./discovery/discover.js";
import type { LockDiscoverHint, LockProjectOptions } from "./discovery/lock.js";
import type { TestExportFormat } from "./core/test-exporter.js";
import type { OpenApiExportFormat } from "./core/openapi-export.js";
import type { HttpExportFormat } from "./core/http-export.js";
import type { ClientExportFormat } from "./core/client-codegen.js";
import type { GraphqlExportFormat } from "./core/graphql-export.js";
import type { McpExportFormat } from "./core/mcp-export.js";
import type { SchemaExportFormat } from "./core/schema-export.js";
import type { LoadExportFormat } from "./core/load-export.js";
import type { DocsExportFormat } from "./core/docs-export.js";
import type { CiExportFormat } from "./core/ci-export.js";
import type { ServerExportFormat } from "./core/server-export.js";
import type { MutationAuditReport } from "./diagnostics/mutation-audit.js";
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
  "route",
  "crawl-depth",
  "holdout-route",
  "flow",
  "endpoints",
  "base-url",
  "scene-threshold",
  "max-frames",
  "invariant",
  "slice",
  "debounce",
  "watch-path",
  "id",
  "clients",
  "scope",
  "antigravity-dir",
  "crop",
  "env",
  "header",
  "storage-state",
  "from-commands",
  "from-har",
  "from-tests",
  "agent",
  "max-iterations",
  "max-minutes",
  "out",
  "badge",
  "markdown",
  "sarif",
  "junit",
  "baseline",
  "dir",
  "port",
  "upstream",
  "max-requests",
  "redact-header",
  "format",
  "with",
  "prefix",
  "on-conflict",
  "runs",
  "mode",
  "wcag-level",
  "concurrency",
  "plugin",
  "target-map",
  "var",
  "config",
  "device",
  "serve",
  "wait-on",
  "serve-timeout",
  "ref",
  "normalize"
]);
const BOOL_FLAGS = new Set([
  "force",
  "strict",
  "strict-query",
  "save",
  "dry-run",
  "local",
  "fs-diff",
  "no-spec",
  "no-verify",
  "no-default-probes",
  "update",
  "check",
  "reveal-holdouts",
  "no-report",
  "no-fixtures",
  "allow-fixture-commands",
  "cache",
  "pretty",
  "brief",
  "affected",
  "smart",
  "strength",
  "trends",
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
  process.stdout.write(JSON.stringify(scrubJsonValue(obj), null, 2) + "\n");
}

function parseCropArg(flags: FlagsMap): string | undefined {
  if (flags.crop === undefined) return undefined;
  if (typeof flags.crop !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid --crop value; expected w:h:x:y with positive width and height.");
  }
  const match = flags.crop.match(/^\s*(\d+):(\d+):(\d+):(\d+)\s*$/);
  if (!match) {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid --crop value; expected w:h:x:y with positive width and height.");
  }
  const w = Number(match[1]);
  const h = Number(match[2]);
  const x = Number(match[3]);
  const y = Number(match[4]);
  if (
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    w <= 0 ||
    h <= 0 ||
    x < 0 ||
    y < 0
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid --crop value; expected w:h:x:y with positive width and height.");
  }
  return `${w}:${h}:${x}:${y}`;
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
  if (value.includes('"') && !value.includes("'")) {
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

function resolveGitShortShaSafe(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--short=12", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 2000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
    }).trim();
    return /^[0-9a-f]{4,40}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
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

async function cmdInit(flags: FlagsMap): Promise<void> {
  const domain = typeof flags.domain === "string" ? flags.domain : "cli";
  const source = typeof flags.source === "string" ? flags.source : "unknown";
  const name = typeof flags.name === "string" ? flags.name : path.basename(process.cwd());

  const contractPath = path.join(process.cwd(), CONTRACT_FILE);
  if (fs.existsSync(contractPath) && !flags.force) {
    process.stderr.write(`Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.\n`);
    process.exitCode = 1;
    return;
  }

  const contract = {
    version: "0.1.0",
    target: { name, domain, source },
    invariants: [
      {
        id: "inv-help",
        type: "command",
        description: "Target responds cleanly to --help",
        args: ["--help"],
        expected: { exitCode: 0, stdoutContains: [] }
      }
    ],
    thresholds: { behavioralParity: 1.0 }
  };

  const { writeTextFileAtomically } = await import("./core/store.js");
  writeTextFileAtomically(contractPath, JSON.stringify(contract, null, 2) + "\n");
  process.stdout.write(`Initialized ${CONTRACT_FILE} (domain=${domain}, source=${source})\n`);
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

async function cmdIngest(flags: FlagsMap): Promise<void> {
  const cfg = await loadCliConfig(flags);
  const { formatCommandSpecForDisplay } = await import("./core/config.js");

  const crop = parseCropArg(flags);
  const cliEnv = parseEnvFlags(flags);
  const env = cfg?.env || cliEnv ? { ...(cfg?.env || {}), ...(cliEnv || {}) } : undefined;
  const fsDiff = flags["fs-diff"] === true || cfg?.fsDiff === true;
  const noDefaultProbes = flags["no-default-probes"] === true || cfg?.noDefaultProbes === true;
  const device =
    typeof flags.device === "string" && flags.device.trim()
      ? flags.device.trim()
      : cfg?.device;
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const fromCommands = parseFileFlag(flags, "from-commands");
  const fromHar = parseFileFlag(flags, "from-har");
  const fromTests = parseFileFlag(flags, "from-tests", { allowDirectory: true });
  const multiImportCount = [fromCommands, fromHar, fromTests].filter(Boolean).length;
  if (multiImportCount > 1) {
    throw new VibecodeError("CONTRACT_INVALID", "Cannot combine --from-commands, --from-har, and --from-tests in a single ingest.");
  }

  const explicitDomain =
    typeof flags.domain === "string" && flags.domain.trim()
      ? flags.domain.trim()
      : cfg?.domain;

  let flow: WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | null = null;
  if (flags.flow !== undefined) {
    const parsedFlow = readJsonFlagFile(flags, "flow", { errorCode: "CONTRACT_INVALID" });
    if (Array.isArray(parsedFlow)) {
      if (parsedFlow.length === 0 || !parsedFlow.every((item) => isPlainObjectSafe(item))) {
        throw new VibecodeError("CONTRACT_INVALID", "--flow file JSON array must contain at least one workflow object");
      }
      flow = parsedFlow as unknown as Array<WebFlowOption | HttpWorkflowInput>;
    } else if (isPlainObjectSafe(parsedFlow)) {
      flow = parsedFlow as unknown as WebFlowOption | HttpWorkflowInput;
    } else {
      throw new VibecodeError("CONTRACT_INVALID", "--flow file must contain a JSON object or non-empty array of workflow objects");
    }
  }
  const hasApiFlowSteps =
    Array.isArray(flow) || (isPlainObjectSafe(flow) && Array.isArray((flow as { steps?: unknown }).steps));
  const canOmitSourceForFlow =
    flags.flow !== undefined &&
    (explicitDomain?.toLowerCase() === "api" || (explicitDomain === undefined && hasApiFlowSteps));

  const cliSource = typeof flags.source === "string" ? flags.source.trim() : "";
  const cfgSource = !cliSource && cfg?.source !== undefined ? cfg.source : undefined;
  const sourceArgv = Array.isArray(cfgSource) ? [...cfgSource] : undefined;
  const rawSource = cliSource || (cfgSource !== undefined ? formatCommandSpecForDisplay(cfgSource) : "");
  if (!rawSource && !sourceArgv && !fromCommands && !fromHar && !fromTests && !canOmitSourceForFlow) {
    throw new VibecodeError("TARGET_MISSING", "ingest requires --source <reference>, --from-commands <file>, --from-har <file>, or --from-tests <path>");
  }
  const noSpec = flags["no-spec"] === true;
  const cliTarget = typeof flags.target === "string" && flags.target.trim() ? flags.target.trim() : undefined;
  const baseUrl = typeof flags["base-url"] === "string" ? flags["base-url"] : cfg?.baseUrl;
  const serveOpts = await resolveCliServeOptions(flags, cfg, {
    inferredWaitOn: inferWaitOnUrl(undefined, [rawSource, baseUrl, cliTarget])
  });

  if (fromTests) {
    const { formatPrettyTestImport, ingestFromTests } = await import("./discovery/test-importer.js");
    const imported = await ingestFromTests(fromTests, {
      cwd: process.cwd(),
      ...(typeof flags.name === "string" && flags.name.trim() ? { name: flags.name.trim() } : cfg?.name ? { name: cfg.name } : {}),
      ...(typeof flags["base-url"] === "string" && flags["base-url"].trim()
        ? { baseUrl: flags["base-url"].trim() }
        : cfg?.baseUrl
          ? { baseUrl: cfg.baseUrl }
          : {}),
      ...(typeof flags.target === "string" && flags.target.trim() ? { target: flags.target.trim() } : {}),
      force: flags.force === true,
      noSpec
    });
    if (flags.pretty === true) {
      process.stdout.write(formatPrettyTestImport(imported, { color: Boolean(process.stdout.isTTY) }) + "\n");
      return;
    }
    emit({
      ok: true,
      command: "ingest",
      domain: imported.contract.target.domains[0] ?? "api",
      domains: imported.contract.target.domains,
      ...(imported.contractPath ? { contractPath: imported.contractPath } : {}),
      ...(imported.specPath ? { specPath: imported.specPath } : {}),
      invariants: imported.importedCount,
      visibleInvariants: imported.contract.invariants.length,
      holdouts: imported.holdoutCount,
      filesScanned: imported.filesScanned,
      frameworks: imported.frameworks,
      warnings: imported.warnings
    });
    return;
  }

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
    ...(noDefaultProbes ? { noDefaultProbes: true } : {}),
    ...(device ? { device } : {}),
    routes,
    flow,
    endpoints,
    baseUrl,
    sceneThreshold: flags["scene-threshold"] !== undefined ? Number(flags["scene-threshold"]) : undefined,
    maxFrames: flags["max-frames"] !== undefined ? Number(flags["max-frames"]) : undefined,
    noSpec,
    ...(crawlDepth !== undefined ? { crawlDepth } : {}),
    ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
    ...(crop !== undefined ? { crop } : {}),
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
  const specPath = specMod ? specMod.writeSpecFile(process.cwd(), { contract, holdoutCount }) : undefined;
  emit({
    ok: true,
    command: "ingest",
    domain: result.domain,
    contractPath,
    ...(specPath ? { specPath } : {}),
    invariants: result.invariants.length,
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
  const noReport = flags["no-report"] === true;
  if (!noReport) {
    try {
      const { appendTrendEntry } = await import("./diagnostics/trends.js");
      const gitSha = resolveGitShortShaSafe(process.cwd());
      const reportForTrends: ParityReport =
        holdoutIds.size > 0
          ? {
              ...report,
              results: (report.results || []).map((r) =>
                holdoutIds.has(r.id)
                  ? { ...r, metrics: { ...(r.metrics ?? {}), redacted: true, holdout: true } }
                  : r
              )
            }
          : report;
      const safeReportForTrends = rt.vars ? redactRuntimeVarsDeep(reportForTrends, rt.vars) : reportForTrends;
      appendTrendEntry(process.cwd(), safeReportForTrends, {
        ...(gitSha ? { gitSha } : {}),
        ...(mode ? { mode } : {}),
        ...(flags.affected === true ? { affected: true } : {}),
        totalDurationMs
      });
    } catch {
      // Best-effort: trend persistence is non-fatal on read-only workspaces or confined symlink errors.
    }
  }
  let contractForReport = contract;
  let sliceSummary: ReturnType<typeof import("./core/slices.js").summarizeSlices> | undefined;
  if (slicesMod && (resolvedSliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0))) {
    const updated = slicesMod.updateSliceProgress(
      contract,
      report,
      resolvedSliceIds.length > 0 ? { sliceIds: resolvedSliceIds } : {}
    );
    writeContract(updated, process.cwd(), { force: true, preserveHoldouts: true });
    contractForReport = updated;
    sliceSummary = slicesMod.summarizeSlices(updated);
  }
  const mergedForHtml: ContractV02 =
    holdouts.length > 0
      ? {
          ...contractForReport,
          invariants: [
            ...contractForReport.invariants,
            ...holdouts.filter((h) => !contractForReport.invariants.some((v) => v.id === h.id))
          ]
        }
      : contractForReport;
  let reportHtmlPath: string | undefined;
  if (!noReport) {
    const [{ writeHtmlReport }, { readRunHistory }] = await Promise.all([
      import("./core/html-report.js"),
      import("./core/run.js")
    ]);
    reportHtmlPath = writeHtmlReport(process.cwd(), {
      contract: mergedForHtml,
      report,
      history: readRunHistory(process.cwd()),
      workspaceDir: process.cwd()
    });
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
      ...(reportHtmlPath ? { reportHtmlPath } : {}),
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
    const payload = scrubJsonValue({
      ...report,
      ...(cacheBypassedReason ? { cacheBypassedReason } : {}),
      ...(impact ? { impact } : {}),
      ...(sliceSummary ? { slices: sliceSummary } : {}),
      ...(reportHtmlPath ? { reportHtmlPath } : {})
    });
    if (safeReproByIndex.size > 0 && Array.isArray(payload.results)) {
      for (const [idx, repro] of safeReproByIndex) {
        if (payload.results[idx]) {
          payload.results[idx] = { ...payload.results[idx], repro };
        }
      }
    }
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  }
  process.exitCode = report.gate.exitCode;
}

async function cmdReport(flags: FlagsMap): Promise<void> {
  const [{ readContract, readHoldouts, readLastReport }, { redactHoldoutResult }, { redactSensitiveText }] =
    await Promise.all([import("./core/store.js"), import("./core/parity.js"), import("./core/security.js")]);
  const contract = readContract(process.cwd());
  const last = readLastReport(process.cwd());
  if (!last) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run 'vibecode-anything verify' first.");
  }
  const protectedReportRelPaths = new Set([
    ".vibecode/contract.json",
    ".vibecode/holdouts.json",
    ".vibecode/config.json",
    ".vibecode/last-report.json",
    ".vibecode/spec.md",
    ".vibecode/lock.json",
    ".vibecode/history.json",
    ".vibecode/trends.ndjson"
  ]);
  const resolveSafeReportOut = (flagName: string): string | undefined => {
    const raw = flags[flagName];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || !raw.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", `--${flagName} requires a non-empty file path.`);
    }
    if (STRICT_CONTROL_CHARS_RE.test(raw)) {
      throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not contain control characters.`);
    }
    const rawTrimmed = raw.trim();
    const rawWithoutDrive =
      process.platform === "win32" ? rawTrimmed.replace(/^[A-Za-z]:[\\/]+/, "") : rawTrimmed;
    for (const seg of rawWithoutDrive.split(/[\\/]+/)) {
      if (!seg || seg === "." || seg === "..") continue;
      if (/[.\s]$/.test(seg)) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `--${flagName} path segments must not end with dots or spaces.`
        );
      }
    }
    const cwd = process.cwd();
    const resolved = path.resolve(cwd, rawTrimmed);
    if (isInsideVaultDirectory(resolved)) {
      throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not point inside a holdout vault directory.`);
    }
    const viaAncestor = resolvePathViaExistingAncestor(resolved);
    if (!viaAncestor || isInsideVaultDirectory(viaAncestor)) {
      throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not resolve inside a holdout vault directory.`);
    }
    const checkProtectedRel = (relPath: string): void => {
      const norm = relPath
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .split("/")
        .map((seg) => seg.replace(/[. ]+$/, ""))
        .join("/")
        .toLowerCase();
      if (protectedReportRelPaths.has(norm)) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `--${flagName} cannot overwrite protected state file "${relPath.replace(/\\/g, "/")}".`
        );
      }
    };
    checkProtectedRel(path.relative(cwd, resolved));
    const realCwd = resolvePathViaExistingAncestor(cwd);
    if (realCwd) {
      const realParent = resolvePathViaExistingAncestor(path.dirname(resolved));
      const resolvedViaRealParent = realParent ? path.join(realParent, path.basename(resolved)) : viaAncestor;
      checkProtectedRel(path.relative(realCwd, resolvedViaRealParent));
    }
    const relFromCwd = path.relative(cwd, resolved);
    if (relFromCwd && !relFromCwd.startsWith("..") && !path.isAbsolute(relFromCwd)) {
      const segs = relFromCwd.split(path.sep).filter(Boolean);
      let cursor = cwd;
      for (let i = 0; i < segs.length - 1; i++) {
        cursor = path.join(cursor, segs[i]);
        try {
          const st = fs.lstatSync(cursor);
          if (st.isSymbolicLink()) {
            throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not traverse a symbolic link.`);
          }
          if (!st.isDirectory()) {
            throw new VibecodeError("CONTRACT_INVALID", `--${flagName} parent path must be a directory.`);
          }
        } catch (err: unknown) {
          if (err instanceof VibecodeError) throw err;
          if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") break;
          throw new VibecodeError("CONTRACT_INVALID", `--${flagName} parent path could not be inspected.`);
        }
      }
    }
    try {
      const lstat = fs.lstatSync(resolved);
      if (lstat.isSymbolicLink()) {
        throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must not be a symbolic link.`);
      }
      if (lstat.isDirectory()) {
        throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path must point to a file, not a directory.`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== undefined && code !== "ENOENT") {
        throw new VibecodeError("CONTRACT_INVALID", `--${flagName} path could not be inspected (${code}).`);
      }
    }
    return resolved;
  };
  const outPath = resolveSafeReportOut("out");
  const badgeOutPath = resolveSafeReportOut("badge");
  const markdownOutPath = resolveSafeReportOut("markdown");
  const sarifOutPath = resolveSafeReportOut("sarif");
  const junitOutPath = resolveSafeReportOut("junit");

  const holdoutById = loadHoldoutMap(readContract, readHoldouts, process.cwd());
  const safeLast = sanitizeReportForDisplay(last, holdoutById, false, redactHoldoutResult, redactSensitiveText);
  const safeContract: ContractV02 = {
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
  };
  const safeContractName = redactSensitiveText(safeContract.target.name);

  const noReport = flags["no-report"] === true;
  let reportHtmlPath: string | undefined;
  if (!noReport) {
    const [{ writeHtmlReport }, { readRunHistory }] = await Promise.all([
      import("./core/html-report.js"),
      import("./core/run.js")
    ]);
    reportHtmlPath = writeHtmlReport(process.cwd(), {
      contract: safeContract,
      report: safeLast,
      history: readRunHistory(process.cwd()),
      workspaceDir: process.cwd(),
      ...(outPath ? { outPath } : {})
    });
  }
  const badgeMod = badgeOutPath || markdownOutPath ? await import("./core/badge.js") : null;
  const badgeSvgPath = badgeOutPath && badgeMod ? badgeMod.writeParityBadgeSvg(badgeOutPath, safeLast) : undefined;
  const markdownPath =
    markdownOutPath && badgeMod
      ? badgeMod.writePrCommentMarkdown(markdownOutPath, safeLast, {
          contractName: safeContractName,
          ...(safeContract.slices?.length
            ? { slices: (await import("./core/slices.js")).summarizeSlices(safeContract) }
            : {}),
          ...(reportHtmlPath ? { reportHtmlPath } : {}),
          holdoutCount: holdoutById.size
        })
      : undefined;
  const ciFormatsMod = sarifOutPath || junitOutPath ? await import("./core/ci-formats.js") : null;
  const sarifPath =
    sarifOutPath && ciFormatsMod
      ? ciFormatsMod.writeSarifReport(safeLast, sarifOutPath, {
          contractName: safeContractName,
          toolVersion: VERSION
        })
      : undefined;
  const junitPath =
    junitOutPath && ciFormatsMod
      ? ciFormatsMod.writeJunitXml(safeLast, junitOutPath, {
          suiteName: safeContractName
        })
      : undefined;

  emit({
    ok: true,
    command: "report",
    ...(reportHtmlPath ? { reportHtmlPath } : {}),
    ...(badgeSvgPath ? { badgeSvgPath } : {}),
    ...(markdownPath ? { markdownPath } : {}),
    ...(sarifPath ? { sarifPath } : {}),
    ...(junitPath ? { junitPath } : {}),
    gate: safeLast.gate
  });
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
  let reportHtmlPath: string | undefined;
  if (!result.dryRun && flags["no-report"] !== true && result.finalReport) {
    const [{ readContractWithHoldouts }, { writeHtmlReport }] = await Promise.all([
      import("./core/store.js"),
      import("./core/html-report.js")
    ]);
    const contractWithHoldouts = readContractWithHoldouts(process.cwd());
    reportHtmlPath = writeHtmlReport(process.cwd(), {
      contract: contractWithHoldouts,
      report: result.finalReport,
      history: result.iterations,
      workspaceDir: process.cwd()
    });
  }
  if (flags.pretty === true) {
    const { formatPrettyRun } = await import("./core/format.js");
    process.stdout.write(
      scrubOutput(
        formatPrettyRun(result, {
          ...(reportHtmlPath ? { reportHtmlPath } : {}),
          color: Boolean(process.stdout.isTTY)
        })
      ) + "\n"
    );
  } else {
    emit({
      command: "run",
      ...result,
      ...(reportHtmlPath ? { reportHtmlPath } : {})
    });
  }
  process.exitCode = result.ok ? 0 : result.stoppedReason === "adapter_missing" ? 2 : 1;
}

async function cmdWatch(flags: FlagsMap): Promise<void> {
  let cfg: VibecodeConfig | null = null;
  let mode: VerifyMode | undefined;
  let wcagLevel: WcagLevel | undefined;
  let concurrency: number | undefined;
  let pluginRegistry: PluginRegistry | undefined;
  let rt: RuntimeTargetFlags;
  let targetArgv: string[] | undefined;
  try {
    cfg = await loadCliConfig(flags);
    mode = await parseVerifyModeFlag(flags);
    wcagLevel = await parseWcagLevelFlag(flags);
    concurrency = await parseConcurrencyFlag(flags);
    ({ pluginRegistry } = await loadCliPluginRegistry(flags));
    ({ rt, targetArgv } = await resolveCliRuntimeTargets(flags, cfg));
  } catch (err: unknown) {
    fail(err, errorCode(err) === "CONFIG_INVALID" ? 2 : 1);
    return;
  }
  requireTargetOrMap(rt, "watch");

  let debounceMs: number | undefined;
  if (flags.debounce !== undefined) {
    if (typeof flags.debounce !== "string" || !flags.debounce.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--debounce requires a non-negative number in milliseconds.");
    }
    debounceMs = Number(flags.debounce);
    if (!Number.isFinite(debounceMs) || debounceMs < 0) {
      throw new VibecodeError("CONTRACT_INVALID", `--debounce must be a non-negative number (got "${flags.debounce}").`);
    }
  }

  const sliceIds = splitCsvFlags(flagList(flags, "slice"));
  const invariantIds = flagList(flags, "invariant").filter((x): x is string => typeof x === "string");
  const watchPaths = flagList(flags, "watch-path").filter((x): x is string => typeof x === "string");
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const usePretty = flags.pretty === true;

  const { startWatch, formatWatchEvent, formatPrettyWatchEvent } = await import("./core/watch.js");

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  try {
    const handle = await startWatch({
      ...(rt.target ? { target: rt.target } : {}),
      ...(targetArgv ? { targetArgv } : {}),
      ...(rt.targets ? { targets: rt.targets } : {}),
      ...(rt.vars ? { vars: rt.vars } : {}),
      ...(mode ? { mode } : {}),
      ...(wcagLevel ? { wcagLevel } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(pluginRegistry ? { pluginRegistry } : {}),
      ...(flags.smart === true ? { smart: true } : {}),
      cwd: process.cwd(),
      ...(watchPaths.length > 0 ? { watchPaths } : {}),
      ...(debounceMs !== undefined ? { debounceMs } : {}),
      strict: flags.strict === true || cfg?.strict === true,
      ...(flags.cache === true ? { useCache: true } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(storageState !== undefined ? { storageState } : {}),
      ...(flags["no-fixtures"] === true ? { skipFixtures: true } : {}),
      ...(flags["allow-fixture-commands"] === true ? { allowFixtureCommands: true } : {}),
      ...(sliceIds.length > 0 ? { sliceIds } : {}),
      ...(invariantIds.length > 0 ? { invariantIds } : {}),
      signal: controller.signal,
      onRun: (event) => {
        const line = usePretty
          ? formatPrettyWatchEvent(event, { color: Boolean(process.stdout.isTTY), ...(rt.vars ? { vars: rt.vars } : {}) })
          : formatWatchEvent(event, rt.vars ? { vars: rt.vars } : {});
        process.stdout.write(scrubOutput(line) + "\n");
        process.exitCode = event.report.gate.exitCode;
      },
      onError: (err) => {
        fail(err);
      }
    });
    await handle.done;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function cmdDoctor(flags: FlagsMap): Promise<void> {
  const { formatPrettyDoctor, runDoctor } = await import("./core/doctor.js");
  const scope = typeof flags.scope === "string" ? flags.scope : "project";
  const antigravityDir = typeof flags["antigravity-dir"] === "string" ? flags["antigravity-dir"] : undefined;
  const strict = flags.strict === true;
  const report = await runDoctor({
    cwd: process.cwd(),
    scope,
    ...(antigravityDir ? { antigravityDir } : {}),
    strict
  });
  if (flags.pretty === true) {
    process.stdout.write(formatPrettyDoctor(report, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    emit(report);
  }
  process.exitCode = report.exitCode;
}

async function cmdStatus(flags: FlagsMap = {}): Promise<void> {
  const [{ readContract, readHoldouts, readLastReport }, { probeAdapters }, { summarizeSlices }] = await Promise.all([
    import("./core/store.js"),
    import("./core/adapters.js"),
    import("./core/slices.js")
  ]);

  let contract: ContractV02 | null = null;
  try {
    contract = readContract(process.cwd());
  } catch (err: unknown) {
    if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
  }

  const adapters = await probeAdapters();
  const last = readLastReport(process.cwd());

  const holdouts = contract ? readHoldouts(process.cwd()) : [];
  const allInvs = contract ? [...contract.invariants, ...holdouts] : [];
  const hard = allInvs.filter((i) => i.severity === "hard").length;
  const soft = allInvs.filter((i) => i.severity === "soft").length;

  let trendsMod: typeof import("./diagnostics/trends.js") | null = null;
  let trends: ReturnType<typeof import("./diagnostics/trends.js").analyzeTrends> | undefined;
  if (flags.trends === true) {
    trendsMod = await import("./diagnostics/trends.js");
    const holdoutIds = new Set<string>(holdouts.map((h) => h.id));
    if (contract) {
      for (const inv of contract.invariants) {
        if (inv.holdout === true) holdoutIds.add(inv.id);
      }
    }
    const rawTrendEntries = trendsMod.readTrendEntries(process.cwd());
    const safeTrendEntries =
      holdoutIds.size > 0
        ? rawTrendEntries.map((entry) => ({
            ...entry,
            visibleInvariants: entry.visibleInvariants.filter((s) => !holdoutIds.has(s.id))
          }))
        : rawTrendEntries;
    trends = trendsMod.analyzeTrends(safeTrendEntries);
  }

  const statusPayload = {
    ok: true,
    command: "status",
    contract: contract
      ? {
          exists: true as const,
          schemaVersion: contract.schemaVersion,
          name: contract.target.name,
          domains: contract.target.domains,
          sources: contract.target.sources,
          invariants: allInvs.length,
          holdouts: holdouts.length,
          hard,
          soft,
          thresholds: contract.thresholds,
          slices: summarizeSlices(contract)
        }
      : { exists: false as const },
    adapters,
    lastReport: last
      ? {
          timestamp: last.timestamp,
          gate: last.gate,
          hard: last.hard,
          soft: last.soft,
          compositeScore: last.compositeScore,
          parity: last.parity,
          nextAction: last.nextAction
        }
      : null,
    ...(trends ? { trends } : {})
  };

  if (flags.pretty === true) {
    const { formatPrettyStatus } = await import("./core/format.js");
    const color = Boolean(process.stdout.isTTY);
    const statusText = formatPrettyStatus(statusPayload, { color }).trimEnd();
    const combined =
      trends && trendsMod
        ? `${statusText}\n\n${trendsMod.formatPrettyTrends(trends, { color }).trimEnd()}`
        : statusText;
    process.stdout.write(combined + "\n");
    return;
  }
  emit(statusPayload);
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

async function cmdDiff(flags: FlagsMap): Promise<void> {
  parseRuntimeTargetFlags(flags);
  const [{ readContract, readHoldouts, readLastReport }, { redactHoldoutResult }, { redactSensitiveText }] =
    await Promise.all([import("./core/store.js"), import("./core/parity.js"), import("./core/security.js")]);

  if (flags.with !== undefined) {
    if (flags.invariant !== undefined || flags.id !== undefined) {
      throw new VibecodeError("CONTRACT_INVALID", "--with cannot be combined with --invariant or --id.");
    }
    const [{ normalizeContract, validateContract }, { diffContracts, formatPrettyContractDiff, renderContractDiffMarkdown }] =
      await Promise.all([import("./core/schema.js"), import("./core/compose.js")]);

    const readValidatedContractFile = (flagName: "with" | "baseline"): ContractV02 => {
      const filePath = parseFileFlag(flags, flagName);
      if (!filePath) {
        throw new VibecodeError("CONTRACT_INVALID", `--${flagName} requires a valid contract JSON file path.`);
      }
      const readRes = readBoundedFileUtf8(filePath, MAX_JSON_FLAG_FILE_BYTES, {
        noFollow: true,
        rejectBinary: true,
        strictUtf8: true,
        stripBom: true
      });
      if (!readRes.ok) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `--${flagName} file could not be read safely (${readRes.reason}): ${filePath}`
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readRes.text);
      } catch (err: unknown) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Invalid --${flagName} contract JSON (${filePath}): ${(err as Error)?.message ?? String(err)}`
        );
      }
      assertNoForbiddenObjectKeysDeep(parsed, `--${flagName}`, { errorCode: "CONTRACT_INVALID" });
      const normalized = normalizeContract(parsed);
      const validation = validateContract(normalized);
      if (!validation.ok) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Invalid --${flagName} contract (${filePath}): ${validation.errors.map((e) => e.message).join("; ")}`
        );
      }
      return normalized;
    };

    const afterContract = readValidatedContractFile("with");
    const beforeContract =
      flags.baseline !== undefined ? readValidatedContractFile("baseline") : readContract(process.cwd());
    const stripHoldouts = (contract: ContractV02): ContractV02 => ({
      ...contract,
      invariants: contract.invariants.filter((inv) => inv.holdout !== true)
    });
    const diff = diffContracts(stripHoldouts(beforeContract), stripHoldouts(afterContract));
    const safeDiff = redactDeepValue(diff, {
      maxDepth: 32,
      redactText: (s) => redactSensitiveText(s),
      preserveKeys: PRESERVE_HASH_KEYS
    }) as typeof diff;
    if (flags.pretty === true) {
      const prettyDiff = redactSensitiveText(
        formatPrettyContractDiff(safeDiff, { color: Boolean(process.stdout.isTTY) })
      );
      process.stdout.write(scrubOutput(prettyDiff) + "\n");
    } else {
      const markdownSummary = redactSensitiveText(renderContractDiffMarkdown(safeDiff));
      emit({
        ok: !safeDiff.breaking,
        command: "diff",
        mode: "contract",
        ...safeDiff,
        markdownSummary
      });
    }
    process.exitCode = safeDiff.breaking || (flags.strict === true && safeDiff.changed) ? 1 : 0;
    return;
  }

  const last = readLastReport(process.cwd());
  if (!last) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run 'vibecode-anything verify' first.");
  }
  const revealHoldouts = flags["reveal-holdouts"] === true;
  const holdoutById = loadHoldoutMap(readContract, readHoldouts, process.cwd());
  const sanitizeReport = (rep: ParityReport): ParityReport =>
    sanitizeReportForDisplay(rep, holdoutById, revealHoldouts, redactHoldoutResult, redactSensitiveText);

  const baselinePath = parseFileFlag(flags, "baseline");
  if (baselinePath) {
    const readRes = readBoundedFileUtf8(baselinePath, MAX_JSON_FLAG_FILE_BYTES, {
      noFollow: true,
      rejectBinary: true,
      strictUtf8: true,
      stripBom: true
    });
    if (!readRes.ok) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `--baseline report could not be read safely (${readRes.reason}): ${baselinePath}`
      );
    }
    let parsedBaseline: unknown;
    try {
      parsedBaseline = JSON.parse(readRes.text);
    } catch (err: unknown) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Invalid --baseline report JSON (${baselinePath}): ${(err as Error)?.message ?? String(err)}`
      );
    }
    assertNoForbiddenObjectKeysDeep(parsedBaseline, "--baseline", { errorCode: "CONTRACT_INVALID" });
    if (
      !isPlainObjectSafe(parsedBaseline) ||
      (!Array.isArray(parsedBaseline.results) && !isPlainObjectSafe(parsedBaseline.gate))
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `--baseline file must contain a ParityReport JSON object with "results" or "gate": ${baselinePath}`
      );
    }
    const { compareReports, formatPrettyRegression } = await import("./core/regression.js");
    const safeBaseline = sanitizeReport(parsedBaseline as unknown as ParityReport);
    const safeLast = sanitizeReport(last);
    const comparison = compareReports(safeBaseline, safeLast, {
      strict: flags.strict === true
    });
    if (flags.pretty === true) {
      process.stdout.write(
        scrubOutput(redactSensitiveText(formatPrettyRegression(comparison, { color: Boolean(process.stdout.isTTY) }))) + "\n"
      );
    } else {
      emit({ command: "diff", ...comparison });
    }
    process.exitCode = comparison.regressed ? 1 : 0;
    return;
  }
  const id = flags.invariant || flags.id;
  if (!id || id === true) {
    const sanitizedReport = sanitizeReport(last);
    if (flags.pretty === true) {
      const { formatPrettyDiff } = await import("./core/format.js");
      process.stdout.write(
        scrubOutput(redactSensitiveText(formatPrettyDiff(sanitizedReport, { color: Boolean(process.stdout.isTTY) }))) + "\n"
      );
      return;
    }
    emit(sanitizedReport);
    return;
  }
  const result = (last.results || []).find((r) => r.id === id);
  if (!result) {
    process.stderr.write(
      scrubOutput(JSON.stringify({ error: { code: "NOT_FOUND", message: `No result for invariant ${String(id)}` } }, null, 2)) + "\n"
    );
    process.exitCode = 2;
    return;
  }
  const sanitized = sanitizeDiffResult(result, holdoutById, revealHoldouts, redactHoldoutResult, redactSensitiveText);
  if (flags.pretty === true) {
    const { formatPrettyDiff } = await import("./core/format.js");
    process.stdout.write(
      scrubOutput(redactSensitiveText(formatPrettyDiff(sanitized, { color: Boolean(process.stdout.isTTY) }))) + "\n"
    );
    return;
  }
  emit(sanitized);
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
  "device",
  "serve",
  "wait-on",
  "serve-timeout"
] as const;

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

  let flow: WebFlowOption | null | undefined;
  if (flags.flow !== undefined) {
    const parsed = readJsonFlagFile(flags, "flow", { errorCode: "CONFIG_INVALID", missingErrorCode: "NOT_FOUND" });
    if (!isPlainObjectSafe(parsed)) {
      throw new VibecodeError("CONFIG_INVALID", "--flow file must contain a JSON object");
    }
    flow = parsed as unknown as WebFlowOption;
  }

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
    emit(result);
  }
  process.exitCode =
    result.gate.status === "incomplete"
      ? 2
      : result.gate.passed
        ? 0
        : 1;
}

function formatLintStrengthBanner(lintOk: boolean, strengthOk: boolean, exitCode: number, color: boolean): string {
  const combinedOk = lintOk && strengthOk;
  const label = combinedOk ? "PASS" : "FAIL";
  const detail = combinedOk
    ? `exit ${exitCode}`
    : lintOk && !strengthOk
      ? `lint passed, strength audit failed; exit ${exitCode}`
      : !lintOk && strengthOk
        ? `lint failed, strength audit passed; exit ${exitCode}`
        : `lint and strength audit failed; exit ${exitCode}`;
  if (!color) return `Combined Gate: ${label} (${detail})`;
  const badge = styleAnsi(label, `${ANSI.bold}${combinedOk ? ANSI.green : ANSI.red}`, color);
  return `${styleAnsi("Combined Gate:", ANSI.bold, color)} ${badge} (${detail})`;
}

async function cmdLint(flags: FlagsMap): Promise<void> {
  const [{ readHoldouts, readRawContract }, { lintContract, formatPrettyLint }] = await Promise.all([
    import("./core/store.js"),
    import("./core/lint.js")
  ]);
  let rawContract: unknown;
  try {
    rawContract = readRawContract(process.cwd());
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse .vibecode/contract.json: ${(err as Error)?.message ?? String(err)}`);
  }
  const strict = flags.strict === true;
  const report = lintContract(rawContract, { strict });
  let strength: MutationAuditReport | undefined;
  let auditMod: typeof import("./diagnostics/mutation-audit.js") | null = null;
  if (flags.strength === true) {
    const [{ normalizeContract }, mod] = await Promise.all([
      import("./core/schema.js"),
      import("./diagnostics/mutation-audit.js")
    ]);
    auditMod = mod;
    let contractForAudit = rawContract as ContractV02;
    try {
      if (isPlainObjectSafe(rawContract) && Array.isArray(rawContract.invariants)) {
        contractForAudit = normalizeContract(rawContract);
      }
    } catch {
      contractForAudit = rawContract as ContractV02;
    }
    strength = auditMod.auditContractStrength(contractForAudit, {
      strict,
      holdoutCount: readHoldouts(process.cwd()).length
    });
  }
  const combinedOk = strength ? report.ok && strength.ok : report.ok;
  const combinedExitCode = strength ? (combinedOk ? 0 : 1) : report.exitCode;
  if (flags.pretty === true) {
    const color = Boolean(process.stdout.isTTY);
    const lintText = formatPrettyLint(report, { color });
    if (strength && auditMod) {
      const strengthText = auditMod.formatPrettyMutationAudit(strength, { color }).trimEnd();
      const banner = formatLintStrengthBanner(report.ok, strength.ok, combinedExitCode, color);
      process.stdout.write(`${lintText}\n\n${strengthText}\n\n${banner}\n`);
    } else {
      process.stdout.write(`${lintText}\n`);
    }
  } else {
    emit({
      command: "lint",
      ...report,
      ...(strength ? { ok: combinedOk, exitCode: combinedExitCode, strength } : {})
    });
  }
  process.exitCode = combinedExitCode;
}

const EXAMPLE_SPEC_PATH_RE = /^(?:examples?|samples?|demos?|docs|tests?|__tests__|fixtures?|benchmarks?)\//i;
const LOCK_SPEC_PRIORITY: Readonly<Record<string, number>> = {
  openapi: 0,
  asyncapi: 1,
  openrpc: 2,
  proto: 3,
  graphql: 4,
  postman: 5,
  insomnia: 6,
  bruno: 7,
  "http-file": 8
};

function isExistingWorkspaceFile(cwd: string, relPath: string, allowDir = false): boolean {
  try {
    const st = fs.statSync(path.resolve(cwd, relPath));
    return st.isFile() || (allowDir && st.isDirectory());
  } catch {
    return false;
  }
}

function buildLockDiscoverHint(
  cwd: string,
  report: ProjectDiscoveryReport,
  explicitDomain?: string,
  explicitTarget?: string
): LockDiscoverHint {
  const entryFiles: string[] = [];
  const seen = new Set<string>();
  const addFile = (rel: string | undefined): void => {
    if (!rel || seen.has(rel) || entryFiles.length >= 25) return;
    seen.add(rel);
    entryFiles.push(rel);
  };
  for (const ep of report.entrypoints) addFile(ep.path);
  for (const sp of report.specs) addFile(sp.path);
  for (const mf of report.manifests) addFile(mf.path);

  const baseHint: LockDiscoverHint = {
    name: report.projectName,
    ...(entryFiles.length > 0 ? { entryFiles } : {})
  };

  const cliEntry = report.entrypoints.find(
    (e) => e.kind === "cli" && typeof e.path === "string" && isExistingWorkspaceFile(cwd, e.path)
  );
  const repoEntry = report.entrypoints.find(
    (e) => e.kind === "repo" && typeof e.path === "string" && isExistingWorkspaceFile(cwd, e.path)
  );
  const lockableSpecs = report.specs
    .filter((s) => s.kind !== "har" && isExistingWorkspaceFile(cwd, s.path, s.kind === "bruno"))
    .sort((a, b) => {
      const aEx = EXAMPLE_SPEC_PATH_RE.test(a.path) ? 1 : 0;
      const bEx = EXAMPLE_SPEC_PATH_RE.test(b.path) ? 1 : 0;
      if (aEx !== bEx) return aEx - bEx;
      const pa = LOCK_SPEC_PRIORITY[a.kind] ?? 9;
      const pb = LOCK_SPEC_PRIORITY[b.kind] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.path.localeCompare(b.path);
    });
  const primarySpec = lockableSpecs.find((s) => !EXAMPLE_SPEC_PATH_RE.test(s.path));
  const fallbackSpec = lockableSpecs[0];
  const isHttpTarget = typeof explicitTarget === "string" && /^https?:\/\//i.test(explicitTarget.trim());
  const isWsTarget = typeof explicitTarget === "string" && /^wss?:\/\//i.test(explicitTarget.trim());

  if (explicitDomain) {
    if (explicitDomain === "stream") {
      if (isHttpTarget || isWsTarget) {
        return { ...baseHint, domain: "stream", target: explicitTarget!.trim() };
      }
      return baseHint;
    }
    if (explicitDomain === "cli" || explicitDomain === "script") {
      if (cliEntry) {
        const cmd = cliEntry.command ?? `node ${cliEntry.path}`;
        return { ...baseHint, domain: explicitDomain, source: cmd, target: cmd };
      }
      return baseHint;
    }
    if (explicitDomain === "repo") {
      if (repoEntry) {
        return { ...baseHint, domain: "repo", source: cwd, target: cwd };
      }
      return baseHint;
    }
    if (
      explicitDomain === "api" ||
      explicitDomain === "graphql" ||
      explicitDomain === "postman" ||
      explicitDomain === "http-file" ||
      explicitDomain === "insomnia" ||
      explicitDomain === "bruno" ||
      explicitDomain === "asyncapi" ||
      explicitDomain === "proto" ||
      explicitDomain === "openrpc"
    ) {
      const matchedSpec =
        explicitDomain === "api"
          ? (primarySpec ?? fallbackSpec)
          : lockableSpecs.find((s) => s.ingestDomain === explicitDomain);
      if (matchedSpec) {
        return { ...baseHint, domain: matchedSpec.ingestDomain, source: path.resolve(cwd, matchedSpec.path) };
      }
      return baseHint;
    }
    return baseHint;
  }

  if (isWsTarget) {
    return { ...baseHint, domain: "stream", target: explicitTarget!.trim() };
  }

  if (isHttpTarget) {
    if (primarySpec) {
      return { ...baseHint, domain: primarySpec.ingestDomain, source: path.resolve(cwd, primarySpec.path) };
    }
    return baseHint;
  }

  if (cliEntry) {
    const cmd = cliEntry.command ?? `node ${cliEntry.path}`;
    return { ...baseHint, domain: "cli", source: cmd, target: cmd };
  }
  if (primarySpec) {
    return { ...baseHint, domain: primarySpec.ingestDomain, source: path.resolve(cwd, primarySpec.path) };
  }
  if (repoEntry) {
    return { ...baseHint, domain: "repo", source: cwd, target: cwd };
  }
  if (fallbackSpec) {
    return { ...baseHint, domain: fallbackSpec.ingestDomain, source: path.resolve(cwd, fallbackSpec.path) };
  }
  return baseHint;
}

function parseOptionalStringFlag(flags: FlagsMap, flagName: string): string | undefined {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", `--${flagName} requires a non-empty value.`);
  }
  return raw.trim();
}

async function cmdDiscover(flags: FlagsMap, positionals: string[]): Promise<void> {
  let rawDir = process.cwd();
  if (flags.dir !== undefined) {
    if (typeof flags.dir !== "string" || !flags.dir.trim() || flags.dir.includes("\0")) {
      fail(new VibecodeError("CONFIG_INVALID", "--dir requires a valid non-empty directory path."), 2);
      return;
    }
    rawDir = flags.dir.trim();
  } else if (positionals[0] !== undefined) {
    if (!positionals[0].trim() || positionals[0].includes("\0")) {
      fail(new VibecodeError("CONFIG_INVALID", "Discovery directory path must be a valid non-empty path."), 2);
      return;
    }
    rawDir = positionals[0].trim();
  }

  const targetDir = path.resolve(process.cwd(), rawDir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetDir);
  } catch {
    fail(new VibecodeError("NOT_FOUND", `Discovery directory not found: ${targetDir}`), 2);
    return;
  }
  if (!stat.isDirectory()) {
    fail(new VibecodeError("CONFIG_INVALID", `Discovery path is not a directory: ${targetDir}`), 2);
    return;
  }

  const { discoverProject, formatPrettyDiscovery } = await import("./discovery/discover.js");
  const report = discoverProject(targetDir);
  if (flags.pretty === true) {
    process.stdout.write(formatPrettyDiscovery(report, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    emit(report);
  }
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

  const [{ lockProject, formatPrettyLock, resolveLockPath }, { resolveWorkspace }, discoverMod] = await Promise.all([
    import("./discovery/lock.js"),
    import("./core/store.js"),
    !source ? import("./discovery/discover.js") : Promise.resolve(null)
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
      process.stderr.write(JSON.stringify(scrubJsonValue({ error: toDiagnostic(conflictErr) }), null, 2) + "\n");
      process.exitCode = 1;
      return;
    }
  }

  let discoverHint: LockDiscoverHint | undefined;
  if (!source && discoverMod) {
    const discovered = discoverMod.discoverProject(cwd);
    discoverHint = buildLockDiscoverHint(cwd, discovered, domain, target);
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
    ...(device ? { device } : {}),
    ...(probes.length > 0 ? { probes } : {}),
    ...(routes.length > 0 ? { routes } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(storageState !== undefined ? { storageState } : {}),
    ...(fsDiff ? { fsDiff: true } : {}),
    ...(crawlDepth !== undefined ? { crawlDepth } : {}),
    ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(discoverHint ? { discoverHint } : {})
  };

  const result = await runWithOptionalServe(serveOpts, { cwd }, () =>
    lockProject(lockOptions, {
      ...(cfg?.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {})
    })
  );
  if (flags.pretty === true) {
    process.stdout.write(formatPrettyLock(result, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    emit(result);
  }
  process.exitCode = result.ok ? 0 : 1;
}

const VALID_EXPORT_FORMATS = new Set<string>(["node-test", "vitest", "pytest", "shell", "playwright"]);
const VALID_OPENAPI_FORMATS = new Set<string>(["yaml", "json"]);
const VALID_HTTP_EXPORT_FORMATS = new Set<string>(["http-file", "curl", "postman"]);
const VALID_ON_CONFLICT = new Set<string>(["prefix", "overwrite", "skip"]);

async function cmdExportTests(flags: FlagsMap): Promise<void> {
  const [{ readContract }, { exportContractTests, writeExportedTests }] = await Promise.all([
    import("./core/store.js"),
    import("./core/test-exporter.js")
  ]);
  const contract = readContract(process.cwd());
  let format: TestExportFormat = "node-test";
  if (flags.format !== undefined) {
    if (typeof flags.format !== "string" || !VALID_EXPORT_FORMATS.has(flags.format.trim())) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Invalid --format value; expected node-test, vitest, pytest, shell, or playwright`
      );
    }
    format = flags.format.trim() as TestExportFormat;
  }
  const target = typeof flags.target === "string" && flags.target.trim() ? flags.target.trim() : undefined;
  if (flags.out !== undefined) {
    if (typeof flags.out !== "string" || !flags.out.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--out requires a non-empty file path");
    }
    const result = writeExportedTests(contract, {
      format,
      target,
      outPath: path.resolve(process.cwd(), flags.out.trim())
    });
    emit({ ok: true, command: "export-tests", ...result });
    return;
  }
  const result = exportContractTests(contract, { format, target });
  emit({ ok: true, command: "export-tests", ...result });
}

const VALID_CLIENT_EXPORT_FORMATS = new Set(["ts-fetch", "python", "go"]);
const VALID_GRAPHQL_EXPORT_FORMATS = new Set(["sdl", "introspection"]);
const VALID_MCP_EXPORT_FORMATS = new Set(["node-mjs", "ts"]);
const VALID_SCHEMA_EXPORT_FORMATS = new Set(["zod", "json-schema", "typescript"]);
const VALID_LOAD_EXPORT_FORMATS = new Set(["k6", "artillery", "node-bench"]);
const VALID_DOCS_EXPORT_FORMATS = new Set(["markdown", "html", "llms-txt"]);
const VALID_CI_EXPORT_FORMATS = new Set(["github-actions", "gitlab-ci", "makefile"]);
const VALID_SERVER_EXPORT_FORMATS = new Set(["node-http", "express-ts", "python-http"]);

function resolveOptionalOutFlag(flags: FlagsMap): string | undefined {
  if (flags.out === undefined) return undefined;
  if (typeof flags.out !== "string" || !flags.out.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", "--out requires a non-empty file path");
  }
  return path.resolve(process.cwd(), flags.out.trim());
}

function parseExportFormat<T extends string>(
  flags: FlagsMap,
  validFormats: ReadonlySet<string>,
  defaultFormat: T,
  expectedDesc: string
): T {
  if (flags.format === undefined) return defaultFormat;
  if (typeof flags.format !== "string" || !validFormats.has(flags.format.trim())) {
    throw new VibecodeError("CONTRACT_INVALID", `Invalid --format value; expected ${expectedDesc}`);
  }
  return flags.format.trim() as T;
}

function parseOptionalExportString(flags: FlagsMap, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

async function runStandardContractExport<TResult extends object>(
  command: string,
  flags: FlagsMap,
  handler: (ctx: {
    contract: ContractV02;
    title?: string;
    baseUrl?: string;
    strict: boolean;
    outPath?: string;
  }) => Promise<{ result: TResult; prettyText?: string }>
): Promise<void> {
  const { readContract } = await import("./core/store.js");
  const contract = readContract(process.cwd());
  const title = parseOptionalExportString(flags, "name");
  const baseUrl = parseOptionalExportString(flags, "base-url");
  const strict = flags.strict === true;
  const outPath = resolveOptionalOutFlag(flags);
  const { result, prettyText } = await handler({ contract, title, baseUrl, strict, outPath });
  if (flags.pretty === true && prettyText !== undefined) {
    process.stdout.write(prettyText + "\n");
    return;
  }
  emit({ ok: true, command, ...(outPath ? { outPath } : {}), ...result });
}

async function cmdExportOpenApi(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<OpenApiExportFormat>(flags, VALID_OPENAPI_FORMATS, "yaml", "yaml or json");
  await runStandardContractExport("export-openapi", flags, async ({ contract, title, baseUrl: serverUrl, outPath }) => {
    const { exportOpenApiSpec, writeOpenApiSpec } = await import("./core/openapi-export.js");
    return {
      result: outPath
        ? writeOpenApiSpec(contract, { format, title, serverUrl, outPath })
        : exportOpenApiSpec(contract, { format, title, serverUrl })
    };
  });
}

async function cmdExportHttp(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<HttpExportFormat>(flags, VALID_HTTP_EXPORT_FORMATS, "http-file", "http-file, curl, or postman");
  await runStandardContractExport("export-http", flags, async ({ contract, title, baseUrl, outPath }) => {
    const { exportHttpCollection, writeHttpCollection } = await import("./core/http-export.js");
    return {
      result: outPath
        ? writeHttpCollection(contract, { format, title, baseUrl, outPath })
        : exportHttpCollection(contract, { format, title, baseUrl })
    };
  });
}

async function cmdExportClient(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<ClientExportFormat>(flags, VALID_CLIENT_EXPORT_FORMATS, "ts-fetch", "ts-fetch, python, or go");
  await runStandardContractExport("export-client", flags, async ({ contract, title, baseUrl, outPath }) => {
    const { exportClientCode, writeClientCode, formatPrettyClientExport } = await import("./core/client-codegen.js");
    const result = outPath
      ? writeClientCode(contract, outPath, { format, title, baseUrl })
      : exportClientCode(contract, { format, title, baseUrl });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyClientExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportHar(flags: FlagsMap): Promise<void> {
  await runStandardContractExport("export-har", flags, async ({ contract, title, baseUrl, outPath }) => {
    const { exportHarArchive, writeHarArchive, formatPrettyHarExport } = await import("./core/har-export.js");
    const result = outPath
      ? writeHarArchive(contract, outPath, { title, baseUrl, pretty: true })
      : exportHarArchive(contract, { title, baseUrl });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyHarExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportGraphql(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<GraphqlExportFormat>(flags, VALID_GRAPHQL_EXPORT_FORMATS, "sdl", "sdl or introspection");
  await runStandardContractExport("export-graphql", flags, async ({ contract, title, outPath }) => {
    const { exportGraphqlSchema, writeGraphqlSchema, formatPrettyGraphqlExport } = await import("./core/graphql-export.js");
    const result = outPath
      ? writeGraphqlSchema(contract, outPath, { format, title })
      : exportGraphqlSchema(contract, { format, title });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyGraphqlExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportMcp(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<McpExportFormat>(flags, VALID_MCP_EXPORT_FORMATS, "node-mjs", "node-mjs or ts");
  await runStandardContractExport("export-mcp", flags, async ({ contract, title, baseUrl, outPath }) => {
    const { exportMcpServer, writeMcpServer, formatPrettyMcpExport } = await import("./core/mcp-export.js");
    const result = outPath
      ? writeMcpServer(contract, outPath, { format, title, baseUrl })
      : exportMcpServer(contract, { format, title, baseUrl });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyMcpExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportSchema(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<SchemaExportFormat>(flags, VALID_SCHEMA_EXPORT_FORMATS, "zod", "zod, json-schema, or typescript");
  await runStandardContractExport("export-schema", flags, async ({ contract, title, strict, outPath }) => {
    const { exportContractSchemas, writeContractSchemas, formatPrettySchemaExport } = await import("./core/schema-export.js");
    const result = outPath
      ? writeContractSchemas(contract, outPath, { format, title, strict })
      : exportContractSchemas(contract, { format, title, strict });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettySchemaExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportLoad(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<LoadExportFormat>(flags, VALID_LOAD_EXPORT_FORMATS, "k6", "k6, artillery, or node-bench");
  await runStandardContractExport("export-load", flags, async ({ contract, title, baseUrl, strict, outPath }) => {
    const { exportLoadSuite, writeLoadSuite, formatPrettyLoadExport } = await import("./core/load-export.js");
    const result = outPath
      ? writeLoadSuite(contract, outPath, { format, title, baseUrl, strict })
      : exportLoadSuite(contract, { format, title, baseUrl, strict });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyLoadExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportDocs(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<DocsExportFormat>(flags, VALID_DOCS_EXPORT_FORMATS, "markdown", "markdown, html, or llms-txt");
  await runStandardContractExport("export-docs", flags, async ({ contract, title, baseUrl, strict, outPath }) => {
    const { exportContractDocs, writeContractDocs, formatPrettyDocsExport } = await import("./core/docs-export.js");
    const result = outPath
      ? writeContractDocs(contract, outPath, { format, title, baseUrl, strict })
      : exportContractDocs(contract, { format, title, baseUrl, strict });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyDocsExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportCi(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<CiExportFormat>(flags, VALID_CI_EXPORT_FORMATS, "github-actions", "github-actions, gitlab-ci, or makefile");
  const target = parseOptionalExportString(flags, "target");
  const cache = flags.cache === true;
  await runStandardContractExport("export-ci", flags, async ({ contract, title, strict, outPath }) => {
    const { exportCiPipeline, writeCiPipeline, formatPrettyCiExport } = await import("./core/ci-export.js");
    const result = outPath
      ? writeCiPipeline(contract, outPath, { format, title, target, strict, cache })
      : exportCiPipeline(contract, { format, title, target, strict, cache });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyCiExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdExportServer(flags: FlagsMap): Promise<void> {
  const format = parseExportFormat<ServerExportFormat>(flags, VALID_SERVER_EXPORT_FORMATS, "node-http", "node-http, express-ts, or python-http");
  const port = parseIntFlag(flags, "port", 0, 65535, "CONTRACT_INVALID");
  await runStandardContractExport("export-server", flags, async ({ contract, title, strict, outPath }) => {
    const { exportServerScaffold, writeServerScaffold, formatPrettyServerExport } = await import("./core/server-export.js");
    const result = outPath
      ? writeServerScaffold(contract, outPath, { format, title, port, strict })
      : exportServerScaffold(contract, { format, title, port, strict });
    return {
      result,
      ...(flags.pretty === true ? { prettyText: formatPrettyServerExport(result, outPath, process.stdout.isTTY) } : {})
    };
  });
}

async function cmdMock(flags: FlagsMap): Promise<void> {
  const [{ readContract }, { compileMockRoutes, formatPrettyMockServer, startContractMockServer }] = await Promise.all([
    import("./core/store.js"),
    import("./core/mock-server.js")
  ]);
  const contract = readContract(process.cwd());
  let port = 0;
  if (flags.port !== undefined) {
    if (typeof flags.port !== "string" || !/^\d+$/.test(flags.port.trim())) {
      throw new VibecodeError("CONTRACT_INVALID", "--port must be an integer between 0 and 65535");
    }
    port = Number.parseInt(flags.port.trim(), 10);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new VibecodeError("CONTRACT_INVALID", "--port must be between 0 and 65535");
    }
  }
  const strictQuery = flags["strict-query"] === true;
  if (flags["dry-run"] === true) {
    const compiled = compileMockRoutes(contract);
    const previewUrl = `http://127.0.0.1:${port}`;
    if (flags.pretty === true) {
      process.stdout.write(formatPrettyMockServer({ url: previewUrl, ...compiled }, { color: Boolean(process.stdout.isTTY) }) + "\n");
      return;
    }
    emit({
      ok: true,
      command: "mock",
      dryRun: true,
      strictQuery,
      url: previewUrl,
      routes: compiled.routes,
      wsRouteCount: compiled.wsRoutes.length,
      wsRoutes: compiled.wsRoutes,
      skippedIds: compiled.skippedIds,
      excludedHoldoutCount: compiled.excludedHoldoutCount
    });
    return;
  }

  const handle = await startContractMockServer(contract, {
    host: "127.0.0.1",
    port,
    ...(strictQuery ? { strictQuery: true } : {})
  });
  if (flags.pretty === true) {
    process.stdout.write(formatPrettyMockServer(handle, { color: Boolean(process.stdout.isTTY) }) + "\n");
  } else {
    emit({
      ok: true,
      command: "mock",
      url: handle.url,
      host: handle.host,
      port: handle.port,
      strictQuery,
      routeCount: handle.routes.length,
      routes: handle.routes.map((r) => ({ invariantId: r.invariantId, method: r.method, path: r.path, status: r.status })),
      wsRouteCount: handle.wsRoutes.length,
      wsRoutes: handle.wsRoutes.map((r) => ({
        invariantId: r.invariantId,
        path: r.path,
        closeCode: r.closeCode,
        stepCount: r.steps.length
      })),
      skippedIds: handle.skippedIds,
      excludedHoldoutCount: handle.excludedHoldoutCount
    });
  }

  await new Promise<void>((resolve) => {
    let closed = false;
    const shutdown = (): void => {
      if (closed) return;
      closed = true;
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      void handle.close().finally(resolve);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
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

async function cmdMerge(flags: FlagsMap): Promise<void> {
  const withPath = parseFileFlag(flags, "with");
  if (!withPath) {
    throw new VibecodeError("CONTRACT_INVALID", "merge requires --with <contract.json>");
  }
  const [{ readContract, readHoldouts, writeContract }, { normalizeContract, validateContract }, { diffContracts, formatPrettyContractDiff, mergeContracts }] =
    await Promise.all([import("./core/store.js"), import("./core/schema.js"), import("./core/compose.js")]);
  const base = readContract(process.cwd());
  let parsedIncomingRaw: unknown;
  try {
    const rawText = fs.readFileSync(withPath, "utf8");
    const cleanText = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
    parsedIncomingRaw = JSON.parse(cleanText);
  } catch (err: unknown) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Invalid --with contract JSON (${withPath}): ${(err as Error)?.message ?? String(err)}`
    );
  }
  const incoming = normalizeContract(parsedIncomingRaw);
  const incomingValidation = validateContract(incoming);
  if (!incomingValidation.ok) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Invalid --with contract (${withPath}): ${incomingValidation.errors.map((e) => e.message).join("; ")}`
    );
  }

  let onConflict: "prefix" | "overwrite" | "skip" = "prefix";
  if (flags["on-conflict"] !== undefined) {
    if (typeof flags["on-conflict"] !== "string" || !VALID_ON_CONFLICT.has(flags["on-conflict"].trim())) {
      throw new VibecodeError("CONTRACT_INVALID", "Invalid --on-conflict value; expected prefix, overwrite, or skip");
    }
    onConflict = flags["on-conflict"].trim() as "prefix" | "overwrite" | "skip";
  }

  const prefix = typeof flags.prefix === "string" && flags.prefix.trim() ? flags.prefix.trim() : undefined;
  const name = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : undefined;
  const merged = mergeContracts(base, incoming, { prefix, name, onConflict });
  const diff = diffContracts(base, merged.contract);

  let contractPath: string | undefined;
  let specPath: string | undefined;
  const dryRun = flags["dry-run"] === true;
  if (!dryRun) {
    if (flags.out !== undefined) {
      const { writeExportOutputFile } = await import("./core/store.js");
      contractPath = writeExportOutputFile(
        "merge",
        flags.out,
        JSON.stringify(merged.contract, null, 2) + "\n",
        { label: "merged contract" }
      );
    } else {
      contractPath = writeContract(merged.contract, process.cwd(), { force: true });
      if (flags["no-spec"] !== true) {
        const [{ writeSpecFile }] = await Promise.all([import("./core/spec-writer.js")]);
        const holdouts = readHoldouts(process.cwd());
        specPath = writeSpecFile(process.cwd(), { contract: merged.contract, holdoutCount: holdouts.length });
      }
    }
  }

  if (flags.pretty === true) {
    process.stdout.write(formatPrettyContractDiff(diff, { color: Boolean(process.stdout.isTTY) }) + "\n");
    return;
  }

  emit({
    ok: true,
    command: "merge",
    dryRun,
    ...(contractPath ? { contractPath } : {}),
    ...(specPath ? { specPath } : {}),
    addedInvariants: merged.addedInvariants,
    skippedInvariants: merged.skippedInvariants,
    renamedIds: merged.renamedIds,
    excludedHoldouts: merged.excludedHoldouts,
    mergedDomains: merged.mergedDomains,
    diff
  });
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

async function cmdFlake(flags: FlagsMap): Promise<void> {
  let cfg: VibecodeConfig | null = null;
  let rt: RuntimeTargetFlags;
  let targetArgv: string[] | undefined;
  let serveOpts: ResolvedCliServeOptions | null = null;
  let runs: number | undefined;
  try {
    cfg = await loadCliConfig(flags);
    ({ rt, targetArgv } = await resolveCliRuntimeTargets(flags, cfg));
    runs = parseIntFlag(flags, "runs", 2, 10, "CONFIG_INVALID");
    serveOpts = await resolveCliServeOptions(flags, cfg, {
      inferredWaitOn: inferWaitOnUrl(rt)
    });
  } catch (err: unknown) {
    fail(err, 2);
    return;
  }
  requireTargetOrMap(rt, "flake analysis");
  const target = rt.target ?? "";
  const headers = mergeCliHeaders(flags, cfg);
  const storageState = parseFileFlag(flags, "storage-state");
  const sliceArgs = splitCsvFlags(flagList(flags, "slice"));
  const [{ readContract }, { analyzeFlakes, formatPrettyFlake }, slicesMod] = await Promise.all([
    import("./core/store.js"),
    import("./diagnostics/flake.js"),
    sliceArgs.length > 0 ? import("./core/slices.js") : Promise.resolve(null)
  ]);
  const contract = readContract(process.cwd());
  const { invariantIds } = resolveScopeInvariantIds(contract, flags, slicesMod);

  const skipFixtures = flags["no-fixtures"] === true;
  const allowFixtureCommands = flags["allow-fixture-commands"] === true;
  const report = await runWithOptionalServe(
    serveOpts,
    { cwd: process.cwd(), ...(rt.vars ? { vars: rt.vars } : {}) },
    () =>
      analyzeFlakes(
        contract,
        {
          ...(runs !== undefined ? { runs } : {}),
          cwd: process.cwd(),
          target: target.trim(),
          ...(targetArgv ? { targetArgv } : {}),
          ...(rt.targets ? { targets: rt.targets } : {}),
          ...(rt.vars ? { vars: rt.vars } : {}),
          ...(skipFixtures ? { skipFixtures: true } : {}),
          strict: flags.strict === true || cfg?.strict === true,
          ...(invariantIds.length > 0 ? { invariantIds } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(storageState !== undefined ? { storageState } : {}),
          revealHoldouts: flags["reveal-holdouts"] === true
        },
        allowFixtureCommands
          ? {
              verifyContract: async (c: ContractV02, flakeCtx: OracleContext, flakeDeps?: VerifyDeps) => {
                const { verifyContract } = await import("./oracles/index.js");
                return verifyContract(
                  c,
                  {
                    ...flakeCtx,
                    allowFixtureCommands: true
                  },
                  flakeDeps
                );
              }
            }
          : {}
      )
  );

  if (flags.pretty === true) {
    process.stdout.write(scrubOutput(formatPrettyFlake(report, { color: Boolean(process.stdout.isTTY) })) + "\n");
  } else {
    emit({ command: "flake", ...report });
  }

  const allSkipped = report.invariants.length > 0 && report.skipped === report.invariants.length;
  process.exitCode = allSkipped ? 2 : report.ok ? 0 : 1;
}

function cmdHelp(): void {
  process.stdout.write(`vibecode-anything v${VERSION}

Commands:
  --version | -v                               Print the installed CLI version and exit 0
  discover [--dir <path>] [--pretty]           Inspect a project for frameworks, routes, specs, entrypoints & lock commands
  lock [--source <ref>] [--domain <d>] [--target <cmd-or-url>] [--name <id>] [--config <path>] [--force] [--strict]
       [--no-spec] [--no-verify] [--no-default-probes] [--device <serial>] [--check] [--pretty]
       [--probe <args>] [--probes <file.json>] [--route <path>] [--crawl-depth <1-3>] [--holdout-route <path>]
       [--endpoints <file.json>] [--base-url <url>] [--header <Key: Value>] [--storage-state <file>]
       [--env <KEY=VAL>] [--fs-diff] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Snapshot golden baseline into contract + lock.json (or check tamper/drift)
  init --domain <cli|web|api> --source <ref>   Create .vibecode/contract.json (v0.1 compatible)
  ingest --domain <cli|test|android|web|image|video|api|repo|mcp|stream|rea|cli-anything|postman|curl|graphql|http-file|insomnia|bruno|asyncapi|proto|openrpc> [--source <ref>] [--config <path>] [--no-spec] [--no-default-probes] [--device <serial>] [--crawl-depth <1-3>] [--holdout-route <path>] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Probe a reference and write .vibecode/contract.json + SPEC.md
                                               (--source is optional when --from-tests, --flow, --from-har, or --from-commands is passed)
                                               Options: --crop <w:h:x:y>, --env <KEY=VAL>, --fs-diff,
                                               --header <Key: Value>, --storage-state <file>, --pretty (formatted summary for --from-tests; JSON default otherwise),
                                               --from-commands <file>, --from-har <file>, --from-tests <path>
  verify --target "<command-or-url>" [--config <path>] [--device <serial>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--strict] [--invariant <id>] [--slice <id>]
         [--affected] [--fs-diff] [--reveal-holdouts] [--no-report] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Run the differential oracle, parity gate & report.html
                                               --affected verifies only git-changed impacted invariants (fail-closed full fallback);
                                               --target-map routes domains (web=http://localhost:3000, cli=./bin/app; repeatable,
                                               --target optional when given); --var / VIBECODE_VAR_* inject redacted {{vars.*}} secrets
  run --target "<command-or-url>" [--config <path>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--source <ref>] [--domain <d>] [--agent <auto|claude|codex|agy|opencode|mock:script>]
      [--max-iterations <n>] [--max-minutes <m>] [--slice <id>] [--strict] [--dry-run] [--force]
      [--no-report] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Closed-loop fresh-context agent build & verification
  report [--out <file>] [--badge <file.svg>] [--markdown <file.md>] [--sarif <file.sarif>] [--junit <file.xml>] [--no-report]
                                               Generate visual HTML proof, SVG parity badge, PR Markdown, SARIF 2.1.0, or JUnit XML
  export-tests [--format <node-test|vitest|pytest|shell|playwright>] [--out <file>] [--target <cmd-or-url>]
                                               Export visible invariants to standalone zero-dep regression tests
  export-openapi [--format <yaml|json>] [--out <file>] [--name <title>] [--base-url <url>]
                                               Compile visible HTTP invariants into OpenAPI 3.0.3 YAML/JSON
  export-http [--format <http-file|curl|postman>] [--out <file>] [--name <title>] [--base-url <url>]
                                               Export visible HTTP invariants as .http, cURL, or Postman v2.1 collection
  export-client [--format <ts-fetch|python|go>] [--out <file>] [--name <title>] [--base-url <url>] [--pretty]
                                               Compile visible HTTP invariants into typed TypeScript, Python, or Go clients
  export-har [--out <file>] [--name <title>] [--base-url <url>] [--pretty]
                                               Export visible HTTP and web invariants into a W3C HAR 1.2 archive
  export-graphql [--format <sdl|introspection>] [--out <file>] [--name <title>] [--pretty]
                                               Compile visible GraphQL & REST HTTP invariants into GraphQL SDL or Introspection JSON
  export-mcp [--format <node-mjs|ts>] [--out <file>] [--name <title>] [--base-url <url>] [--pretty]
                                               Compile visible HTTP and CLI invariants into a standalone zero-dep stdio MCP server
  export-schema [--format <zod|json-schema|typescript>] [--out <file>] [--name <title>] [--strict] [--pretty]
                                               Compile visible HTTP and CLI schemas into Zod, JSON Schema, or TypeScript guards
  export-load [--format <k6|artillery|node-bench>] [--out <file>] [--name <title>] [--base-url <url>] [--strict] [--pretty]
                                               Compile visible HTTP/web invariants into k6, Artillery, or Node load suites
  export-docs [--format <markdown|html|llms-txt>] [--out <file>] [--name <title>] [--base-url <url>] [--strict] [--pretty]
                                               Export visible API/web/CLI invariants as Markdown, zero-CDN HTML, or llms.txt
  export-ci [--format <github-actions|gitlab-ci|makefile>] [--out <file>] [--name <title>] [--target <cmd-or-url>] [--strict] [--cache] [--pretty]
                                               Generate GitHub Actions, GitLab CI, or Makefile parity verification pipelines
  export-server [--format <node-http|express-ts|python-http>] [--out <file>] [--name <title>] [--port <n>] [--strict] [--pretty]
                                               Generate runnable Node HTTP, Express TypeScript, or Python HTTP server scaffolds
                                               (Note: export-client/har/graphql/mcp/schema/load/docs/ci/server emit JSON by default or human-readable summaries with --pretty; export-tests/openapi/http always emit JSON)
  mock [--port <n>] [--strict-query] [--dry-run] [--pretty]     Serve a deterministic HTTP/stream/WS mock server from .vibecode/contract.json
  record --upstream <url> [--config <path>] [--port <n>] [--out <file.har>] [--max-requests <n>] [--max-minutes <m>] [--route <prefix>] [--redact-header <name>] [--var <KEY=VAL>] [--name <id>] [--no-spec] [--dry-run] [--pretty] [--strict] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Record live HTTP/API traffic to HAR 1.2 & auto-ingest contract + SPEC.md
  merge --with <contract.json> [--out <file>] [--prefix <p>] [--on-conflict <prefix|overwrite|skip>] [--dry-run] [--no-spec] [--pretty]
                                               Compose multi-domain contracts and inspect structural contract drift
  watch --target "<command-or-url>" [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--slice <id>] [--watch-path <dir>]
        [--debounce <ms>] [--smart] [--strict] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>]
                                               Re-run verification automatically on file changes (--smart runs only impacted invariants)
  status [--trends] [--pretty]                 Show contract metadata, adapters, slices, last report & verification trends
  diff [--invariant <id>] [--baseline <report.json>] [--with <contract.json>] [--reveal-holdouts] [--strict] [--pretty]
                                               Compare vs baseline report, diff two contracts (--with), or show last result/diff
  compare --ref "<cmd-or-url>" [--target "<cmd-or-url>"] [--target-map <domain=target>] [--domain <d>] [--name <id>] [--config <path>]
          [--probe <args>] [--probes <file.json>] [--no-default-probes] [--device <serial>] [--route <path>] [--crawl-depth <1-3>]
          [--holdout-route <path>] [--flow <file.json>] [--endpoints <file.json>] [--base-url <url>] [--env <KEY=VAL>] [--fs-diff]
          [--header <Key: Value>] [--storage-state <file>] [--var <KEY=VAL>] [--normalize <crlf,ansi,timestamps,paths,trim>]
          [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>]
          [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>] [--strict] [--save] [--force] [--no-spec] [--no-report] [--reveal-holdouts] [--pretty]
                                               Instant zero-residue A/B live comparison (persist contract + holdouts only with --save)
  diagnose [--brief] [--strict] [--pretty]     Root-cause failure triage, spatial heatmap & minimal repair brief
  flake --target "<command-or-url>" [--config <path>] [--target-map <domain=target>] [--var <KEY=VAL>] [--runs <2-10>] [--invariant <id>] [--slice <id>] [--strict]
        [--reveal-holdouts] [--no-fixtures] [--allow-fixture-commands] [--pretty] [--header <Key: Value>] [--storage-state <file>] [--serve <cmd>] [--wait-on <url>] [--serve-timeout <ms>]
                                               Run multi-pass flake & nondeterminism detection with normalize hints
  lint [--strength] [--strict] [--pretty]      Audit .vibecode/contract.json for secret leaks, weak checks, slice issues & oracle strength
  doctor [--scope project|global] [--strict] [--antigravity-dir <dir>] [--pretty]
                                               Check Node, adapters, agent CLIs, MCP registration & SKILL.md version drift
  mcp                                          Start the stdio MCP server
  setup [--clients auto|all|claude-code,cursor,antigravity,codex,opencode,windsurf,cline] [--scope project|global] [--update] [--local] [--dry-run] [--antigravity-dir <dir>]
                                               Register MCP + SKILL.md for coding agents (--update refreshes existing registrations)
  help                                         Show this help
`);
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));
  try {
    if (command === "--version" || command === "-v") {
      process.stdout.write(`vibecode-anything v${VERSION}\n`);
      return;
    }
    // `--help` after any subcommand must print help, never execute (e.g. `setup --help`).
    if (flags.help === true || flags.h === true || command === "help" || command === "--help" || command === "-h" || positionals.includes("-h")) {
      cmdHelp();
      return;
    }
    if (command === "init") await cmdInit(flags);
    else if (command === "discover") await cmdDiscover(flags, positionals);
    else if (command === "lock") await cmdLock(flags);
    else if (command === "ingest") await cmdIngest(flags);
    else if (command === "verify") await cmdVerify(flags);
    else if (command === "run") await cmdRun(flags);
    else if (command === "report") await cmdReport(flags);
    else if (command === "export-tests") await cmdExportTests(flags);
    else if (command === "export-openapi") await cmdExportOpenApi(flags);
    else if (command === "export-http") await cmdExportHttp(flags);
    else if (command === "export-client") await cmdExportClient(flags);
    else if (command === "export-har") await cmdExportHar(flags);
    else if (command === "export-graphql") await cmdExportGraphql(flags);
    else if (command === "export-mcp") await cmdExportMcp(flags);
    else if (command === "export-schema") await cmdExportSchema(flags);
    else if (command === "export-load") await cmdExportLoad(flags);
    else if (command === "export-docs") await cmdExportDocs(flags);
    else if (command === "export-ci") await cmdExportCi(flags);
    else if (command === "export-server") await cmdExportServer(flags);
    else if (command === "mock") await cmdMock(flags);
    else if (command === "record") await cmdRecord(flags);
    else if (command === "merge") await cmdMerge(flags);
    else if (command === "watch") await cmdWatch(flags);
    else if (command === "status") await cmdStatus(flags);
    else if (command === "diff") await cmdDiff(flags);
    else if (command === "compare") await cmdCompare(flags);
    else if (command === "diagnose") await cmdDiagnose(flags);
    else if (command === "flake") await cmdFlake(flags);
    else if (command === "lint") await cmdLint(flags);
    else if (command === "doctor") await cmdDoctor(flags);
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
