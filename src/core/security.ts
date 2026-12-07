/**
 * Zero-dependency, linear-time (ReDoS-safe) security helpers shared across
 * discovery, lock integrity, and diagnostics: secret/vault redaction and
 * cross-platform path/vault/secret-file containment checks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import type { ErrorCode } from "./types.js";

export const VALID_DOMAINS: ReadonlySet<string> = new Set(["cli", "web", "image", "video", "api", "repo", "test", "android", "mcp", "stream"]);

export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

export function styleAnsi(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isForbiddenObjectKey(key: string): boolean {
  return typeof key === "string" && FORBIDDEN_OBJECT_KEYS.has(key);
}

export interface AssertNoForbiddenObjectKeysOptions {
  errorCode?: ErrorCode;
  maxDepth?: number;
  requirePlainObjects?: boolean;
}

/**
 * Iterative, cycle-safe guard rejecting `__proto__`, `constructor`, `prototype`,
 * accessor properties, and (by default) non-plain objects across nested JSON/config values.
 */
export function assertNoForbiddenObjectKeysDeep(
  value: unknown,
  fieldPath: string,
  options: AssertNoForbiddenObjectKeysOptions = {}
): void {
  const errCode: ErrorCode = options.errorCode ?? "CONFIG_INVALID";
  const maxDepth =
    typeof options.maxDepth === "number" && Number.isFinite(options.maxDepth) && options.maxDepth >= 0
      ? Math.floor(options.maxDepth)
      : 16;
  const requirePlainObjects = options.requirePlainObjects !== false;

  type Frame =
    | { kind: "visit"; value: unknown; path: string; depth: number }
    | { kind: "exit"; obj: object };
  const stack: Frame[] = [{ kind: "visit", value, path: fieldPath, depth: 0 }];
  const ancestors = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      ancestors.delete(frame.obj);
      continue;
    }
    const { value: cur, path: curPath, depth } = frame;
    if (depth > maxDepth || cur === null || typeof cur !== "object") continue;
    if (ancestors.has(cur)) continue;

    if (safeIsArray(cur)) {
      ancestors.add(cur);
      stack.push({ kind: "exit", obj: cur });
      for (let i = cur.length - 1; i >= 0; i--) {
        if (Object.prototype.hasOwnProperty.call(cur, i)) {
          stack.push({ kind: "visit", value: cur[i], path: `${curPath}[${i}]`, depth: depth + 1 });
        }
      }
      continue;
    }

    if (!isPlainObjectSafe(cur)) {
      if (requirePlainObjects) {
        throw new VibecodeError(errCode, `${curPath} must be a plain object.`);
      }
      continue;
    }

    ancestors.add(cur);
    stack.push({ kind: "exit", obj: cur });
    const keys = Object.getOwnPropertyNames(cur);
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      if (isForbiddenObjectKey(key)) {
        throw new VibecodeError(errCode, `${curPath} contains forbidden key: ${redactSensitiveText(key)}`);
      }
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (!desc || !("value" in desc)) {
        throw new VibecodeError(errCode, `${curPath}.${redactSensitiveText(key)} must be a plain data property.`);
      }
      stack.push({ kind: "visit", value: desc.value, path: `${curPath}.${key}`, depth: depth + 1 });
    }
  }
}

const ASCII_UPPER_RE = /[A-Z]+/g;

/** Strictly length-preserving ASCII-only lowercase (`A-Z` -> `a-z`), immune to Unicode expansion (e.g. Turkish `İ`). */
export function asciiLower(value: string): string {
  if (typeof value !== "string" || !value) return "";
  return value.replace(ASCII_UPPER_RE, (m) => m.toLowerCase());
}

/** Expands leading `~`, `~/`, or `~\` against `os.homedir()`. */
export function expandLeadingTilde(rawPath: string): string {
  if (typeof rawPath !== "string") return "";
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

// eslint-disable-next-line no-control-regex
const TERMINAL_STRING_SEQ_RE = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)?/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_CSI_RE = /(?:\x1b\[|\x9b)[0-?]{0,64}[ -/]{0,16}[@-~]/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_ESC_OTHER_RE = /\x1b[ -/]{0,4}[0-~]/g;
// eslint-disable-next-line no-control-regex
const C1_CONTROL_RE = /[\x80-\x9f]/;
// eslint-disable-next-line no-control-regex
const HAS_UNSAFE_TERMINAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_TERMINAL_CONTROLS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CONTROL_RE = /[\x00-\x1f\x7f]/;
// C0/DEL/C1 controls, Unicode line separators, and bidi overrides.
// eslint-disable-next-line no-control-regex
export const STRICT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// HTTP header values allow SP (0x20) and HTAB (0x09) but never NUL, CR, LF, other C0, DEL, C1, or bidi.
// eslint-disable-next-line no-control-regex
export const HEADER_VALUE_UNSAFE_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
export const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
export const USERINFO_IN_FIRST_SEG_RE = /^\/[^/?#]*@/;

/**
 * Strictly O(N) linear-time stripper for ANSI CSI/OSC/DCS/APC/PM/SOS, standalone ESC,
 * 8-bit C1 controls, C0 non-whitespace controls, and Trojan Source Unicode bidi/line overrides.
 */
export function stripTerminalEscapes(value: string): string {
  let out = typeof value === "string" ? value : String(value ?? "");
  if (!out || !HAS_UNSAFE_TERMINAL_RE.test(out)) return out;
  if (out.includes("\x1b") || C1_CONTROL_RE.test(out)) {
    out = out.replace(TERMINAL_STRING_SEQ_RE, "");
    out = out.replace(TERMINAL_CSI_RE, "");
    out = out.replace(TERMINAL_ESC_OTHER_RE, "");
  }
  return out.replace(UNSAFE_TERMINAL_CONTROLS_RE, "");
}

const UNC_OR_DEVICE_PATH_RE = /^[\\/]{2}/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_DRIVE_ANY_RE = /^[A-Za-z]:/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const TRIVIAL_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]*$/;

const TOKEN_RE = /[^\s"'`<>()[\]{}=]+/g;
const HOLDOUT_FILENAME_RE = /^holdouts?(?:-[a-z0-9._-]+)?\.json(?:\.tmp)?$/i;
const HOLDOUT_TOKEN_RE =
  /(?:^|[\\/_])holdouts?(?:-[a-z0-9._-]{1,64})?\.json(?:\.tmp)?(?:$|[?#:,;.])|\bholdouts?(?:-[a-z0-9._-]{1,64})?\.json(?:\.tmp)?\b/i;

const SENSITIVE_HEADER_NAME_RE =
  /(?:authorization|proxy[-_]?authorization|www[-_]?authenticate|proxy[-_]?authenticate|authentication|cookie|set[-_]?cookie|api[-_]?key|apikey|token(?!s(?:$|[a-z0-9_.\-\[\]])|iz(?:e|ed|es|ing|er|ers|ation)|[_.\-]?(?:counts?|limits?|usage|budget|rate)(?:$|[_.\-\[\]0-9]))|(?:^tokens$|(?:auth|access|refresh|id|session|bearer|api|csrf|xsrf|secret|oauth|jwt)[-_.]?tokens(?=$|[-_.]))|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session(?:[-_]?id)?|jwt|hmac|signature|signing[-_]?key|webhook[-_]?secret|(?:^|[-_])auth(?:[-_](?:tokens?|key|secret|header|code|ticket|credential))?$|(?:^|[-_])sig(?:$|[-_]))/i;
const SENSITIVE_QUERY_PARAM_NAME_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?(?:id|token)|sig|signature|private[_-]?key|csrf[_-]?token|xsrf[_-]?token|secret[_-]?key|access[_-]?key|cookie|set[_-]?cookie|authorization|bearer|credentials?|x-[a-z0-9-]{0,32}(?:key|token|secret|auth|csrf|xsrf))$/i;
export const SENSITIVE_KEY_NAME_RE =
  /(?:secret|token(?!s(?:$|[a-z0-9_.\-\[\]])|iz(?:e|ed|es|ing|er|ers|ation)|[_.\-]?(?:counts?|limits?|usage|budget|rate)(?:$|[_.\-\[\]0-9]))|(?:^tokens$|(?:auth|access|refresh|id|session|bearer|api|csrf|xsrf|secret|oauth|jwt)[_.\-]?tokens(?=$|[_.\-\[\]]))|password|passwd|passphrase|authorization|authentication|cookie|session|jwt|api[_-]?key|apikey|private[_-]?key|signing[_-]?key|webhook[_-]?secret|csrf|xsrf|cred(?:ential)?|auth[_-]?(?:header|key|code|ticket|user|pass))|(?:^|[_.\-[\]])(?:auth|sid|sig|signature)$|(?:^|[_.\-[\]])(?:sid|sig|signature)[_.\-[\]]|^x-[a-z0-9-]{0,24}(?:key|tokens?|secret|auth)$/i;

export function isSensitiveHeaderName(name: string): boolean {
  if (typeof name !== "string") return false;
  const cleaned = stripTerminalEscapes(name).trim();
  if (!cleaned) return false;
  return SENSITIVE_HEADER_NAME_RE.test(cleaned);
}

export function isSensitiveQueryParamName(name: string): boolean {
  if (typeof name !== "string") return false;
  const cleaned = stripTerminalEscapes(name).trim();
  if (!cleaned) return false;
  return SENSITIVE_QUERY_PARAM_NAME_RE.test(cleaned);
}

export function isSensitiveKeyName(name: string): boolean {
  if (typeof name !== "string") return false;
  const cleaned = stripTerminalEscapes(name).trim();
  if (!cleaned) return false;
  return SENSITIVE_KEY_NAME_RE.test(cleaned);
}

const VAULT_ENV_ASSIGN_RE =
  /(\bVIBECODE_VAULT_DIR\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;})&#]+)/gi;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]{0,24}:\/\/)([^@\s"'`<>/?#]{1,512})(@)/gi;
const BARE_USERPASS_RE =
  /(^|[\s"'`(<\[=])([A-Za-z0-9._~%-]{1,64}:[^@\s"'`<>\/()[\]{}=,;]{1,128})(@[A-Za-z0-9.-]+)/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?(?:id|token)|sig|signature|private[_-]?key|csrf[_-]?token|xsrf[_-]?token|secret[_-]?key|access[_-]?key|cookie|set[_-]?cookie|authorization|bearer|credentials?|x-[a-z0-9-]{0,32}(?:key|token|secret|auth|csrf|xsrf))=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|set-cookie|cookie|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["'][ \t]*[:=][ \t]*["'])((?:\\[^\r\n]|[^"'\\\r\n])+)(["'])/gi;
const SENSITIVE_COOKIE_RE =
  /("[ \t]{0,8}\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)(?:\\[^\r\n]|="[^"\r\n]*"?|=(?!")|[^"=\\\r\n])+|('[ \t]{0,8}\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)(?:\\[^\r\n]|='[^'\r\n]*'?|=(?!')|[^'=\\\r\n])+|(\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)[^\r\n}]+/gi;
const QUOTED_SENSITIVE_HEADER_RE =
  /("[ \t]{0,8}\b(?:authorization|proxy-authorization|x-[a-z0-9-]{0,24}(?:key|token|secret|auth))\b[ \t]*[:=][ \t]*)(?:\\[^\r\n]|="[^"\r\n]*"?|=(?!")|[^"=\\\r\n])+|('[ \t]{0,8}\b(?:authorization|proxy-authorization|x-[a-z0-9-]{0,24}(?:key|token|secret|auth))\b[ \t]*[:=][ \t]*)(?:\\[^\r\n]|='[^'\r\n]*'?|=(?!')|[^'=\\\r\n])+/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|password|passwd|secret)\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest|apikey)[ \t]+)?[^\s'",;})&#]+)/gi;
const SENSITIVE_ENV_KEYWORD_RE =
  /secret|token|password|passwd|api_?key|private_?key|auth_?key|access_?key|signing_?key|session_?key|jwt|credential/i;
const SENSITIVE_ENV_ASSIGN_RE =
  /(\b[A-Z0-9_]{0,48}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|AUTH_?KEY|CLIENT_?SECRET|ACCESS_?KEY|SIGNING_?KEY|SESSION_?KEY|JWT|CREDENTIAL)[A-Z0-9_]{0,32}[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;|&},)#]+)/gi;
const DIGEST_AUTH_RE =
  /(\bDigest[ \t]+)(?:[A-Za-z0-9_]{1,32}=(?:"[^"\r\n]*"|[^\s,;]+)(?:[ \t]*,[ \t]*[A-Za-z0-9_]{1,32}=(?:"[^"\r\n]*"|[^\s,;]+))*|[A-Za-z0-9._~+/=-]{3,})/gi;
const AUTH_SCHEME_TOKEN_RE =
  /(\b(?:Bearer|Basic|Token|ApiKey)[ \t]+)(?:[^:\s"'`<>]{1,128}:[^\s"'`<>]{1,256}|[A-Za-z0-9._~+/=-]{3,})/gi;
const STANDALONE_API_KEY_RE =
  /(?<![A-Za-z0-9])(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}|whsec_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?![A-Za-z0-9])/g;
const ENCODED_URL_USERINFO_RE =
  /(\b[a-z][a-z0-9+.-]{0,24}%3[aA]%2[fF]%2[fF])([^\s"'`<>/?#@]{1,512})(%40)/gi;
const ENCODED_QUERY_PARAM_RE =
  /((?:%3[fF]|%26|[?&])(?:access(?:[_-]|%5[fF])?token|id(?:[_-]|%5[fF])?token|refresh(?:[_-]|%5[fF])?token|auth(?:[_-]|%5[fF])?token|token|api(?:[_-]|%5[fF])?key|apikey|key|x(?:[-_]|%5[fF])api(?:[-_]|%5[fF])key|x(?:[-_]|%5[fF])auth(?:[-_]|%5[fF])token|secret|client(?:[_-]|%5[fF])?secret|password|passwd|passphrase|auth|jwt|session(?:[_-]|%5[fF])?(?:id|token)|sig|signature|private(?:[_-]|%5[fF])?key|csrf(?:[_-]|%5[fF])?token|xsrf(?:[_-]|%5[fF])?token|secret(?:[_-]|%5[fF])?key|access(?:[_-]|%5[fF])?key|set(?:[-_]|%5[fF])?cookie|cookie|authorization|bearer|credentials?)%3[dD])([^\s"'`<>&#]+)/gi;
const ENCODED_AUTH_SCHEME_RE = /(\b(?:Bearer|Basic|Token|ApiKey)%20)([^\s"'`<>&#]+)/gi;
const ENCODED_DELIM_RE = /%(?:26|23|20|0[ad]|22|27|3b|2c)/i;
const ENCODED_QUERY_DELIM_RE = /%(?:26|23|20|0[ad]|22|27)/i;
const ENCODED_SEGMENT_RE = /[^\s"'`<>()[\]{}=&#?]+/g;
const MAX_PERCENT_DECODE_BUDGET = 262_144;

const ENV_EXAMPLE_NAMES: ReadonlySet<string> = new Set([".env.example", ".env.sample", ".env.template"]);
const SECRET_EXACT_NAMES: ReadonlySet<string> = new Set([
  ".envrc", ".npmrc", ".pypirc", ".netrc", ".htpasswd",
  "id_rsa", "id_ed25519", "id_dsa", "id_ecdsa",
  "credentials.json", "service-account.json",
  "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml", "token.json"
]);
const SECRET_FILE_EXTENSIONS: ReadonlySet<string> = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".crt"]);

/** Fast lowercase + backslash-to-slash normalizer (native V8 C++ ops, zero per-char JS callbacks). */
function fastLowerSlash(value: string): string {
  const lowered = value.toLowerCase();
  return lowered.includes("\\") ? lowered.replaceAll("\\", "/") : lowered;
}

/** ASCII-only lowercase + backslash-to-slash preserving exact UTF-16 indices (used when splicing spaced vault prefixes). */
function asciiLowerSlashExact(value: string): string {
  const lowered = asciiLower(value);
  return lowered.includes("\\") ? lowered.replaceAll("\\", "/") : lowered;
}

function isTrivialVaultPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_PATH_CONTROL_RE.test(trimmed)) return true;
  if (/^[\\/]+$/.test(trimmed) || TRIVIAL_DRIVE_ROOT_RE.test(trimmed)) return true;
  const noTrailing = trimmed.replace(/[\\/]+$/, "");
  if (noTrailing.length < 3 || noTrailing === "." || noTrailing === "..") return true;
  if (path.parse(noTrailing).root === noTrailing) return true;
  const expanded = expandLeadingTilde(noTrailing);
  const abs = path.resolve(expanded);
  if (abs === path.parse(abs).root) return true;
  if ((noTrailing === "~" || noTrailing.startsWith("~/") || noTrailing.startsWith("~\\")) && abs === path.resolve(os.homedir())) {
    return true;
  }
  return false;
}

let cachedVault: { envVault: string; cwd: string; homedir: string; prefixes: string[]; realResolved: boolean } | null = null;

function getActiveVaultPrefixes(rawEnvVault?: string): string[] {
  const envVault = (rawEnvVault ?? process.env.VIBECODE_VAULT_DIR?.trim()) ?? "";
  if (!envVault || isTrivialVaultPath(envVault)) {
    cachedVault = envVault ? { envVault, cwd: "", homedir: "", prefixes: [], realResolved: true } : null;
    return [];
  }
  const expandedEnv = expandLeadingTilde(envVault);
  const homedir = os.homedir();
  const cwd = path.isAbsolute(expandedEnv) ? "" : process.cwd();
  if (
    cachedVault &&
    cachedVault.envVault === envVault &&
    cachedVault.cwd === cwd &&
    cachedVault.homedir === homedir &&
    cachedVault.realResolved
  ) {
    return cachedVault.prefixes;
  }
  const out = new Set<string>();
  const addVariant = (candidate: string): void => {
    if (!candidate || isTrivialVaultPath(candidate)) return;
    out.add(asciiLowerSlashExact(candidate.trim().replace(/[\\/]+$/, "")));
  };
  addVariant(envVault);
  addVariant(expandedEnv);
  const absVault = path.resolve(expandedEnv);
  addVariant(absVault);
  const viaAncestor = resolvePathViaExistingAncestor(absVault);
  if (viaAncestor) addVariant(viaAncestor);
  let realResolved = false;
  try {
    if (fs.existsSync(absVault)) {
      try {
        if (fs.lstatSync(absVault).isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(absVault);
          addVariant(path.resolve(path.dirname(absVault), linkTarget));
        }
      } catch {
        // ignore readlink failure
      }
      addVariant(fs.realpathSync(absVault));
      realResolved = true;
    }
  } catch {
    // ignore inaccessible vault path
  }
  const prefixes = [...out].sort((a, b) => b.length - a.length);
  cachedVault = { envVault, cwd, homedir, prefixes, realResolved };
  return prefixes;
}

function redactSpacedVaultPrefixes(
  text: string,
  spacedPrefixes: readonly string[],
  vaultToken = "[REDACTED_VAULT]"
): string {
  let current = text;
  for (const needle of spacedPrefixes) {
    const normalized = asciiLowerSlashExact(current);
    let idx = normalized.indexOf(needle);
    if (idx === -1) continue;
    let out = "";
    let cursor = 0;
    while (idx !== -1) {
      out += current.slice(cursor, idx) + vaultToken;
      let end = idx + needle.length;
      while (end < current.length && !/[\s"'`<>()[\]{}=]/.test(current[end])) end++;
      cursor = end;
      idx = normalized.indexOf(needle, cursor);
    }
    out += current.slice(cursor);
    current = out;
  }
  return current;
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/** O(N) exception-free percent decoder that tolerates malformed `%` sequences. */
function safePercentDecode(raw: string): string {
  const first = raw.indexOf("%");
  if (first === -1) return raw;
  const len = raw.length;
  const parts: string[] = [];
  let cursor = 0;
  let i = first;
  while (i !== -1) {
    if (i + 2 < len) {
      const hi = hexVal(raw.charCodeAt(i + 1));
      const lo = hexVal(raw.charCodeAt(i + 2));
      if (hi !== -1 && lo !== -1) {
        if (i > cursor) parts.push(raw.slice(cursor, i));
        const byte = (hi << 4) | lo;
        if (byte < 0x80) {
          parts.push(String.fromCharCode(byte));
          i += 3;
        } else {
          const bytes = [byte];
          i += 3;
          while (i + 2 < len && raw.charCodeAt(i) === 37) {
            const h2 = hexVal(raw.charCodeAt(i + 1));
            const l2 = hexVal(raw.charCodeAt(i + 2));
            if (h2 === -1 || l2 === -1) break;
            const b2 = (h2 << 4) | l2;
            if (b2 < 0x80) break;
            bytes.push(b2);
            i += 3;
          }
          parts.push(Buffer.from(bytes).toString("utf8"));
        }
        cursor = i;
        i = raw.indexOf("%", cursor);
        continue;
      }
    }
    i = raw.indexOf("%", i + 1);
  }
  if (cursor === 0) return raw;
  if (cursor < len) parts.push(raw.slice(cursor));
  return parts.join("");
}

function redactEncodedVaultPrefixes(
  text: string,
  vaultPrefixes: readonly string[],
  vaultToken = "[REDACTED_VAULT]"
): string {
  if (vaultPrefixes.length === 0 || !text.includes("%")) return text;
  const needles = new Set<string>();
  const addEnc = (candidate: string): void => {
    try {
      const enc = asciiLower(encodeURIComponent(candidate));
      if (enc.length >= 4 && enc.includes("%")) {
        needles.add(enc);
        if (enc.includes("%20")) needles.add(enc.replaceAll("%20", "+"));
      }
      const encUri = asciiLower(encodeURI(candidate));
      if (encUri.length >= 4 && encUri.includes("%")) needles.add(encUri);
      // URLSearchParams encodes `~` -> `%7e` (Windows 8.3 RUNNER~1) and space -> `+`.
      const form = asciiLower(new URLSearchParams([["", candidate]]).toString().slice(1));
      if (form.length >= 4 && (form.includes("%") || form.includes("+"))) needles.add(form);
    } catch {
      // ignore lone surrogates
    }
  };
  for (const p of vaultPrefixes) {
    addEnc(p);
    if (p.includes("/")) addEnc(p.replaceAll("/", "\\"));
  }
  if (needles.size === 0) return text;

  let current = text;
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
    const lower = asciiLower(current);
    let idx = lower.indexOf(needle);
    if (idx === -1) continue;
    let out = "";
    let cursor = 0;
    while (idx !== -1) {
      out += current.slice(cursor, idx) + vaultToken;
      let end = idx + needle.length;
      while (end < current.length && !/[\s"'`<>()[\]{}=&#]/.test(current[end])) {
        if (
          current.charCodeAt(end) === 37 &&
          end + 2 < current.length &&
          ENCODED_QUERY_DELIM_RE.test(current.slice(end, end + 3))
        ) {
          break;
        }
        end++;
      }
      cursor = end;
      idx = lower.indexOf(needle, cursor);
    }
    out += current.slice(cursor);
    current = out;
  }
  return current;
}

function testGlobalRe(re: RegExp, input: string): boolean {
  re.lastIndex = 0;
  return re.test(input);
}

function redactPercentEncoded(
  text: string,
  vaultPrefixes: readonly string[],
  vaultToken = "[REDACTED_VAULT]"
): string {
  let out = redactEncodedVaultPrefixes(text, vaultPrefixes, vaultToken);
  const lower = asciiLower(out);

  if (lower.includes("%40") && lower.includes("%3a")) {
    out = out.replace(ENCODED_URL_USERINFO_RE, "$1[REDACTED]$3");
  }
  if (lower.includes("%3d")) {
    out = out.replace(ENCODED_QUERY_PARAM_RE, (_m, prefix: string, val: string) => {
      const cut = val.search(ENCODED_QUERY_DELIM_RE);
      return cut >= 0 ? `${prefix}[REDACTED]${val.slice(cut)}` : `${prefix}[REDACTED]`;
    });
  }
  if (
    lower.includes("%20") &&
    (lower.includes("bearer") || lower.includes("basic") || lower.includes("token") || lower.includes("apikey"))
  ) {
    out = out.replace(ENCODED_AUTH_SCHEME_RE, (_m, prefix: string, val: string) => {
      const cut = val.search(ENCODED_DELIM_RE);
      return cut >= 0 ? `${prefix}[REDACTED]${val.slice(cut)}` : `${prefix}[REDACTED]`;
    });
  }

  let budget = MAX_PERCENT_DECODE_BUDGET;
  out = out.replace(ENCODED_SEGMENT_RE, (seg) => {
    if (budget <= 0 || seg.length < 10 || seg.length > 4096 || !seg.includes("%")) return seg;
    budget -= seg.length;
    const decoded = stripTerminalEscapes(safePercentDecode(seg));
    if (decoded === seg) return seg;
    const normDec = asciiLowerSlashExact(decoded);
    const normDecForm = normDec.includes("+") ? normDec.replaceAll("+", " ") : normDec;
    if (
      normDec.includes(".vibecode-vault") ||
      (normDec.includes("holdout") && (hasVaultOrHoldoutSegment(decoded) || HOLDOUT_TOKEN_RE.test(decoded)))
    ) {
      return vaultToken;
    }
    for (const prefix of vaultPrefixes) {
      if (normDec.includes(prefix) || normDecForm.includes(prefix)) return vaultToken;
    }
    if (
      (decoded.length >= 15 && testGlobalRe(STANDALONE_API_KEY_RE, decoded)) ||
      (decoded.includes("@") && decoded.includes("://") && testGlobalRe(URL_USERINFO_RE, decoded)) ||
      ((decoded.includes("=") || decoded.includes(":")) &&
        (testGlobalRe(SENSITIVE_QUERY_PARAM_RE, decoded) ||
          testGlobalRe(SENSITIVE_HEADER_VALUE_RE, decoded) ||
          (SENSITIVE_ENV_KEYWORD_RE.test(decoded) && testGlobalRe(SENSITIVE_ENV_ASSIGN_RE, decoded)))) ||
      ((decoded.includes(" ") || decoded.includes("\t")) && testGlobalRe(AUTH_SCHEME_TOKEN_RE, decoded))
    ) {
      return "[REDACTED]";
    }
    return seg;
  });
  return out;
}

function redactSensitiveTextCore(text: string, vaultToken: string): string {
  let out = stripTerminalEscapes(String(text ?? ""));
  if (!out) return "";

  let norm = fastLowerSlash(out);
  const rawEnvVault = process.env.VIBECODE_VAULT_DIR?.trim() ?? "";
  if (!rawEnvVault) cachedVault = null;
  const expandedEnvVault = rawEnvVault ? expandLeadingTilde(rawEnvVault) : "";
  const hasPercent = out.includes("%");
  const needsVaultCheck =
    rawEnvVault.length > 0 &&
    (norm.includes("/") ||
      hasPercent ||
      (!expandedEnvVault.includes("/") && !expandedEnvVault.includes("\\")));
  const vaultPrefixes = needsVaultCheck ? getActiveVaultPrefixes(rawEnvVault) : [];
  let candidateVaultPrefixes = vaultPrefixes;
  if (vaultPrefixes.length > 0 && norm.includes("//")) {
    const expanded = new Set<string>(vaultPrefixes);
    const hasQuad = norm.includes("////");
    for (const p of vaultPrefixes) {
      if (p.includes("/")) {
        expanded.add(p.replaceAll("/", "//"));
        if (hasQuad) expanded.add(p.replaceAll("/", "////"));
      }
    }
    candidateVaultPrefixes = [...expanded].sort((a, b) => b.length - a.length);
  }
  const matchedPrefixes =
    candidateVaultPrefixes.length > 0
      ? candidateVaultPrefixes.filter((p) => norm.includes(fastLowerSlash(p)))
      : [];
  if (matchedPrefixes.length > 0) {
    const spaced = matchedPrefixes.filter((p) => p.includes(" "));
    if (spaced.length > 0) {
      out = redactSpacedVaultPrefixes(out, spaced, vaultToken);
      norm = fastLowerSlash(out);
    }
  }

  if (norm.includes("vibecode_vault_dir")) {
    out = out.replace(VAULT_ENV_ASSIGN_RE, `$1${vaultToken}`);
    norm = fastLowerSlash(out);
  }

  const tokenPrefixes = matchedPrefixes.filter((p) => !p.includes(" ")).map(fastLowerSlash);
  if (norm.includes(".vibecode-vault") || norm.includes("holdout") || tokenPrefixes.length > 0) {
    out = out.replace(TOKEN_RE, (tok) => {
      const normTok = fastLowerSlash(tok);
      if (normTok.includes(".vibecode-vault")) return vaultToken;
      if (
        normTok.includes("holdout") &&
        ((normTok.includes("/") && hasVaultOrHoldoutSegment(tok)) || HOLDOUT_TOKEN_RE.test(tok))
      ) {
        return vaultToken;
      }
      for (const prefix of tokenPrefixes) {
        if (normTok.includes(prefix)) return vaultToken;
      }
      return tok;
    });
    norm = fastLowerSlash(out);
  }

  if (out.includes("@")) {
    if (out.includes("://")) out = out.replace(URL_USERINFO_RE, "$1[REDACTED]$3");
    if (out.includes(":")) out = out.replace(BARE_USERPASS_RE, "$1[REDACTED]$3");
  }

  const hasEq = out.includes("=");
  const hasColon = out.includes(":");
  if (hasEq || hasColon) {
    if (hasEq && (out.includes("?") || out.includes("&"))) {
      out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]");
    }
    const hasQuotes = out.includes('"') || out.includes("'");
    if (hasQuotes) {
      out = out.replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3");
    }
    if (norm.includes("cookie")) {
      out = out.replace(
        SENSITIVE_COOKIE_RE,
        (_match, dq: string | undefined, sq: string | undefined, bare: string | undefined) =>
          `${dq ?? sq ?? bare ?? ""}[REDACTED]`
      );
    }
    if (hasQuotes && (norm.includes("authorization") || norm.includes("x-"))) {
      out = out.replace(
        QUOTED_SENSITIVE_HEADER_RE,
        (_match, dq: string | undefined, sq: string | undefined) => `${dq ?? sq ?? ""}[REDACTED]`
      );
    }
    if (norm.includes("digest")) {
      out = out.replace(DIGEST_AUTH_RE, "$1[REDACTED]");
    }
    out = out.replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]");
    if (SENSITIVE_ENV_KEYWORD_RE.test(out)) {
      out = out.replace(SENSITIVE_ENV_ASSIGN_RE, "$1[REDACTED]");
    }
  } else if (norm.includes("digest") && /digest[ \t]/i.test(out)) {
    out = out.replace(DIGEST_AUTH_RE, "$1[REDACTED]");
  }

  if (
    (out.includes(" ") || out.includes("\t")) &&
    (norm.includes("bearer") || norm.includes("basic") || norm.includes("token") || norm.includes("apikey"))
  ) {
    out = out.replace(AUTH_SCHEME_TOKEN_RE, "$1[REDACTED]");
  }
  if (out.includes("%")) {
    out = redactPercentEncoded(out, vaultPrefixes, vaultToken);
  }
  return out.length >= 15 ? out.replace(STANDALONE_API_KEY_RE, "[REDACTED]") : out;
}

/**
 * Redacts secrets, credentials, auth headers/tokens, sensitive query/env/JSON fields,
 * `.vibecode-vault` paths, holdout filenames, and active `VIBECODE_VAULT_DIR` paths
 * (including tilde `~/...` forms) in strict O(N) linear time (ReDoS-proof).
 */
export function redactSensitiveText(text: string): string {
  return redactSensitiveTextCore(text, "[REDACTED_VAULT]");
}

/**
 * Variant of `redactSensitiveText` allowing an explicit vault replacement token
 * (such as `"[REDACTED_VAULT_PATH]"` for MCP responses).
 */
export function redactSensitiveTextWithOptions(text: string, options: { vaultToken?: string } = {}): string {
  return redactSensitiveTextCore(text, options.vaultToken || "[REDACTED_VAULT]");
}

/** Redacts text, strips escapes, collapses whitespace to a single line, and optionally bounds length. */
export function sanitizeSingleLine(text: string, maxChars?: number): string {
  const stripped = stripTerminalEscapes(String(text ?? "")).trim();
  if (!stripped) return "";
  const hasMax = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0;
  const limit = hasMax ? Math.floor(maxChars) : 0;
  let bounded = stripped;
  if (hasMax) {
    const bufLimit = Math.max(limit + 256, 65_536);
    if (bounded.length > bufLimit) {
      // Collapse whitespace runs (keeping single newlines so line-scoped redactors stay intact)
      // before bounding so huge space padding can never slice a secret in half at bufLimit.
      bounded = bounded.replace(/[ \t]{2,}/g, " ").replace(/\r?\n[ \t\r\n]*/g, "\n").trim();
      if (bounded.length > bufLimit) {
        let cut = bufLimit;
        while (cut > limit + 16 && !/\s/.test(bounded[cut - 1])) cut--;
        bounded = cut > limit + 16 ? bounded.slice(0, cut).trimEnd() : bounded.slice(0, bufLimit);
      }
    }
  }
  const clean = redactSensitiveText(bounded).replace(/\s+/g, " ").trim();
  if (hasMax && clean.length > limit) {
    return limit <= 3 ? clean.slice(0, limit) : `${clean.slice(0, limit - 3)}...`;
  }
  return clean;
}

/**
 * Rejects NUL bytes, ASCII control chars, UNC/device paths, drive-relative paths,
 * leading backslashes, Windows drive-letter paths on POSIX, and backslash-normalized
 * `..` / `../` parent escapes.
 */
export function hasCrossPlatformPathEscape(rawPath: string): boolean {
  if (typeof rawPath !== "string") return true;
  if (UNSAFE_PATH_CONTROL_RE.test(rawPath)) return true;
  const raw = rawPath.trim();
  if (!raw) return false;
  if (UNC_OR_DEVICE_PATH_RE.test(raw) || WINDOWS_DRIVE_RELATIVE_RE.test(raw) || raw.startsWith("\\")) {
    return true;
  }
  if (process.platform !== "win32" && WINDOWS_DRIVE_ANY_RE.test(raw)) {
    return true;
  }
  const isAbsLike = path.isAbsolute(raw) || WINDOWS_DRIVE_ABS_RE.test(raw);
  if (!isAbsLike) {
    const posixNorm = path.posix.normalize(raw.replace(/\\/g, "/"));
    if (posixNorm === ".." || posixNorm.startsWith("../") || posixNorm.startsWith("/")) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether `targetPath` is contained within `baseDir`, handling Windows
 * case-insensitivity and cross-drive paths safely.
 */
export function isPathWithinDir(
  targetPath: string,
  baseDir: string,
  options: { allowEqual?: boolean } = {}
): boolean {
  if (typeof targetPath !== "string" || typeof baseDir !== "string" || !targetPath || !baseDir) return false;
  if (UNSAFE_PATH_CONTROL_RE.test(targetPath) || UNSAFE_PATH_CONTROL_RE.test(baseDir)) return false;
  const allowEqual = options.allowEqual !== false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseCmp = process.platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
  const targetCmp = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(baseCmp, targetCmp);
  if (rel === "") return allowEqual;
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  return true;
}

/** Alias for `isPathWithinDir(targetPath, baseDir, { allowEqual: true })`. */
export function isInsideOrEqualDir(targetPath: string, baseDir: string): boolean {
  return isPathWithinDir(targetPath, baseDir, { allowEqual: true });
}

/** Checks path segments split on `/` or `\` for `.vibecode-vault`, `holdout`/`holdouts`, or `holdout(s)-*.json`. */
export function hasVaultOrHoldoutSegment(relPath: string): boolean {
  if (typeof relPath !== "string" || !relPath) return false;
  for (const segment of relPath.split(/[/\\]+/)) {
    if (!segment) continue;
    const lower = segment.toLowerCase();
    if (
      lower.includes(".vibecode-vault") ||
      lower === "holdout" ||
      lower === "holdouts" ||
      HOLDOUT_FILENAME_RE.test(lower)
    ) {
      return true;
    }
  }
  return false;
}

function hasVaultDirectorySegment(relPath: string): boolean {
  if (typeof relPath !== "string" || !relPath) return false;
  const segments = relPath.split(/[/\\]+/).filter(Boolean).map((s) => s.toLowerCase());
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.includes(".vibecode-vault")) return true;
    if (seg === ".vibecode" && i + 1 < segments.length && /^holdouts\.json(?:\.tmp)?$/i.test(segments[i + 1])) {
      return true;
    }
  }
  return false;
}

function collectVaultRoots(): string[] {
  const roots: string[] = [];
  const addRoot = (raw: string): void => {
    const expanded = expandLeadingTilde(raw.trim());
    if (isTrivialVaultPath(raw) || isTrivialVaultPath(expanded)) return;
    const abs = path.resolve(expanded);
    if (abs === path.parse(abs).root) return;
    roots.push(abs);
    const viaAncestor = resolvePathViaExistingAncestor(abs);
    if (viaAncestor && viaAncestor !== abs && viaAncestor !== path.parse(viaAncestor).root) {
      roots.push(viaAncestor);
    }
    try {
      if (fs.existsSync(abs)) {
        const real = fs.realpathSync(abs);
        if (real !== abs && real !== path.parse(real).root) roots.push(real);
      }
    } catch {
      // ignore inaccessible vault root
    }
  };
  addRoot(path.join(os.homedir(), ".vibecode-vault"));
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (envVault) addRoot(envVault);
  return roots;
}

/**
 * Resolves `absPath` via its deepest existing ancestor (following intermediate or dangling
 * symlinks across arbitrary path depth) while rejecting symlink cycles and > `maxHops` chains.
 */
export function resolvePathViaExistingAncestor(absPath: string, maxHops = 32): string | null {
  if (typeof absPath !== "string" || !absPath.trim() || UNSAFE_PATH_CONTROL_RE.test(absPath)) {
    return null;
  }
  const visited = new Set<string>();
  const walk = (candidate: string, hopsLeft: number): string | null => {
    const resolved = path.resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (visited.has(key) || hopsLeft < 0) return null;
    visited.add(key);

    let probe = resolved;
    const trailing: string[] = [];
    while (true) {
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(probe);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          const parent = path.dirname(probe);
          if (parent === probe) return null;
          trailing.push(path.basename(probe));
          probe = parent;
          continue;
        }
        return null;
      }

      if (lstat.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = fs.readlinkSync(probe);
        } catch {
          return null;
        }
        const nextBase = path.resolve(path.dirname(probe), linkTarget);
        const nextFull = trailing.length > 0 ? path.join(nextBase, ...trailing.reverse()) : nextBase;
        return walk(nextFull, hopsLeft - 1);
      }

      try {
        const realAncestor = fs.realpathSync(probe);
        return trailing.length > 0 ? path.join(realAncestor, ...trailing.reverse()) : realAncestor;
      } catch {
        return null;
      }
    }
  };
  return walk(absPath, Math.max(0, Math.floor(maxHops)));
}

/**
 * Returns true if `targetPath` (or its `realpathSync` / ancestor / symlink target) refers
 * to a vault/holdout path or lies inside `VIBECODE_VAULT_DIR` or `~/.vibecode-vault`.
 */
export function isInsideVaultDirectory(targetPath: string): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  const trimmed = targetPath.trim();
  if (UNSAFE_PATH_CONTROL_RE.test(trimmed)) return false;
  const expanded = expandLeadingTilde(trimmed);
  if (hasVaultDirectorySegment(trimmed) || hasVaultDirectorySegment(expanded)) return true;

  const normalizedTarget =
    process.platform === "win32" && expanded.startsWith("\\\\?\\")
      ? expanded.slice(4)
      : expanded;
  const resolved = path.resolve(normalizedTarget);
  const candidates = new Set<string>([resolved]);

  const viaAncestor = resolvePathViaExistingAncestor(resolved);
  if (viaAncestor) {
    if (hasVaultDirectorySegment(viaAncestor)) return true;
    candidates.add(viaAncestor);
  }

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(resolved);
      const resolvedLink = path.resolve(path.dirname(resolved), linkTarget);
      if (hasVaultDirectorySegment(resolvedLink)) return true;
      candidates.add(resolvedLink);
      const linkViaAncestor = resolvePathViaExistingAncestor(resolvedLink);
      if (linkViaAncestor) {
        if (hasVaultDirectorySegment(linkViaAncestor)) return true;
        candidates.add(linkViaAncestor);
      }
    }
    const real = fs.realpathSync(resolved);
    if (hasVaultDirectorySegment(real)) return true;
    candidates.add(real);
  } catch {
    // ignore missing or inaccessible target path
  }

  for (const vaultRoot of collectVaultRoots()) {
    for (const candidate of candidates) {
      if (isPathWithinDir(candidate, vaultRoot, { allowEqual: true })) return true;
    }
  }
  return false;
}

export function isEnvExampleFileName(baseName: string): boolean {
  return ENV_EXAMPLE_NAMES.has(baseName.toLowerCase());
}

/** Checks whether a relative path refers to a secret, vault/holdout, or excluded file. */
export function isSecretRelativePath(
  relPath: string,
  options: { allowEnvExample?: boolean; ignoredSegments?: ReadonlySet<string> } = {}
): boolean {
  if (typeof relPath !== "string" || !relPath) return true;
  const normalized = relPath.replace(/\\/g, "/");
  if (hasVaultOrHoldoutSegment(normalized)) return true;
  const segments = normalized.split("/");
  const lastIdx = segments.length - 1;
  const baseName = segments[lastIdx]?.toLowerCase() ?? "";

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    if (!seg || seg === "." || seg === "..") continue;
    if (options.ignoredSegments?.has(lower)) return true;
    if (lower === ".env" || lower.startsWith(".env.")) {
      if (!(i === lastIdx && options.allowEnvExample && ENV_EXAMPLE_NAMES.has(lower))) {
        return true;
      }
    }
  }
  if (options.allowEnvExample && ENV_EXAMPLE_NAMES.has(baseName)) return false;
  if (SECRET_EXACT_NAMES.has(baseName) || baseName.includes(".secret")) return true;
  return SECRET_FILE_EXTENSIONS.has(path.posix.extname(baseName));
}

/** Rejects Windows ADS colons, leading whitespace, NTFS trailing dots/spaces, control chars, and Windows reserved device names. */
export function hasUnsafeRelativeSegment(relPath: string): boolean {
  if (typeof relPath !== "string") return true;
  if (STRICT_CONTROL_CHARS_RE.test(relPath)) return true;
  for (const seg of relPath.split(/[/\\]+/)) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.includes(":")) return true;
    if (/^\s|[.\s]$/.test(seg)) return true;
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) return true;
  }
  return false;
}

export interface ValidateSafeWorkspaceRelPathOptions {
  label?: string;
  forbiddenSegments?: ReadonlySet<string>;
  allowEnvExample?: boolean;
  blockVaultOrHoldout?: boolean;
  blockSecretFiles?: boolean;
}

export type SafeWorkspaceRelPathResult =
  | { ok: true; relPath: string }
  | { ok: false; error: string };

/** Validates and normalizes a workspace-relative path, rejecting traversal, NTFS/reserved tricks, protected dirs, vault, and secrets. */
export function validateSafeWorkspaceRelPath(
  raw: unknown,
  options: ValidateSafeWorkspaceRelPathOptions = {}
): SafeWorkspaceRelPathResult {
  const label = options.label ?? "path";
  if (typeof raw !== "string") {
    return { ok: false, error: `${label}: path must be a non-empty string.` };
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: `${label}: path must not contain NUL or control characters.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label}: path must not be empty.` };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    path.isAbsolute(trimmed) ||
    WINDOWS_DRIVE_ANY_RE.test(trimmed) ||
    hasCrossPlatformPathEscape(trimmed)
  ) {
    return {
      ok: false,
      error: `${label}: path must be a relative path inside the workspace without traversal or drive prefixes.`
    };
  }

  const slashNorm = trimmed.replace(/\\/g, "/");
  const rawSegments = slashNorm.split("/");
  const cleanSegments: string[] = [];
  const blockVault = options.blockVaultOrHoldout !== false;

  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      return { ok: false, error: `${label}: path traversal ("..") is not allowed.` };
    }
    if (/^\s|[.\s]$/.test(seg)) {
      return { ok: false, error: `${label}: path segments must not have leading whitespace or trailing dots/spaces.` };
    }
    if (seg.includes(":")) {
      return { ok: false, error: `${label}: path segments must not contain ":".` };
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg.trim())) {
      return {
        ok: false,
        error: `${label}: path segment ${JSON.stringify(sanitizeSingleLine(seg, 32))} is a reserved device name.`
      };
    }
    if (blockVault && hasVaultOrHoldoutSegment(seg)) {
      return { ok: false, error: `${label}: touching vault or holdout paths is not allowed.` };
    }
    if (options.forbiddenSegments?.has(seg.toLowerCase())) {
      return { ok: false, error: `${label}: touching protected directory "${seg}" is not allowed.` };
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    return { ok: false, error: `${label}: path must refer to a file or subdirectory inside the workspace, not workspace root.` };
  }

  const normalized = cleanSegments.join("/");
  if (blockVault && hasVaultOrHoldoutSegment(normalized)) {
    return { ok: false, error: `${label}: touching vault or holdout paths is not allowed.` };
  }
  if (options.blockSecretFiles !== false && isSecretRelativePath(normalized, { allowEnvExample: options.allowEnvExample })) {
    return { ok: false, error: `${label}: touching secret or credential files is not allowed.` };
  }
  return { ok: true, relPath: normalized };
}

export interface ValidateOriginRelativePathOptions {
  maxLength?: number;
  allowVarPlaceholders?: boolean;
  varPlaceholderRe?: RegExp;
}

export type OriginRelativePathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

const DEFAULT_VAR_PLACEHOLDER_RE = /\{\{\s*vars\.[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}/g;

/** Validates that a request path is strictly `/`-rooted on the target origin without SSRF overrides or userinfo. */
export function validateOriginRelativePath(
  raw: unknown,
  label = "path",
  options: ValidateOriginRelativePathOptions = {}
): OriginRelativePathResult {
  const maxLength = options.maxLength ?? 4096;
  if (typeof raw !== "string") {
    return { ok: false, error: `${label}: path must be a non-empty string starting with "/".` };
  }
  if (!raw || raw.length > maxLength) {
    return { ok: false, error: `${label}: path must be between 1 and ${maxLength} characters.` };
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: `${label}: path must not contain control characters or CRLF.` };
  }
  if (!raw.startsWith("/")) {
    return { ok: false, error: `${label}: path must be a relative origin path starting with "/".` };
  }
  if (raw.startsWith("//")) {
    return { ok: false, error: `${label}: protocol-relative paths ("//...") are forbidden.` };
  }
  if (raw.includes("\\")) {
    return { ok: false, error: `${label}: backslashes are forbidden in HTTP hook paths.` };
  }
  const beforeQuery = raw.split(/[?#]/, 1)[0] ?? raw;
  if (beforeQuery.includes("://")) {
    return { ok: false, error: `${label}: embedded URL schemes are forbidden in HTTP hook paths.` };
  }
  if (USERINFO_IN_FIRST_SEG_RE.test(raw)) {
    return { ok: false, error: `${label}: userinfo-style "@"-delimited authority segments are forbidden.` };
  }

  let probe = raw;
  if (options.allowVarPlaceholders !== false) {
    const varRe = options.varPlaceholderRe ?? DEFAULT_VAR_PLACEHOLDER_RE;
    varRe.lastIndex = 0;
    probe = raw.replace(varRe, "placeholder");
  }
  try {
    const parsed = new URL(probe, "http://fixture.invalid");
    if (
      parsed.origin !== "http://fixture.invalid" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname.startsWith("//") ||
      USERINFO_IN_FIRST_SEG_RE.test(parsed.pathname)
    ) {
      return { ok: false, error: `${label}: path must stay on the target origin without userinfo.` };
    }
  } catch {
    return { ok: false, error: `${label}: path is not a valid relative URL path.` };
  }
  return { ok: true, path: raw };
}

const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DISALLOWED_NO_SLASH_SCHEME_RE = /^(?:javascript|data|file|vbscript|blob|about|mailto|ftp|ftps|ws|wss|gopher):/i;
const HOST_PORT_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\]):\d{1,5}(?:\/|$)/i;

export function parseDottedIpv4(host: string): [number, number, number, number] | null {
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

export function isNonCanonicalNumericIpv4Host(host: string): boolean {
  const trimmed = host.trim();
  const cleaned = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!cleaned || cleaned.includes(":")) return false;
  const withoutTrailingDot = cleaned.endsWith(".") ? cleaned.slice(0, -1) : cleaned;
  if (!withoutTrailingDot) return false;
  const parts = withoutTrailingDot.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  const allNumericParts = parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p));
  if (!allNumericParts) return false;
  return parseDottedIpv4(cleaned) === null;
}

export function extractRawAuthorityHost(rawUrlOrAuthority: string): string | null {
  const schemeIdx = rawUrlOrAuthority.indexOf("://");
  const afterScheme = schemeIdx >= 0 ? rawUrlOrAuthority.slice(schemeIdx + 3) : rawUrlOrAuthority;
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  if (!hostPort || hostPort.startsWith("[")) return null;
  const colonIdx = hostPort.indexOf(":");
  return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

export interface ParseSafeHttpBaseUrlOptions {
  allowWs?: boolean;
  defaultProtocol?: "http" | "ws";
}

/** Parses and validates an HTTP(S) (or optional WS/WSS) base target URL without silently rewriting non-HTTP schemes. */
export function parseSafeHttpBaseUrl(rawBase: string, options: ParseSafeHttpBaseUrlOptions = {}): URL {
  if (typeof rawBase !== "string") throw new Error("target URL is empty");
  if (STRICT_CONTROL_CHARS_RE.test(rawBase)) throw new Error("URL contains control characters");
  const base = rawBase.trim();
  if (!base) throw new Error("target URL is empty");
  if (
    /^(?:https?|wss?):\/\/\//i.test(base) ||
    base.startsWith("//") ||
    base.startsWith("\\")
  ) {
    throw new Error("malformed target URL");
  }
  const schemeEnd = base.indexOf("://");
  if (schemeEnd >= 0) {
    const after = base.slice(schemeEnd + 3);
    const pathStart = after.search(/[/?#]/);
    const authority = pathStart === -1 ? after : after.slice(0, pathStart);
    if (authority.includes("\\")) {
      throw new Error("malformed target URL authority");
    }
    const rawHost = extractRawAuthorityHost(base);
    if (rawHost !== null && isNonCanonicalNumericIpv4Host(rawHost)) {
      throw new Error("target URL must not use a non-canonical numeric IPv4 host");
    }
  } else if (/^(?:https?|wss?):\\/i.test(base)) {
    throw new Error("malformed target URL");
  } else if (!DISALLOWED_NO_SLASH_SCHEME_RE.test(base) && (!EXPLICIT_SCHEME_RE.test(base) || HOST_PORT_RE.test(base))) {
    const rawHost = extractRawAuthorityHost(base);
    if (rawHost !== null && isNonCanonicalNumericIpv4Host(rawHost)) {
      throw new Error("target URL must not use a non-canonical numeric IPv4 host");
    }
  }

  const defaultProto = options.defaultProtocol === "ws" ? "ws" : "http";
  let parsed: URL;
  if (
    DISALLOWED_NO_SLASH_SCHEME_RE.test(base) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(base) ||
    (EXPLICIT_SCHEME_RE.test(base) && !HOST_PORT_RE.test(base))
  ) {
    parsed = new URL(base);
  } else {
    parsed = new URL(`${defaultProto}://${base}`);
  }

  const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
  const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
  if (options.allowWs) {
    if (!isHttp && !isWs) {
      throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http:, https:, ws:, and wss: are allowed)`);
    }
  } else if (!isHttp) {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http: and https: are allowed)`);
  }
  if (!parsed.hostname) {
    throw new Error("target URL is missing a hostname");
  }
  return parsed;
}

export interface ResolveSafeTargetUrlOptions {
  allowCrossOrigin?: boolean;
  allowWs?: boolean;
  defaultProtocol?: "http" | "ws";
  normalizeWsProtocol?: boolean;
  query?: Record<string, unknown>;
}

/**
 * Resolves `pathOrUrl` against `baseUrl` while blocking `file://`, `data:`, `javascript:`,
 * `//evil`, backslash authority overrides, userinfo injection, and (by default) cross-origin redirects.
 */
export function resolveSafeTargetUrl(
  pathOrUrl: string,
  baseUrl: string | URL,
  options: ResolveSafeTargetUrlOptions = {}
): URL {
  if (typeof pathOrUrl !== "string") throw new Error("URL path must be a string");
  if (STRICT_CONTROL_CHARS_RE.test(pathOrUrl)) throw new Error("URL contains control characters");
  const base =
    baseUrl instanceof URL
      ? parseSafeHttpBaseUrl(baseUrl.toString(), { allowWs: options.allowWs, defaultProtocol: options.defaultProtocol })
      : parseSafeHttpBaseUrl(baseUrl, { allowWs: options.allowWs, defaultProtocol: options.defaultProtocol });

  const trimmed = pathOrUrl.trim() || "/";
  if (trimmed.startsWith("//") || trimmed.startsWith("\\") || trimmed.startsWith("/\\")) {
    throw new Error("HTTP input.path must not use protocol-relative or backslash authority overrides");
  }
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx >= 0) {
    const after = trimmed.slice(schemeIdx + 3);
    const pathStart = after.search(/[/?#]/);
    const authority = pathStart === -1 ? after : after.slice(0, pathStart);
    if (authority.includes("\\") || authority.includes("@")) {
      throw new Error("URL path must not include backslashes or userinfo in authority");
    }
  } else if (/^(?:https?|wss?):\\/i.test(trimmed)) {
    throw new Error("malformed URL path");
  } else if (USERINFO_IN_FIRST_SEG_RE.test(trimmed)) {
    throw new Error('URL path must not contain userinfo-style "@"-delimited first segment');
  }

  const resolved = new URL(trimmed, base);
  const isHttp = resolved.protocol === "http:" || resolved.protocol === "https:";
  const isWs = resolved.protocol === "ws:" || resolved.protocol === "wss:";
  if (options.allowWs) {
    if (!isHttp && !isWs) {
      throw new Error(`Unsupported URL protocol "${resolved.protocol}" (only http:, https:, ws:, and wss: are allowed)`);
    }
  } else if (!isHttp) {
    throw new Error(`Unsupported URL protocol "${resolved.protocol}" (only http: and https: are allowed)`);
  }
  if (!resolved.hostname) {
    throw new Error("Resolved URL is missing a hostname");
  }
  if (resolved.pathname.startsWith("//")) {
    throw new Error("URL path must not resolve to a protocol-relative path");
  }
  if (resolved.username !== base.username || resolved.password !== base.password) {
    throw new Error("URL path must not inject userinfo credentials");
  }
  if (USERINFO_IN_FIRST_SEG_RE.test(resolved.pathname)) {
    throw new Error('URL path must not resolve to a userinfo-style "@"-delimited segment');
  }
  if (options.allowCrossOrigin !== true && resolved.origin !== base.origin) {
    throw new Error("HTTP input.path must not redirect to a different origin than target");
  }

  if (options.normalizeWsProtocol && isHttp) {
    resolved.protocol = resolved.protocol === "https:" ? "wss:" : "ws:";
  }

  if (options.query !== undefined && isPlainObjectSafe(options.query)) {
    for (const key of Object.keys(options.query)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(options.query, key);
      if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
      const valStr = safePrimitiveToString(desc.value);
      if (valStr === null) {
        throw new Error(`Query parameter ${JSON.stringify(key)} must be a primitive value`);
      }
      if (STRICT_CONTROL_CHARS_RE.test(key) || STRICT_CONTROL_CHARS_RE.test(valStr)) {
        throw new Error("Query parameter contains control characters");
      }
      resolved.searchParams.set(key, valStr);
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Descriptor-safe Proxy / prototype-pollution helpers
// ---------------------------------------------------------------------------

export function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

export function safeLength(arr: readonly unknown[], maxLen = Number.MAX_SAFE_INTEGER): number {
  try {
    const len = arr.length;
    if (typeof len !== "number" || !Number.isFinite(len) || len <= 0) return 0;
    return Math.min(maxLen, Math.floor(len));
  } catch {
    return 0;
  }
}

export function isPlainObjectSafe(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  if (safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Proxy-safe object check accepting any non-null, non-array object (regardless of prototype). */
export function isRecordSafe(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !safeIsArray(value);
}

/** Own data-property read that ignores prototype pollution, never triggers getters, and catches Proxy traps. */
export function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isRecordSafe(obj) || isForbiddenObjectKey(key)) return undefined;
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    return desc && "value" in desc ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

export type PropReadResult =
  | { ok: true; present: boolean; value: unknown }
  | { ok: false; error: string };

export function safeReadOwnDataProp(obj: unknown, key: string, label: string): PropReadResult {
  if (obj === null || obj === undefined || typeof obj !== "object") {
    return { ok: true, present: false, value: undefined };
  }
  if (isForbiddenObjectKey(key)) {
    return { ok: false, error: `${label}: forbidden property key ${JSON.stringify(sanitizeSingleLine(key, 64))}` };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return { ok: true, present: false, value: undefined };
    if (!("value" in desc)) {
      return {
        ok: false,
        error: `${label}.${sanitizeSingleLine(key, 64)} must be a plain data property (accessor getters are not allowed)`
      };
    }
    return { ok: true, present: true, value: desc.value };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}.${sanitizeSingleLine(key, 64)} could not be read safely: ${sanitizeSingleLine(msg, 160)}`
    };
  }
}

export function defineOwnProp<T = unknown>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

export interface SafeReadPlainObjectOptions {
  allowNullish?: boolean;
  forbiddenKeyPolicy?: "reject" | "skip" | "keep";
  includeNonEnumerable?: boolean;
}

export type SafePlainObjectResult =
  | { ok: true; entries: Map<string, unknown> }
  | { ok: false; kind: "not_plain" | "forbidden_key" | "accessor" | "proxy_error"; error: string; key?: string };

export function safeReadPlainObject(
  raw: unknown,
  label: string,
  options: SafeReadPlainObjectOptions = {}
): SafePlainObjectResult {
  if ((raw === undefined || raw === null) && options.allowNullish === true) {
    return { ok: true, entries: new Map() };
  }
  const policy = options.forbiddenKeyPolicy ?? "reject";
  try {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, kind: "not_plain", error: `${label}: must be a plain object.` };
    }
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, kind: "not_plain", error: `${label}: must be a plain object.` };
    }
    const entries = new Map<string, unknown>();
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (isForbiddenObjectKey(key)) {
        if (policy === "reject") {
          return {
            ok: false,
            kind: "forbidden_key",
            key,
            error: `${label}: forbidden property key ${JSON.stringify(sanitizeSingleLine(key, 64))}.`
          };
        }
        if (policy === "skip") continue;
      }
      const desc = Object.getOwnPropertyDescriptor(raw, key);
      if (!desc) continue;
      if (!("value" in desc)) {
        return {
          ok: false,
          kind: "accessor",
          key,
          error: `${label}.${sanitizeSingleLine(key, 64)}: accessor properties are not allowed.`
        };
      }
      if (!options.includeNonEnumerable && !desc.enumerable) continue;
      entries.set(key, desc.value);
    }
    return { ok: true, entries };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind: "proxy_error",
      error: `${label}: object could not be read safely (${sanitizeSingleLine(msg, 160)}).`
    };
  }
}

export type SafeArrayResult =
  | { ok: true; items: unknown[] }
  | { ok: false; error: string };

export function safeReadArray(raw: unknown, label: string, maxItems = 10_000): SafeArrayResult {
  try {
    if (!safeIsArray(raw)) {
      return { ok: false, error: `${label}: must be an array.` };
    }
    const len = raw.length;
    if (!Number.isInteger(len) || len < 0) {
      return { ok: false, error: `${label}: invalid array length.` };
    }
    if (len > maxItems) {
      return { ok: false, error: `${label}: exceeds maximum length of ${maxItems} (got ${len}).` };
    }
    const items: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(raw, String(i));
      if (!desc) {
        return { ok: false, error: `${label}[${i}]: sparse array holes are not allowed.` };
      }
      if (!("value" in desc)) {
        return { ok: false, error: `${label}[${i}]: accessor elements are not allowed.` };
      }
      items.push(desc.value);
    }
    return { ok: true, items };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}: array could not be read safely (${sanitizeSingleLine(msg, 160)}).`
    };
  }
}

export function safePrimitiveToString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

export function safeString(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "symbol") return value.description ? `Symbol(${value.description})` : "Symbol()";
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Secret collection, span-union redaction & deep object scrubbing
// ---------------------------------------------------------------------------

const COOKIE_ATTR_NAMES: ReadonlySet<string> = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "samesite",
  "priority",
  "httponly",
  "secure"
]);
const VAR_TEMPLATE_VALUE_RE = /\{\{\s*vars\.[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}/;

export interface CollectSecretOptions {
  minLength?: number;
  skipVarPlaceholders?: boolean;
}

export interface CollectJsonSecretsOptions extends CollectSecretOptions {
  maxDepth?: number;
}

export function collectSecretValue(
  secrets: Set<string>,
  raw: unknown,
  options: CollectSecretOptions = {}
): void {
  if (typeof raw !== "string") return;
  const minLen = options.minLength ?? 4;
  const trimmed = raw.trim();
  if (options.skipVarPlaceholders && VAR_TEMPLATE_VALUE_RE.test(trimmed)) return;
  const record = (candidate: string): void => {
    const c = candidate.trim();
    if (
      c.length < minLen ||
      c === "[REDACTED]" ||
      c === "[REDACTED_VAULT]" ||
      c === "[REDACTED_VAULT_PATH]" ||
      c === "[REDACTED_VAR]"
    ) {
      return;
    }
    if (options.skipVarPlaceholders && VAR_TEMPLATE_VALUE_RE.test(c)) return;
    secrets.add(c);
    if (c.includes("%")) {
      try {
        const dec = decodeURIComponent(c).trim();
        if (dec.length >= minLen && dec !== c && dec !== "[REDACTED]") secrets.add(dec);
      } catch {
        // ignore malformed percent encoding
      }
    }
  };
  record(trimmed);
  const authMatch = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i.exec(trimmed);
  if (authMatch) record(authMatch[1]);
  if (trimmed.includes("=")) {
    for (const part of trimmed.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim().toLowerCase();
        const v = part.slice(eq + 1).trim();
        if (!COOKIE_ATTR_NAMES.has(k)) record(v);
      }
    }
  }
}

export function collectUrlSecrets(
  secrets: Set<string>,
  rawUrl: string,
  options: CollectSecretOptions = {}
): void {
  if (typeof rawUrl !== "string") return;
  const trimmed = rawUrl.trim();
  if (!trimmed) return;

  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx > 0) {
    const afterScheme = trimmed.slice(schemeIdx + 3);
    const slashIdx = afterScheme.search(/[/?#]/);
    const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
    const atIdx = authority.lastIndexOf("@");
    if (atIdx > 0) {
      const userinfo = authority.slice(0, atIdx);
      const colonIdx = userinfo.indexOf(":");
      if (colonIdx >= 0) {
        const user = userinfo.slice(0, colonIdx);
        const pass = userinfo.slice(colonIdx + 1);
        if (pass) {
          collectSecretValue(secrets, pass, options);
          if (user) collectSecretValue(secrets, `${user}:${pass}`, options);
        }
      } else if (userinfo.length >= 6) {
        collectSecretValue(secrets, userinfo, options);
      }
    }
  }
  const qIdx = trimmed.indexOf("?");
  if (qIdx >= 0) {
    const hashIdx = trimmed.indexOf("#", qIdx);
    const queryStr = hashIdx === -1 ? trimmed.slice(qIdx + 1) : trimmed.slice(qIdx + 1, hashIdx);
    for (const part of queryStr.split("&")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1);
        if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) collectSecretValue(secrets, v, options);
      }
    }
  }

  let parsed: URL;
  try {
    parsed = parseSafeHttpBaseUrl(trimmed, { allowWs: true });
  } catch {
    return;
  }
  if (parsed.password) {
    collectSecretValue(secrets, parsed.password, options);
    if (parsed.username) collectSecretValue(secrets, `${parsed.username}:${parsed.password}`, options);
  } else if (parsed.username && parsed.username.length >= 6) {
    collectSecretValue(secrets, parsed.username, options);
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) collectSecretValue(secrets, v, options);
  }
}

export function collectHeaderSecrets(
  secrets: Set<string>,
  headers: unknown,
  options: CollectSecretOptions = {}
): void {
  if (!isPlainObjectSafe(headers)) return;
  let keys: string[];
  try {
    keys = Object.keys(headers);
  } catch {
    return;
  }
  for (const key of keys) {
    if (isForbiddenObjectKey(key)) continue;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(headers, key);
    } catch {
      continue;
    }
    if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
    const s = safePrimitiveToString(desc.value);
    if (s === null) continue;
    if (isSensitiveHeaderName(key) || isSensitiveKeyName(key)) {
      collectSecretValue(secrets, s, options);
    } else {
      const stripped = stripTerminalEscapes(s);
      if (redactSensitiveText(stripped) !== stripped) {
        collectSecretValue(secrets, s, options);
        if (stripped !== s) collectSecretValue(secrets, stripped, options);
      }
    }
  }
}

export function collectJsonSecrets(
  secrets: Set<string>,
  node: unknown,
  options: CollectJsonSecretsOptions = {}
): void {
  const maxDepth = options.maxDepth ?? 24;
  const ancestors = new WeakSet<object>();
  const visit = (cur: unknown, depth: number, parentSensitive: boolean): void => {
    if (depth > maxDepth || cur === null || typeof cur !== "object") return;
    if (ancestors.has(cur)) return;
    ancestors.add(cur);
    try {
      if (safeIsArray(cur)) {
        const len = safeLength(cur, 10_000);
        for (let i = 0; i < len; i++) {
          let desc: PropertyDescriptor | undefined;
          try {
            desc = Object.getOwnPropertyDescriptor(cur, String(i));
          } catch {
            continue;
          }
          if (!desc || !("value" in desc)) continue;
          const elem = desc.value;
          if (typeof elem === "string") {
            if (parentSensitive) {
              collectSecretValue(secrets, elem, options);
            } else {
              const stripped = stripTerminalEscapes(elem);
              if (redactSensitiveText(stripped) !== stripped) {
                collectSecretValue(secrets, elem, options);
                if (stripped !== elem) collectSecretValue(secrets, stripped, options);
              }
            }
          } else if (elem !== null && typeof elem === "object") {
            visit(elem, depth + 1, parentSensitive);
          }
        }
        return;
      }
      if (!isPlainObjectSafe(cur)) return;
      let keys: string[];
      try {
        keys = Object.keys(cur);
      } catch {
        return;
      }
      for (const k of keys) {
        if (isForbiddenObjectKey(k)) continue;
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(cur, k);
        } catch {
          continue;
        }
        if (!desc || !("value" in desc)) continue;
        const v = desc.value;
        const keySens = parentSensitive || isSensitiveKeyName(k);
        if (typeof v === "string") {
          if (keySens) {
            collectSecretValue(secrets, v, options);
          } else {
            const stripped = stripTerminalEscapes(v);
            if (redactSensitiveText(stripped) !== stripped) {
              collectSecretValue(secrets, v, options);
              if (stripped !== v) collectSecretValue(secrets, stripped, options);
            }
          }
        } else if (v !== null && typeof v === "object") {
          visit(v, depth + 1, keySens);
        }
      }
    } finally {
      ancestors.delete(cur);
    }
  };
  visit(node, 0, false);
}

/** Expands a secret literal into raw + URL-encoded, lower-hex, form `+`, encodeURI, and JSON-escaped variants. */
export function expandSecretVariants(
  base: string,
  hasPercent: boolean,
  hasPlus: boolean,
  hasBackslash: boolean
): string[] {
  const out = [base];
  const add = (make: () => string): void => {
    try {
      const v = make();
      if (v.length >= 4 && v !== base) out.push(v);
    } catch {
      // ignore lone surrogates
    }
  };
  if (hasPercent || hasPlus) {
    let enc: string | undefined;
    try {
      enc = encodeURIComponent(base);
    } catch {
      // ignore lone surrogates
    }
    if (enc !== undefined && enc !== base) {
      if (hasPercent && enc.length >= 4) {
        out.push(enc);
        const lower = enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
        if (lower !== enc) out.push(lower);
      }
      if (hasPlus) {
        const plus = enc.replaceAll("%20", "+");
        if (plus.length >= 4 && (hasPercent || !plus.includes("%"))) out.push(plus);
      }
    }
    add(() => {
      const form = new URLSearchParams([["", base]]).toString().slice(1);
      if ((!hasPercent && form.includes("%")) || (!hasPlus && form.includes("+"))) return "";
      return form;
    });
    add(() => {
      const formLower = new URLSearchParams([["", base]])
        .toString()
        .slice(1)
        .replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if ((!hasPercent && formLower.includes("%")) || (!hasPlus && formLower.includes("+"))) return "";
      return formLower;
    });
    if (hasPercent) add(() => encodeURI(base));
  }
  if (hasBackslash) add(() => JSON.stringify(base).slice(1, -1));
  return out;
}

/**
 * Replaces all occurrences of `secrets` (raw and encoded variants) in strict O(N) span-union
 * fashion so overlapping secrets and sentinel collisions cannot leave fragments.
 */
export function redactSecretSpans(
  text: string,
  secrets: Iterable<string>,
  token = "[REDACTED]"
): string {
  if (!text) return "";
  const hasPercent = text.includes("%");
  const hasPlus = text.includes("+");
  const hasBackslash = text.includes("\\");
  const needles = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== "string" || s.length < 4) continue;
    for (const v of expandSecretVariants(s, hasPercent, hasPlus, hasBackslash)) {
      needles.add(v);
    }
  }
  if (needles.size === 0) return text;

  const n = text.length;
  let covered: Uint8Array | null = null;
  for (const needle of needles) {
    let idx = text.indexOf(needle);
    if (idx === -1) continue;
    if (covered === null) covered = new Uint8Array(n);
    const len = needle.length;
    for (; idx !== -1; idx = text.indexOf(needle, idx + len)) {
      covered.fill(1, idx, idx + len);
    }
  }
  if (covered === null) return text;

  const parts: string[] = [];
  for (let i = 0; i < n; ) {
    if (covered[i] === 1) {
      parts.push(token);
      while (i < n && covered[i] === 1) i++;
    } else {
      const start = i;
      while (i < n && covered[i] === 0) i++;
      parts.push(text.slice(start, i));
    }
  }
  return parts.join("");
}

export interface RedactDeepValueOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxArrayItems?: number;
  redactText?: (text: string) => string;
  sensitiveKeyMode?: "none" | "value" | "strings";
  sensitivePathAware?: boolean;
  preserveKeys?: ReadonlySet<string>;
  unwrapError?: boolean;
  sanitizeNonFiniteNumbers?: boolean;
  stringifyNonJsonPrimitives?: boolean;
  truncatedToken?: string;
  circularToken?: string;
  circularReplacement?: unknown;
}

/**
 * Error-aware, depth-capped, prototype-safe, descriptor-safe, and DAG-safe deep value redactor.
 */
export function redactDeepValue(value: unknown, options: RedactDeepValueOptions = {}): unknown {
  const maxDepth = options.maxDepth ?? 24;
  const maxNodes = options.maxNodes;
  const maxArrayItems = options.maxArrayItems ?? 10_000;
  const redactTextFn = options.redactText ?? ((s: string) => redactSensitiveText(s));
  const sensitiveKeyMode = options.sensitiveKeyMode ?? "none";
  const sensitivePathAware = options.sensitivePathAware === true;
  const preserveKeys = options.preserveKeys;
  const unwrapError = options.unwrapError !== false;
  const sanitizeNonFiniteNumbers = options.sanitizeNonFiniteNumbers === true;
  const stringifyNonJsonPrimitives = options.stringifyNonJsonPrimitives === true;
  const truncatedToken = options.truncatedToken ?? "[Truncated]";
  const circularToken =
    "circularReplacement" in options ? options.circularReplacement : (options.circularToken ?? "[Circular]");

  const seen = new WeakSet<object>();
  const cache = maxNodes !== undefined ? new Map<string, string>() : null;
  let remaining = maxNodes ?? Number.POSITIVE_INFINITY;

  const scrubStr = (raw: string): string => {
    if (!cache) return redactTextFn(raw);
    const hit = cache.get(raw);
    if (hit !== undefined) return hit;
    const red = redactTextFn(raw);
    if (cache.size < (maxNodes ?? 2000)) cache.set(raw, red);
    return red;
  };

  const visit = (cur: unknown, depth: number, forceStrings: boolean): unknown => {
    if (remaining <= 0) return truncatedToken;
    remaining--;

    if (typeof cur === "string") {
      if (forceStrings && cur.length > 0) return "[REDACTED]";
      return scrubStr(cur);
    }
    if (cur === null || cur === undefined || typeof cur === "boolean") return cur;
    if (typeof cur === "number") {
      return sanitizeNonFiniteNumbers && !Number.isFinite(cur) ? null : cur;
    }
    if (typeof cur !== "object") {
      return stringifyNonJsonPrimitives ? scrubStr(safeString(cur)) : cur;
    }

    if (unwrapError && cur instanceof Error) {
      let msg = "";
      try {
        msg = typeof cur.message === "string" ? cur.message : safeString(cur);
      } catch {
        msg = "[Unreadable]";
      }
      return scrubStr(msg);
    }

    if (depth >= maxDepth) return truncatedToken;
    if (seen.has(cur)) return circularToken;
    seen.add(cur);
    try {
      if (safeIsArray(cur)) {
        const len = safeLength(cur, maxArrayItems);
        const outArr: unknown[] = [];
        for (let i = 0; i < len; i++) {
          if (remaining <= 0) {
            outArr.push(truncatedToken);
            break;
          }
          let desc: PropertyDescriptor | undefined;
          try {
            desc = Object.getOwnPropertyDescriptor(cur, String(i));
          } catch {
            outArr.push("[Unreadable]");
            continue;
          }
          if (!desc) {
            outArr.push(undefined);
          } else if (!("value" in desc)) {
            outArr.push("[Unreadable]");
          } else {
            outArr.push(visit(desc.value, depth + 1, forceStrings));
          }
        }
        return outArr;
      }

      let keys: string[];
      try {
        keys = Object.keys(cur);
      } catch {
        return "[Unreadable]";
      }

      let pathSensitive = false;
      if (sensitivePathAware) {
        const pathProp = safeOwnProp(cur, "path");
        if (typeof pathProp === "string") {
          pathSensitive = isSensitiveKeyName(pathProp.replace(/\[[^\]]*\]/g, "").split(".").pop() ?? "") || isSensitiveKeyName(pathProp);
        }
      }

      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (remaining <= 0) {
          defineOwnProp(out, "_truncated", true);
          break;
        }
        if (isForbiddenObjectKey(k)) continue;
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(cur, k);
        } catch {
          continue;
        }
        if (!desc || !("value" in desc)) continue;
        const safeKey = scrubStr(k);
        if (isForbiddenObjectKey(safeKey)) continue;
        if (preserveKeys?.has(k)) {
          defineOwnProp(out, safeKey, desc.value);
          continue;
        }
        const keyIsSensitive = isSensitiveKeyName(k) || isSensitiveHeaderName(k);
        if (sensitiveKeyMode === "value" && (keyIsSensitive || (pathSensitive && (k === "expected" || k === "actual")))) {
          defineOwnProp(out, safeKey, "[REDACTED]");
          continue;
        }
        const nextForce = forceStrings || (sensitiveKeyMode === "strings" && keyIsSensitive);
        defineOwnProp(out, safeKey, visit(desc.value, depth + 1, nextForce));
      }
      return out;
    } finally {
      seen.delete(cur);
    }
  };

  return visit(value, 0, false);
}

// ---------------------------------------------------------------------------
// Holdout result detection & bounded UTF-8 file reading
// ---------------------------------------------------------------------------

/** Descriptor-safe check whether a parity result record belongs to a holdout invariant. */
export function isHoldoutResultRecord(result: unknown): boolean {
  if (!isRecordSafe(result)) return false;
  const metrics = safeOwnProp(result, "metrics");
  return (
    safeOwnProp(metrics, "redacted") === true ||
    safeOwnProp(metrics, "holdout") === true ||
    typeof safeOwnProp(metrics, "holdoutHint") === "string" ||
    safeOwnProp(result, "redacted") === true ||
    safeOwnProp(result, "holdout") === true ||
    typeof safeOwnProp(result, "holdoutHint") === "string"
  );
}

export interface ReadBoundedFileOptions {
  noFollow?: boolean;
  rejectBinary?: boolean;
  strictUtf8?: boolean;
  stripBom?: boolean;
}

export type ReadBoundedFileResult =
  | { ok: true; text: string; bytes: number }
  | { ok: false; reason: "oversized" | "binary" | "not_file" | "unreadable"; size?: number; code?: string };

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const READ_CHUNK_SIZE = 64 * 1024;

/** Reads up to `maxBytes` of a regular file (or open fd) safely into UTF-8 with O_NOFOLLOW and binary guards. */
export function readBoundedFileUtf8(
  filePathOrFd: string | number,
  maxBytes: number,
  options: ReadBoundedFileOptions = {}
): ReadBoundedFileResult {
  const limit = Math.max(0, Math.floor(maxBytes));
  const ownFd = typeof filePathOrFd === "string";
  const noFollowFlag =
    options.noFollow !== false && typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let fd: number | null = ownFd ? null : (filePathOrFd as number);
  try {
    if (ownFd) {
      if (options.noFollow !== false) {
        const lstat = fs.lstatSync(filePathOrFd);
        if (lstat.isSymbolicLink() || !lstat.isFile()) return { ok: false, reason: "not_file" };
        if (lstat.size > limit) return { ok: false, reason: "oversized", size: lstat.size };
      }
      fd = fs.openSync(filePathOrFd, fs.constants.O_RDONLY | noFollowFlag);
    }

    const stat = fs.fstatSync(fd!);
    if (!stat.isFile()) return { ok: false, reason: "not_file" };
    if (stat.size > limit) return { ok: false, reason: "oversized", size: stat.size };

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_SIZE, limit + 1));
    while (true) {
      const remaining = limit - totalBytes + 1;
      const toRead = Math.min(scratch.length, remaining);
      const n = fs.readSync(fd!, scratch, 0, toRead, null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > limit) {
        return { ok: false, reason: "oversized", size: totalBytes };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }

    const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
    if (options.rejectBinary && buf.includes(0)) {
      return { ok: false, reason: "binary" };
    }

    let text: string;
    if (options.strictUtf8) {
      try {
        text = STRICT_UTF8_DECODER.decode(buf);
      } catch {
        return { ok: false, reason: "binary" };
      }
    } else {
      text = buf.toString("utf8");
    }
    if (options.stripBom && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    return { ok: true, text, bytes: totalBytes };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: "unreadable", ...(typeof code === "string" ? { code } : {}) };
  } finally {
    if (ownFd && fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

// ---------------------------------------------------------------------------
// HTML / XML escaping, report single-line normalization & holdout summaries
// ---------------------------------------------------------------------------

// XML 1.0 valid character filter: strips C0 controls except HT/LF/CR, DEL, lone UTF-16 surrogates, and U+FFFE/U+FFFF.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const REPORT_VAULT_PATH_RE = /\.vibecode-vault\b|holdouts?(?:-[a-f0-9]+)?\.json/i;

export function escapeHtmlText(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeHtml(value: string): string {
  return escapeHtmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function stripXmlControlChars(value: string): string {
  return String(value).replace(INVALID_XML_CONTROL_RE, "");
}

export function escapeXml(value: string): string {
  return stripXmlControlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function normalizeReportSingleLine(value: string): string {
  return stripXmlControlChars(value)
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function getSafeHoldoutHint(item: unknown): string {
  if (!isRecordSafe(item)) return "Holdout invariant failed (expected details redacted)";
  const redact = (input: string): string =>
    redactSensitiveTextWithOptions(input, { vaultToken: "[REDACTED_VAULT_PATH]" });
  const rawHint = safeOwnProp(item, "holdoutHint");
  if (typeof rawHint === "string" && rawHint.trim().length > 0) {
    const hint = normalizeReportSingleLine(redact(rawHint));
    if (hint && !hint.includes("[REDACTED_VAULT_PATH]")) {
      return hint;
    }
  }
  const metrics = safeOwnProp(item, "metrics");
  const failures = safeOwnProp(item, "failures");
  if (
    safeOwnProp(metrics, "redacted") === true &&
    safeIsArray(failures) &&
    typeof failures[0] === "string" &&
    failures[0].trim().length > 0 &&
    !REPORT_VAULT_PATH_RE.test(failures[0])
  ) {
    const candidate = normalizeReportSingleLine(redact(failures[0]));
    if (candidate && !candidate.includes("[REDACTED_VAULT_PATH]")) {
      return candidate;
    }
  }
  return "Holdout invariant failed (expected details redacted)";
}

export function summarizeVisibleIssue(item: unknown): string {
  if (!isRecordSafe(item)) return "status=fail";
  const redact = (input: string): string =>
    redactSensitiveTextWithOptions(input, { vaultToken: "[REDACTED_VAULT_PATH]" });
  const failures = safeOwnProp(item, "failures");
  const reason = safeOwnProp(item, "reason");
  const diagnostic = safeOwnProp(item, "diagnostic");
  const diagMsg = safeOwnProp(diagnostic, "message");
  const status = safeOwnProp(item, "status");
  const raw =
    (safeIsArray(failures) && typeof failures[0] === "string" && failures[0].trim()) ||
    (typeof reason === "string" && reason.trim()) ||
    (typeof diagMsg === "string" && diagMsg.trim()) ||
    `status=${typeof status === "string" ? status : "fail"}`;
  return normalizeReportSingleLine(redact(raw));
}

export const VAULT_PATH_RE =
  /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;

export function redactVaultPaths(text: string, replacement = "[REDACTED_VAULT_PATH]"): string {
  return String(text ?? "").replace(VAULT_PATH_RE, replacement);
}

export const FORBIDDEN_JSON_PATH_RE =
  /(?:^|[.[\]"'\s])(?:__proto__|constructor|prototype)(?:$|[.[\]"'\s])/;

const REDOS_NESTED_QUANTIFIER_RE =
  /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+)/;

/** Bounded, ReDoS-guarded regex compilation returning `null` for oversized, nested-quantifier, or invalid patterns. */
export function safeCompileRegex(pattern: string, maxLen = 512): RegExp | null {
  if (typeof pattern !== "string" || pattern.length > maxLen) return null;
  if (REDOS_NESTED_QUANTIFIER_RE.test(pattern)) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

const MAX_INTERPOLATE_DEPTH = 32;
const RUNTIME_VARS_TEMPLATE_RE = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;

export interface InterpolateRuntimeVarsOptions {
  maxDepth?: number;
  encode?: boolean;
}

/** Cycle-safe, depth-bounded `{{vars.KEY}}` interpolation that skips forbidden prototype keys. */
export function interpolateRuntimeVars(
  value: unknown,
  vars: Record<string, string>,
  maxDepthOrOpts: number | InterpolateRuntimeVarsOptions = MAX_INTERPOLATE_DEPTH
): unknown {
  const opts =
    typeof maxDepthOrOpts === "number"
      ? { maxDepth: maxDepthOrOpts, encode: false }
      : isRecordSafe(maxDepthOrOpts)
        ? maxDepthOrOpts
        : {};
  const limit =
    typeof opts.maxDepth === "number" && Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0
      ? Math.floor(opts.maxDepth)
      : MAX_INTERPOLATE_DEPTH;
  const encode = Boolean(opts.encode);
  const seen = new WeakSet<object>();
  const visit = (cur: unknown, depth: number): unknown => {
    if (typeof cur === "string") {
      return cur.replace(RUNTIME_VARS_TEMPLATE_RE, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(vars, name) && !isForbiddenObjectKey(name)
          ? encode
            ? encodeURIComponent(vars[name])
            : vars[name]
          : match
      );
    }
    if (cur === null || typeof cur !== "object" || depth >= limit || seen.has(cur)) {
      return cur;
    }
    seen.add(cur);
    try {
      if (Array.isArray(cur)) {
        return cur.map((item) => visit(item, depth + 1));
      }
      if (!isPlainObjectSafe(cur)) return cur;
      const out: Record<string, unknown> = {};
      for (const key of Object.getOwnPropertyNames(cur)) {
        if (isForbiddenObjectKey(key)) continue;
        const desc = Object.getOwnPropertyDescriptor(cur, key);
        if (!desc || !("value" in desc)) continue;
        defineOwnProp(out, key, visit(desc.value, depth + 1));
      }
      return out;
    } finally {
      seen.delete(cur);
    }
  };
  return visit(value, 0);
}
