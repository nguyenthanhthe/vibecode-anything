import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "./errors.js";
import { splitCommand } from "./exec.js";
import { STRICT_CONTROL_CHARS_RE, isForbiddenObjectKey, isInsideVaultDirectory, isPlainObjectSafe } from "./security.js";
import type { CliProbeSpec, CommandSpec, IngestDomain } from "./types.js";

export const DEFAULT_CONFIG_FILE = path.join(".vibecode", "config.json");

export interface VibecodeConfig {
  domain?: IngestDomain | string;
  name?: string;
  source?: CommandSpec;
  target?: CommandSpec;
  targets?: Record<string, string>;
  probes?: Array<string | string[] | CliProbeSpec>;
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

function validateStringRecord(value: unknown, fieldName: string): Record<string, string> {
  if (!isPlainObjectSafe(value)) {
    throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" must be a JSON object of string values.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isForbiddenObjectKey(k)) {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}" contains forbidden key "${k}".`);
    }
    if (typeof v !== "string") {
      throw new VibecodeError("CONFIG_INVALID", `Config field "${fieldName}.${k}" must be a string.`);
    }
    out[k] = v;
  }
  return out;
}

function validateProbes(value: unknown): Array<string | string[] | CliProbeSpec> {
  if (!Array.isArray(value)) {
    throw new VibecodeError("CONFIG_INVALID", 'Config field "probes" must be an array.');
  }
  const out: Array<string | string[] | CliProbeSpec> = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item === "string") {
      out.push(item);
    } else if (Array.isArray(item)) {
      const argv: string[] = [];
      for (let j = 0; j < item.length; j++) {
        if (typeof item[j] !== "string") {
          throw new VibecodeError("CONFIG_INVALID", `Config field "probes[${i}][${j}]" must be a string.`);
        }
        argv.push(item[j] as string);
      }
      out.push(argv);
    } else if (isPlainObjectSafe(item) && Array.isArray(item.args) && item.args.every((a) => typeof a === "string")) {
      out.push(item as unknown as CliProbeSpec);
    } else {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Config field "probes[${i}]" must be a string, string[], or probe spec object with string[] args.`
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
  const resolvedPath = explicitPath ? path.resolve(root, explicitPath) : path.join(root, DEFAULT_CONFIG_FILE);

  if (isInsideVaultDirectory(resolvedPath)) {
    throw new VibecodeError("CONFIG_INVALID", "Config path must not point inside a holdout vault directory.");
  }

  if (!fs.existsSync(resolvedPath)) {
    if (explicitPath) {
      throw new VibecodeError("CONFIG_INVALID", `Config file not found: ${explicitPath}`);
    }
    return null;
  }

  if (fs.statSync(resolvedPath).isDirectory()) {
    throw new VibecodeError("CONFIG_INVALID", `Config path is a directory, expected a JSON file: ${resolvedPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (err: unknown) {
    throw new VibecodeError("CONFIG_INVALID", `Failed to parse config file ${resolvedPath}: ${errorMessage(err)}`);
  }

  if (!isPlainObjectSafe(parsed)) {
    throw new VibecodeError("CONFIG_INVALID", `Config file ${resolvedPath} must contain a top-level JSON object.`);
  }

  for (const key of Object.keys(parsed)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Config file contains forbidden key "${key}".`);
    }
  }

  const config: VibecodeConfig = {};
  if (parsed.domain !== undefined) {
    if (typeof parsed.domain !== "string" || !parsed.domain.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "domain" must be a non-empty string.');
    }
    config.domain = parsed.domain.trim();
  }
  if (parsed.name !== undefined) {
    if (typeof parsed.name !== "string" || !parsed.name.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "name" must be a non-empty string.');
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
    config.device = parsed.device.trim();
  }
  if (parsed.env !== undefined) {
    config.env = validateStringRecord(parsed.env, "env");
  }
  if (parsed.headers !== undefined) {
    config.headers = validateStringRecord(parsed.headers, "headers");
  }
  if (parsed.baseUrl !== undefined) {
    if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.trim()) {
      throw new VibecodeError("CONFIG_INVALID", 'Config field "baseUrl" must be a non-empty string.');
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
