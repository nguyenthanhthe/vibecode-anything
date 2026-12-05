/**
 * Zero-dependency declarative stateful fixture & guaranteed rollback engine.
 *
 * Supports workspace file seeding (UTF-8 / base64), recursive workspace snapshots
 * with anti-symlink-swap rollback, relative-origin HTTP setup/teardown hooks
 * (with runtime `{{vars.NAME}}` interpolation, manual redirects, and timeouts),
 * and opt-in shell-free command setup/teardown hooks.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "./errors.js";
import { VALID_DOMAINS } from "./schema.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  redactSensitiveText,
  sanitizeSingleLine,
  stripTerminalEscapes
} from "./security.js";
import {
  redactRuntimeVars,
  resolveTargetForInvariant,
  type TargetMap
} from "./target-map.js";
import type { Domain } from "./types.js";

export const MAX_FIXTURE_SEED_FILES = 50;
export const MAX_FIXTURE_SEED_BYTES = 1024 * 1024;
export const MAX_FIXTURE_SNAPSHOT_PATHS = 50;
export const MAX_FIXTURE_SNAPSHOT_FILES = 200;
export const MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_FIXTURE_HOOKS = 20;
export const DEFAULT_FIXTURE_HOOK_TIMEOUT_MS = 10_000;
export const MAX_FIXTURE_HOOK_TIMEOUT_MS = 30_000;

const MIN_FIXTURE_HOOK_TIMEOUT_MS = 50;
const MAX_SNAPSHOT_DEPTH = 16;
const MAX_REMOVE_DEPTH = 32;
const MAX_JSON_BODY_DEPTH = 32;
const MAX_HTTP_HOOK_PATH_CHARS = 4096;
const MAX_HTTP_HOOK_HEADERS = 64;
const MAX_HTTP_HOOK_BODY_BYTES = 1024 * 1024;
const MAX_HTTP_ERROR_BODY_READ_BYTES = 16 * 1024;
const MAX_HTTP_EXPECT_STATUS_LIST = 20;
const MAX_COMMAND_LEN = 1024;
const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_ARG_CHARS = 8192;
const MAX_COMMAND_ENV_VARS = 64;
const MAX_COMMAND_ENV_VAL_CHARS = 16_384;
const MAX_COMMAND_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PRETTY_RECORDS = 25;
const MAX_PRETTY_WARNINGS = 15;

export interface FixtureSeedFile {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface FixtureHttpHook {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  expectStatus?: number | number[];
  timeoutMs?: number;
  targetDomain?: string;
}

export interface FixtureCommandHook {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  expectExitCode?: number;
}

export interface ContractFixtures {
  seedFiles?: FixtureSeedFile[];
  snapshotPaths?: string[];
  httpSetup?: FixtureHttpHook[];
  httpTeardown?: FixtureHttpHook[];
  commandSetup?: FixtureCommandHook[];
  commandTeardown?: FixtureCommandHook[];
}

export type FixturePhaseKind =
  | "seed"
  | "snapshot"
  | "http_setup"
  | "http_teardown"
  | "command_setup"
  | "command_teardown"
  | "rollback";

export interface FixturePhaseRecord {
  kind: FixturePhaseKind;
  target: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  detail?: string;
}

export interface FixtureRunSummary {
  applied: boolean;
  rolledBack: boolean;
  seededFiles: number;
  restoredPaths: number;
  removedNewPaths: number;
  httpSetupCount: number;
  httpTeardownCount: number;
  commandSetupCount: number;
  commandTeardownCount: number;
  failedHooks: number;
  warnings: string[];
  records: FixturePhaseRecord[];
  totalDurationMs: number;
}

export interface FixtureExecutionOptions {
  cwd: string;
  target?: string;
  targets?: TargetMap;
  vars?: Record<string, string>;
  headers?: Record<string, string>;
  allowCommandHooks?: boolean;
  skipFixtures?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface FixtureValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  normalized?: ContractFixtures;
}

export interface WorkspaceSnapshotFileEntry {
  relPath: string;
  content: Buffer;
  mode?: number;
}

export interface WorkspaceSnapshotDirEntry {
  relPath: string;
  mode?: number;
}

export interface WorkspaceSnapshotEntry {
  relPath: string;
  existed: boolean;
  kind: "missing" | "file" | "directory";
  content?: Buffer;
  mode?: number;
  files?: WorkspaceSnapshotFileEntry[];
  directories?: WorkspaceSnapshotDirEntry[];
  /** Shallowest ancestor that did not exist at capture time (for empty-dir cleanup on rollback). */
  firstMissingAncestor?: string;
}

export interface WorkspaceSnapshot {
  rootDir: string;
  capturedAt: string;
  entries: WorkspaceSnapshotEntry[];
  totalFiles: number;
  totalBytes: number;
}

export interface RestoreWorkspaceSnapshotsResult {
  restoredPaths: number;
  removedNewPaths: number;
  errors: string[];
}

export interface FormatPrettyFixtureSummaryOptions {
  color?: boolean;
}

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "seedFiles",
  "snapshotPaths",
  "httpSetup",
  "httpTeardown",
  "commandSetup",
  "commandTeardown"
]);

const ALLOWED_SEED_KEYS: ReadonlySet<string> = new Set(["path", "content", "encoding"]);
const ALLOWED_HTTP_HOOK_KEYS: ReadonlySet<string> = new Set([
  "method",
  "path",
  "headers",
  "body",
  "expectStatus",
  "timeoutMs",
  "targetDomain"
]);
const ALLOWED_COMMAND_HOOK_KEYS: ReadonlySet<string> = new Set([
  "command",
  "args",
  "env",
  "timeoutMs",
  "expectExitCode"
]);

const VALID_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);

const FORBIDDEN_FIXTURE_SEGMENTS: ReadonlySet<string> = new Set([
  ".vibecode",
  ".git",
  "node_modules",
  ".vibecode-vault"
]);

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VAR_PLACEHOLDER_RE = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
const HAS_VAR_PLACEHOLDER_RE = /\{\{\s*vars\.[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}/;
const USERINFO_IN_FIRST_SEG_RE = /^\/[^/?#]*@/;
const COMMAND_SHELL_METACHAR_RE = /[;&|`$<>]/;
const SENSITIVE_ENV_KEY_RE =
  /(?:secret|token|password|passwd|passphrase|api[_-]?key|apikey|private[_-]?key|auth|cookie|credential|jwt|session|csrf|xsrf|signing[_-]?key|webhook[_-]?secret)/i;

// C0/DEL/C1 controls, Unicode line separators, and bidi overrides.
// eslint-disable-next-line no-control-regex
const STRICT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// HTTP header values allow SP (0x20) and HTAB (0x09) but never NUL, CR, LF, other C0, DEL, C1, or bidi.
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_UNSAFE_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const SENSITIVE_HEADER_NAME_RE =
  /(?:authorization|proxy[-_]?authorization|www[-_]?authenticate|proxy[-_]?authenticate|cookie|set[-_]?cookie|api[-_]?key|apikey|token|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session(?:[-_]?id)?|jwt|hmac|signature|signing[-_]?key|webhook[-_]?secret|(?:^|[-_])auth(?:$|[-_]))/i;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function configError(message: string, details?: unknown): VibecodeError {
  return new VibecodeError(
    "CONFIG_INVALID",
    sanitizeSingleLine(message, 400),
    details !== undefined ? { details } : {}
  );
}

function defineOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSamePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function canonicalRelKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

/**
 * Returns true if an HTTP header name commonly carries credentials, secrets, or session tokens.
 */
export function isSensitiveHeaderName(name: string): boolean {
  if (typeof name !== "string") return false;
  const cleaned = stripTerminalEscapes(name).trim();
  if (!cleaned) return false;
  return SENSITIVE_HEADER_NAME_RE.test(cleaned);
}

function isPlainRecordSafe(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Reads own data properties of a plain object strictly via property descriptors.
 * Never invokes getters or crashes on hostile Proxies; rejects forbidden prototype keys.
 */
function safeReadPlainObject(
  raw: unknown,
  label: string,
  errors: string[]
): Map<string, unknown> | null {
  try {
    if (!isPlainRecordSafe(raw)) {
      errors.push(`${label}: must be a plain object.`);
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const entries = new Map<string, unknown>();
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (isForbiddenObjectKey(key)) {
        errors.push(`${label}: forbidden property key ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
        return null;
      }
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc) continue;
      if (!("value" in desc)) {
        errors.push(`${label}.${sanitizeSingleLine(key, 64)}: accessor properties are not allowed.`);
        return null;
      }
      entries.set(key, desc.value);
    }
    return entries;
  } catch (err: unknown) {
    errors.push(`${label}: object could not be read safely (${sanitizeSingleLine(errorMessage(err), 160)}).`);
    return null;
  }
}

/**
 * Reads array elements via own descriptors so hostile Proxies/getters cannot throw uncaught errors.
 */
function safeReadArray(
  raw: unknown,
  label: string,
  maxItems: number,
  errors: string[]
): unknown[] | null {
  try {
    if (!Array.isArray(raw)) {
      errors.push(`${label}: must be an array.`);
      return null;
    }
    const len = raw.length;
    if (!Number.isInteger(len) || len < 0) {
      errors.push(`${label}: invalid array length.`);
      return null;
    }
    if (len > maxItems) {
      errors.push(`${label}: exceeds maximum length of ${maxItems} (got ${len}).`);
      return null;
    }
    const items: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(raw, String(i));
      if (!desc) {
        errors.push(`${label}[${i}]: sparse array holes are not allowed.`);
        return null;
      }
      if (!("value" in desc)) {
        errors.push(`${label}[${i}]: accessor elements are not allowed.`);
        return null;
      }
      items.push(desc.value);
    }
    return items;
  } catch (err: unknown) {
    errors.push(`${label}: array could not be read safely (${sanitizeSingleLine(errorMessage(err), 160)}).`);
    return null;
  }
}

/**
 * Deeply validates and clones an arbitrary JSON-compatible value via descriptor-only reads.
 */
function safeCloneJsonValue(
  raw: unknown,
  label: string,
  errors: string[],
  depth = 0,
  ancestors = new WeakSet<object>()
): { ok: boolean; value: unknown } {
  if (depth > MAX_JSON_BODY_DEPTH) {
    errors.push(`${label}: exceeds maximum nesting depth of ${MAX_JSON_BODY_DEPTH}.`);
    return { ok: false, value: undefined };
  }
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") {
    return { ok: true, value: raw };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      errors.push(`${label}: numeric values must be finite.`);
      return { ok: false, value: undefined };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw !== "object") {
    errors.push(`${label}: unsupported JSON value type "${typeof raw}".`);
    return { ok: false, value: undefined };
  }

  let isArr = false;
  try {
    isArr = Array.isArray(raw);
    if (ancestors.has(raw)) {
      errors.push(`${label}: circular reference is not allowed.`);
      return { ok: false, value: undefined };
    }
  } catch (err: unknown) {
    errors.push(`${label}: value could not be inspected safely (${sanitizeSingleLine(errorMessage(err), 160)}).`);
    return { ok: false, value: undefined };
  }

  ancestors.add(raw);
  try {
    if (isArr) {
      const items = safeReadArray(raw, label, 10_000, errors);
      if (!items) return { ok: false, value: undefined };
      const out: unknown[] = [];
      for (let i = 0; i < items.length; i++) {
        const cloned = safeCloneJsonValue(items[i], `${label}[${i}]`, errors, depth + 1, ancestors);
        if (!cloned.ok) return { ok: false, value: undefined };
        out.push(cloned.value);
      }
      return { ok: true, value: out };
    }

    const entries = safeReadPlainObject(raw, label, errors);
    if (!entries) return { ok: false, value: undefined };
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      const cloned = safeCloneJsonValue(v, `${label}.${sanitizeSingleLine(k, 64)}`, errors, depth + 1, ancestors);
      if (!cloned.ok) return { ok: false, value: undefined };
      defineOwn(out, k, cloned.value);
    }
    return { ok: true, value: out };
  } finally {
    ancestors.delete(raw);
  }
}

/**
 * Validates and normalizes a workspace-relative fixture file or snapshot path.
 * Returns normalized POSIX relative path (e.g. "data/state.json"), or null on validation failure.
 */
function validateFixtureRelPath(raw: unknown, label: string, errors: string[]): string | null {
  if (typeof raw !== "string") {
    errors.push(`${label}: path must be a non-empty string.`);
    return null;
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    errors.push(`${label}: path must not contain NUL or control characters.`);
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    errors.push(`${label}: path must not be empty.`);
    return null;
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    path.isAbsolute(trimmed) ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    hasCrossPlatformPathEscape(trimmed)
  ) {
    errors.push(`${label}: path must be a relative path inside the workspace without traversal or drive prefixes.`);
    return null;
  }

  const slashNorm = trimmed.replace(/\\/g, "/");
  const rawSegments = slashNorm.split("/");
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      errors.push(`${label}: path traversal ("..") is not allowed.`);
      return null;
    }
    if (/^\s|[.\s]$/.test(seg)) {
      errors.push(`${label}: path segments must not have leading whitespace or trailing dots/spaces.`);
      return null;
    }
    if (seg.includes(":")) {
      errors.push(`${label}: path segments must not contain ":".`);
      return null;
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg.trim())) {
      errors.push(`${label}: path segment ${JSON.stringify(sanitizeSingleLine(seg, 32))} is a reserved device name.`);
      return null;
    }
    if (hasVaultOrHoldoutSegment(seg)) {
      errors.push(`${label}: touching vault or holdout paths is not allowed.`);
      return null;
    }
    const lower = seg.toLowerCase();
    if (FORBIDDEN_FIXTURE_SEGMENTS.has(lower)) {
      errors.push(`${label}: touching protected directory "${seg}" is not allowed.`);
      return null;
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    errors.push(`${label}: path must refer to a file or subdirectory inside the workspace, not workspace root.`);
    return null;
  }

  const normalized = cleanSegments.join("/");
  if (hasVaultOrHoldoutSegment(normalized)) {
    errors.push(`${label}: touching vault or holdout paths is not allowed.`);
    return null;
  }
  if (isSecretRelativePath(normalized)) {
    errors.push(`${label}: touching secret or credential files is not allowed.`);
    return null;
  }

  return normalized;
}

/**
 * Validates that an HTTP hook path is a strictly relative origin path starting with `/`.
 * Prevents cross-origin SSRF (`http://`, `https://`, `//evil`, `\`, userinfo `@`, CRLF).
 */
function validateHttpHookPath(raw: unknown, label: string, errors: string[]): string | null {
  if (typeof raw !== "string") {
    errors.push(`${label}: path must be a non-empty string starting with "/".`);
    return null;
  }
  if (!raw || raw.length > MAX_HTTP_HOOK_PATH_CHARS) {
    errors.push(`${label}: path must be between 1 and ${MAX_HTTP_HOOK_PATH_CHARS} characters.`);
    return null;
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    errors.push(`${label}: path must not contain control characters or CRLF.`);
    return null;
  }
  if (!raw.startsWith("/")) {
    errors.push(`${label}: path must be a relative origin path starting with "/".`);
    return null;
  }
  if (raw.startsWith("//")) {
    errors.push(`${label}: protocol-relative paths ("//...") are forbidden.`);
    return null;
  }
  if (raw.includes("\\")) {
    errors.push(`${label}: backslashes are forbidden in HTTP hook paths.`);
    return null;
  }
  const beforeQuery = raw.split(/[?#]/, 1)[0] ?? raw;
  if (beforeQuery.includes("://")) {
    errors.push(`${label}: embedded URL schemes are forbidden in HTTP hook paths.`);
    return null;
  }
  if (USERINFO_IN_FIRST_SEG_RE.test(raw)) {
    errors.push(`${label}: userinfo-style "@"-delimited authority segments are forbidden.`);
    return null;
  }

  // Verify WHATWG URL parsing stays strictly on the dummy origin without credentials
  // and does not normalize `..` segments into a protocol-relative or userinfo-style path.
  const probe = raw.replace(VAR_PLACEHOLDER_RE, "placeholder");
  try {
    const parsed = new URL(probe, "http://fixture.invalid");
    if (
      parsed.origin !== "http://fixture.invalid" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname.startsWith("//") ||
      USERINFO_IN_FIRST_SEG_RE.test(parsed.pathname)
    ) {
      errors.push(`${label}: path must stay on the target origin without userinfo.`);
      return null;
    }
  } catch {
    errors.push(`${label}: path is not a valid relative URL path.`);
    return null;
  }

  return raw;
}

function validateTimeoutMs(raw: unknown, label: string, errors: string[]): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    errors.push(`${label}: timeoutMs must be a finite number.`);
    return undefined;
  }
  const value = Math.floor(raw);
  if (value < MIN_FIXTURE_HOOK_TIMEOUT_MS || value > MAX_FIXTURE_HOOK_TIMEOUT_MS) {
    errors.push(
      `${label}: timeoutMs must be between ${MIN_FIXTURE_HOOK_TIMEOUT_MS} and ${MAX_FIXTURE_HOOK_TIMEOUT_MS} (got ${raw}).`
    );
    return undefined;
  }
  return value;
}

function validateHeadersObject(
  raw: unknown,
  label: string,
  errors: string[],
  warnings: string[]
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const entries = safeReadPlainObject(raw, label, errors);
  if (!entries) return undefined;
  if (entries.size > MAX_HTTP_HOOK_HEADERS) {
    errors.push(`${label}: exceeds maximum of ${MAX_HTTP_HOOK_HEADERS} headers.`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of entries) {
    const name = rawKey.trim();
    if (!name || STRICT_CONTROL_CHARS_RE.test(rawKey) || !HTTP_HEADER_NAME_RE.test(name)) {
      errors.push(`${label}: invalid HTTP header name ${JSON.stringify(sanitizeSingleLine(rawKey, 64))}.`);
      continue;
    }
    if (typeof rawVal !== "string") {
      errors.push(`${label}[${JSON.stringify(name)}]: header value must be a string.`);
      continue;
    }
    if (HEADER_VALUE_UNSAFE_RE.test(rawVal)) {
      errors.push(`${label}[${JSON.stringify(name)}]: header value must not contain CRLF or control characters.`);
      continue;
    }
    if (isSensitiveHeaderName(name) && rawVal.trim().length > 0 && !HAS_VAR_PLACEHOLDER_RE.test(rawVal)) {
      warnings.push(
        `${label}[${JSON.stringify(name)}]: sensitive header uses a literal value; prefer "{{vars.NAME}}" to avoid embedding secrets in contracts.`
      );
    }
    defineOwn(out, name, rawVal);
  }
  return out;
}

function validateHttpHooks(
  raw: unknown,
  label: string,
  errors: string[],
  warnings: string[]
): FixtureHttpHook[] | undefined {
  if (raw === undefined) return undefined;
  const items = safeReadArray(raw, label, MAX_FIXTURE_HOOKS, errors);
  if (!items) return undefined;

  const normalized: FixtureHttpHook[] = [];
  for (let i = 0; i < items.length; i++) {
    const itemLabel = `${label}[${i}]`;
    const entries = safeReadPlainObject(items[i], itemLabel, errors);
    if (!entries) continue;

    for (const key of entries.keys()) {
      if (!ALLOWED_HTTP_HOOK_KEYS.has(key)) {
        errors.push(`${itemLabel}: unknown property ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
      }
    }

    const rawMethod = entries.get("method");
    let method = "";
    if (typeof rawMethod !== "string" || !rawMethod.trim()) {
      errors.push(`${itemLabel}.method: must be a valid HTTP verb.`);
    } else {
      const upper = rawMethod.trim().toUpperCase();
      if (!VALID_HTTP_METHODS.has(upper)) {
        errors.push(
          `${itemLabel}.method: unsupported HTTP verb ${JSON.stringify(sanitizeSingleLine(rawMethod, 32))}; expected one of ${[...VALID_HTTP_METHODS].join(", ")}.`
        );
      } else {
        method = upper;
      }
    }

    const hookPath = validateHttpHookPath(entries.get("path"), `${itemLabel}.path`, errors);
    const headers = validateHeadersObject(entries.get("headers"), `${itemLabel}.headers`, errors, warnings);

    let body: unknown = undefined;
    if (entries.has("body") && entries.get("body") !== undefined) {
      const rawBody = entries.get("body");
      if (typeof rawBody === "string") {
        if (Buffer.byteLength(rawBody, "utf8") > MAX_HTTP_HOOK_BODY_BYTES) {
          errors.push(`${itemLabel}.body: exceeds maximum size of ${MAX_HTTP_HOOK_BODY_BYTES} bytes.`);
        } else {
          body = rawBody;
        }
      } else {
        const cloned = safeCloneJsonValue(rawBody, `${itemLabel}.body`, errors);
        if (cloned.ok) {
          let serialized = "";
          try {
            serialized = JSON.stringify(cloned.value) ?? "";
          } catch {
            errors.push(`${itemLabel}.body: must be JSON-serializable.`);
          }
          if (Buffer.byteLength(serialized, "utf8") > MAX_HTTP_HOOK_BODY_BYTES) {
            errors.push(`${itemLabel}.body: exceeds maximum size of ${MAX_HTTP_HOOK_BODY_BYTES} bytes.`);
          } else {
            body = cloned.value;
          }
        }
      }
    }

    let expectStatus: number | number[] | undefined;
    if (entries.has("expectStatus") && entries.get("expectStatus") !== undefined) {
      const rawExpect = entries.get("expectStatus");
      if (typeof rawExpect === "number") {
        if (!Number.isInteger(rawExpect) || rawExpect < 100 || rawExpect > 599) {
          errors.push(`${itemLabel}.expectStatus: HTTP status must be an integer in 100..599.`);
        } else {
          expectStatus = rawExpect;
        }
      } else if (Array.isArray(rawExpect)) {
        const statusItems = safeReadArray(rawExpect, `${itemLabel}.expectStatus`, MAX_HTTP_EXPECT_STATUS_LIST, errors);
        if (statusItems) {
          if (statusItems.length === 0) {
            errors.push(`${itemLabel}.expectStatus: array must not be empty.`);
          } else {
            const list: number[] = [];
            for (let j = 0; j < statusItems.length; j++) {
              const s = statusItems[j];
              if (typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599) {
                errors.push(`${itemLabel}.expectStatus[${j}]: HTTP status must be an integer in 100..599.`);
              } else {
                list.push(s);
              }
            }
            expectStatus = list;
          }
        }
      } else {
        errors.push(`${itemLabel}.expectStatus: must be an HTTP status integer or array of integers.`);
      }
    }

    const timeoutMs = validateTimeoutMs(entries.get("timeoutMs"), `${itemLabel}.timeoutMs`, errors);

    let targetDomain: string | undefined;
    if (entries.has("targetDomain") && entries.get("targetDomain") !== undefined) {
      const rawDom = entries.get("targetDomain");
      if (typeof rawDom !== "string" || isForbiddenObjectKey(rawDom) || !VALID_DOMAINS.has(rawDom.trim())) {
        errors.push(
          `${itemLabel}.targetDomain: invalid domain ${JSON.stringify(sanitizeSingleLine(String(rawDom), 32))}; expected one of ${[...VALID_DOMAINS].join(", ")}.`
        );
      } else {
        targetDomain = rawDom.trim();
      }
    }

    if (method && hookPath) {
      const hook: FixtureHttpHook = { method, path: hookPath };
      if (headers !== undefined) hook.headers = headers;
      if (body !== undefined) hook.body = body;
      if (expectStatus !== undefined) hook.expectStatus = expectStatus;
      if (timeoutMs !== undefined) hook.timeoutMs = timeoutMs;
      if (targetDomain !== undefined) hook.targetDomain = targetDomain;
      normalized.push(hook);
    }
  }

  return normalized;
}

function validateCommandHooks(
  raw: unknown,
  label: string,
  errors: string[]
): FixtureCommandHook[] | undefined {
  if (raw === undefined) return undefined;
  const items = safeReadArray(raw, label, MAX_FIXTURE_HOOKS, errors);
  if (!items) return undefined;

  const normalized: FixtureCommandHook[] = [];
  for (let i = 0; i < items.length; i++) {
    const itemLabel = `${label}[${i}]`;
    const entries = safeReadPlainObject(items[i], itemLabel, errors);
    if (!entries) continue;

    for (const key of entries.keys()) {
      if (!ALLOWED_COMMAND_HOOK_KEYS.has(key)) {
        errors.push(`${itemLabel}: unknown property ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
      }
    }

    const rawCmd = entries.get("command");
    let command = "";
    if (typeof rawCmd !== "string" || !rawCmd.trim()) {
      errors.push(`${itemLabel}.command: must be a non-empty string.`);
    } else if (STRICT_CONTROL_CHARS_RE.test(rawCmd)) {
      errors.push(`${itemLabel}.command: must not contain NUL, CRLF, or control characters.`);
    } else if (COMMAND_SHELL_METACHAR_RE.test(rawCmd)) {
      errors.push(`${itemLabel}.command: must not contain shell metacharacters.`);
    } else if (rawCmd.trim().length > MAX_COMMAND_LEN) {
      errors.push(`${itemLabel}.command: exceeds maximum length of ${MAX_COMMAND_LEN} characters.`);
    } else {
      command = rawCmd.trim();
    }

    let args: string[] | undefined;
    if (entries.has("args") && entries.get("args") !== undefined) {
      const rawArgs = safeReadArray(entries.get("args"), `${itemLabel}.args`, MAX_COMMAND_ARGS, errors);
      if (rawArgs) {
        args = [];
        for (let j = 0; j < rawArgs.length; j++) {
          const arg = rawArgs[j];
          if (typeof arg !== "string") {
            errors.push(`${itemLabel}.args[${j}]: must be a string.`);
          } else if (arg.includes("\0")) {
            errors.push(`${itemLabel}.args[${j}]: NUL bytes are not allowed.`);
          } else if (arg.length > MAX_COMMAND_ARG_CHARS) {
            errors.push(`${itemLabel}.args[${j}]: exceeds maximum length of ${MAX_COMMAND_ARG_CHARS} characters.`);
          } else {
            args.push(arg);
          }
        }
      }
    }

    let env: Record<string, string> | undefined;
    if (entries.has("env") && entries.get("env") !== undefined) {
      const envEntries = safeReadPlainObject(entries.get("env"), `${itemLabel}.env`, errors);
      if (envEntries) {
        if (envEntries.size > MAX_COMMAND_ENV_VARS) {
          errors.push(`${itemLabel}.env: exceeds maximum of ${MAX_COMMAND_ENV_VARS} variables.`);
        } else {
          env = {};
          for (const [k, v] of envEntries) {
            if (!k || k.includes("=") || STRICT_CONTROL_CHARS_RE.test(k)) {
              errors.push(`${itemLabel}.env: invalid variable name ${JSON.stringify(sanitizeSingleLine(k, 64))}.`);
              continue;
            }
            if (typeof v !== "string") {
              errors.push(`${itemLabel}.env[${JSON.stringify(k)}]: value must be a string.`);
              continue;
            }
            if (v.includes("\0")) {
              errors.push(`${itemLabel}.env[${JSON.stringify(k)}]: value must not contain NUL bytes.`);
              continue;
            }
            if (v.length > MAX_COMMAND_ENV_VAL_CHARS) {
              errors.push(
                `${itemLabel}.env[${JSON.stringify(k)}]: exceeds maximum length of ${MAX_COMMAND_ENV_VAL_CHARS} characters.`
              );
              continue;
            }
            defineOwn(env, k, v);
          }
        }
      }
    }

    const timeoutMs = validateTimeoutMs(entries.get("timeoutMs"), `${itemLabel}.timeoutMs`, errors);

    let expectExitCode: number | undefined;
    if (entries.has("expectExitCode") && entries.get("expectExitCode") !== undefined) {
      const rawCode = entries.get("expectExitCode");
      if (typeof rawCode !== "number" || !Number.isInteger(rawCode) || rawCode < 0 || rawCode > 255) {
        errors.push(`${itemLabel}.expectExitCode: must be an integer in 0..255.`);
      } else {
        expectExitCode = rawCode;
      }
    }

    if (command) {
      const hook: FixtureCommandHook = { command };
      if (args !== undefined) hook.args = args;
      if (env !== undefined) hook.env = env;
      if (timeoutMs !== undefined) hook.timeoutMs = timeoutMs;
      if (expectExitCode !== undefined) hook.expectExitCode = expectExitCode;
      normalized.push(hook);
    }
  }

  return normalized;
}

function decodeSeedBytes(seed: FixtureSeedFile): Buffer {
  if (seed.encoding === "base64") {
    return Buffer.from(seed.content.replace(/\s+/g, ""), "base64");
  }
  return Buffer.from(seed.content, "utf8");
}

/**
 * Validates and normalizes a declarative `ContractFixtures` configuration.
 * Uses descriptor-only plain-object inspection (immune to hostile Proxies/getters
 * and prototype pollution) and enforces strict path, size, and SSRF invariants.
 */
export function validateContractFixtures(raw: unknown): FixtureValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const entries = safeReadPlainObject(raw, "fixtures", errors);
  if (!entries) {
    return { valid: false, errors, warnings };
  }

  for (const key of entries.keys()) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`fixtures: unknown top-level property ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
    }
  }

  const normalized: ContractFixtures = {};

  // 1. seedFiles
  if (entries.has("seedFiles") && entries.get("seedFiles") !== undefined) {
    const rawSeeds = safeReadArray(entries.get("seedFiles"), "fixtures.seedFiles", MAX_FIXTURE_SEED_FILES, errors);
    if (rawSeeds) {
      const seeds: FixtureSeedFile[] = [];
      const seenSeedPaths = new Set<string>();
      for (let i = 0; i < rawSeeds.length; i++) {
        const itemLabel = `fixtures.seedFiles[${i}]`;
        const seedEntries = safeReadPlainObject(rawSeeds[i], itemLabel, errors);
        if (!seedEntries) continue;

        for (const key of seedEntries.keys()) {
          if (!ALLOWED_SEED_KEYS.has(key)) {
            errors.push(`${itemLabel}: unknown property ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
          }
        }

        const relPath = validateFixtureRelPath(seedEntries.get("path"), `${itemLabel}.path`, errors);

        const rawEncoding = seedEntries.get("encoding");
        let encoding: "utf8" | "base64" = "utf8";
        if (rawEncoding !== undefined) {
          if (rawEncoding !== "utf8" && rawEncoding !== "base64") {
            errors.push(`${itemLabel}.encoding: must be "utf8" or "base64".`);
          } else {
            encoding = rawEncoding;
          }
        }

        const rawContent = seedEntries.get("content");
        let contentOk = false;
        let cleanContent = "";
        if (typeof rawContent !== "string") {
          errors.push(`${itemLabel}.content: must be a string.`);
        } else if (encoding === "base64") {
          const maxEncodedChars = Math.ceil(MAX_FIXTURE_SEED_BYTES / 3) * 4 + 4;
          if (rawContent.length > maxEncodedChars * 2) {
            errors.push(`${itemLabel}.content: base64 payload exceeds maximum decoded size of ${MAX_FIXTURE_SEED_BYTES} bytes.`);
          } else {
            const compact = rawContent.replace(/\s+/g, "");
            if (compact.length > maxEncodedChars) {
              errors.push(`${itemLabel}.content: base64 payload exceeds maximum decoded size of ${MAX_FIXTURE_SEED_BYTES} bytes.`);
            } else if (compact.length % 4 !== 0 || !BASE64_STRICT_RE.test(compact)) {
              errors.push(`${itemLabel}.content: invalid base64 encoding.`);
            } else {
              const decodedLen = Buffer.from(compact, "base64").byteLength;
              if (decodedLen > MAX_FIXTURE_SEED_BYTES) {
                errors.push(
                  `${itemLabel}.content: decoded size (${decodedLen} bytes) exceeds maximum of ${MAX_FIXTURE_SEED_BYTES} bytes.`
                );
              } else {
                contentOk = true;
                cleanContent = compact;
              }
            }
          }
        } else {
          const byteLen = Buffer.byteLength(rawContent, "utf8");
          if (byteLen > MAX_FIXTURE_SEED_BYTES) {
            errors.push(
              `${itemLabel}.content: size (${byteLen} bytes) exceeds maximum of ${MAX_FIXTURE_SEED_BYTES} bytes.`
            );
          } else {
            contentOk = true;
            cleanContent = rawContent;
          }
        }

        if (relPath && contentOk) {
          const dedupeKey = canonicalRelKey(relPath);
          if (seenSeedPaths.has(dedupeKey)) {
            warnings.push(`${itemLabel}.path: duplicate seedFile path "${relPath}"; later entry will overwrite earlier content.`);
          }
          seenSeedPaths.add(dedupeKey);
          const item: FixtureSeedFile = { path: relPath, content: cleanContent };
          if (rawEncoding !== undefined) item.encoding = encoding;
          seeds.push(item);
        }
      }
      normalized.seedFiles = seeds;
    }
  }

  // 2. snapshotPaths
  if (entries.has("snapshotPaths") && entries.get("snapshotPaths") !== undefined) {
    const rawSnaps = safeReadArray(
      entries.get("snapshotPaths"),
      "fixtures.snapshotPaths",
      MAX_FIXTURE_SNAPSHOT_PATHS,
      errors
    );
    if (rawSnaps) {
      const paths: string[] = [];
      for (let i = 0; i < rawSnaps.length; i++) {
        const relPath = validateFixtureRelPath(rawSnaps[i], `fixtures.snapshotPaths[${i}]`, errors);
        if (relPath) paths.push(relPath);
      }
      normalized.snapshotPaths = paths;
    }
  }

  // 3. HTTP hooks
  const httpSetup = validateHttpHooks(entries.get("httpSetup"), "fixtures.httpSetup", errors, warnings);
  if (httpSetup !== undefined) normalized.httpSetup = httpSetup;

  const httpTeardown = validateHttpHooks(entries.get("httpTeardown"), "fixtures.httpTeardown", errors, warnings);
  if (httpTeardown !== undefined) normalized.httpTeardown = httpTeardown;

  // 4. Command hooks
  const commandSetup = validateCommandHooks(entries.get("commandSetup"), "fixtures.commandSetup", errors);
  if (commandSetup !== undefined) normalized.commandSetup = commandSetup;

  const commandTeardown = validateCommandHooks(entries.get("commandTeardown"), "fixtures.commandTeardown", errors);
  if (commandTeardown !== undefined) normalized.commandTeardown = commandTeardown;

  const safeErrors = errors.map((e) => sanitizeSingleLine(e, 300));
  const safeWarnings = warnings.map((w) => sanitizeSingleLine(w, 300));
  if (safeErrors.length > 0) {
    return { valid: false, errors: safeErrors, warnings: safeWarnings };
  }
  return { valid: true, errors: safeErrors, warnings: safeWarnings, normalized };
}

type PathChainStatus =
  | { status: "missing"; absPath: string; firstMissingRel: string }
  | { status: "file"; absPath: string; stat: fs.Stats }
  | { status: "directory"; absPath: string; stat: fs.Stats }
  | { status: "target_symlink"; absPath: string; stat: fs.Stats }
  | { status: "special"; absPath: string; stat: fs.Stats }
  | { status: "ancestor_symlink"; symlinkAbs: string; symlinkRel: string }
  | { status: "ancestor_not_dir"; blockingAbs: string; blockingRel: string }
  | { status: "escape"; badRel: string };

/**
 * Inspects every path component from `rootDir` down to `relPath` via `lstatSync`.
 * Guarantees zero symlink traversal and strict containment within `rootDir` outside vault.
 */
function inspectPathChain(rootDir: string, relPath: string): PathChainStatus {
  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0) {
    return { status: "escape", badRel: relPath };
  }

  let cur = rootDir;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    const partialRel = segments.slice(0, i + 1).join("/");
    if (!isPathWithinDir(cur, rootDir, { allowEqual: false }) || isInsideVaultDirectory(cur)) {
      return { status: "escape", badRel: partialRel };
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cur);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const finalAbs = path.join(rootDir, ...segments);
        if (!isPathWithinDir(finalAbs, rootDir, { allowEqual: false }) || isInsideVaultDirectory(finalAbs)) {
          return { status: "escape", badRel: relPath };
        }
        return { status: "missing", absPath: finalAbs, firstMissingRel: partialRel };
      }
      throw err;
    }

    const isLast = i === segments.length - 1;
    if (stat.isSymbolicLink()) {
      return isLast
        ? { status: "target_symlink", absPath: cur, stat }
        : { status: "ancestor_symlink", symlinkAbs: cur, symlinkRel: partialRel };
    }
    if (!isLast) {
      if (!stat.isDirectory()) {
        return { status: "ancestor_not_dir", blockingAbs: cur, blockingRel: partialRel };
      }
      continue;
    }
    if (stat.isFile()) return { status: "file", absPath: cur, stat };
    if (stat.isDirectory()) return { status: "directory", absPath: cur, stat };
    return { status: "special", absPath: cur, stat };
  }

  return { status: "escape", badRel: relPath };
}

function readRegularFileNoFollow(absPath: string, remainingBytes: number, relLabel: string): Buffer {
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let fd: number | undefined;
  try {
    // Re-check lstat right before open (required on Windows where O_NOFOLLOW is 0).
    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw configError(`Refusing to snapshot non-regular file or symlink "${relLabel}".`);
    }
    if (lstat.size > remainingBytes) {
      throw configError(
        `Snapshot total byte limit (${MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES} bytes) exceeded at "${relLabel}".`
      );
    }
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollowFlag);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw configError(`Refusing to snapshot non-regular file "${relLabel}".`);
    }
    if (fstat.size > remainingBytes) {
      throw configError(
        `Snapshot total byte limit (${MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES} bytes) exceeded at "${relLabel}".`
      );
    }
    const buf = fs.readFileSync(fd);
    if (buf.byteLength > remainingBytes) {
      throw configError(
        `Snapshot total byte limit (${MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES} bytes) exceeded at "${relLabel}".`
      );
    }
    return buf;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function isDescendantOf(childRel: string, parentRel: string): boolean {
  return canonicalRelKey(childRel).startsWith(`${canonicalRelKey(parentRel)}/`);
}

function resolveCanonicalWorkspaceRoot(cwd: string): string {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw configError("Workspace cwd must be a non-empty directory path.");
  }
  let rootDir: string;
  try {
    rootDir = fs.realpathSync(cwd);
    const stat = fs.statSync(rootDir);
    if (!stat.isDirectory()) {
      throw configError("Workspace cwd must be an existing directory.");
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw configError(`Workspace cwd could not be resolved: ${errorMessage(err)}`);
  }
  if (isInsideVaultDirectory(rootDir)) {
    throw configError("Workspace cwd must not point inside a holdout vault directory.");
  }
  return rootDir;
}

/**
 * Captures an in-memory byte-exact snapshot of workspace files, directories, and absent paths.
 * Rejects any symlink, special file, vault/secret path, or escape outside `cwd`.
 */
export function captureWorkspaceSnapshots(cwd: string, paths: readonly string[]): WorkspaceSnapshot {
  return captureWorkspaceSnapshotsInternal(cwd, paths, MAX_FIXTURE_SNAPSHOT_PATHS);
}

function captureWorkspaceSnapshotsInternal(
  cwd: string,
  paths: readonly string[],
  maxPaths: number
): WorkspaceSnapshot {
  const rootDir = resolveCanonicalWorkspaceRoot(cwd);

  if (!Array.isArray(paths)) {
    throw configError("snapshotPaths must be an array of relative paths.");
  }
  if (paths.length > maxPaths) {
    throw configError(
      `Too many snapshot paths: maximum allowed is ${maxPaths} (got ${paths.length}).`
    );
  }

  const validationErrors: string[] = [];
  const normalizedByKey = new Map<string, string>();
  for (let i = 0; i < paths.length; i++) {
    const norm = validateFixtureRelPath(paths[i], `snapshotPaths[${i}]`, validationErrors);
    if (norm) {
      const key = canonicalRelKey(norm);
      if (!normalizedByKey.has(key)) normalizedByKey.set(key, norm);
    }
  }
  if (validationErrors.length > 0) {
    throw configError(validationErrors[0], { errors: validationErrors.map((e) => sanitizeSingleLine(e, 300)) });
  }

  // Sort shallowest-first so ancestor directories / missing ancestors are captured before descendants.
  const sortedPaths = [...normalizedByKey.values()].sort((a, b) => {
    const depthDiff = a.split("/").length - b.split("/").length;
    return depthDiff !== 0 ? depthDiff : compareStrings(a, b);
  });

  const entries: WorkspaceSnapshotEntry[] = [];
  const coveredRoots: string[] = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const relPath of sortedPaths) {
    if (coveredRoots.some((root) => isDescendantOf(relPath, root))) {
      continue;
    }

    const chain = inspectPathChain(rootDir, relPath);
    if (chain.status === "escape") {
      throw configError(`Snapshot path "${relPath}" escapes workspace or touches vault.`);
    }
    if (chain.status === "ancestor_symlink") {
      throw configError(
        `Refusing to snapshot "${relPath}": ancestor "${chain.symlinkRel}" is a symbolic link.`
      );
    }
    if (chain.status === "target_symlink") {
      throw configError(`Refusing to snapshot symbolic link "${relPath}".`);
    }
    if (chain.status === "special") {
      throw configError(`Refusing to snapshot special filesystem entry "${relPath}".`);
    }
    if (chain.status === "ancestor_not_dir") {
      throw configError(
        `Cannot snapshot "${relPath}": ancestor "${chain.blockingRel}" is not a directory.`
      );
    }

    if (chain.status === "missing") {
      entries.push({
        relPath,
        existed: false,
        kind: "missing",
        firstMissingAncestor: chain.firstMissingRel
      });
      coveredRoots.push(relPath);
      continue;
    }

    if (chain.status === "file") {
      if (totalFiles + 1 > MAX_FIXTURE_SNAPSHOT_FILES) {
        throw configError(`Snapshot exceeds maximum file count of ${MAX_FIXTURE_SNAPSHOT_FILES}.`);
      }
      const buf = readRegularFileNoFollow(
        chain.absPath,
        MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES - totalBytes,
        relPath
      );
      totalFiles += 1;
      totalBytes += buf.byteLength;
      entries.push({
        relPath,
        existed: true,
        kind: "file",
        content: buf,
        mode: chain.stat.mode
      });
      continue;
    }

    // chain.status === "directory"
    const dirFiles: WorkspaceSnapshotFileEntry[] = [];
    const dirSubdirs: WorkspaceSnapshotDirEntry[] = [];

    const walkDir = (absDir: string, subRelPrefix: string, depth: number): void => {
      if (depth > MAX_SNAPSHOT_DEPTH) {
        throw configError(
          `Snapshot directory "${relPath}" exceeds maximum recursion depth of ${MAX_SNAPSHOT_DEPTH}.`
        );
      }
      const names = fs.readdirSync(absDir).sort(compareStrings);
      for (const name of names) {
        const childSubRel = subRelPrefix ? `${subRelPrefix}/${name}` : name;
        const childFullRel = `${relPath}/${childSubRel}`;
        const childAbs = path.join(absDir, name);

        if (!isPathWithinDir(childAbs, rootDir, { allowEqual: false }) || isInsideVaultDirectory(childAbs)) {
          throw configError(`Snapshot child "${childFullRel}" escapes workspace or touches vault.`);
        }
        const lowerName = name.toLowerCase();
        if (
          FORBIDDEN_FIXTURE_SEGMENTS.has(lowerName) ||
          hasVaultOrHoldoutSegment(childFullRel) ||
          isSecretRelativePath(childFullRel)
        ) {
          throw configError(
            `Refusing to snapshot protected or secret path "${childFullRel}" inside "${relPath}".`
          );
        }

        const st = fs.lstatSync(childAbs);
        if (st.isSymbolicLink()) {
          throw configError(`Refusing to snapshot symbolic link "${childFullRel}" inside "${relPath}".`);
        }
        if (st.isDirectory()) {
          dirSubdirs.push({ relPath: childSubRel, mode: st.mode });
          walkDir(childAbs, childSubRel, depth + 1);
          continue;
        }
        if (!st.isFile()) {
          throw configError(`Refusing to snapshot special filesystem entry "${childFullRel}".`);
        }
        if (totalFiles + 1 > MAX_FIXTURE_SNAPSHOT_FILES) {
          throw configError(`Snapshot exceeds maximum file count of ${MAX_FIXTURE_SNAPSHOT_FILES}.`);
        }
        const buf = readRegularFileNoFollow(
          childAbs,
          MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES - totalBytes,
          childFullRel
        );
        totalFiles += 1;
        totalBytes += buf.byteLength;
        dirFiles.push({ relPath: childSubRel, content: buf, mode: st.mode });
      }
    };

    walkDir(chain.absPath, "", 0);
    entries.push({
      relPath,
      existed: true,
      kind: "directory",
      mode: chain.stat.mode,
      files: dirFiles,
      directories: dirSubdirs
    });
    coveredRoots.push(relPath);
  }

  return {
    rootDir,
    capturedAt: new Date().toISOString(),
    entries,
    totalFiles,
    totalBytes
  };
}

function safeUnlinkNonSymlink(absPath: string): void {
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new Error("Refused to unlink symbolic link as regular file");
  }
  try {
    fs.unlinkSync(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES") && st.isFile()) {
      const recheck = fs.lstatSync(absPath);
      if (recheck.isSymbolicLink() || !recheck.isFile()) throw err;
      fs.chmodSync(absPath, 0o666);
      fs.unlinkSync(absPath);
      return;
    }
    throw err;
  }
}

function removeSymlinkNodeOnly(absPath: string): void {
  const st = fs.lstatSync(absPath);
  if (!st.isSymbolicLink()) {
    throw new Error("Expected symbolic link node");
  }
  try {
    fs.unlinkSync(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows directory symlinks and NTFS junctions require rmdirSync to remove the reparse point only.
    if (process.platform === "win32" && (code === "EPERM" || code === "EISDIR")) {
      fs.rmdirSync(absPath);
      return;
    }
    throw err;
  }
}

/**
 * Safely creates all missing parent directories of `relPath` segment by segment,
 * verifying via `lstatSync` that zero symlinks exist along the chain.
 */
function ensureParentDirsNoSymlink(rootDir: string, relPath: string): void {
  const segments = relPath.split("/").filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i]);
    const partialRel = segments.slice(0, i + 1).join("/");
    if (!isPathWithinDir(cur, rootDir, { allowEqual: false }) || isInsideVaultDirectory(cur)) {
      throw new Error(`Parent path "${partialRel}" escapes workspace or touches vault.`);
    }
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (st === null) {
      fs.mkdirSync(cur);
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refused to traverse symlink directory "${partialRel}".`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Parent component "${partialRel}" is not a directory.`);
    }
  }
}

function ensureDirNoSymlink(rootDir: string, relPath: string): void {
  ensureParentDirsNoSymlink(rootDir, relPath);
  const absDir = path.join(rootDir, ...relPath.split("/").filter(Boolean));
  if (!isPathWithinDir(absDir, rootDir, { allowEqual: false }) || isInsideVaultDirectory(absDir)) {
    throw new Error(`Directory path "${relPath}" escapes workspace or touches vault.`);
  }
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(absDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (st === null) {
    fs.mkdirSync(absDir);
    st = fs.lstatSync(absDir);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refused to follow symlink directory "${relPath}".`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Path "${relPath}" is not a directory.`);
  }
}

/**
 * Atomically writes `bytes` to `relPath` inside `rootDir` using temp file (`O_EXCL`) + rename.
 * Re-checks every ancestor and the target itself via `lstatSync` to guarantee zero symlink following.
 */
function safeAtomicWriteFile(rootDir: string, relPath: string, bytes: Buffer, mode?: number): void {
  ensureParentDirsNoSymlink(rootDir, relPath);

  const absPath = path.join(rootDir, ...relPath.split("/").filter(Boolean));
  if (!isPathWithinDir(absPath, rootDir, { allowEqual: false }) || isInsideVaultDirectory(absPath)) {
    throw new Error(`Target path "${relPath}" escapes workspace or touches vault.`);
  }

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(absPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refused to follow symbolic link at "${relPath}".`);
    }
    if (existing.isDirectory()) {
      throw new Error(`Cannot write file over directory at "${relPath}".`);
    }
  }

  const parentDir = path.dirname(absPath);
  const tmpPath = path.join(
    parentDir,
    `.vibecode-fixture-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  if (!isPathWithinDir(tmpPath, rootDir, { allowEqual: false })) {
    throw new Error(`Temp path for "${relPath}" escapes workspace.`);
  }

  try {
    fs.writeFileSync(tmpPath, bytes, { flag: "wx" });
    // Final anti-TOCTOU lstat verification before atomic replace.
    try {
      const preRename = fs.lstatSync(absPath);
      if (preRename.isSymbolicLink()) {
        throw new Error(`Refused to follow symbolic link at "${relPath}".`);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    try {
      fs.renameSync(tmpPath, absPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        const curStat = fs.lstatSync(absPath);
        if (curStat.isSymbolicLink() || !curStat.isFile()) throw err;
        fs.chmodSync(absPath, 0o666);
        fs.renameSync(tmpPath, absPath);
      } else {
        throw err;
      }
    }

    if (mode !== undefined && process.platform !== "win32") {
      const postStat = fs.lstatSync(absPath);
      if (postStat.isFile()) {
        try {
          fs.chmodSync(absPath, mode & 0o777);
        } catch {
          // ignore chmod failure on restricted filesystems
        }
      }
    }
  } catch (err: unknown) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

/**
 * Safely deletes a file, symlink node (never following its target), or directory tree inside `rootDir`.
 * Returns how many leaf entries were removed (0 if missing or blocked).
 */
function safeRemoveTreeInsideRoot(
  rootDir: string,
  relPath: string,
  errors: string[],
  depth = 0
): number {
  if (depth > MAX_REMOVE_DEPTH) {
    errors.push(`Exceeded max depth while removing "${relPath}" during rollback.`);
    return 0;
  }
  const chain = inspectPathChain(rootDir, relPath);
  if (chain.status === "missing" || chain.status === "ancestor_not_dir") {
    return 0;
  }
  if (chain.status === "escape") {
    errors.push(`Refused to remove path "${relPath}" outside workspace or inside vault.`);
    return 0;
  }
  if (chain.status === "ancestor_symlink") {
    errors.push(
      `Refused to traverse symlink ancestor "${chain.symlinkRel}" during rollback of "${relPath}".`
    );
    return 0;
  }
  if (chain.status === "target_symlink") {
    removeSymlinkNodeOnly(chain.absPath);
    return 1;
  }
  if (chain.status === "file" || chain.status === "special") {
    safeUnlinkNonSymlink(chain.absPath);
    return 1;
  }

  // Real directory: recursively remove children without ever following symlinks.
  const childNames = fs.readdirSync(chain.absPath).sort(compareStrings);
  let removedLeaves = 0;
  for (const name of childNames) {
    removedLeaves += safeRemoveTreeInsideRoot(rootDir, `${relPath}/${name}`, errors, depth + 1);
  }
  const postStat = fs.lstatSync(chain.absPath);
  if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
    errors.push(`Refused to remove unexpected non-directory at "${relPath}".`);
    return removedLeaves;
  }
  fs.rmdirSync(chain.absPath);
  return removedLeaves > 0 ? removedLeaves : 1;
}

/**
 * Prunes empty parent directories created during seeding/execution, stopping at `stopAtAncestorRel`.
 */
function pruneEmptyNewParents(rootDir: string, relPath: string, stopAtAncestorRel?: string): void {
  if (!stopAtAncestorRel) return;
  const parts = relPath.split("/").filter(Boolean);
  const stopParts = stopAtAncestorRel.split("/").filter(Boolean);
  if (stopParts.length === 0 || parts.length <= stopParts.length) return;
  if (!isDescendantOf(relPath, stopParts.join("/"))) return;

  for (let len = parts.length - 1; len >= stopParts.length; len--) {
    const dirRel = parts.slice(0, len).join("/");
    const chain = inspectPathChain(rootDir, dirRel);
    if (chain.status !== "directory") break;
    let remaining: string[];
    try {
      remaining = fs.readdirSync(chain.absPath);
    } catch {
      break;
    }
    if (remaining.length > 0) break;
    try {
      fs.rmdirSync(chain.absPath);
    } catch {
      break;
    }
  }
}

/**
 * Restores a captured `WorkspaceSnapshot` back to exact pre-run state.
 * Enforces anti-symlink-swap verification via `lstatSync` on every path component
 * before every mkdir, write, or unlink — never writes or deletes outside `snapshot.rootDir`.
 */
export function restoreWorkspaceSnapshots(snapshot: WorkspaceSnapshot): RestoreWorkspaceSnapshotsResult {
  const errors: string[] = [];
  let restoredPaths = 0;
  let removedNewPaths = 0;

  if (!snapshot || typeof snapshot.rootDir !== "string" || !snapshot.rootDir) {
    return { restoredPaths: 0, removedNewPaths: 0, errors: ["Invalid workspace snapshot."] };
  }

  let currentRoot: string;
  try {
    currentRoot = fs.realpathSync(snapshot.rootDir);
  } catch (err: unknown) {
    return {
      restoredPaths: 0,
      removedNewPaths: 0,
      errors: [`Workspace root unavailable during rollback: ${sanitizeSingleLine(errorMessage(err), 200)}`]
    };
  }
  if (!isSamePath(currentRoot, snapshot.rootDir) || isInsideVaultDirectory(currentRoot)) {
    return {
      restoredPaths: 0,
      removedNewPaths: 0,
      errors: ["Workspace root changed or points inside vault; refusing rollback."]
    };
  }

  const rootDir = snapshot.rootDir;
  // Restore deeper entries first to avoid parent/child interference.
  const ordered = [...snapshot.entries].sort((a, b) => {
    const depthDiff = b.relPath.split("/").length - a.relPath.split("/").length;
    return depthDiff !== 0 ? depthDiff : compareStrings(a.relPath, b.relPath);
  });

  for (const entry of ordered) {
    try {
      // Re-validate entry relPath defensively in case snapshot object was constructed externally.
      const pathErrs: string[] = [];
      const validRel = validateFixtureRelPath(entry.relPath, "snapshot.entry.relPath", pathErrs);
      if (!validRel) {
        errors.push(pathErrs[0] ?? `Invalid snapshot entry path "${sanitizeSingleLine(entry.relPath, 120)}".`);
        continue;
      }

      if (!entry.existed || entry.kind === "missing") {
        const chain = inspectPathChain(rootDir, validRel);
        if (chain.status === "missing" || chain.status === "ancestor_not_dir") {
          pruneEmptyNewParents(rootDir, validRel, entry.firstMissingAncestor);
          continue;
        }
        if (chain.status === "escape") {
          errors.push(`Refused to delete "${validRel}": path escapes workspace or touches vault.`);
          continue;
        }
        if (chain.status === "ancestor_symlink") {
          errors.push(
            `Refused to follow symlink ancestor "${chain.symlinkRel}" during rollback of "${validRel}".`
          );
          continue;
        }
        if (chain.status === "target_symlink") {
          removeSymlinkNodeOnly(chain.absPath);
          removedNewPaths += 1;
          pruneEmptyNewParents(rootDir, validRel, entry.firstMissingAncestor);
          continue;
        }
        if (chain.status === "file" || chain.status === "special") {
          safeUnlinkNonSymlink(chain.absPath);
          removedNewPaths += 1;
          pruneEmptyNewParents(rootDir, validRel, entry.firstMissingAncestor);
          continue;
        }
        // Directory created where nothing existed before.
        const removed = safeRemoveTreeInsideRoot(rootDir, validRel, errors);
        if (removed > 0) removedNewPaths += 1;
        pruneEmptyNewParents(rootDir, validRel, entry.firstMissingAncestor);
        continue;
      }

      if (entry.kind === "file") {
        const expectedBytes = entry.content ?? Buffer.alloc(0);
        const chain = inspectPathChain(rootDir, validRel);
        if (chain.status === "escape") {
          errors.push(`Refused to restore "${validRel}": path escapes workspace or touches vault.`);
          continue;
        }
        if (chain.status === "ancestor_symlink") {
          errors.push(
            `Refused to follow symlink ancestor "${chain.symlinkRel}" during rollback of "${validRel}".`
          );
          continue;
        }
        if (chain.status === "target_symlink") {
          errors.push(
            `Refused to follow symlink at "${validRel}" during rollback; removed planted symlink without touching its target.`
          );
          removeSymlinkNodeOnly(chain.absPath);
          continue;
        }
        if (chain.status === "ancestor_not_dir") {
          errors.push(
            `Cannot restore "${validRel}": ancestor "${chain.blockingRel}" was replaced by a non-directory.`
          );
          continue;
        }
        if (chain.status === "directory") {
          const prevErrCount = errors.length;
          safeRemoveTreeInsideRoot(rootDir, validRel, errors);
          if (errors.length > prevErrCount) continue;
          safeAtomicWriteFile(rootDir, validRel, expectedBytes, entry.mode);
          restoredPaths += 1;
          continue;
        }
        if (chain.status === "special") {
          safeUnlinkNonSymlink(chain.absPath);
          safeAtomicWriteFile(rootDir, validRel, expectedBytes, entry.mode);
          restoredPaths += 1;
          continue;
        }
        if (chain.status === "file") {
          if (chain.stat.size === expectedBytes.byteLength) {
            const currentBytes = readRegularFileNoFollow(chain.absPath, expectedBytes.byteLength, validRel);
            if (currentBytes.equals(expectedBytes)) {
              continue;
            }
          }
          safeAtomicWriteFile(rootDir, validRel, expectedBytes, entry.mode);
          restoredPaths += 1;
          continue;
        }
        // chain.status === "missing"
        safeAtomicWriteFile(rootDir, validRel, expectedBytes, entry.mode);
        restoredPaths += 1;
        continue;
      }

      // entry.kind === "directory"
      const origFiles = entry.files ?? [];
      const origDirs = entry.directories ?? [];
      const origFileMap = new Map<string, WorkspaceSnapshotFileEntry>();
      for (const f of origFiles) origFileMap.set(canonicalRelKey(f.relPath), f);
      const origDirSet = new Set<string>(origDirs.map((d) => canonicalRelKey(d.relPath)));
      const blockedBySymlink = new Set<string>();

      const dirChain = inspectPathChain(rootDir, validRel);
      let rootDirWasMissing = false;
      if (dirChain.status === "escape") {
        errors.push(`Refused to restore directory "${validRel}": path escapes workspace or touches vault.`);
        continue;
      }
      if (dirChain.status === "ancestor_symlink") {
        errors.push(
          `Refused to follow symlink ancestor "${dirChain.symlinkRel}" during rollback of "${validRel}".`
        );
        continue;
      }
      if (dirChain.status === "target_symlink") {
        errors.push(
          `Refused to follow symlink at directory "${validRel}" during rollback; removed planted symlink without touching its target.`
        );
        removeSymlinkNodeOnly(dirChain.absPath);
        continue;
      }
      if (dirChain.status === "ancestor_not_dir") {
        errors.push(
          `Cannot restore directory "${validRel}": ancestor "${dirChain.blockingRel}" is not a directory.`
        );
        continue;
      }
      if (dirChain.status === "file" || dirChain.status === "special") {
        safeUnlinkNonSymlink(dirChain.absPath);
        ensureDirNoSymlink(rootDir, validRel);
        rootDirWasMissing = true;
      } else if (dirChain.status === "missing") {
        ensureDirNoSymlink(rootDir, validRel);
        rootDirWasMissing = true;
      }

      // Step A: Walk current directory tree to remove new entries and catch symlink swaps.
      const cleanCurrentDir = (subRelPrefix: string, depth: number): void => {
        if (depth > MAX_REMOVE_DEPTH) {
          errors.push(`Exceeded max depth scanning "${validRel}/${subRelPrefix}" during rollback.`);
          return;
        }
        const curFullRel = subRelPrefix ? `${validRel}/${subRelPrefix}` : validRel;
        const curChain = inspectPathChain(rootDir, curFullRel);
        if (curChain.status !== "directory") return;

        const childNames = fs.readdirSync(curChain.absPath).sort(compareStrings);
        for (const name of childNames) {
          const childSubRel = subRelPrefix ? `${subRelPrefix}/${name}` : name;
          const childFullRel = `${validRel}/${childSubRel}`;
          const childAbs = path.join(curChain.absPath, name);

          if (!isPathWithinDir(childAbs, rootDir, { allowEqual: false }) || isInsideVaultDirectory(childAbs)) {
            errors.push(`Refused to touch "${childFullRel}" outside workspace or inside vault.`);
            continue;
          }

          const childSubKey = canonicalRelKey(childSubRel);
          const st = fs.lstatSync(childAbs);
          if (st.isSymbolicLink()) {
            if (origFileMap.has(childSubKey) || origDirSet.has(childSubKey)) {
              errors.push(
                `Refused to follow symlink at "${childFullRel}" during rollback; removed planted symlink without touching its target.`
              );
              removeSymlinkNodeOnly(childAbs);
              blockedBySymlink.add(childSubKey);
            } else {
              removeSymlinkNodeOnly(childAbs);
              removedNewPaths += 1;
            }
            continue;
          }

          if (st.isDirectory()) {
            if (origDirSet.has(childSubKey)) {
              cleanCurrentDir(childSubRel, depth + 1);
            } else if (origFileMap.has(childSubKey)) {
              safeRemoveTreeInsideRoot(rootDir, childFullRel, errors, depth + 1);
            } else {
              removedNewPaths += safeRemoveTreeInsideRoot(rootDir, childFullRel, errors, depth + 1);
            }
            continue;
          }

          // Regular file or special entry.
          if (origFileMap.has(childSubKey)) {
            if (!st.isFile()) {
              safeUnlinkNonSymlink(childAbs);
            }
          } else if (origDirSet.has(childSubKey)) {
            safeUnlinkNonSymlink(childAbs);
          } else {
            safeUnlinkNonSymlink(childAbs);
            removedNewPaths += 1;
          }
        }
      };

      cleanCurrentDir("", 0);

      const isBlocked = (subRel: string): boolean => {
        const subKey = canonicalRelKey(subRel);
        if (blockedBySymlink.has(subKey)) return true;
        for (const blocked of blockedBySymlink) {
          if (subKey.startsWith(`${blocked}/`)) return true;
        }
        return false;
      };

      // Step B: Recreate missing original subdirectories (shallowest first).
      const dirsSorted = [...origDirs].sort((a, b) => {
        const depthDiff = a.relPath.split("/").length - b.relPath.split("/").length;
        return depthDiff !== 0 ? depthDiff : compareStrings(a.relPath, b.relPath);
      });
      const dirsWithFiles = new Set<string>();
      for (const f of origFiles) {
        const segs = f.relPath.split("/");
        for (let i = 1; i < segs.length; i++) {
          dirsWithFiles.add(segs.slice(0, i).join("/"));
        }
      }

      for (const d of dirsSorted) {
        if (isBlocked(d.relPath)) continue;
        const fullDirRel = `${validRel}/${d.relPath}`;
        const cur = inspectPathChain(rootDir, fullDirRel);
        if (cur.status === "missing") {
          ensureDirNoSymlink(rootDir, fullDirRel);
          if (!dirsWithFiles.has(d.relPath)) {
            restoredPaths += 1;
          }
        }
      }

      // Step C: Restore all missing or modified original files.
      for (const f of origFiles) {
        if (isBlocked(f.relPath)) continue;
        const fullFileRel = `${validRel}/${f.relPath}`;
        const cur = inspectPathChain(rootDir, fullFileRel);
        if (cur.status === "ancestor_symlink" || cur.status === "target_symlink") {
          errors.push(`Refused to follow symlink while restoring "${fullFileRel}".`);
          continue;
        }
        if (cur.status === "file") {
          if (cur.stat.size === f.content.byteLength) {
            const currentBytes = readRegularFileNoFollow(cur.absPath, f.content.byteLength, fullFileRel);
            if (currentBytes.equals(f.content)) continue;
          }
        }
        safeAtomicWriteFile(rootDir, fullFileRel, f.content, f.mode);
        restoredPaths += 1;
      }

      if (rootDirWasMissing && origFiles.length === 0 && origDirs.length === 0) {
        restoredPaths += 1;
      }
    } catch (err: unknown) {
      errors.push(
        `Failed to roll back "${sanitizeSingleLine(entry.relPath, 120)}": ${sanitizeSingleLine(errorMessage(err), 200)}`
      );
    }
  }

  return { restoredPaths, removedNewPaths, errors };
}

function collectExtraSecrets(
  optionsHeaders?: Record<string, string>,
  httpHooks?: readonly FixtureHttpHook[],
  commandHooks?: readonly FixtureCommandHook[]
): Set<string> {
  const secrets = new Set<string>();
  const addSecretCandidate = (rawVal: string): void => {
    const raw = rawVal.trim();
    if (raw.length >= 4 && !HAS_VAR_PLACEHOLDER_RE.test(raw)) {
      secrets.add(raw);
      const m = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i.exec(raw);
      if (m && m[1].trim().length >= 4) secrets.add(m[1].trim());
    }
  };
  const recordFromHeaders = (headers?: Record<string, string>): void => {
    if (!headers || typeof headers !== "object") return;
    let keys: string[];
    try {
      keys = Object.keys(headers);
    } catch {
      return;
    }
    for (const key of keys) {
      if (isForbiddenObjectKey(key) || !isSensitiveHeaderName(key)) continue;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(headers, key);
      } catch {
        continue;
      }
      if (!desc || !("value" in desc) || typeof desc.value !== "string") continue;
      addSecretCandidate(desc.value);
    }
  };
  const recordFromEnv = (env?: Record<string, string>): void => {
    if (!env || typeof env !== "object") return;
    let keys: string[];
    try {
      keys = Object.keys(env);
    } catch {
      return;
    }
    for (const key of keys) {
      if (isForbiddenObjectKey(key) || !SENSITIVE_ENV_KEY_RE.test(key)) continue;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(env, key);
      } catch {
        continue;
      }
      if (!desc || !("value" in desc) || typeof desc.value !== "string") continue;
      addSecretCandidate(desc.value);
    }
  };
  recordFromHeaders(optionsHeaders);
  if (httpHooks) {
    for (const h of httpHooks) recordFromHeaders(h.headers);
  }
  if (commandHooks) {
    for (const c of commandHooks) recordFromEnv(c.env);
  }
  return secrets;
}

function buildCombinedSecretVars(
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>
): Record<string, string> | undefined {
  const hasExtra = Boolean(extraSecrets && extraSecrets.size > 0);
  if (!hasExtra) {
    if (!vars || typeof vars !== "object") return undefined;
    try {
      const out: Record<string, string> = {};
      for (const k of Object.keys(vars)) {
        if (isForbiddenObjectKey(k)) continue;
        const desc = Object.getOwnPropertyDescriptor(vars, k);
        if (desc && "value" in desc && typeof desc.value === "string") {
          defineOwn(out, k, desc.value);
        }
      }
      return out;
    } catch {
      return undefined;
    }
  }
  const combined: Record<string, string> = {};
  if (vars && typeof vars === "object") {
    try {
      for (const k of Object.keys(vars)) {
        if (isForbiddenObjectKey(k)) continue;
        const desc = Object.getOwnPropertyDescriptor(vars, k);
        if (desc && "value" in desc && typeof desc.value === "string") {
          defineOwn(combined, k, desc.value);
        }
      }
    } catch {
      // ignore hostile vars proxy during best-effort secret collection
    }
  }
  let idx = 0;
  for (const secret of extraSecrets!) {
    if (secret.length >= 4) {
      defineOwn(combined, `__fixture_extra_${idx++}`, secret);
    }
  }
  return combined;
}

function scrubFixtureText(
  text: string,
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>
): string {
  const raw = stripTerminalEscapes(String(text ?? ""));
  if (!raw) return "";
  const combinedVars = buildCombinedSecretVars(vars, extraSecrets);
  const out = redactRuntimeVars(raw, combinedVars);
  return redactSensitiveText(stripTerminalEscapes(out));
}

function readRuntimeVar(vars: Record<string, string> | undefined, name: string): { found: boolean; value: string } {
  if (!vars || typeof vars !== "object" || isForbiddenObjectKey(name)) {
    return { found: false, value: "" };
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) {
      return { found: false, value: "" };
    }
    const desc = Object.getOwnPropertyDescriptor(vars, name);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") {
      return { found: false, value: "" };
    }
    return { found: true, value: desc.value };
  } catch (err: unknown) {
    throw configError(`Runtime variable "vars.${name}" could not be read safely (${errorMessage(err)}).`);
  }
}

function interpolateStringWithVars(input: string, vars: Record<string, string> | undefined): string {
  if (!input.includes("{{")) return input;
  return input.replace(VAR_PLACEHOLDER_RE, (_match, name: string) => {
    const resolved = readRuntimeVar(vars, name);
    if (!resolved.found) {
      throw configError(`Fixture references undefined runtime variable "vars.${name}".`);
    }
    return resolved.value;
  });
}

function interpolateJsonWithVars(
  node: unknown,
  vars: Record<string, string> | undefined,
  depth = 0
): unknown {
  if (depth > MAX_JSON_BODY_DEPTH) {
    throw configError("Fixture HTTP body exceeds maximum nesting depth during variable interpolation.");
  }
  if (typeof node === "string") {
    return interpolateStringWithVars(node, vars);
  }
  if (Array.isArray(node)) {
    return node.map((item) => interpolateJsonWithVars(item, vars, depth + 1));
  }
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if (isForbiddenObjectKey(key)) continue;
      defineOwn(out, key, interpolateJsonWithVars((node as Record<string, unknown>)[key], vars, depth + 1));
    }
    return out;
  }
  return node;
}

function mergeHttpHeaders(
  baseHeaders: Record<string, string> | undefined,
  hookHeaders: Record<string, string> | undefined,
  vars: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();

  const setHeader = (rawName: string, rawValue: string): void => {
    const name = rawName.trim();
    if (!name || isForbiddenObjectKey(name) || STRICT_CONTROL_CHARS_RE.test(rawName) || !HTTP_HEADER_NAME_RE.test(name)) {
      throw configError(`Invalid HTTP header name ${JSON.stringify(sanitizeSingleLine(rawName, 64))}.`);
    }
    if (HEADER_VALUE_UNSAFE_RE.test(rawValue)) {
      throw configError(`HTTP header ${JSON.stringify(name)} value contains forbidden CRLF or control characters.`);
    }
    const lower = name.toLowerCase();
    const prevKey = lowerToKey.get(lower);
    if (prevKey && prevKey !== name) {
      delete out[prevKey];
    }
    lowerToKey.set(lower, name);
    defineOwn(out, name, rawValue);
  };

  if (baseHeaders && typeof baseHeaders === "object") {
    let keys: string[];
    try {
      keys = Object.keys(baseHeaders);
    } catch (err: unknown) {
      throw configError(`Fixture base headers could not be read safely (${errorMessage(err)}).`);
    }
    for (const key of keys) {
      if (isForbiddenObjectKey(key)) continue;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(baseHeaders, key);
      } catch (err: unknown) {
        throw configError(`Fixture base header ${JSON.stringify(sanitizeSingleLine(key, 64))} could not be read safely (${errorMessage(err)}).`);
      }
      if (!desc || !("value" in desc) || typeof desc.value !== "string") continue;
      setHeader(key, desc.value);
    }
  }

  if (hookHeaders && typeof hookHeaders === "object") {
    for (const key of Object.keys(hookHeaders)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(hookHeaders, key);
      if (!desc || !("value" in desc) || typeof desc.value !== "string") continue;
      setHeader(key, interpolateStringWithVars(desc.value, vars));
    }
  }

  return out;
}

function resolveHttpBaseUrl(hook: FixtureHttpHook, options: FixtureExecutionOptions): URL {
  const domain = (hook.targetDomain ?? "api") as Domain;
  const resolved = resolveTargetForInvariant(
    { domain, type: "http" },
    { target: options.target, targets: options.targets }
  );
  if (!resolved) {
    throw configError(
      `Fixture HTTP hook (${hook.method} ${hook.path}) requires an HTTP(S) target for domain "${domain}".`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(resolved);
  } catch {
    throw configError(
      `Fixture HTTP hook target for domain "${domain}" must be a valid HTTP(S) URL.`
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw configError(
      `Fixture HTTP hook target protocol "${parsed.protocol}" is unsupported; only http: and https: are allowed.`
    );
  }
  return parsed;
}

function isExpectedHttpStatus(actual: number, expectStatus?: number | number[]): boolean {
  if (expectStatus === undefined) {
    return actual >= 200 && actual < 300;
  }
  if (Array.isArray(expectStatus)) {
    return expectStatus.includes(actual);
  }
  return actual === expectStatus;
}

function clampHookTimeout(hookTimeoutMs: number | undefined, defaultTimeoutMs: number | undefined): number {
  const candidate = hookTimeoutMs ?? defaultTimeoutMs ?? DEFAULT_FIXTURE_HOOK_TIMEOUT_MS;
  if (!Number.isFinite(candidate)) return DEFAULT_FIXTURE_HOOK_TIMEOUT_MS;
  return Math.max(MIN_FIXTURE_HOOK_TIMEOUT_MS, Math.min(MAX_FIXTURE_HOOK_TIMEOUT_MS, Math.floor(candidate)));
}

interface HookExecOutcome {
  record: FixturePhaseRecord;
  errorCode?: "CONFIG_INVALID" | "EXEC_TIMEOUT" | "EXEC_ERROR";
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (value.byteLength <= remaining) {
          chunks.push(value);
          total += value.byteLength;
        } else {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          break;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const rawText = await response.text();
  return rawText.length > maxBytes ? rawText.slice(0, maxBytes) : rawText;
}

async function executeHttpHook(
  hook: FixtureHttpHook,
  kind: "http_setup" | "http_teardown",
  options: FixtureExecutionOptions,
  scrub: (text: string) => string
): Promise<HookExecOutcome> {
  const started = Date.now();
  const displayTarget = scrub(`${hook.method} ${hook.path}`);

  try {
    const baseUrl = resolveHttpBaseUrl(hook, options);
    const interpolatedPath = interpolateStringWithVars(hook.path, options.vars);

    const pathErrors: string[] = [];
    const safePath = validateHttpHookPath(interpolatedPath, "httpHook.path", pathErrors);
    if (!safePath) {
      throw configError(pathErrors[0] ?? "Interpolated HTTP hook path is invalid.");
    }

    const finalUrl = new URL(safePath, baseUrl);
    if (
      finalUrl.origin !== baseUrl.origin ||
      finalUrl.username !== "" ||
      finalUrl.password !== "" ||
      finalUrl.pathname.startsWith("//") ||
      USERINFO_IN_FIRST_SEG_RE.test(finalUrl.pathname)
    ) {
      throw configError("Fixture HTTP hook resolved outside target origin or included credentials.");
    }

    const headers = mergeHttpHeaders(options.headers, hook.headers, options.vars);
    let payload: string | undefined;
    if (hook.body !== undefined && hook.method !== "GET" && hook.method !== "HEAD") {
      const interpolatedBody = interpolateJsonWithVars(hook.body, options.vars);
      if (typeof interpolatedBody === "string") {
        payload = interpolatedBody;
      } else {
        payload = JSON.stringify(interpolatedBody);
        const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
        if (!hasContentType) {
          defineOwn(headers, "content-type", "application/json");
        }
      }
    }

    const timeoutMs = clampHookTimeout(hook.timeoutMs, options.timeoutMs);
    const controller = new AbortController();
    // Keep the abort timer ref'd: it may be the only handle keeping a hung fetchImpl alive (Node 22
    // otherwise exits the event loop early). The finally block below always clears it on settlement.
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      clearTimeout(timer);
      throw new VibecodeError("EXEC_ERROR", "Global fetch is unavailable for fixture HTTP hook execution.");
    }

    let response: Response;
    try {
      response = await fetchFn(finalUrl.toString(), {
        method: hook.method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        redirect: "manual",
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    const status = response.status;
    // Always drain/cancel response body so keep-alive connections do not linger.
    // Scrub the full bounded error body BEFORE truncating so ANSI escapes or padding
    // can never split a secret across the truncation boundary.
    let scrubbedSnippet = "";
    try {
      if (isExpectedHttpStatus(status, hook.expectStatus)) {
        await response.body?.cancel?.();
      } else {
        const rawText = await readBoundedResponseText(response, MAX_HTTP_ERROR_BODY_READ_BYTES);
        scrubbedSnippet = sanitizeSingleLine(scrub(rawText), 140);
      }
    } catch {
      // ignore body read/cancel error
    }

    const durationMs = Date.now() - started;
    if (!isExpectedHttpStatus(status, hook.expectStatus)) {
      const expectedDesc =
        hook.expectStatus === undefined
          ? "2xx"
          : Array.isArray(hook.expectStatus)
            ? hook.expectStatus.join("|")
            : String(hook.expectStatus);
      const redirectHint = status >= 300 && status < 400 ? " (redirects disabled)" : "";
      const snippetPart = scrubbedSnippet ? `: ${scrubbedSnippet}` : "";
      const detail = scrub(`HTTP ${status}${redirectHint}; expected ${expectedDesc}${snippetPart}`);
      return {
        record: {
          kind,
          target: displayTarget,
          ok: false,
          status,
          durationMs,
          detail
        },
        errorCode: "EXEC_ERROR"
      };
    }

    return {
      record: {
        kind,
        target: displayTarget,
        ok: true,
        status,
        durationMs
      }
    };
  } catch (err: unknown) {
    const durationMs = Date.now() - started;
    const isAbort = err instanceof Error && err.name === "AbortError";
    const errorCode: "CONFIG_INVALID" | "EXEC_TIMEOUT" | "EXEC_ERROR" = isAbort
      ? "EXEC_TIMEOUT"
      : err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        ? "CONFIG_INVALID"
        : "EXEC_ERROR";
    const detail = isAbort
      ? `HTTP hook timed out after ${clampHookTimeout(hook.timeoutMs, options.timeoutMs)}ms`
      : sanitizeSingleLine(scrub(errorMessage(err)), 240);
    return {
      record: {
        kind,
        target: displayTarget,
        ok: false,
        durationMs,
        detail
      },
      errorCode
    };
  }
}

function executeCommandHook(
  hook: FixtureCommandHook,
  kind: "command_setup" | "command_teardown",
  rootDir: string,
  options: FixtureExecutionOptions,
  scrub: (text: string) => string
): HookExecOutcome {
  const started = Date.now();
  const displayTarget = scrub(hook.command);
  const timeoutMs = clampHookTimeout(hook.timeoutMs, options.timeoutMs);
  const expectedExitCode = hook.expectExitCode ?? 0;

  try {
    const resolvedArgs = (hook.args ?? []).map((arg) => {
      const interpolated = interpolateStringWithVars(arg, options.vars);
      if (interpolated.includes("\0")) {
        throw configError("Interpolated fixture command argument contains a NUL byte.");
      }
      return interpolated;
    });

    let env: NodeJS.ProcessEnv = process.env;
    if (hook.env && Object.keys(hook.env).length > 0) {
      env = { ...process.env };
      for (const key of Object.keys(hook.env)) {
        if (isForbiddenObjectKey(key)) continue;
        const interpolated = interpolateStringWithVars(hook.env[key], options.vars);
        if (interpolated.includes("\0")) {
          throw configError(`Interpolated fixture command env "${key}" contains a NUL byte.`);
        }
        env[key] = interpolated;
      }
    }

    let exitCode = 0;
    let stderrText = "";
    let timedOut = false;
    let spawnErrorMsg = "";

    try {
      execFileSync(hook.command, resolvedArgs, {
        cwd: rootDir,
        env,
        timeout: timeoutMs,
        shell: false,
        windowsHide: true,
        maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err: unknown) {
      const execErr = err as NodeJS.ErrnoException & {
        status?: number | null;
        signal?: NodeJS.Signals | null;
        stderr?: string | Buffer;
      };
      if (execErr.code === "ETIMEDOUT") {
        timedOut = true;
      } else if (typeof execErr.status === "number") {
        exitCode = execErr.status;
        if (execErr.stderr !== undefined && execErr.stderr !== null) {
          stderrText = Buffer.isBuffer(execErr.stderr)
            ? execErr.stderr.toString("utf8")
            : String(execErr.stderr);
        }
      } else {
        spawnErrorMsg = errorMessage(err);
      }
    }

    const durationMs = Date.now() - started;
    if (timedOut) {
      return {
        record: {
          kind,
          target: displayTarget,
          ok: false,
          durationMs,
          detail: `command hook timed out after ${timeoutMs}ms`
        },
        errorCode: "EXEC_TIMEOUT"
      };
    }
    if (spawnErrorMsg) {
      return {
        record: {
          kind,
          target: displayTarget,
          ok: false,
          durationMs,
          detail: sanitizeSingleLine(scrub(spawnErrorMsg), 240)
        },
        errorCode: "EXEC_ERROR"
      };
    }
    if (exitCode !== expectedExitCode) {
      const stderrSnippet = stderrText ? `: ${sanitizeSingleLine(scrub(stderrText), 140)}` : "";
      return {
        record: {
          kind,
          target: displayTarget,
          ok: false,
          status: exitCode,
          durationMs,
          detail: scrub(`exit code ${exitCode}; expected ${expectedExitCode}${stderrSnippet}`)
        },
        errorCode: "EXEC_ERROR"
      };
    }

    return {
      record: {
        kind,
        target: displayTarget,
        ok: true,
        status: exitCode,
        durationMs
      }
    };
  } catch (err: unknown) {
    const errorCode: "CONFIG_INVALID" | "EXEC_ERROR" =
      err instanceof VibecodeError && err.code === "CONFIG_INVALID" ? "CONFIG_INVALID" : "EXEC_ERROR";
    return {
      record: {
        kind,
        target: displayTarget,
        ok: false,
        durationMs: Date.now() - started,
        detail: sanitizeSingleLine(scrub(errorMessage(err)), 240)
      },
      errorCode
    };
  }
}

function hasConfiguredFixtures(fixtures: ContractFixtures): boolean {
  return Boolean(
    (fixtures.seedFiles && fixtures.seedFiles.length > 0) ||
    (fixtures.snapshotPaths && fixtures.snapshotPaths.length > 0) ||
    (fixtures.httpSetup && fixtures.httpSetup.length > 0) ||
    (fixtures.httpTeardown && fixtures.httpTeardown.length > 0) ||
    (fixtures.commandSetup && fixtures.commandSetup.length > 0) ||
    (fixtures.commandTeardown && fixtures.commandTeardown.length > 0)
  );
}

function createEmptySummary(totalDurationMs: number, warnings: string[] = []): FixtureRunSummary {
  return {
    applied: false,
    rolledBack: false,
    seededFiles: 0,
    restoredPaths: 0,
    removedNewPaths: 0,
    httpSetupCount: 0,
    httpTeardownCount: 0,
    commandSetupCount: 0,
    commandTeardownCount: 0,
    failedHooks: 0,
    warnings,
    records: [],
    totalDurationMs
  };
}

function attachFixtureSummaryToError(err: unknown, summary: FixtureRunSummary): void {
  if (err !== null && (typeof err === "object" || typeof err === "function")) {
    try {
      Object.defineProperty(err, "fixtureSummary", {
        value: summary,
        enumerable: false,
        writable: true,
        configurable: true
      });
    } catch {
      // ignore frozen or non-extensible error objects
    }
  }
}

/**
 * Executes `runFn()` wrapped in declarative fixture setup and GUARANTEED `finally`
 * teardown + workspace snapshot rollback.
 */
export async function runWithFixtures<T>(
  fixtures: ContractFixtures | undefined,
  options: FixtureExecutionOptions,
  runFn: () => Promise<T>
): Promise<{ result: T; fixtureSummary: FixtureRunSummary }> {
  const overallStarted = Date.now();

  if (!options || typeof options !== "object") {
    throw configError("Fixture execution options must be an object with a valid workspace cwd.");
  }

  if (!fixtures || options.skipFixtures === true) {
    const result = await runFn();
    return {
      result,
      fixtureSummary: createEmptySummary(Date.now() - overallStarted)
    };
  }

  const validation = validateContractFixtures(fixtures);
  if (!validation.valid || !validation.normalized) {
    throw configError(
      `Invalid contract fixtures: ${validation.errors[0] ?? "validation failed"}`,
      { errors: validation.errors }
    );
  }

  const normalized = validation.normalized;
  if (!hasConfiguredFixtures(normalized)) {
    const result = await runFn();
    return {
      result,
      fixtureSummary: createEmptySummary(Date.now() - overallStarted)
    };
  }

  const hasCommandHooks = Boolean(
    (normalized.commandSetup && normalized.commandSetup.length > 0) ||
    (normalized.commandTeardown && normalized.commandTeardown.length > 0)
  );
  if (hasCommandHooks && options.allowCommandHooks !== true) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      "Fixture command hooks require explicit CLI opt-in (allowCommandHooks) and are disabled over MCP."
    );
  }

  const extraSecrets = collectExtraSecrets(
    options.headers,
    [...(normalized.httpSetup ?? []), ...(normalized.httpTeardown ?? [])],
    [...(normalized.commandSetup ?? []), ...(normalized.commandTeardown ?? [])]
  );
  const scrub = (text: string): string => scrubFixtureText(text, options.vars, extraSecrets);

  const summary: FixtureRunSummary = {
    applied: true,
    rolledBack: false,
    seededFiles: 0,
    restoredPaths: 0,
    removedNewPaths: 0,
    httpSetupCount: 0,
    httpTeardownCount: 0,
    commandSetupCount: 0,
    commandTeardownCount: 0,
    failedHooks: 0,
    warnings: validation.warnings.map((w) => sanitizeSingleLine(scrub(w), 300)),
    records: [],
    totalDurationMs: 0
  };

  const rootDir = resolveCanonicalWorkspaceRoot(options.cwd);

  // Automatically union snapshotPaths + seedFiles paths BEFORE any mutation on disk.
  const unionSnapshotPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const p of normalized.snapshotPaths ?? []) {
    const k = canonicalRelKey(p);
    if (!seenPaths.has(k)) {
      seenPaths.add(k);
      unionSnapshotPaths.push(p);
    }
  }
  for (const seed of normalized.seedFiles ?? []) {
    const k = canonicalRelKey(seed.path);
    if (!seenPaths.has(k)) {
      seenPaths.add(k);
      unionSnapshotPaths.push(seed.path);
    }
  }

  let snapshot: WorkspaceSnapshot | null = null;
  if (unionSnapshotPaths.length > 0) {
    const snapStarted = Date.now();
    snapshot = captureWorkspaceSnapshotsInternal(
      rootDir,
      unionSnapshotPaths,
      MAX_FIXTURE_SNAPSHOT_PATHS + MAX_FIXTURE_SEED_FILES
    );
    summary.records.push({
      kind: "snapshot",
      target: scrub(`${snapshot.entries.length} path(s)`),
      ok: true,
      durationMs: Date.now() - snapStarted,
      detail: scrub(`captured ${snapshot.totalFiles} file(s), ${snapshot.totalBytes} bytes`)
    });
  }

  let runResult!: T;
  let caughtError: unknown = undefined;
  let hasCaughtError = false;
  let teardownFailures = 0;

  try {
    // 1. Apply seedFiles
    for (const seed of normalized.seedFiles ?? []) {
      const seedStarted = Date.now();
      const safeTarget = scrub(seed.path);
      try {
        const bytes = decodeSeedBytes(seed);
        safeAtomicWriteFile(rootDir, seed.path, bytes);
        summary.seededFiles += 1;
        summary.records.push({
          kind: "seed",
          target: safeTarget,
          ok: true,
          durationMs: Date.now() - seedStarted,
          detail: `${bytes.byteLength} bytes`
        });
      } catch (err: unknown) {
        const detail = sanitizeSingleLine(scrub(errorMessage(err)), 240);
        summary.failedHooks += 1;
        summary.records.push({
          kind: "seed",
          target: safeTarget,
          ok: false,
          durationMs: Date.now() - seedStarted,
          detail
        });
        throw new VibecodeError("EXEC_ERROR", scrub(`Failed to seed fixture file "${seed.path}": ${detail}`));
      }
    }

    // 2. Run commandSetup hooks (shell-free)
    for (const hook of normalized.commandSetup ?? []) {
      const outcome = executeCommandHook(hook, "command_setup", rootDir, options, scrub);
      const rec = outcome.record;
      summary.commandSetupCount += 1;
      summary.records.push(rec);
      if (!rec.ok) {
        summary.failedHooks += 1;
        throw new VibecodeError(
          outcome.errorCode ?? "EXEC_ERROR",
          scrub(`Fixture commandSetup failed (${rec.target}): ${rec.detail ?? "non-zero exit"}`)
        );
      }
    }

    // 3. Run httpSetup hooks
    for (const hook of normalized.httpSetup ?? []) {
      const outcome = await executeHttpHook(hook, "http_setup", options, scrub);
      const rec = outcome.record;
      summary.httpSetupCount += 1;
      summary.records.push(rec);
      if (!rec.ok) {
        summary.failedHooks += 1;
        throw new VibecodeError(
          outcome.errorCode ?? "EXEC_ERROR",
          scrub(`Fixture httpSetup failed (${rec.target}): ${rec.detail ?? "unexpected response"}`)
        );
      }
    }

    // 4. Execute guarded verification / user callback
    runResult = await runFn();
  } catch (err: unknown) {
    caughtError = err;
    hasCaughtError = true;
  } finally {
    // ALWAYS run teardown + rollback in strict order:
    // 1. httpTeardown (best-effort across all hooks)
    for (const hook of normalized.httpTeardown ?? []) {
      const { record: rec } = await executeHttpHook(hook, "http_teardown", options, scrub);
      summary.httpTeardownCount += 1;
      summary.records.push(rec);
      if (!rec.ok) {
        summary.failedHooks += 1;
        teardownFailures += 1;
        summary.warnings.push(
          sanitizeSingleLine(scrub(`httpTeardown failed (${rec.target}): ${rec.detail ?? "error"}`), 300)
        );
      }
    }

    // 2. commandTeardown (best-effort, only when explicitly opted in)
    if (options.allowCommandHooks === true) {
      for (const hook of normalized.commandTeardown ?? []) {
        const { record: rec } = executeCommandHook(hook, "command_teardown", rootDir, options, scrub);
        summary.commandTeardownCount += 1;
        summary.records.push(rec);
        if (!rec.ok) {
          summary.failedHooks += 1;
          teardownFailures += 1;
          summary.warnings.push(
            sanitizeSingleLine(scrub(`commandTeardown failed (${rec.target}): ${rec.detail ?? "error"}`), 300)
          );
        }
      }
    }

    // 3. Disk rollback ALWAYS runs last so workspace returns to exact pre-run state.
    let rollbackErrors: string[] = [];
    if (snapshot) {
      const rbStarted = Date.now();
      const restored = restoreWorkspaceSnapshots(snapshot);
      summary.restoredPaths = restored.restoredPaths;
      summary.removedNewPaths = restored.removedNewPaths;
      rollbackErrors = restored.errors.map((e) => sanitizeSingleLine(scrub(e), 300));
      for (const rbErr of rollbackErrors) {
        summary.warnings.push(rbErr);
      }
      summary.records.push({
        kind: "rollback",
        target: scrub(`${snapshot.entries.length} path(s)`),
        ok: rollbackErrors.length === 0,
        durationMs: Date.now() - rbStarted,
        detail: scrub(
          rollbackErrors.length === 0
            ? `restored ${restored.restoredPaths}, removed ${restored.removedNewPaths}`
            : `restored ${restored.restoredPaths}, removed ${restored.removedNewPaths}, errors ${rollbackErrors.length}`
        )
      });
    }

    summary.rolledBack = teardownFailures === 0 && rollbackErrors.length === 0;
    summary.totalDurationMs = Date.now() - overallStarted;

    if (hasCaughtError) {
      attachFixtureSummaryToError(caughtError, summary);
    }
  }

  if (hasCaughtError) {
    throw caughtError;
  }

  return { result: runResult, fixtureSummary: summary };
}

/**
 * Formats a concise, sanitized terminal summary for a `FixtureRunSummary`.
 */
export function formatPrettyFixtureSummary(
  summary: FixtureRunSummary,
  options: FormatPrettyFixtureSummaryOptions = {}
): string {
  const useColor = options.color === true;
  const banner = style("[FIXTURES]", `${ANSI.bold}${ANSI.cyan}`, useColor);

  if (!summary.applied) {
    return `${banner} ${style("SKIPPED", ANSI.dim, useColor)} (no fixtures applied)`;
  }

  const lines: string[] = [];
  const hasWarnings = summary.warnings.length > 0 || summary.failedHooks > 0;
  const statusLabel = !summary.rolledBack
    ? style("ROLLBACK INCOMPLETE", `${ANSI.bold}${ANSI.red}`, useColor)
    : hasWarnings
      ? style("ROLLED BACK (WITH WARNINGS)", `${ANSI.bold}${ANSI.yellow}`, useColor)
      : style("ROLLED BACK", `${ANSI.bold}${ANSI.green}`, useColor);

  const totalMs = Number.isFinite(summary.totalDurationMs) ? Math.max(0, Math.round(summary.totalDurationMs)) : 0;
  lines.push(`${banner} ${statusLabel} (${totalMs}ms)`);

  lines.push(
    `Disk:     seeded ${summary.seededFiles}, restored ${summary.restoredPaths}, removed ${summary.removedNewPaths}`
  );
  const hookParts = [
    `http ${summary.httpSetupCount} setup / ${summary.httpTeardownCount} teardown`,
    `cmd ${summary.commandSetupCount} setup / ${summary.commandTeardownCount} teardown`
  ];
  if (summary.failedHooks > 0) {
    hookParts.push(style(`${summary.failedHooks} failed`, ANSI.red, useColor));
  }
  lines.push(`Hooks:    ${hookParts.join(", ")}`);

  if (Array.isArray(summary.records) && summary.records.length > 0) {
    lines.push("Phases:");
    for (const rec of summary.records.slice(0, MAX_PRETTY_RECORDS)) {
      const badge = rec.ok ? style("OK", ANSI.green, useColor) : style("FAIL", ANSI.red, useColor);
      const safeKind = sanitizeSingleLine(String(rec.kind), 32);
      const safeTarget = sanitizeSingleLine(String(rec.target), 120);
      const meta: string[] = [];
      if (typeof rec.status === "number" && Number.isFinite(rec.status)) {
        meta.push(`status=${rec.status}`);
      }
      const dur = Number.isFinite(rec.durationMs) ? Math.max(0, Math.round(rec.durationMs)) : 0;
      meta.push(`${dur}ms`);
      const detail = rec.detail ? ` — ${sanitizeSingleLine(String(rec.detail), 160)}` : "";
      lines.push(`  [${badge}] ${safeKind} ${safeTarget} (${meta.join(", ")})${detail}`);
    }
    if (summary.records.length > MAX_PRETTY_RECORDS) {
      lines.push(
        `  ${style(`... and ${summary.records.length - MAX_PRETTY_RECORDS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  if (Array.isArray(summary.warnings) && summary.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of summary.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${style(sanitizeSingleLine(String(warning), 220), ANSI.yellow, useColor)}`);
    }
    if (summary.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${summary.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
