import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { VibecodeError, errorMessage } from "./errors.js";
import { makeDefaultContract } from "./schema.js";
import {
  ANSI,
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  VALID_DOMAINS,
  asciiLower,
  defineOwnProp,
  hasCrossPlatformPathEscape,
  hasUnsafeRelativeSegment,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  isSensitiveHeaderName,
  isSensitiveQueryParamName,
  redactSensitiveText,
  resolvePathViaExistingAncestor,
  sanitizeSingleLine,
  styleAnsi
} from "./security.js";
import { writeSpecFile } from "./spec-writer.js";
import { writeContract } from "./store.js";
import { redactRuntimeVars, validateRuntimeVarsObject } from "./target-map.js";
import type { ContractV02, Domain } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";
import {
  ingestFromHar,
  isSensitiveHeader,
  isSensitiveQueryParam
} from "../ingestors/trace.js";

export const DEFAULT_RECORD_OUT_PATH = ".vibecode/recorded.har";
export const DEFAULT_RECORD_HOST = "127.0.0.1";
export const DEFAULT_RECORD_UPSTREAM_TIMEOUT_MS = 30_000;
export const MAX_RECORD_BODY_BYTES = 1024 * 1024;
export const MAX_RECORD_REQUESTS = 10_000;
export const MAX_RECORD_MINUTES = 1440;
export const RECORD_LOOP_GUARD_HEADER = "x-vibecode-record-hop";

const MAX_RECORDED_EXCHANGES = 1000;
const MAX_PRETTY_ROUTES = 20;
const MAX_PRETTY_WARNINGS = 10;
const MAX_DECOMPRESSED_HARD_CAP = 8 * 1024 * 1024;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const BLOCKED_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data"
]);

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade"
]);

const HAR_TRANSPORT_SKIP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "content-encoding",
  ...HOP_BY_HOP_HEADERS,
  RECORD_LOOP_GUARD_HEADER
]);

const PROTECTED_VIBECODE_FILES: ReadonlySet<string> = new Set([
  ".vibecode/contract.json",
  ".vibecode/SPEC.md",
  ".vibecode/lock.json",
  ".vibecode/last-report.json",
  ".vibecode/history.json",
  ".vibecode/trends.ndjson",
  ".vibecode/report.html",
  ".vibecode/holdouts.json"
]);

const PROTECTED_VIBECODE_FILES_LOWER: ReadonlySet<string> = new Set(
  [...PROTECTED_VIBECODE_FILES].map((p) => p.toLowerCase())
);

export type RecordProxyStopReason =
  | "closed"
  | "max_requests"
  | "max_minutes"
  | "dry_run"
  | "signal";

export interface RecordProxyOptions {
  upstream: string;
  host?: string;
  port?: number;
  cwd?: string;
  outPath?: string;
  maxRequests?: number;
  maxMinutes?: number;
  routePrefixes?: string[];
  redactHeaders?: string[];
  vars?: Record<string, string>;
  name?: string;
  noSpec?: boolean;
  dryRun?: boolean;
  strict?: boolean;
  upstreamTimeoutMs?: number;
  maxBodyBytes?: number;
}

export interface RecordedExchange {
  id: string;
  startedDateTime: string;
  durationMs: number;
  method: string;
  url: string;
  pathname: string;
  query: Record<string, string>;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  requestBodyTruncated?: boolean;
  requestBodySize: number;
  status: number;
  statusText: string;
  responseHeaders: Record<string, string>;
  responseBody: string;
  responseBodyEncoding?: "utf8" | "base64";
  responseBodyTruncated?: boolean;
  responseBodySize: number;
  mimeType: string;
}

export interface RecordProxySummary {
  ok: boolean;
  upstream: string;
  listenUrl: string;
  outPath: string;
  dryRun: boolean;
  proxiedCount: number;
  recordedCount: number;
  uniqueRoutes: number;
  exchanges: RecordedExchange[];
  harWritten: boolean;
  contractPath?: string;
  specPath?: string;
  invariantsCount: number;
  holdoutsCount: number;
  stoppedReason: RecordProxyStopReason;
  warnings: string[];
}

export interface CreatedRecordingProxy {
  server: http.Server;
  upstreamUrl: URL;
  getExchanges(): RecordedExchange[];
  getProxiedCount(): number;
}

export interface RunningRecordingProxy {
  server: http.Server;
  url: string;
  host: string;
  port: number;
  upstream: string;
  outPath: string;
  finished: Promise<RecordProxySummary>;
  getExchanges(): RecordedExchange[];
  getProxiedCount(): number;
  close(reason?: "closed" | "signal"): Promise<RecordProxySummary>;
}

export interface BuildRecordedHarOptions {
  title?: string;
  upstream?: string;
  redactHeaders?: readonly string[];
  vars?: Record<string, string>;
  pretty?: boolean;
}

export interface BuildRecordedHarResult {
  content: string;
  har: Record<string, unknown>;
  entryCount: number;
}

export interface FormatPrettyRecordProxyOptions {
  color?: boolean;
}

interface ValidatedRecordProxyConfig {
  upstreamUrl: URL;
  sanitizedUpstream: string;
  sanitizedUpstreamOrigin: string;
  upstreamBasePath: string;
  host: string;
  port: number;
  cwd: string;
  outPath: string;
  rawOutPath: string | undefined;
  maxRequests: number | undefined;
  exchangeCap: number;
  maxMinutes: number | undefined;
  routePrefixes: string[];
  redactHeaderNames: string[];
  customRedactHeaders: ReadonlySet<string>;
  vars: Record<string, string>;
  name: string | undefined;
  noSpec: boolean;
  dryRun: boolean;
  strict: boolean;
  upstreamTimeoutMs: number;
  maxBodyBytes: number;
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseDottedIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Words(raw: string): number[] | null {
  if (!raw || !raw.includes(":")) return null;
  const dblIdx = raw.indexOf("::");
  if (dblIdx !== -1 && raw.indexOf("::", dblIdx + 2) !== -1) return null;

  const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingIpv4 && i === tokens.length - 1 && tok.includes(".")) {
        const ipv4 = parseDottedIpv4(tok);
        if (!ipv4) return null;
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  if (dblIdx === -1) {
    const words = parseSide(raw, true);
    return words && words.length === 8 ? words : null;
  }

  const leftStr = raw.slice(0, dblIdx);
  const rightStr = raw.slice(dblIdx + 2);
  const left = parseSide(leftStr, rightStr.length === 0);
  const right = parseSide(rightStr, true);
  if (!left || !right) return null;
  const fillCount = 8 - (left.length + right.length);
  if (fillCount < 1) return null;
  return [...left, ...new Array<number>(fillCount).fill(0), ...right];
}

function stripIpZoneAndBrackets(raw: string): string {
  let s = asciiLower(raw.trim());
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1);
  }
  const pctIdx = s.indexOf("%");
  if (pctIdx >= 0) {
    s = s.slice(0, pctIdx);
  }
  return s.replace(/\.+$/, "");
}

export function isBlockedUpstreamIp(rawIp: string): boolean {
  if (typeof rawIp !== "string") return false;
  const cleaned = stripIpZoneAndBrackets(rawIp);
  if (!cleaned) return false;

  if (cleaned.includes(":")) {
    const words = parseIpv6Words(cleaned);
    if (!words) return false;
    // fe80::/10 link-local (fe80..febf)
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // AWS EC2 IPv6 metadata fd00:ec2::254
    if (
      words[0] === 0xfd00 &&
      words[1] === 0x0ec2 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 0x0254
    ) {
      return true;
    }
    // IPv4-mapped (::ffff:a.b.c.d) or IPv4-translated (::ffff:0:a.b.c.d)
    const isV4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff;
    const isV4Translated =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0xffff &&
      words[5] === 0;
    const isV4Compat =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      (words[6] !== 0 || words[7] > 1);
    if (isV4Mapped || isV4Translated || isV4Compat) {
      const a = (words[6] >> 8) & 0xff;
      const b = words[6] & 0xff;
      const c = (words[7] >> 8) & 0xff;
      const d = words[7] & 0xff;
      return isBlockedIpv4Octets(a, b, c, d);
    }
    return false;
  }

  const direct = parseDottedIpv4(cleaned);
  if (direct) {
    return isBlockedIpv4Octets(direct[0], direct[1], direct[2], direct[3]);
  }

  if (!/[\s/?#@\\]/.test(cleaned)) {
    try {
      const normalized = new URL(`http://${cleaned}`).hostname.replace(/\.+$/, "");
      const normOctets = parseDottedIpv4(normalized);
      if (normOctets) {
        return isBlockedIpv4Octets(normOctets[0], normOctets[1], normOctets[2], normOctets[3]);
      }
    } catch {
      // ignore non-URL host forms
    }
  }

  return false;
}

export function validateUpstreamUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Upstream URL must be a non-empty string.");
  }
  if (STRICT_CONTROL_CHARS_RE.test(rawUrl)) {
    throw new VibecodeError("CONTRACT_INVALID", "Upstream URL must not contain control characters.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new VibecodeError("CONTRACT_INVALID", "Upstream URL must not be empty.");
  }
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\") ||
    /^https?:\/\/\//i.test(trimmed) ||
    /^https?:\\/i.test(trimmed)
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "Malformed upstream URL.");
  }
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx >= 0) {
    const after = trimmed.slice(schemeIdx + 3);
    const pathStart = after.search(/[/?#]/);
    const authority = pathStart === -1 ? after : after.slice(0, pathStart);
    if (authority.includes("\\")) {
      throw new VibecodeError("CONTRACT_INVALID", "Upstream URL authority must not contain backslashes.");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid upstream URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Unsupported upstream protocol "${parsed.protocol}" (only http: and https: are allowed).`
    );
  }
  if (!parsed.hostname) {
    throw new VibecodeError("CONTRACT_INVALID", "Upstream URL is missing a hostname.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new VibecodeError("CONTRACT_INVALID", "Upstream URL must not embed userinfo credentials.");
  }

  const hostClean = stripIpZoneAndBrackets(parsed.hostname);
  if (
    BLOCKED_METADATA_HOSTNAMES.has(hostClean) ||
    hostClean.endsWith(".metadata.google.internal")
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Upstream URL points to a blocked cloud metadata hostname."
    );
  }
  if (isBlockedUpstreamIp(parsed.hostname)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Upstream URL points to a blocked metadata or link-local IP address."
    );
  }

  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

function buildSanitizedUpstream(upstreamUrl: URL): { origin: string; basePath: string; full: string } {
  const basePath = upstreamUrl.pathname.replace(/\/+$/, "");
  return {
    origin: upstreamUrl.origin,
    basePath,
    full: `${upstreamUrl.origin}${basePath}`
  };
}

function isProtectedVibecodeRelPath(relPath: string): boolean {
  const slashRel = relPath.replace(/\\/g, "/");
  if (process.platform === "win32") {
    return PROTECTED_VIBECODE_FILES_LOWER.has(slashRel.toLowerCase());
  }
  return PROTECTED_VIBECODE_FILES.has(slashRel);
}

export function resolveSafeRecordOutPath(rawOut: string | undefined, cwd: string): string {
  const workspaceRoot = path.resolve(cwd);
  const raw = rawOut === undefined ? DEFAULT_RECORD_OUT_PATH : rawOut;
  if (typeof raw !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Record output path must be a non-empty string.");
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    throw new VibecodeError("CONTRACT_INVALID", "Record output path must not contain control characters.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new VibecodeError("CONTRACT_INVALID", "Record output path must not be empty.");
  }
  if (hasCrossPlatformPathEscape(trimmed)) {
    throw new VibecodeError("CONTRACT_INVALID", "Record output path escapes the workspace.");
  }

  const rawWithoutDrive =
    process.platform === "win32" ? trimmed.replace(/^[A-Za-z]:[\\/]+/, "") : trimmed;
  if (hasUnsafeRelativeSegment(rawWithoutDrive)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path contains unsafe segments, reserved device names, or ADS streams."
    );
  }
  if (
    hasVaultOrHoldoutSegment(trimmed) ||
    isInsideVaultDirectory(trimmed) ||
    isSecretRelativePath(trimmed)
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path cannot target vault, holdout, or secret files."
    );
  }

  const resolved = path.resolve(workspaceRoot, trimmed);
  if (!isPathWithinDir(resolved, workspaceRoot, { allowEqual: false })) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path must stay strictly inside the workspace directory."
    );
  }

  const rel = path.relative(workspaceRoot, resolved);
  if (
    !rel ||
    hasUnsafeRelativeSegment(rel) ||
    hasVaultOrHoldoutSegment(rel) ||
    isSecretRelativePath(rel) ||
    isInsideVaultDirectory(resolved)
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path is not allowed."
    );
  }

  if (isProtectedVibecodeRelPath(rel)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Record output path cannot overwrite protected state file "${rel.replace(/\\/g, "/")}".`
    );
  }

  const realCwd = resolvePathViaExistingAncestor(workspaceRoot);
  const realResolved = resolvePathViaExistingAncestor(resolved);
  if (!realCwd || !realResolved) {
    throw new VibecodeError("CONTRACT_INVALID", "Record output path could not be resolved safely.");
  }
  if (!isPathWithinDir(realResolved, realCwd, { allowEqual: false })) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path escapes workspace via symlinked directory."
    );
  }
  const realRel = path.relative(realCwd, realResolved);
  if (
    hasVaultOrHoldoutSegment(realRel) ||
    isSecretRelativePath(realRel) ||
    isInsideVaultDirectory(realResolved) ||
    isProtectedVibecodeRelPath(realRel)
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Record output path resolves to a protected or vault location."
    );
  }

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      throw new VibecodeError("CONTRACT_INVALID", "Record output path must not be a symlink.");
    }
    if (lstat.isDirectory() || !lstat.isFile()) {
      throw new VibecodeError("CONTRACT_INVALID", "Record output path must refer to a regular file.");
    }
    const realExisting = fs.realpathSync(resolved);
    if (
      !isPathWithinDir(realExisting, realCwd, { allowEqual: false }) ||
      isInsideVaultDirectory(realExisting)
    ) {
      throw new VibecodeError("CONTRACT_INVALID", "Record output path resolves outside the workspace.");
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Record output path could not be inspected (${code ?? "error"}).`
      );
    }
  }

  return resolved;
}

export function normalizeRoutePrefixes(prefixes: readonly string[] | undefined): string[] {
  if (prefixes === undefined) return [];
  if (!Array.isArray(prefixes)) {
    throw new VibecodeError("CONTRACT_INVALID", "routePrefixes must be an array of strings.");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of prefixes) {
    if (typeof entry !== "string") {
      throw new VibecodeError("CONTRACT_INVALID", "Each route prefix must be a non-empty string.");
    }
    if (STRICT_CONTROL_CHARS_RE.test(entry)) {
      throw new VibecodeError("CONTRACT_INVALID", "Route prefix must not contain control characters.");
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      throw new VibecodeError("CONTRACT_INVALID", "Route prefix must not be empty.");
    }
    if (
      trimmed.startsWith("//") ||
      trimmed.includes("?") ||
      trimmed.includes("#") ||
      trimmed.includes("://") ||
      trimmed.includes("\\")
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Invalid route prefix ${JSON.stringify(sanitizeSingleLine(trimmed, 64))}: must be a clean path prefix.`
      );
    }
    const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    const normalized = withLeading.replace(/\/+$/, "") || "/";
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function matchesRoutePrefixes(pathname: string, prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return true;
  for (const prefix of prefixes) {
    if (prefix === "/") return true;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function validateCustomRedactHeaders(raw: readonly string[] | undefined): {
  list: string[];
  lowerSet: Set<string>;
} {
  if (raw === undefined) return { list: [], lowerSet: new Set() };
  if (!Array.isArray(raw)) {
    throw new VibecodeError("CONTRACT_INVALID", "redactHeaders must be an array of header names.");
  }
  const list: string[] = [];
  const lowerSet = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || STRICT_CONTROL_CHARS_RE.test(item)) {
      throw new VibecodeError("CONTRACT_INVALID", "Each redact header name must be a valid HTTP header name.");
    }
    const trimmed = item.trim();
    if (!trimmed || !HTTP_HEADER_NAME_RE.test(trimmed)) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Invalid header name for redaction: ${JSON.stringify(sanitizeSingleLine(trimmed, 64))}.`
      );
    }
    const lower = asciiLower(trimmed);
    if (!lowerSet.has(lower)) {
      lowerSet.add(lower);
      list.push(trimmed);
    }
  }
  return { list, lowerSet };
}

function validateConfig(options: RecordProxyOptions): ValidatedRecordProxyConfig {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new VibecodeError("CONTRACT_INVALID", "Recording proxy options must be an object.");
  }

  const upstreamUrl = validateUpstreamUrl(options.upstream);
  const sanitized = buildSanitizedUpstream(upstreamUrl);

  const host = options.host === undefined ? DEFAULT_RECORD_HOST : options.host;
  if (
    typeof host !== "string" ||
    host.trim().length === 0 ||
    /[\s\r\n\0]/.test(host) ||
    STRICT_CONTROL_CHARS_RE.test(host)
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "Proxy host must be a non-empty hostname or IP address.");
  }

  const port = options.port === undefined ? 0 : options.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new VibecodeError("CONTRACT_INVALID", "Proxy port must be an integer between 0 and 65535.");
  }

  const cwd = options.cwd === undefined ? process.cwd() : path.resolve(options.cwd);
  const outPath = resolveSafeRecordOutPath(options.outPath, cwd);

  let maxRequests: number | undefined;
  if (options.maxRequests !== undefined) {
    if (
      typeof options.maxRequests !== "number" ||
      !Number.isInteger(options.maxRequests) ||
      options.maxRequests < 1 ||
      options.maxRequests > MAX_RECORD_REQUESTS
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `maxRequests must be an integer between 1 and ${MAX_RECORD_REQUESTS}.`
      );
    }
    maxRequests = options.maxRequests;
  }

  let maxMinutes: number | undefined;
  if (options.maxMinutes !== undefined) {
    if (
      typeof options.maxMinutes !== "number" ||
      !Number.isFinite(options.maxMinutes) ||
      options.maxMinutes <= 0 ||
      options.maxMinutes > MAX_RECORD_MINUTES
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `maxMinutes must be a finite number > 0 and <= ${MAX_RECORD_MINUTES}.`
      );
    }
    maxMinutes = options.maxMinutes;
  }

  const routePrefixes = normalizeRoutePrefixes(options.routePrefixes);
  const { list: redactHeaderNames, lowerSet: customRedactHeaders } = validateCustomRedactHeaders(
    options.redactHeaders
  );
  const vars = options.vars === undefined ? {} : validateRuntimeVarsObject(options.vars);

  let upstreamTimeoutMs = DEFAULT_RECORD_UPSTREAM_TIMEOUT_MS;
  if (options.upstreamTimeoutMs !== undefined) {
    if (
      typeof options.upstreamTimeoutMs !== "number" ||
      !Number.isFinite(options.upstreamTimeoutMs) ||
      options.upstreamTimeoutMs < 1
    ) {
      throw new VibecodeError("CONTRACT_INVALID", "upstreamTimeoutMs must be a positive number.");
    }
    upstreamTimeoutMs = Math.floor(options.upstreamTimeoutMs);
  }

  let maxBodyBytes = MAX_RECORD_BODY_BYTES;
  if (options.maxBodyBytes !== undefined) {
    if (
      typeof options.maxBodyBytes !== "number" ||
      !Number.isInteger(options.maxBodyBytes) ||
      options.maxBodyBytes < 0
    ) {
      throw new VibecodeError("CONTRACT_INVALID", "maxBodyBytes must be a non-negative integer.");
    }
    maxBodyBytes = options.maxBodyBytes;
  }

  let name: string | undefined;
  if (options.name !== undefined) {
    if (typeof options.name !== "string" || STRICT_CONTROL_CHARS_RE.test(options.name)) {
      throw new VibecodeError("CONTRACT_INVALID", "name must be a valid string without control characters.");
    }
    const trimmedName = options.name.trim();
    if (trimmedName) name = trimmedName;
  }

  return {
    upstreamUrl,
    sanitizedUpstream: sanitized.full,
    sanitizedUpstreamOrigin: sanitized.origin,
    upstreamBasePath: sanitized.basePath,
    host: host.trim(),
    port,
    cwd,
    outPath,
    rawOutPath: options.outPath,
    maxRequests,
    exchangeCap: maxRequests ?? MAX_RECORDED_EXCHANGES,
    maxMinutes,
    routePrefixes,
    redactHeaderNames,
    customRedactHeaders,
    vars,
    name,
    noSpec: options.noSpec === true,
    dryRun: options.dryRun === true,
    strict: options.strict === true,
    upstreamTimeoutMs,
    maxBodyBytes
  };
}

function collectHopByHopHeaders(headers: http.IncomingHttpHeaders): Set<string> {
  const out = new Set<string>(HOP_BY_HOP_HEADERS);
  const conn = headers.connection;
  const connValues = Array.isArray(conn) ? conn : typeof conn === "string" ? [conn] : [];
  for (const val of connValues) {
    for (const part of val.split(",")) {
      const token = asciiLower(part.trim());
      if (token) out.add(token);
    }
  }
  return out;
}

function isSensitiveHeaderAny(name: string, customRedactHeaders: ReadonlySet<string>): boolean {
  const lower = asciiLower(name.trim());
  return (
    customRedactHeaders.has(lower) ||
    isSensitiveHeaderName(name) ||
    isSensitiveHeader(name)
  );
}

function isSensitiveQueryAny(name: string): boolean {
  return isSensitiveQueryParamName(name) || isSensitiveQueryParam(name);
}

function scrubText(text: string, vars: Record<string, string>): string {
  return redactRuntimeVars(text, vars);
}

function sanitizeHeadersForRecord(
  rawHeaders: http.IncomingHttpHeaders,
  hopByHop: ReadonlySet<string>,
  customRedactHeaders: ReadonlySet<string>,
  vars: Record<string, string>,
  stripLoopGuard: boolean
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(rawHeaders)) {
    if (isForbiddenObjectKey(key)) continue;
    const lower = asciiLower(key.trim());
    if (!lower || hopByHop.has(lower)) continue;
    if (stripLoopGuard && lower === RECORD_LOOP_GUARD_HEADER) continue;
    const rawVal = rawHeaders[key];
    if (rawVal === undefined) continue;
    if (isSensitiveHeaderAny(key, customRedactHeaders)) {
      defineOwnProp(out, key, "[REDACTED]");
      continue;
    }
    const joined = Array.isArray(rawVal) ? rawVal.map(String).join(", ") : String(rawVal);
    defineOwnProp(out, key, scrubText(joined, vars));
  }
  return out;
}

function parseIncomingTarget(rawUrl: string | undefined): { pathname: string; search: string } {
  const raw = typeof rawUrl === "string" && rawUrl.length > 0 ? rawUrl : "/";
  const hashIdx = raw.indexOf("#");
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = withoutHash.indexOf("?");
  const rawPath = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawSearch = qIdx >= 0 ? withoutHash.slice(qIdx) : "";

  let pathname = rawPath || "/";
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname || "/";
    } catch {
      pathname = "/";
    }
  } else if (!pathname.startsWith("/")) {
    pathname = `/${pathname}`;
  }
  return { pathname, search: rawSearch };
}

function parseAndRedactQuery(
  rawSearch: string,
  vars: Record<string, string>
): { query: Record<string, string>; maskedSearch: string } {
  const query: Record<string, string> = {};
  const maskedParts: string[] = [];
  if (!rawSearch) return { query, maskedSearch: "" };

  const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
  for (const [rawKey, rawVal] of params.entries()) {
    if (isForbiddenObjectKey(rawKey)) continue;
    const cleanKey = scrubText(rawKey, vars);
    if (!cleanKey || isForbiddenObjectKey(cleanKey)) continue;
    if (isSensitiveQueryAny(rawKey) || isSensitiveQueryAny(cleanKey)) {
      defineOwnProp(query, cleanKey, "[REDACTED]");
      maskedParts.push(`${encodeURIComponent(cleanKey)}=[REDACTED]`);
    } else {
      const cleanVal = scrubText(rawVal, vars);
      defineOwnProp(query, cleanKey, cleanVal);
      maskedParts.push(`${encodeURIComponent(cleanKey)}=${encodeURIComponent(cleanVal)}`);
    }
  }
  return {
    query,
    maskedSearch: maskedParts.length > 0 ? `?${maskedParts.join("&")}` : ""
  };
}

function buildOutgoingRequestHeaders(
  reqHeaders: http.IncomingHttpHeaders,
  hopByHop: ReadonlySet<string>,
  upstreamHost: string
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const key of Object.keys(reqHeaders)) {
    if (isForbiddenObjectKey(key)) continue;
    const lower = asciiLower(key.trim());
    if (!lower || hopByHop.has(lower)) continue;
    if (lower === "host" || lower === "accept-encoding" || lower === RECORD_LOOP_GUARD_HEADER) {
      continue;
    }
    const val = reqHeaders[key];
    if (val !== undefined) {
      defineOwnProp(out as Record<string, unknown>, key, val);
    }
  }
  out.host = upstreamHost;
  out["accept-encoding"] = "identity";
  out[RECORD_LOOP_GUARD_HEADER] = "1";
  return out;
}

function buildDownstreamResponseHeaders(
  upstreamHeaders: http.IncomingHttpHeaders,
  hopByHop: ReadonlySet<string>
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const key of Object.keys(upstreamHeaders)) {
    if (isForbiddenObjectKey(key)) continue;
    const lower = asciiLower(key.trim());
    if (!lower || hopByHop.has(lower)) continue;
    const val = upstreamHeaders[key];
    if (val !== undefined) {
      defineOwnProp(out as Record<string, unknown>, key, Array.isArray(val) ? [...val] : val);
    }
  }
  return out;
}

function decompressCapturedBody(
  buf: Buffer,
  contentEncodingHeader: string | string[] | undefined,
  maxBodyBytes: number
): { buffer: Buffer; truncatedByDecompress: boolean } {
  if (buf.length === 0 || maxBodyBytes <= 0) {
    return { buffer: buf.subarray(0, maxBodyBytes), truncatedByDecompress: false };
  }
  const rawEnc = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader[0]
    : contentEncodingHeader;
  const enc = asciiLower((rawEnc ?? "").trim());
  if (!enc || enc === "identity") {
    return { buffer: buf, truncatedByDecompress: false };
  }

  const maxOutputLength = Math.min(Math.max(maxBodyBytes * 8, 64 * 1024), MAX_DECOMPRESSED_HARD_CAP);
  try {
    let decompressed: Buffer | null = null;
    if (enc === "gzip" || enc === "x-gzip") {
      decompressed = zlib.gunzipSync(buf, { maxOutputLength });
    } else if (enc === "deflate") {
      decompressed = zlib.inflateSync(buf, { maxOutputLength });
    } else if (enc === "br") {
      decompressed = zlib.brotliDecompressSync(buf, { maxOutputLength });
    }
    if (decompressed) {
      if (decompressed.length > maxBodyBytes) {
        return { buffer: decompressed.subarray(0, maxBodyBytes), truncatedByDecompress: true };
      }
      return { buffer: decompressed, truncatedByDecompress: false };
    }
  } catch {
    // Fall back to raw captured bytes if upstream sent malformed or oversized compressed stream.
  }
  return { buffer: buf, truncatedByDecompress: false };
}

function decodeCapturedPayload(
  buf: Buffer
): { text: string; encoding: "utf8" | "base64" } {
  if (buf.length === 0) return { text: "", encoding: "utf8" };
  if (buf.includes(0)) {
    return { text: buf.toString("base64"), encoding: "base64" };
  }
  try {
    return { text: STRICT_UTF8_DECODER.decode(buf), encoding: "utf8" };
  } catch {
    return { text: buf.toString("base64"), encoding: "base64" };
  }
}

function createSafeDnsLookup(): net.LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const opts: dns.LookupOptions =
      typeof lookupOptions === "number"
        ? { family: lookupOptions }
        : (lookupOptions && typeof lookupOptions === "object" ? lookupOptions : {});

    dns.lookup(hostname, opts, (err, address, family) => {
      if (err) {
        if (opts.all) {
          callback(err, []);
        } else {
          callback(err, "", 0);
        }
        return;
      }

      if (Array.isArray(address)) {
        for (const entry of address) {
          if (entry && typeof entry.address === "string" && isBlockedUpstreamIp(entry.address)) {
            const blockedErr = new Error(
              "Upstream DNS lookup resolved to a blocked metadata or link-local IP address."
            ) as NodeJS.ErrnoException;
            blockedErr.code = "ERR_SSRF_BLOCKED";
            callback(blockedErr, []);
            return;
          }
        }
        callback(null, address, family);
        return;
      }

      if (typeof address === "string" && isBlockedUpstreamIp(address)) {
        const blockedErr = new Error(
          "Upstream DNS lookup resolved to a blocked metadata or link-local IP address."
        ) as NodeJS.ErrnoException;
        blockedErr.code = "ERR_SSRF_BLOCKED";
        callback(blockedErr, "", 0);
        return;
      }

      callback(null, address, family);
    });
  };
}

function sendJsonError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string
): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try {
      res.destroy();
    } catch {
      // ignore destroy error
    }
    return;
  }
  const payload = JSON.stringify({ error: { code, message } });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload, "utf8")),
    Connection: "close"
  });
  res.end(payload);
}

interface InternalProxyHooks {
  isClosed?: () => boolean;
  onProxyReqStart?: (proxyReq: http.ClientRequest) => void;
  onProxyReqEnd?: (proxyReq: http.ClientRequest) => void;
  onExchangeRecorded?: (count: number) => void;
}

function createRecordingProxyCore(
  cfg: ValidatedRecordProxyConfig,
  hooks: InternalProxyHooks = {}
): CreatedRecordingProxy {
  const exchanges: RecordedExchange[] = [];
  let proxiedCount = 0;
  let seq = 0;
  const safeLookup = createSafeDnsLookup();
  const transport = cfg.upstreamUrl.protocol === "https:" ? https : http;
  const upstreamHostname = cfg.upstreamUrl.hostname.replace(/^\[|\]$/g, "");
  const upstreamPort = cfg.upstreamUrl.port
    ? Number.parseInt(cfg.upstreamUrl.port, 10)
    : (cfg.upstreamUrl.protocol === "https:" ? 443 : 80);

  const server = http.createServer((req, res) => {
    req.on("error", () => {
      // Prevent unhandled request stream errors on aborted sockets.
    });
    res.on("error", () => {
      // Prevent unhandled response stream errors on aborted sockets.
    });

    if (hooks.isClosed?.()) {
      sendJsonError(res, 503, "PROXY_CLOSING", "Recording proxy is shutting down.");
      return;
    }

    if (req.headers[RECORD_LOOP_GUARD_HEADER] !== undefined) {
      sendJsonError(res, 508, "LOOP_DETECTED", "Recording proxy loop detected");
      return;
    }

    const startEpochMs = Date.now();
    const { pathname: incomingPathname, search: rawSearch } = parseIncomingTarget(req.url);
    const shouldRecord = matchesRoutePrefixes(incomingPathname, cfg.routePrefixes);
    const forwardedPathname = cfg.upstreamBasePath
      ? `${cfg.upstreamBasePath}${incomingPathname}`
      : incomingPathname;
    const forwardedPathWithQuery = `${forwardedPathname}${rawSearch}`;

    const reqHopByHop = collectHopByHopHeaders(req.headers);
    const outgoingHeaders = buildOutgoingRequestHeaders(
      req.headers,
      reqHopByHop,
      cfg.upstreamUrl.host
    );
    const method = (req.method || "GET").toUpperCase();

    proxiedCount += 1;

    let requestBodySize = 0;
    let requestBodyCapturedBytes = 0;
    let requestBodyTruncated = false;
    const reqChunks: Buffer[] = [];

    let timedOut = false;
    let settled = false;

    const proxyReq = transport.request({
      hostname: upstreamHostname,
      port: upstreamPort,
      path: forwardedPathWithQuery,
      method,
      headers: outgoingHeaders,
      lookup: safeLookup
    });

    hooks.onProxyReqStart?.(proxyReq);

    const cleanupProxyReq = (): void => {
      hooks.onProxyReqEnd?.(proxyReq);
    };

    proxyReq.setTimeout(cfg.upstreamTimeoutMs, () => {
      timedOut = true;
      proxyReq.destroy(new Error("Upstream request timed out"));
    });

    proxyReq.on("error", (err) => {
      cleanupProxyReq();
      if (settled) return;
      settled = true;
      if (timedOut) {
        sendJsonError(res, 504, "EXEC_TIMEOUT", "Upstream request timed out");
        return;
      }
      const rawMsg = errorMessage(err);
      const safeMsg = sanitizeSingleLine(scrubText(rawMsg, cfg.vars), 240) || "Upstream request failed";
      sendJsonError(res, 502, "UPSTREAM_ERROR", safeMsg);
    });

    proxyReq.on("response", (upstreamRes) => {
      upstreamRes.on("error", (err) => {
        cleanupProxyReq();
        if (!settled) {
          settled = true;
          const safeMsg =
            sanitizeSingleLine(scrubText(errorMessage(err), cfg.vars), 240) || "Upstream response stream error";
          sendJsonError(res, 502, "UPSTREAM_ERROR", safeMsg);
        } else if (!res.destroyed) {
          try {
            res.destroy();
          } catch {
            // ignore
          }
        }
      });

      const resHopByHop = collectHopByHopHeaders(upstreamRes.headers);
      const downstreamHeaders = buildDownstreamResponseHeaders(upstreamRes.headers, resHopByHop);
      const statusCode = upstreamRes.statusCode ?? 200;
      const statusMessage = upstreamRes.statusMessage || http.STATUS_CODES[statusCode] || "";

      if (!res.headersSent && !res.destroyed) {
        res.writeHead(statusCode, statusMessage, downstreamHeaders);
      }

      let responseBodySize = 0;
      let responseBodyCapturedBytes = 0;
      let responseBodyTruncated = false;
      const resChunks: Buffer[] = [];

      upstreamRes.on("data", (chunk: Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        responseBodySize += buf.length;
        if (shouldRecord && cfg.maxBodyBytes > 0) {
          if (responseBodyCapturedBytes < cfg.maxBodyBytes) {
            const remaining = cfg.maxBodyBytes - responseBodyCapturedBytes;
            if (buf.length <= remaining) {
              resChunks.push(buf);
              responseBodyCapturedBytes += buf.length;
            } else {
              resChunks.push(buf.subarray(0, remaining));
              responseBodyCapturedBytes += remaining;
              responseBodyTruncated = true;
            }
          } else {
            responseBodyTruncated = true;
          }
        } else if (shouldRecord && buf.length > 0) {
          responseBodyTruncated = true;
        }

        if (!res.destroyed && res.writable) {
          res.write(buf);
        }
      });

      upstreamRes.on("end", () => {
        cleanupProxyReq();
        if (settled) return;
        settled = true;

        let shouldTriggerMax = false;
        if (shouldRecord && !hooks.isClosed?.() && exchanges.length < cfg.exchangeCap) {
          seq += 1;
          const { query, maskedSearch } = parseAndRedactQuery(rawSearch, cfg.vars);
          const safePathname = scrubText(forwardedPathname, cfg.vars);
          const safeOrigin = scrubText(cfg.sanitizedUpstreamOrigin, cfg.vars);
          const recordedUrl = `${safeOrigin}${safePathname}${maskedSearch}`;

          const reqHeadersSanitized = sanitizeHeadersForRecord(
            req.headers,
            reqHopByHop,
            cfg.customRedactHeaders,
            cfg.vars,
            true
          );
          const resHeadersSanitized = sanitizeHeadersForRecord(
            upstreamRes.headers,
            resHopByHop,
            cfg.customRedactHeaders,
            cfg.vars,
            false
          );

          let requestBodyStr: string | undefined;
          if (reqChunks.length > 0) {
            const reqBuf = Buffer.concat(reqChunks, requestBodyCapturedBytes);
            const decodedReq = decodeCapturedPayload(reqBuf);
            requestBodyStr =
              decodedReq.encoding === "base64"
                ? decodedReq.text
                : scrubText(decodedReq.text, cfg.vars);
          }

          const rawResBuf =
            resChunks.length > 0 ? Buffer.concat(resChunks, responseBodyCapturedBytes) : Buffer.alloc(0);
          const { buffer: decompressedBuf, truncatedByDecompress } = decompressCapturedBody(
            rawResBuf,
            upstreamRes.headers["content-encoding"],
            cfg.maxBodyBytes
          );
          if (truncatedByDecompress) {
            responseBodyTruncated = true;
          }

          const decodedRes = decodeCapturedPayload(decompressedBuf);
          const responseBodyStr =
            decodedRes.encoding === "base64"
              ? decodedRes.text
              : scrubText(decodedRes.text, cfg.vars);

          const rawCt = upstreamRes.headers["content-type"];
          const ctVal = Array.isArray(rawCt) ? rawCt[0] : rawCt;
          const mimeType =
            sanitizeSingleLine(scrubText(ctVal ?? "", cfg.vars)) || "application/octet-stream";

          const exchange: RecordedExchange = {
            id: `ex-${seq}`,
            startedDateTime: new Date(startEpochMs).toISOString(),
            durationMs: Math.max(0, Date.now() - startEpochMs),
            method,
            url: recordedUrl,
            pathname: safePathname,
            query,
            requestHeaders: reqHeadersSanitized,
            ...(requestBodyStr !== undefined ? { requestBody: requestBodyStr } : {}),
            ...(requestBodyTruncated ? { requestBodyTruncated: true } : {}),
            requestBodySize,
            status: statusCode,
            statusText: statusMessage,
            responseHeaders: resHeadersSanitized,
            responseBody: responseBodyStr,
            responseBodyEncoding: decodedRes.encoding,
            ...(responseBodyTruncated ? { responseBodyTruncated: true } : {}),
            responseBodySize,
            mimeType
          };
          exchanges.push(exchange);
          shouldTriggerMax = true;
        }

        const notifyRecorded = (): void => {
          if (shouldTriggerMax) {
            hooks.onExchangeRecorded?.(exchanges.length);
          }
        };

        if (!res.destroyed && !res.writableEnded) {
          res.end(notifyRecorded);
        } else {
          notifyRecorded();
        }
      });
    });

    req.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      requestBodySize += buf.length;
      if (shouldRecord && cfg.maxBodyBytes > 0) {
        if (requestBodyCapturedBytes < cfg.maxBodyBytes) {
          const remaining = cfg.maxBodyBytes - requestBodyCapturedBytes;
          if (buf.length <= remaining) {
            reqChunks.push(buf);
            requestBodyCapturedBytes += buf.length;
          } else {
            reqChunks.push(buf.subarray(0, remaining));
            requestBodyCapturedBytes += remaining;
            requestBodyTruncated = true;
          }
        } else {
          requestBodyTruncated = true;
        }
      } else if (shouldRecord && buf.length > 0) {
        requestBodyTruncated = true;
      }

      if (!proxyReq.destroyed) {
        proxyReq.write(buf);
      }
    });

    req.on("end", () => {
      if (!proxyReq.destroyed && !proxyReq.writableEnded) {
        proxyReq.end();
      }
    });

    req.on("aborted", () => {
      cleanupProxyReq();
      if (!proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    res.on("close", () => {
      if (!res.writableFinished && !proxyReq.destroyed) {
        cleanupProxyReq();
        proxyReq.destroy();
      }
    });
  });

  server.on("clientError", (err, socket) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ECONNRESET" || !socket.writable) {
      return;
    }
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } catch {
      // ignore write failure on broken socket
    }
    try {
      socket.destroy();
    } catch {
      // ignore destroy failure
    }
  });

  return {
    server,
    upstreamUrl: cfg.upstreamUrl,
    getExchanges: () => exchanges.slice(),
    getProxiedCount: () => proxiedCount
  };
}

export function createRecordingProxy(options: RecordProxyOptions): CreatedRecordingProxy {
  const cfg = validateConfig(options);
  return createRecordingProxyCore(cfg);
}

function resolveHarUpstreamOrigin(
  exchanges: readonly RecordedExchange[],
  upstreamOpt: string | undefined
): string {
  if (typeof upstreamOpt === "string" && upstreamOpt.trim()) {
    return validateUpstreamUrl(upstreamOpt).origin;
  }
  for (const ex of exchanges) {
    if (typeof ex.url === "string" && /^https?:\/\//i.test(ex.url.trim())) {
      try {
        return new URL(ex.url.trim()).origin;
      } catch {
        // try next
      }
    }
  }
  return "http://127.0.0.1";
}

function isRedactedPlaceholder(val: string): boolean {
  const trimmed = val.trim();
  return (
    trimmed === "[REDACTED]" ||
    trimmed === "[REDACTED_VAR]" ||
    trimmed === "[REDACTED_VAULT]" ||
    trimmed === "[REDACTED_VAULT_PATH]"
  );
}

export function buildHarFromRecorded(
  exchanges: readonly RecordedExchange[],
  options: BuildRecordedHarOptions = {}
): BuildRecordedHarResult {
  const vars = options.vars === undefined ? {} : validateRuntimeVarsObject(options.vars);
  const { lowerSet: customRedactHeaders } = validateCustomRedactHeaders(options.redactHeaders);
  const upstreamOrigin = scrubText(resolveHarUpstreamOrigin(exchanges, options.upstream), vars);
  const title =
    sanitizeSingleLine(scrubText(options.title || "vibecode-recorded-har", vars)) ||
    "vibecode-recorded-har";

  const entries: Record<string, unknown>[] = [];
  const pageId = "page_1";
  const pageStartedDateTime =
    exchanges[0]?.startedDateTime || new Date().toISOString();

  for (const exchange of exchanges) {
    const rawPathname =
      typeof exchange.pathname === "string" && exchange.pathname.trim()
        ? exchange.pathname.trim()
        : "/";
    const safePathname = scrubText(
      rawPathname.startsWith("/") ? rawPathname : `/${rawPathname}`,
      vars
    );

    const safeParams = new URLSearchParams();
    const queryString: Array<{ name: string; value: string }> = [];
    if (exchange.query && typeof exchange.query === "object") {
      for (const rawKey of Object.keys(exchange.query)) {
        if (isForbiddenObjectKey(rawKey)) continue;
        const desc = Object.getOwnPropertyDescriptor(exchange.query, rawKey);
        if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
        const rawVal = String(desc.value);
        if (isSensitiveQueryAny(rawKey) || isRedactedPlaceholder(rawVal)) continue;
        const cleanKey = scrubText(rawKey, vars).trim();
        if (!cleanKey || isForbiddenObjectKey(cleanKey) || isSensitiveQueryAny(cleanKey)) continue;
        const cleanVal = scrubText(rawVal, vars);
        if (isRedactedPlaceholder(cleanVal)) continue;
        safeParams.append(cleanKey, cleanVal);
        queryString.push({ name: cleanKey, value: cleanVal });
      }
    }
    const serializedSearch = safeParams.toString();
    const safeSearch = serializedSearch ? `?${serializedSearch}` : "";
    const entryUrl = `${upstreamOrigin}${safePathname}${safeSearch}`;

    const reqHeaders: Array<{ name: string; value: string }> = [];
    if (exchange.requestHeaders && typeof exchange.requestHeaders === "object") {
      for (const rawKey of Object.keys(exchange.requestHeaders)) {
        if (isForbiddenObjectKey(rawKey)) continue;
        const lower = asciiLower(rawKey.trim());
        if (!lower || HAR_TRANSPORT_SKIP_HEADERS.has(lower)) continue;
        if (isSensitiveHeaderAny(rawKey, customRedactHeaders)) continue;
        const desc = Object.getOwnPropertyDescriptor(exchange.requestHeaders, rawKey);
        if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
        const rawVal = String(desc.value);
        if (isRedactedPlaceholder(rawVal)) continue;
        const cleanVal = scrubText(rawVal, vars);
        if (isRedactedPlaceholder(cleanVal)) continue;
        reqHeaders.push({ name: rawKey.trim(), value: cleanVal });
      }
    }

    const respHeaders: Array<{ name: string; value: string }> = [];
    if (exchange.responseHeaders && typeof exchange.responseHeaders === "object") {
      for (const rawKey of Object.keys(exchange.responseHeaders)) {
        if (isForbiddenObjectKey(rawKey)) continue;
        const lower = asciiLower(rawKey.trim());
        if (!lower || HAR_TRANSPORT_SKIP_HEADERS.has(lower)) continue;
        if (isSensitiveHeaderAny(rawKey, customRedactHeaders)) continue;
        const desc = Object.getOwnPropertyDescriptor(exchange.responseHeaders, rawKey);
        if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
        const rawVal = String(desc.value);
        if (isRedactedPlaceholder(rawVal)) continue;
        const cleanVal = scrubText(rawVal, vars);
        if (isRedactedPlaceholder(cleanVal)) continue;
        respHeaders.push({ name: rawKey.trim(), value: cleanVal });
      }
    }

    let postData: { mimeType: string; text: string } | undefined;
    if (typeof exchange.requestBody === "string" && exchange.requestBody.length > 0) {
      const reqCt = reqHeaders.find((h) => asciiLower(h.name) === "content-type")?.value;
      postData = {
        mimeType: reqCt || "text/plain; charset=utf-8",
        text: scrubText(exchange.requestBody, vars)
      };
    }

    const isBase64 = exchange.responseBodyEncoding === "base64";
    const respText = isBase64
      ? exchange.responseBody
      : scrubText(exchange.responseBody || "", vars);
    const mimeType =
      sanitizeSingleLine(scrubText(exchange.mimeType || "application/octet-stream", vars)) ||
      "application/octet-stream";

    const responseContent: Record<string, unknown> = {
      size: exchange.responseBodySize,
      mimeType,
      text: respText,
      ...(isBase64 ? { encoding: "base64" } : {})
    };

    const method = (exchange.method || "GET").toUpperCase();
    const durationMs =
      typeof exchange.durationMs === "number" && Number.isFinite(exchange.durationMs)
        ? Math.max(0, exchange.durationMs)
        : 0;

    entries.push({
      pageref: pageId,
      startedDateTime: exchange.startedDateTime || new Date().toISOString(),
      time: durationMs,
      request: {
        method,
        url: entryUrl,
        httpVersion: "HTTP/1.1",
        cookies: [],
        headers: reqHeaders,
        queryString,
        ...(postData ? { postData } : {}),
        headersSize: -1,
        bodySize: exchange.requestBodySize
      },
      response: {
        status: exchange.status,
        statusText: exchange.statusText || http.STATUS_CODES[exchange.status] || "",
        httpVersion: "HTTP/1.1",
        cookies: [],
        headers: respHeaders,
        content: responseContent,
        redirectURL: "",
        headersSize: -1,
        bodySize: exchange.responseBodySize
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: -1,
        connect: -1,
        send: 0,
        wait: durationMs,
        receive: 0,
        ssl: -1
      }
    });
  }

  const har: Record<string, unknown> = {
    log: {
      version: "1.2",
      creator: {
        name: "vibecode-anything",
        version: PACKAGE_VERSION
      },
      pages: [
        {
          startedDateTime: pageStartedDateTime,
          id: pageId,
          title,
          pageTimings: {
            onContentLoad: -1,
            onLoad: -1
          }
        }
      ],
      entries
    }
  };

  const content = `${options.pretty ? JSON.stringify(har, null, 2) : JSON.stringify(har)}\n`;
  return {
    content,
    har,
    entryCount: entries.length
  };
}

function writeHarAtomically(outPath: string, rawOut: string | undefined, cwd: string, content: string): void {
  const verifiedOutPath = resolveSafeRecordOutPath(rawOut, cwd);
  const parentDir = path.dirname(verifiedOutPath);
  fs.mkdirSync(parentDir, { recursive: true });

  const noFollowFlag =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(verifiedOutPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );

  let fd: number | null = null;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag,
      0o644
    );
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = null;
    // Re-verify outPath immediately prior to rename to block TOCTOU symlink swaps.
    resolveSafeRecordOutPath(rawOut, cwd);
    fs.renameSync(tmpPath, verifiedOutPath);
  } catch (err: unknown) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // ignore
    }
    throw err;
  }
}

function countUniqueRoutes(exchanges: readonly RecordedExchange[]): number {
  const routes = new Set<string>();
  for (const ex of exchanges) {
    routes.add(`${(ex.method || "GET").toUpperCase()} ${ex.pathname || "/"}`);
  }
  return routes.size;
}

export async function startRecordingProxy(
  options: RecordProxyOptions
): Promise<RunningRecordingProxy> {
  const cfg = validateConfig(options);
  const safeUpstream = scrubText(cfg.sanitizedUpstream, cfg.vars);
  const safeContractName =
    scrubText(cfg.name ?? (path.basename(cfg.cwd) || "recorded-api"), cfg.vars) || "recorded-api";

  if (cfg.dryRun) {
    const urlHost = net.isIPv6(cfg.host) ? `[${cfg.host}]` : cfg.host;
    const listenUrl = `http://${urlHost}:${cfg.port}`;
    const created = createRecordingProxyCore(cfg);
    const summary: RecordProxySummary = {
      ok: true,
      upstream: safeUpstream,
      listenUrl,
      outPath: cfg.outPath,
      dryRun: true,
      proxiedCount: 0,
      recordedCount: 0,
      uniqueRoutes: 0,
      exchanges: [],
      harWritten: false,
      invariantsCount: 0,
      holdoutsCount: 0,
      stoppedReason: "dry_run",
      warnings: []
    };
    const finished = Promise.resolve(summary);
    return {
      server: created.server,
      url: listenUrl,
      host: cfg.host,
      port: cfg.port,
      upstream: safeUpstream,
      outPath: cfg.outPath,
      finished,
      getExchanges: () => [],
      getProxiedCount: () => 0,
      close: async () => summary
    };
  }

  let closed = false;
  const activeProxyReqs = new Set<http.ClientRequest>();
  let maxMinutesTimer: ReturnType<typeof setTimeout> | null = null;
  let finalizePromise: Promise<RecordProxySummary> | null = null;

  let resolveFinished!: (summary: RecordProxySummary) => void;
  let rejectFinished!: (err: unknown) => void;
  const finished = new Promise<RecordProxySummary>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });
  finished.catch(() => {
    // Prevent spurious unhandled rejection if caller only awaits close() and finalize throws.
  });

  let created!: CreatedRecordingProxy;
  let boundHost = cfg.host;
  let boundPort = cfg.port;
  let listenUrl = `http://${net.isIPv6(cfg.host) ? `[${cfg.host}]` : cfg.host}:${cfg.port}`;

  const runFinalize = async (reason: RecordProxyStopReason): Promise<RecordProxySummary> => {
    if (maxMinutesTimer) {
      clearTimeout(maxMinutesTimer);
      maxMinutesTimer = null;
    }
    closed = true;

    for (const activeReq of activeProxyReqs) {
      try {
        activeReq.destroy();
      } catch {
        // ignore
      }
    }
    activeProxyReqs.clear();

    await new Promise<void>((resolve) => {
      if (!created.server.listening) {
        resolve();
        return;
      }
      created.server.close(() => resolve());
      try {
        created.server.closeIdleConnections?.();
      } catch {
        // ignore on older runtimes
      }
      try {
        created.server.closeAllConnections?.();
      } catch {
        // ignore on older runtimes
      }
    });

    const snapshot = created.getExchanges();
    const proxiedCount = created.getProxiedCount();
    const uniqueRoutes = countUniqueRoutes(snapshot);

    const harResult = buildHarFromRecorded(snapshot, {
      upstream: cfg.sanitizedUpstreamOrigin,
      redactHeaders: cfg.redactHeaderNames,
      vars: cfg.vars,
      title: safeContractName
    });
    writeHarAtomically(cfg.outPath, cfg.rawOutPath, cfg.cwd, harResult.content);

    const warnings: string[] = [];
    let contractPath: string | undefined;
    let specPath: string | undefined;
    let invariantsCount = 0;
    let holdoutsCount = 0;

    if (snapshot.length > 0) {
      const ingestResult = await ingestFromHar({
        fromHar: cfg.outPath,
        cwd: cfg.cwd,
        baseUrl: safeUpstream,
        name: safeContractName
      });

      if (ingestResult.invariants.length === 0) {
        warnings.push("ADAPTER_DEGRADED: Recorded traffic produced no non-static invariants.");
        for (const w of ingestResult.warnings) {
          if (w.code === "ADAPTER_DEGRADED" && w.message.includes("no non-static")) {
            continue;
          }
          warnings.push(scrubText(w.code ? `${w.code}: ${w.message}` : w.message, cfg.vars));
        }
      } else {
        for (const w of ingestResult.warnings) {
          warnings.push(scrubText(w.code ? `${w.code}: ${w.message}` : w.message, cfg.vars));
        }

        const contract: ContractV02 = makeDefaultContract({
          name: safeContractName,
          domain: ingestResult.domain,
          source: safeUpstream
        });
        const invDomains = ingestResult.invariants
          .map((i) => i.domain)
          .filter((d) => VALID_DOMAINS.has(d));
        contract.target.domains = [
          ...new Set([ingestResult.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))
        ] as Domain[];
        contract.target.sources = ingestResult.sources.map((src) => ({
          ...src,
          ref: scrubText(src.ref, cfg.vars),
          ...(src.meta
            ? {
                meta: {
                  ...src.meta,
                  ...(typeof src.meta.baseUrl === "string"
                    ? { baseUrl: scrubText(src.meta.baseUrl, cfg.vars) }
                    : {}),
                  ...(typeof src.meta.fromHar === "string"
                    ? { fromHar: scrubText(src.meta.fromHar, cfg.vars) }
                    : {})
                }
              }
            : {})
        }));
        contract.artifacts = ingestResult.artifacts;
        contract.invariants = ingestResult.invariants;

        contractPath = writeContract(contract, cfg.cwd, {
          force: true,
          replaceHoldouts: true
        });
        invariantsCount = ingestResult.invariants.length;
        holdoutsCount = ingestResult.invariants.filter((i) => i.holdout === true).length;

        if (!cfg.noSpec) {
          specPath = writeSpecFile(cfg.cwd, { contract, holdoutCount: holdoutsCount });
        }
      }
    }

    const ok = cfg.strict ? (snapshot.length > 0 && invariantsCount > 0) : true;

    return {
      ok,
      upstream: safeUpstream,
      listenUrl,
      outPath: cfg.outPath,
      dryRun: false,
      proxiedCount,
      recordedCount: snapshot.length,
      uniqueRoutes,
      exchanges: snapshot,
      harWritten: true,
      ...(contractPath ? { contractPath } : {}),
      ...(specPath ? { specPath } : {}),
      invariantsCount,
      holdoutsCount,
      stoppedReason: reason,
      warnings
    };
  };

  const finalize = (reason: RecordProxyStopReason): Promise<RecordProxySummary> => {
    if (finalizePromise) return finalizePromise;
    finalizePromise = runFinalize(reason).then(
      (summary) => {
        resolveFinished(summary);
        return summary;
      },
      (err) => {
        rejectFinished(err);
        throw err;
      }
    );
    finalizePromise.catch(() => {
      // Suppress unhandledRejection when finalize() is triggered fire-and-forget (max_requests / max_minutes).
    });
    return finalizePromise;
  };

  created = createRecordingProxyCore(cfg, {
    isClosed: () => closed,
    onProxyReqStart: (proxyReq) => {
      activeProxyReqs.add(proxyReq);
    },
    onProxyReqEnd: (proxyReq) => {
      activeProxyReqs.delete(proxyReq);
    },
    onExchangeRecorded: (count) => {
      if (cfg.maxRequests !== undefined && count >= cfg.maxRequests) {
        void finalize("max_requests");
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      created.server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      created.server.off("error", onError);
      resolve();
    };
    created.server.once("error", onError);
    created.server.once("listening", onListening);
    created.server.listen(cfg.port, cfg.host);
  });

  created.server.on("error", () => {
    // Keep server errors post-bind from turning into uncaught exceptions.
  });

  const addr = created.server.address();
  if (!addr || typeof addr === "string") {
    created.server.close();
    created.server.closeAllConnections?.();
    throw new VibecodeError("INTERNAL_ERROR", "Failed to resolve bound recording proxy address.");
  }

  boundPort = addr.port;
  boundHost =
    addr.address && addr.address !== "0.0.0.0" && addr.address !== "::"
      ? addr.address
      : cfg.host;
  const urlHost = net.isIPv6(boundHost) ? `[${boundHost}]` : boundHost;
  listenUrl = `http://${urlHost}:${boundPort}`;

  if (cfg.maxMinutes !== undefined) {
    const timeoutMs = Math.max(1, Math.round(cfg.maxMinutes * 60_000));
    maxMinutesTimer = setTimeout(() => {
      void finalize("max_minutes");
    }, timeoutMs);
    maxMinutesTimer.unref();
  }

  return {
    server: created.server,
    url: listenUrl,
    host: boundHost,
    port: boundPort,
    upstream: safeUpstream,
    outPath: cfg.outPath,
    finished,
    getExchanges: created.getExchanges,
    getProxiedCount: created.getProxiedCount,
    close: (reason: "closed" | "signal" = "closed") => finalize(reason)
  };
}

function methodColor(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return ANSI.green;
    case "POST":
    case "PUT":
    case "PATCH":
      return ANSI.yellow;
    case "DELETE":
      return ANSI.red;
    default:
      return ANSI.cyan;
  }
}

function statusColor(status: number): string {
  if (status >= 500) return ANSI.red;
  if (status >= 400) return ANSI.yellow;
  if (status >= 300) return ANSI.cyan;
  return ANSI.green;
}

export function formatPrettyRecordProxy(
  summary: RecordProxySummary,
  options: FormatPrettyRecordProxyOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const banner = styleAnsi("[RECORD PROXY]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const statusTag = summary.ok
    ? styleAnsi("OK", `${ANSI.bold}${ANSI.green}`, useColor)
    : styleAnsi("FAIL", `${ANSI.bold}${ANSI.red}`, useColor);
  const reasonTag = styleAnsi(
    `(${sanitizeSingleLine(summary.stoppedReason)})`,
    ANSI.dim,
    useColor
  );
  lines.push(`${banner} ${statusTag} ${reasonTag}`);

  lines.push(`Upstream:        ${sanitizeSingleLine(redactSensitiveText(summary.upstream))}`);
  lines.push(`Listen:          ${sanitizeSingleLine(summary.listenUrl)}`);
  lines.push(
    `Output:          ${sanitizeSingleLine(summary.outPath)} (${summary.harWritten ? "written" : "dry-run"})`
  );
  lines.push(
    `Summary:         ${summary.recordedCount} recorded (${summary.proxiedCount} proxied), ${summary.uniqueRoutes} unique ${summary.uniqueRoutes === 1 ? "route" : "routes"}, ${summary.invariantsCount} ${summary.invariantsCount === 1 ? "invariant" : "invariants"} (${summary.holdoutsCount} ${summary.holdoutsCount === 1 ? "holdout" : "holdouts"})`
  );

  if (summary.exchanges.length > 0) {
    lines.push("Captured Routes:");
    const shown = summary.exchanges.slice(0, MAX_PRETTY_ROUTES);
    for (const ex of shown) {
      const safeMethod =
        sanitizeSingleLine(ex.method).replace(/[^A-Z0-9-]/gi, "") || "GET";
      const m = styleAnsi(
        safeMethod.padEnd(6),
        `${ANSI.bold}${methodColor(safeMethod)}`,
        useColor
      );
      const safePath = sanitizeSingleLine(ex.pathname || "/");
      const st = styleAnsi(String(ex.status), statusColor(ex.status), useColor);
      const meta = styleAnsi(
        `(${sanitizeSingleLine(ex.mimeType || "application/octet-stream")}, ${ex.responseBodySize} B)`,
        ANSI.dim,
        useColor
      );
      lines.push(`  - ${m} ${safePath} -> ${st} ${meta}`);
    }
    if (summary.exchanges.length > MAX_PRETTY_ROUTES) {
      lines.push(
        `  ${styleAnsi(`... and ${summary.exchanges.length - MAX_PRETTY_ROUTES} more`, ANSI.dim, useColor)}`
      );
    }
  } else {
    lines.push(`Captured Routes: ${styleAnsi("none", ANSI.dim, useColor)}`);
  }

  if (summary.contractPath) {
    lines.push(`Contract:        ${sanitizeSingleLine(summary.contractPath)}`);
  }
  if (summary.specPath) {
    lines.push(`SPEC.md:         ${sanitizeSingleLine(summary.specPath)}`);
  }

  if (summary.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of summary.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${styleAnsi(sanitizeSingleLine(w), ANSI.yellow, useColor)}`);
    }
    if (summary.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${styleAnsi(`... and ${summary.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
