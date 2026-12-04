/**
 * Zero-dependency, linear-time (ReDoS-safe) security helpers shared across
 * discovery, lock integrity, and diagnostics: secret/vault redaction and
 * cross-platform path/vault/secret-file containment checks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isForbiddenObjectKey(key: string): boolean {
  return typeof key === "string" && FORBIDDEN_OBJECT_KEYS.has(key);
}

const ASCII_UPPER_RE = /[A-Z]+/g;

/** Strictly length-preserving ASCII-only lowercase (`A-Z` -> `a-z`), immune to Unicode expansion (e.g. Turkish `İ`). */
export function asciiLower(value: string): string {
  if (typeof value !== "string" || !value) return "";
  return value.replace(ASCII_UPPER_RE, (m) => m.toLowerCase());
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

const VAULT_ENV_ASSIGN_RE =
  /(\bVIBECODE_VAULT_DIR\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;})&#]+)/gi;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]{0,24}:\/\/)([^@\s"'`<>/?#]{1,512})(@)/gi;
const BARE_USERPASS_RE =
  /(^|[\s"'`(<\[=])([A-Za-z0-9._~%-]{1,64}:[^@\s"'`<>\/()[\]{}=,;]{1,128})(@[A-Za-z0-9.-]+)/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;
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
  /(?<![A-Za-z0-9])(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}|whsec_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?![A-Za-z0-9-])/g;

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
  const abs = path.resolve(noTrailing);
  if (abs === path.parse(abs).root) return true;
  return false;
}

let cachedVault: { envVault: string; cwd: string; prefixes: string[]; realResolved: boolean } | null = null;

function getActiveVaultPrefixes(rawEnvVault?: string): string[] {
  const envVault = (rawEnvVault ?? process.env.VIBECODE_VAULT_DIR?.trim()) ?? "";
  if (!envVault || isTrivialVaultPath(envVault)) {
    cachedVault = envVault ? { envVault, cwd: "", prefixes: [], realResolved: true } : null;
    return [];
  }
  const cwd = path.isAbsolute(envVault) ? "" : process.cwd();
  if (cachedVault && cachedVault.envVault === envVault && cachedVault.cwd === cwd && cachedVault.realResolved) {
    return cachedVault.prefixes;
  }
  const out = new Set<string>();
  const addVariant = (candidate: string): void => {
    if (isTrivialVaultPath(candidate)) return;
    out.add(asciiLowerSlashExact(candidate.trim().replace(/[\\/]+$/, "")));
  };
  addVariant(envVault);
  const absVault = path.resolve(envVault);
  addVariant(absVault);
  let realResolved = false;
  try {
    if (fs.existsSync(absVault)) {
      addVariant(fs.realpathSync(absVault));
      realResolved = true;
    }
  } catch {
    // ignore inaccessible vault path
  }
  const prefixes = [...out].sort((a, b) => b.length - a.length);
  cachedVault = { envVault, cwd, prefixes, realResolved };
  return prefixes;
}

function redactSpacedVaultPrefixes(text: string, spacedPrefixes: readonly string[]): string {
  let current = text;
  for (const needle of spacedPrefixes) {
    const normalized = asciiLowerSlashExact(current);
    let idx = normalized.indexOf(needle);
    if (idx === -1) continue;
    let out = "";
    let cursor = 0;
    while (idx !== -1) {
      out += current.slice(cursor, idx) + "[REDACTED_VAULT]";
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

/**
 * Redacts secrets, credentials, auth headers/tokens, sensitive query/env/JSON fields,
 * `.vibecode-vault` paths, holdout filenames, and active `VIBECODE_VAULT_DIR` paths
 * in strict O(N) linear time (ReDoS-proof).
 */
export function redactSensitiveText(text: string): string {
  let out = stripTerminalEscapes(String(text ?? ""));
  if (!out) return "";

  let norm = fastLowerSlash(out);
  const rawEnvVault = process.env.VIBECODE_VAULT_DIR?.trim() ?? "";
  const needsVaultCheck =
    rawEnvVault.length > 0 && (norm.includes("/") || (!rawEnvVault.includes("/") && !rawEnvVault.includes("\\")));
  const vaultPrefixes = needsVaultCheck ? getActiveVaultPrefixes(rawEnvVault) : [];
  const matchedPrefixes = vaultPrefixes.length > 0 ? vaultPrefixes.filter((p) => norm.includes(p)) : [];
  if (matchedPrefixes.length > 0) {
    const spaced = matchedPrefixes.filter((p) => p.includes(" "));
    if (spaced.length > 0) {
      out = redactSpacedVaultPrefixes(out, spaced);
      norm = fastLowerSlash(out);
    }
  }

  if (norm.includes("vibecode_vault_dir")) {
    out = out.replace(VAULT_ENV_ASSIGN_RE, "$1[REDACTED_VAULT]");
    norm = fastLowerSlash(out);
  }

  const tokenPrefixes = matchedPrefixes.filter((p) => !p.includes(" "));
  if (norm.includes(".vibecode-vault") || norm.includes("holdout") || tokenPrefixes.length > 0) {
    out = out.replace(TOKEN_RE, (tok) => {
      const normTok = fastLowerSlash(tok);
      if (normTok.includes(".vibecode-vault")) return "[REDACTED_VAULT]";
      if (
        normTok.includes("holdout") &&
        ((normTok.includes("/") && hasVaultOrHoldoutSegment(tok)) || HOLDOUT_TOKEN_RE.test(tok))
      ) {
        return "[REDACTED_VAULT]";
      }
      for (const prefix of tokenPrefixes) {
        if (normTok.includes(prefix)) return "[REDACTED_VAULT]";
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
  return out.length >= 15 ? out.replace(STANDALONE_API_KEY_RE, "[REDACTED]") : out;
}

/** Redacts text, strips escapes, collapses whitespace to a single line, and optionally bounds length. */
export function sanitizeSingleLine(text: string, maxChars?: number): string {
  const stripped = stripTerminalEscapes(String(text ?? "")).trim();
  if (!stripped) return "";
  const hasMax = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0;
  const limit = hasMax ? Math.floor(maxChars) : 0;
  const bufLimit = hasMax ? Math.max(limit + 256, 65_536) : 0;
  const bounded = hasMax && stripped.length > bufLimit ? stripped.slice(0, bufLimit) : stripped;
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

function collectVaultRoots(): string[] {
  const roots: string[] = [];
  const addRoot = (raw: string): void => {
    if (isTrivialVaultPath(raw)) return;
    const abs = path.resolve(raw);
    if (abs === path.parse(abs).root) return;
    roots.push(abs);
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
  if (envVault && !isTrivialVaultPath(envVault)) addRoot(envVault);
  return roots;
}

function resolvePathViaExistingAncestor(absPath: string): string | null {
  let probe = absPath;
  const trailing: string[] = [];
  for (let steps = 0; steps < 64; steps++) {
    try {
      if (fs.existsSync(probe)) {
        const realAncestor = fs.realpathSync(probe);
        return trailing.length > 0 ? path.join(realAncestor, ...trailing.reverse()) : realAncestor;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    trailing.push(path.basename(probe));
    probe = parent;
  }
  return null;
}

/**
 * Returns true if `targetPath` (or its `realpathSync` / ancestor / symlink target) refers
 * to a vault/holdout path or lies inside `VIBECODE_VAULT_DIR` or `~/.vibecode-vault`.
 */
export function isInsideVaultDirectory(targetPath: string): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  const trimmed = targetPath.trim();
  if (UNSAFE_PATH_CONTROL_RE.test(trimmed)) return false;
  if (hasVaultOrHoldoutSegment(trimmed)) return true;

  const normalizedTarget =
    process.platform === "win32" && trimmed.startsWith("\\\\?\\")
      ? trimmed.slice(4)
      : trimmed;
  const resolved = path.resolve(normalizedTarget);
  const candidates = new Set<string>([resolved]);

  const viaAncestor = resolvePathViaExistingAncestor(resolved);
  if (viaAncestor) {
    if (hasVaultOrHoldoutSegment(viaAncestor)) return true;
    candidates.add(viaAncestor);
  }

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(resolved);
      const resolvedLink = path.resolve(path.dirname(resolved), linkTarget);
      if (hasVaultOrHoldoutSegment(resolvedLink)) return true;
      candidates.add(resolvedLink);
      const linkViaAncestor = resolvePathViaExistingAncestor(resolvedLink);
      if (linkViaAncestor) {
        if (hasVaultOrHoldoutSegment(linkViaAncestor)) return true;
        candidates.add(linkViaAncestor);
      }
    }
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
