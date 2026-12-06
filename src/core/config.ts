import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorCode, errorMessage } from "./errors.js";
import { splitCommand } from "./exec.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  readBoundedFileUtf8,
  resolvePathViaExistingAncestor
} from "./security.js";
import type { CliProbeSpec, CommandSpec, IngestDomain, McpProbeSpec, ProbeSpec } from "./types.js";

export const DEFAULT_CONFIG_FILE = path.join(".vibecode", "config.json");
const MAX_CONFIG_BYTES = 256 * 1024;
const VALID_MCP_PROBE_OPS: ReadonlySet<string> = new Set([
  "handshake",
  "list_tools",
  "list_resources",
  "list_prompts",
  "rpc",
  "raw"
]);

export interface VibecodeConfig {
  domain?: IngestDomain | string;
  name?: string;
  source?: CommandSpec;
  target?: CommandSpec;
  targets?: Record<string, string>;
  probes?: Array<string | string[] | ProbeSpec>;
  noDefaultProbes?: boolean;
  device?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  baseUrl?: string;
  strict?: boolean;
  fsDiff?: boolean;
  timeoutMs?: number;
  serve?: CommandSpec;
  waitOn?: string;
  serveTimeoutMs?: number;
}

export interface LoadedProjectConfig {
  path: string;
  config: VibecodeConfig;
}

function validateCommandSpec(value: unknown, fieldName: string): CommandSpec {
  if (typeof value === "string") {
    if (!value.trim()) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" must be a non-empty string or string array.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" argv array must not be empty.`);
    }
    const argv: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i) || typeof value[i] !== "string") {
        throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}[${i}]" must be a string.`);
      }
      argv.push(value[i] as string);
    }
    if (!argv[0].trim()) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}[0]" (executable) must not be empty.`);
    }
    return argv;
  }
  throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" must be a string or argv string array.`);
}

function validateStringRecord(
  value: unknown,
  fieldName: string,
  options: { headerNames?: boolean } = {}
): Record<string, string> {
  if (!isPlainObjectSafe(value)) {
    throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" must be a JSON object of string values.`);
  }
  const out: Record<string, string> = {};
  for (const k of Object.getOwnPropertyNames(value)) {
    if (isForbiddenObjectKey(k)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" contains forbidden key "${k}".`);
    }
    if (STRICT_CONTROL_CHARS_RE.test(k)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" key must not contain control characters.`);
    }
    if (options.headerNames && (!k.trim() || !HTTP_HEADER_NAME_RE.test(k))) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" contains invalid HTTP header name "${k}".`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}.${k}" must be a string.`);
    }
    if (STRICT_CONTROL_CHARS_RE.test(desc.value)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Config field "${fieldName}.${k}" must not contain control characters.`
      );
    }
    out[k] = desc.value;
  }
  return out;
}

function assertNoForbiddenObjectKeysDeep(value: unknown, fieldPath: string, depth = 0): void {
  if (depth > 16 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        assertNoForbiddenObjectKeysDeep(value[i], `${fieldPath}[${i}]`, depth + 1);
      }
    }
    return;
  }
  if (!isPlainObjectSafe(value)) {
    throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldPath}" must be a plain JSON object.`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldPath}" contains forbidden key "${key}".`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldPath}.${key}" must be a plain data property.`);
    }
    assertNoForbiddenObjectKeysDeep(desc.value, `${fieldPath}.${key}`, depth + 1);
  }
}

function validateProbes(value: unknown): Array<string | string[] | ProbeSpec> {
  if (!Array.isArray(value)) {
    throw new VibecodeError("CONFIG_INVALID", 'Config field "probes" must be an array.');
  }
  const out: Array<string | string[] | ProbeSpec> = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}]" must not be sparse.`);
    }
    const item = value[i];
    if (typeof item === "string") {
      if (STRICT_CONTROL_CHARS_RE.test(item)) {
        throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}]" must not contain control characters.`);
      }
      out.push(item);
    } else if (Array.isArray(item)) {
      const argv: string[] = [];
      for (let j = 0; j < item.length; j++) {
        if (!Object.prototype.hasOwnProperty.call(item, j) || typeof item[j] !== "string") {
          throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}][${j}]" must be a string.`);
        }
        const arg = item[j] as string;
        if (STRICT_CONTROL_CHARS_RE.test(arg)) {
          throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}][${j}]" must not contain control characters.`);
        }
        argv.push(arg);
      }
      out.push(argv);
    } else if (isPlainObjectSafe(item) && Array.isArray(item.args)) {
      assertNoForbiddenObjectKeysDeep(item, `probes[${i}]`);
      for (let j = 0; j < item.args.length; j++) {
        if (!Object.prototype.hasOwnProperty.call(item.args, j) || typeof item.args[j] !== "string") {
          throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}].args[${j}]" must be a string.`);
        }
        if (STRICT_CONTROL_CHARS_RE.test(item.args[j] as string)) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].args[${j}]" must not contain control characters.`
          );
        }
      }
      if (item.name !== undefined) {
        if (typeof item.name !== "string" || STRICT_CONTROL_CHARS_RE.test(item.name)) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].name" must be a string without control characters.`
          );
        }
      }
      if (item.stdin !== undefined) {
        if (typeof item.stdin !== "string" || item.stdin.includes("\0")) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].stdin" must be a string without NUL bytes.`
          );
        }
      }
      if (item.env !== undefined) {
        validateStringRecord(item.env, `probes[${i}].env`);
      }
      out.push(item as unknown as CliProbeSpec);
    } else if (
      isPlainObjectSafe(item) &&
      ("method" in item || "rawFrame" in item || item.op === "raw")
    ) {
      assertNoForbiddenObjectKeysDeep(item, `probes[${i}]`);
      if (item.name !== undefined) {
        if (typeof item.name !== "string" || STRICT_CONTROL_CHARS_RE.test(item.name)) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].name" must be a string without control characters.`
          );
        }
      }
      if (item.expected !== undefined && !isPlainObjectSafe(item.expected)) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Config field "probes[${i}].expected" must be a plain JSON object.`
        );
      }
      if (item.op === "raw") {
        if (typeof item.rawFrame !== "string" || item.rawFrame.includes("\0")) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].rawFrame" must be a string without NUL bytes.`
          );
        }
        if (item.method !== undefined && (typeof item.method !== "string" || STRICT_CONTROL_CHARS_RE.test(item.method))) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].method" must be a string without control characters.`
          );
        }
      } else {
        if (
          typeof item.method !== "string" ||
          !item.method.trim() ||
          STRICT_CONTROL_CHARS_RE.test(item.method)
        ) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Config field "probes[${i}].method" must be a non-empty string without control characters.`
          );
        }
        if (item.op !== undefined) {
          if (
            typeof item.op !== "string" ||
            STRICT_CONTROL_CHARS_RE.test(item.op) ||
            !VALID_MCP_PROBE_OPS.has(item.op)
          ) {
            throw new VibecodeError(
              "CONFIG_INVALID",
              `Config field "probes[${i}].op" must be one of ${[...VALID_MCP_PROBE_OPS].join(", ")}.`
            );
          }
        }
      }
      out.push(item as unknown as McpProbeSpec);
    } else {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Config field "probes[${i}]" must be a string, string[], CLI probe spec ({ args }), or MCP probe spec ({ method } or { op: "raw", rawFrame }).`
      );
    }
  }
  return out;
}

/**
 * Convert a CommandSpec (string or argv array) into an argv token array.
 * When given an array, preserves every element verbatim without shell splitting or re-quoting.
 */
export function resolveCommandTokens(cmd: CommandSpec): string[] {
  if (Array.isArray(cmd)) {
    return [...cmd];
  }
  return splitCommand(cmd);
}

/** Format a CommandSpec as a human-readable single string for metadata/display. */
export function formatCommandSpecForDisplay(cmd: CommandSpec): string {
  if (typeof cmd === "string") return cmd;
  return cmd
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"']/.test(arg)) return arg;
      return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    })
    .join(" ");
}

/**
 * Load `.vibecode/config.json` (or an explicit `--config <path>`).
 * Returns `null` when no explicit path is provided and the default file does not exist.
 */
export function loadProjectConfig(cwd = process.cwd(), explicitPath?: string): LoadedProjectConfig | null {
  const root = path.resolve(cwd);
  if (explicitPath !== undefined && STRICT_CONTROL_CHARS_RE.test(explicitPath)) {
    throw new VibecodeError("CONFIG_INVALID", "Config path must not contain control characters.");
  }
  const resolvedPath = explicitPath ? path.resolve(root, explicitPath) : path.join(root, DEFAULT_CONFIG_FILE);

  if (isInsideVaultDirectory(resolvedPath)) {
    throw new VibecodeError("CONFIG_INVALID", "Config path must not point inside a holdout vault directory.");
  }
  const ancestorReal = resolvePathViaExistingAncestor(resolvedPath);
  if (ancestorReal && isInsideVaultDirectory(ancestorReal)) {
    throw new VibecodeError("CONFIG_INVALID", "Config path must not resolve inside a holdout vault directory.");
  }

  if (!explicitPath) {
    const configDir = path.dirname(resolvedPath);
    try {
      const dirStat = fs.lstatSync(configDir);
      if (dirStat.isSymbolicLink()) {
        throw new VibecodeError("CONFIG_INVALID", "Config directory .vibecode must not be a symbolic link.");
      }
      if (!dirStat.isDirectory()) {
        throw new VibecodeError("CONFIG_INVALID", `Config parent path is not a directory: ${configDir}`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      if (errorCode(err) !== "ENOENT") {
        throw new VibecodeError("CONFIG_INVALID", `Failed to inspect config directory: ${errorMessage(err)}`);
      }
    }
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedPath);
  } catch (err: unknown) {
    if (errorCode(err) === "ENOENT") {
      if (explicitPath) {
        throw new VibecodeError("CONFIG_INVALID", `Config file not found: ${explicitPath}`);
      }
      return null;
    }
    throw new VibecodeError("CONFIG_INVALID", `Failed to inspect config file ${resolvedPath}: ${errorMessage(err)}`);
  }

  if (lstat.isSymbolicLink()) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to load symlinked config file: ${resolvedPath}`);
  }
  if (lstat.isDirectory()) {
    throw new VibecodeError("CONFIG_INVALID", `Config path is a directory, expected a JSON file: ${resolvedPath}`);
  }
  if (!lstat.isFile()) {
    throw new VibecodeError("CONFIG_INVALID", `Config path must be a regular file: ${resolvedPath}`);
  }

  const read = readBoundedFileUtf8(resolvedPath, MAX_CONFIG_BYTES, { noFollow: true, rejectBinary: true });
  if (!read.ok) {
    if (read.reason === "oversized") {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Config file ${resolvedPath} exceeds maximum size (${MAX_CONFIG_BYTES} bytes).`
      );
    }
    throw new VibecodeError("CONFIG_INVALID", `Failed to read config file ${resolvedPath}: ${read.reason}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch (err: unknown) {
    throw new VibecodeError("CONFIG_INVALID", `Failed to parse config file ${resolvedPath}: ${errorMessage(err)}`);
  }

  if (!isPlainObjectSafe(parsed)) {
    throw new VibecodeError("CONFIG_INVALID", `Config file ${resolvedPath} must contain a top-level JSON object.`);
  }

  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Config file contains forbidden key "${key}".`);
    }
  }

  const config: VibecodeConfig = {};
  if (parsed.domain !== undefined) {
    if (typeof parsed.domain !== "string" || !parsed.domain.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "domain" must be a non-empty string.');
    }
    if (STRICT_CONTROL_CHARS_RE.test(parsed.domain)) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "domain" must not contain control characters.');
    }
    config.domain = parsed.domain.trim();
  }
  if (parsed.name !== undefined) {
    if (typeof parsed.name !== "string" || !parsed.name.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "name" must be a non-empty string.');
    }
    if (STRICT_CONTROL_CHARS_RE.test(parsed.name)) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "name" must not contain control characters.');
    }
    config.name = parsed.name.trim();
  }
  if (parsed.source !== undefined) {
    config.source = validateCommandSpec(parsed.source, "source");
  }
  if (parsed.target !== undefined) {
    config.target = validateCommandSpec(parsed.target, "target");
  }
  if (parsed.targets !== undefined) {
    config.targets = validateStringRecord(parsed.targets, "targets");
  }
  if (parsed.probes !== undefined) {
    config.probes = validateProbes(parsed.probes);
  }
  if (parsed.noDefaultProbes !== undefined) {
    if (typeof parsed.noDefaultProbes !== "boolean") {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "noDefaultProbes" must be a boolean.');
    }
    config.noDefaultProbes = parsed.noDefaultProbes;
  }
  if (parsed.device !== undefined) {
    if (typeof parsed.device !== "string" || !parsed.device.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "device" must be a non-empty string.');
    }
    if (STRICT_CONTROL_CHARS_RE.test(parsed.device)) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "device" must not contain control characters.');
    }
    config.device = parsed.device.trim();
  }
  if (parsed.env !== undefined) {
    config.env = validateStringRecord(parsed.env, "env");
  }
  if (parsed.headers !== undefined) {
    config.headers = validateStringRecord(parsed.headers, "headers", { headerNames: true });
  }
  if (parsed.baseUrl !== undefined) {
    if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "baseUrl" must be a non-empty string.');
    }
    if (STRICT_CONTROL_CHARS_RE.test(parsed.baseUrl)) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "baseUrl" must not contain control characters.');
    }
    config.baseUrl = parsed.baseUrl.trim();
  }
  if (parsed.strict !== undefined) {
    if (typeof parsed.strict !== "boolean") {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "strict" must be a boolean.');
    }
    config.strict = parsed.strict;
  }
  if (parsed.fsDiff !== undefined) {
    if (typeof parsed.fsDiff !== "boolean") {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "fsDiff" must be a boolean.');
    }
    config.fsDiff = parsed.fsDiff;
  }
  if (parsed.timeoutMs !== undefined) {
    if (typeof parsed.timeoutMs !== "number" || !Number.isFinite(parsed.timeoutMs) || parsed.timeoutMs <= 0) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "timeoutMs" must be a positive number.');
    }
    config.timeoutMs = parsed.timeoutMs;
  }
  if (parsed.serve !== undefined) {
    const serveSpec = validateCommandSpec(parsed.serve, "serve");
    if (typeof serveSpec === "string") {
      if (STRICT_CONTROL_CHARS_RE.test(serveSpec)) {
        throw new VibecodeError("CONFIG_INVALID", 'Config field "serve" must not contain control characters.');
      }
    } else {
      for (let i = 0; i < serveSpec.length; i++) {
        if (STRICT_CONTROL_CHARS_RE.test(serveSpec[i])) {
          throw new VibecodeError("CONFIG_INVALID", `Config field "serve[${i}]" must not contain control characters.`);
        }
      }
    }
    config.serve = serveSpec;
  }
  if (parsed.waitOn !== undefined) {
    if (typeof parsed.waitOn !== "string") {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "waitOn" must be a non-empty string.');
    }
    if (STRICT_CONTROL_CHARS_RE.test(parsed.waitOn)) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "waitOn" must not contain control characters.');
    }
    const trimmedWaitOn = parsed.waitOn.trim();
    if (!trimmedWaitOn) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "waitOn" must not be empty.');
    }
    if (!/^(?:http|https|tcp):\/\//i.test(trimmedWaitOn)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        'Config field "waitOn" must use an explicit "http://", "https://", or "tcp://" URL.'
      );
    }
    let parsedWaitOn: URL;
    try {
      parsedWaitOn = new URL(trimmedWaitOn);
    } catch {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "waitOn" is not a valid URL.');
    }
    if (parsedWaitOn.username !== "" || parsedWaitOn.password !== "") {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "waitOn" must not embed userinfo credentials.');
    }
    config.waitOn = trimmedWaitOn;
  }
  if (parsed.serveTimeoutMs !== undefined) {
    if (
      typeof parsed.serveTimeoutMs !== "number" ||
      !Number.isFinite(parsed.serveTimeoutMs) ||
      parsed.serveTimeoutMs < 100 ||
      parsed.serveTimeoutMs > 120_000
    ) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        'Config field "serveTimeoutMs" must be a finite number between 100 and 120000.'
      );
    }
    config.serveTimeoutMs = Math.floor(parsed.serveTimeoutMs);
  }

  return { path: resolvedPath, config };
}
