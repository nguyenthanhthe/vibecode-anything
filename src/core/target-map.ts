/**
 * Multi-domain target resolution and secret-safe runtime workflow variables.
 */

import { VibecodeError } from "./errors.js";
import { VALID_DOMAINS } from "./schema.js";
import { redactSensitiveText } from "./security.js";
import type { Domain, Invariant } from "./types.js";

export type TargetMap = Partial<Record<Domain, string>>;

export const MAX_RUNTIME_VARS = 64;
export const MAX_RUNTIME_VAR_VALUE_CHARS = 16_384;
export const RUNTIME_VAR_ENV_PREFIX = "VIBECODE_VAR_";

const REDACTED_VAR_TOKEN = "[REDACTED_VAR]";
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
// eslint-disable-next-line no-control-regex
const TARGET_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const RUNTIME_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALID_DOMAIN_LIST = [...VALID_DOMAINS].join(", ");

const byLengthDesc = (a: string, b: string): number =>
  b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);

function configError(message: string, details?: unknown): VibecodeError {
  return new VibecodeError("CONFIG_INVALID", message, details !== undefined ? { details } : {});
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineOwn(obj: Record<string, unknown>, key: string, value: string): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function validateDomainKey(key: string): Domain {
  if (FORBIDDEN_KEYS.has(key) || !VALID_DOMAINS.has(key)) {
    throw configError(
      `Invalid target domain ${JSON.stringify(key)}: expected one of ${VALID_DOMAIN_LIST}.`,
      { domain: key, validDomains: [...VALID_DOMAINS] }
    );
  }
  return key as Domain;
}

function validateTargetValue(domain: Domain, value: unknown): string {
  if (typeof value !== "string") throw configError(`Invalid target for domain "${domain}": expected a non-empty string.`, { domain });
  if (TARGET_CONTROL_CHARS_RE.test(value)) throw configError(`Invalid target for domain "${domain}": control characters are not allowed.`, { domain });
  const trimmed = value.trim();
  if (!trimmed) throw configError(`Invalid target for domain "${domain}": target must not be empty.`, { domain });
  return trimmed;
}

function validateVarName(name: string, source: string): void {
  if (!name || FORBIDDEN_KEYS.has(name) || !RUNTIME_VAR_NAME_RE.test(name)) {
    throw configError(
      `Invalid runtime variable name ${JSON.stringify(name)} in ${source}: must match /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.`,
      { name, source }
    );
  }
}

function validateVarValue(name: string, value: unknown): string {
  if (typeof value !== "string") throw configError(`Invalid runtime variable "${name}": value must be a string.`, { name });
  if (value.includes("\0")) throw configError(`Invalid runtime variable "${name}": NUL bytes are not allowed.`, { name });
  if (value.length > MAX_RUNTIME_VAR_VALUE_CHARS) {
    throw configError(`Runtime variable "${name}" exceeds maximum length of ${MAX_RUNTIME_VAR_VALUE_CHARS} characters.`, {
      name,
      maxChars: MAX_RUNTIME_VAR_VALUE_CHARS
    });
  }
  return value;
}

function setRuntimeVar(out: Record<string, string>, name: string, value: string, state: { count: number }): void {
  if (!Object.prototype.hasOwnProperty.call(out, name)) {
    if (state.count >= MAX_RUNTIME_VARS) {
      throw configError(`Too many runtime variables: maximum allowed is ${MAX_RUNTIME_VARS}.`, { maxVars: MAX_RUNTIME_VARS });
    }
    state.count++;
  }
  defineOwn(out, name, value);
}

/** Infer a valid Domain for an invariant from its explicit domain or invariant type. */
export function inferDomainForInvariant(invariant: Partial<Pick<Invariant, "domain" | "type">>): Domain {
  if (typeof invariant?.domain === "string" && VALID_DOMAINS.has(invariant.domain)) {
    return invariant.domain as Domain;
  }
  const type = typeof invariant?.type === "string" ? invariant.type.trim() : "";
  if (type === "command") return "cli";
  if (type === "http" || type === "http_workflow" || type === "http_stream" || type === "ws_protocol") return "api";
  if (type.startsWith("web_")) return "web";
  if (type.startsWith("image_")) return "image";
  if (type.startsWith("video_")) return "video";
  if (type === "repo_exports") return "repo";
  return "cli";
}

/** Validate a plain object mapping valid domains to non-empty target strings. */
export function validateTargetMapObject(raw: unknown): TargetMap {
  if (!isPlainRecord(raw)) {
    throw configError("Target map must be a plain object mapping domains to non-empty target strings.");
  }
  const out: TargetMap = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    const domain = validateDomainKey(key);
    defineOwn(out as Record<string, unknown>, domain, validateTargetValue(domain, raw[key]));
  }
  return out;
}

/** Parse repeatable "<domain>=<target>" or JSON object target map entries. */
export function parseTargetMapEntries(rawEntries: readonly string[]): TargetMap {
  if (!Array.isArray(rawEntries)) throw configError("Target map entries must be an array of strings.");
  const out: TargetMap = {};
  for (const entry of rawEntries) {
    if (typeof entry !== "string") throw configError("Each target map entry must be a string.");
    const trimmed = entry.trim();
    if (!trimmed) throw configError("Target map entry must not be empty.");
    if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw configError(`Invalid JSON target map entry: ${err instanceof Error ? err.message : String(err)}`);
      }
      const validated = validateTargetMapObject(parsed);
      for (const key of Object.keys(validated)) {
        defineOwn(out as Record<string, unknown>, key, validated[key as Domain]!);
      }
      continue;
    }
    if (TARGET_CONTROL_CHARS_RE.test(entry)) throw configError("Target map entry must not contain control characters.");
    const eqIdx = entry.indexOf("=");
    if (eqIdx === -1) throw configError('Invalid target map entry: expected "<domain>=<target>" or a JSON object.');
    const domain = validateDomainKey(entry.slice(0, eqIdx).trim());
    defineOwn(out as Record<string, unknown>, domain, validateTargetValue(domain, entry.slice(eqIdx + 1)));
  }
  return out;
}

/** Resolve the execution target for an invariant using domain-specific overrides or fallback target. */
export function resolveTargetForInvariant(
  invariant: Partial<Pick<Invariant, "domain" | "type">>,
  ctx?: { target?: string; targets?: TargetMap }
): string | undefined {
  if (!ctx) return undefined;
  const domain = inferDomainForInvariant(invariant);
  const targets = ctx.targets;
  if (targets && typeof targets === "object" && Object.prototype.hasOwnProperty.call(targets, domain)) {
    const mapped = targets[domain];
    if (typeof mapped === "string" && mapped.trim().length > 0) return mapped;
  }
  return typeof ctx.target === "string" && ctx.target.trim().length > 0 ? ctx.target : undefined;
}

/** Validate a plain object of runtime workflow variables (for SDK/MCP inputs). */
export function validateRuntimeVarsObject(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) {
    throw configError("Runtime variables must be a plain object mapping variable names to strings.");
  }
  const out: Record<string, string> = {};
  const state = { count: 0 };
  for (const key of Object.getOwnPropertyNames(raw)) {
    validateVarName(key, "vars object");
    setRuntimeVar(out, key, validateVarValue(key, raw[key]), state);
  }
  return out;
}

/** Parse runtime workflow variables from optional VIBECODE_VAR_* env and repeatable "KEY=VALUE" entries. */
export function parseRuntimeVarEntries(
  rawEntries?: readonly string[],
  env?: Record<string, string | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  const state = { count: 0 };

  if (env !== undefined) {
    if (env === null || typeof env !== "object" || Array.isArray(env)) {
      throw configError("Environment source for runtime variables must be an object.");
    }
    for (const envKey of Object.keys(env)) {
      if (!envKey.startsWith(RUNTIME_VAR_ENV_PREFIX)) continue;
      const rawVal = env[envKey];
      if (rawVal === undefined) continue;
      const name = envKey.slice(RUNTIME_VAR_ENV_PREFIX.length);
      validateVarName(name, `env ${envKey}`);
      setRuntimeVar(out, name, validateVarValue(name, rawVal), state);
    }
  }

  if (rawEntries !== undefined) {
    if (!Array.isArray(rawEntries)) throw configError("Runtime variable entries must be an array of strings.");
    for (const entry of rawEntries) {
      if (typeof entry !== "string") throw configError("Each runtime variable entry must be a string.");
      const eqIdx = entry.indexOf("=");
      if (eqIdx === -1) throw configError('Invalid runtime variable entry: expected "KEY=VALUE".');
      const name = entry.slice(0, eqIdx);
      validateVarName(name, "entry");
      setRuntimeVar(out, name, validateVarValue(name, entry.slice(eqIdx + 1)), state);
    }
  }
  return out;
}

/** Return a new vars object where runtimeVars override contractVars without mutating inputs. */
export function mergeRuntimeVars(
  contractVars?: Record<string, string>,
  runtimeVars?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [contractVars, runtimeVars]) {
    if (!source || typeof source !== "object") continue;
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const value = source[key];
      if (typeof value === "string") defineOwn(out, key, value);
    }
  }
  return out;
}

/** Collect unique non-trivial runtime var values (length >= 4) sorted longest-first for scrubbing. */
export function collectRuntimeSecretValues(vars?: Record<string, string>): string[] {
  if (!vars || typeof vars !== "object") return [];
  const unique = new Set<string>();
  for (const key of Object.keys(vars)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const value = vars[key];
    if (typeof value === "string" && value.length >= 4 && value.trim().length > 0) unique.add(value);
  }
  return [...unique].sort(byLengthDesc);
}

/** Scrub runtime var values (raw & URL-encoded) in O(N) time, then apply standard secret/vault redaction. */
export function redactRuntimeVars(text: string, vars?: Record<string, string>): string {
  let out = String(text ?? "");
  if (!out) return "";

  const baseValues = collectRuntimeSecretValues(vars);
  if (baseValues.length > 0) {
    const needleSet = new Set<string>();
    for (const val of baseValues) {
      needleSet.add(val);
      try {
        const encoded = encodeURIComponent(val);
        if (encoded !== val && encoded.length >= 4) needleSet.add(encoded);
      } catch {
        // Ignore lone UTF-16 surrogates that cannot be URI-encoded; raw form is still scrubbed.
      }
    }
    const needles = [...needleSet].sort(byLengthDesc);
    const needsSentinel = needles.some((n) => REDACTED_VAR_TOKEN.includes(n));
    let replacement = REDACTED_VAR_TOKEN;
    if (needsSentinel) {
      replacement = ["\x00\x01\x02", "\x00\x02\x01", "\x01\x02\x03"].find((s) => !out.includes(s)) ?? "\x00\x01";
      while (out.includes(replacement) || needles.some((n) => replacement.includes(n))) {
        replacement += String.fromCharCode(1 + (replacement.length % 6));
      }
    }
    let replaced = false;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join(replacement);
        replaced = true;
      }
    }
    if (needsSentinel && replaced) out = out.split(replacement).join(REDACTED_VAR_TOKEN);
  }
  return redactSensitiveText(out);
}
