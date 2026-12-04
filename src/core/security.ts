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
  /(?<![A-Za-z0-9])(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}|whsec_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?![A-Za-z0-9])/g;
const ENCODED_URL_USERINFO_RE =
  /(\b[a-z][a-z0-9+.-]{0,24}%3[aA]%2[fF]%2[fF])([^\s"'`<>/?#@]{1,512})(%40)/gi;
const ENCODED_QUERY_PARAM_RE =
  /((?:%3[fF]|%26|[?&])(?:access(?:[_-]|%5[fF])?token|id(?:[_-]|%5[fF])?token|refresh(?:[_-]|%5[fF])?token|auth(?:[_-]|%5[fF])?token|token|api(?:[_-]|%5[fF])?key|apikey|key|x(?:[-_]|%5[fF])api(?:[-_]|%5[fF])key|x(?:[-_]|%5[fF])auth(?:[-_]|%5[fF])token|secret|client(?:[_-]|%5[fF])?secret|password|passwd|auth|jwt|session(?:[_-]|%5[fF])?id|sig|signature|private(?:[_-]|%5[fF])?key)%3[dD])([^\s"'`<>&#]+)/gi;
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

function redactEncodedVaultPrefixes(text: string, vaultPrefixes: readonly string[]): string {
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
      out += current.slice(cursor, idx) + "[REDACTED_VAULT]";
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

function redactPercentEncoded(text: string, vaultPrefixes: readonly string[]): string {
  let out = redactEncodedVaultPrefixes(text, vaultPrefixes);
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
      return "[REDACTED_VAULT]";
    }
    for (const prefix of vaultPrefixes) {
      if (normDec.includes(prefix) || normDecForm.includes(prefix)) return "[REDACTED_VAULT]";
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
  if (!rawEnvVault) cachedVault = null;
  const hasPercent = out.includes("%");
  const needsVaultCheck =
    rawEnvVault.length > 0 &&
    (norm.includes("/") || hasPercent || (!rawEnvVault.includes("/") && !rawEnvVault.includes("\\")));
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
      out = redactSpacedVaultPrefixes(out, spaced);
      norm = fastLowerSlash(out);
    }
  }

  if (norm.includes("vibecode_vault_dir")) {
    out = out.replace(VAULT_ENV_ASSIGN_RE, "$1[REDACTED_VAULT]");
    norm = fastLowerSlash(out);
  }

  const tokenPrefixes = matchedPrefixes.filter((p) => !p.includes(" ")).map(fastLowerSlash);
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
  if (out.includes("%")) {
    out = redactPercentEncoded(out, vaultPrefixes);
  }
  return out.length >= 15 ? out.replace(STANDALONE_API_KEY_RE, "[REDACTED]") : out;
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
