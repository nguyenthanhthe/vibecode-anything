/**
 * Multi-domain target resolution and secret-safe runtime workflow variables.
 */

import { VibecodeError } from "./errors.js";
import {
  VALID_DOMAINS,
  defineOwnProp,
  isForbiddenObjectKey,
  redactSecretSpans,
  redactSensitiveText,
  safeReadPlainObject,
  stripTerminalEscapes
} from "./security.js";
import type { Domain, Invariant } from "./types.js";

export type TargetMap = Partial<Record<Domain, string>>;

export const MAX_RUNTIME_VARS = 64;
export const MAX_RUNTIME_VAR_VALUE_CHARS = 16_384;
export const RUNTIME_VAR_ENV_PREFIX = "VIBECODE_VAR_";

const REDACTED_VAR_TOKEN = "[REDACTED_VAR]";
// C0/DEL/C1 controls, Unicode line separators, and bidi overrides (Trojan Source spoofing of targets in reports).
// eslint-disable-next-line no-control-regex
const TARGET_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// Runtime var values may be multi-line (PEM keys) but must not carry other C0 controls such as ANSI escapes.
// eslint-disable-next-line no-control-regex
const VAR_VALUE_CONTROL_CHARS_RE = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const RUNTIME_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALID_DOMAIN_LIST = [...VALID_DOMAINS].join(", ");

const byLengthDesc = (a: string, b: string): number =>
  b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);

function configError(message: string, details?: unknown): VibecodeError {
  return new VibecodeError("CONFIG_INVALID", message, details !== undefined ? { details } : {});
}

/** Read own data properties of a plain object exactly once, rejecting getters and converting hostile Proxy trap errors. */
function ownDataEntries(raw: unknown, notPlainMessage: string): Array<[string, unknown]> {
  const res = safeReadPlainObject(raw, "object", {
    forbiddenKeyPolicy: "keep",
    includeNonEnumerable: true
  });
  if (!res.ok) {
    if (res.kind === "accessor") {
      throw configError(
        `Accessor property ${JSON.stringify(res.key ?? "")} is not allowed; use plain data properties.`,
        { key: res.key }
      );
    }
    if (res.kind === "proxy_error") {
      throw configError(`${notPlainMessage} (${res.error})`);
    }
    throw configError(notPlainMessage);
  }
  return [...res.entries.entries()];
}

/** Own enumerable string data properties (accessors skipped so merge and redaction always see the same values). */
function stringDataEntries(source: unknown): Array<[string, string]> {
  if (!source || typeof source !== "object") return [];
  const out: Array<[string, string]> = [];
  for (const key of Object.keys(source)) {
    if (isForbiddenObjectKey(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(source, key);
    if (desc && "value" in desc && typeof desc.value === "string") out.push([key, desc.value]);
  }
  return out;
}

function validateDomainKey(key: string): Domain {
  if (isForbiddenObjectKey(key) || !VALID_DOMAINS.has(key)) {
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
  if (!name || isForbiddenObjectKey(name) || !RUNTIME_VAR_NAME_RE.test(name)) {
    throw configError(
      `Invalid runtime variable name ${JSON.stringify(name)} in ${source}: must match /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.`,
      { name, source }
    );
  }
}

function validateVarValue(name: string, value: unknown): string {
  if (typeof value !== "string") throw configError(`Invalid runtime variable "${name}": value must be a string.`, { name });
  if (value.includes("\0")) throw configError(`Invalid runtime variable "${name}": NUL bytes are not allowed.`, { name });
  if (VAR_VALUE_CONTROL_CHARS_RE.test(value)) throw configError(`Invalid runtime variable "${name}": control characters are not allowed.`, { name });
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
  defineOwnProp(out, name, value);
}

/** Infer a valid Domain for an invariant from its explicit domain or invariant type. */
export function inferDomainForInvariant(invariant: Partial<Pick<Invariant, "domain" | "type">>): Domain {
  if (typeof invariant?.domain === "string" && VALID_DOMAINS.has(invariant.domain)) {
    return invariant.domain as Domain;
  }
  const type = typeof invariant?.type === "string" ? invariant.type.trim() : "";
  if (type === "command") return "cli";
  if (type === "http" || type === "http_workflow" || type === "http_stream" || type === "ws_protocol" || type === "perf_budget") return "api";
  if (type.startsWith("web_")) return "web";
  if (type.startsWith("image_")) return "image";
  if (type.startsWith("video_")) return "video";
  if (type === "repo_exports") return "repo";
  if (type === "mcp_protocol" || type.startsWith("mcp_")) return "mcp";
  return "cli";
}

/** Validate a plain object mapping valid domains to non-empty target strings. */
export function validateTargetMapObject(raw: unknown): TargetMap {
  const entries = ownDataEntries(raw, "Target map must be a plain object mapping domains to non-empty target strings.");
  const out: TargetMap = {};
  for (const [key, value] of entries) {
    const domain = validateDomainKey(key);
    defineOwnProp(out as Record<string, unknown>, domain, validateTargetValue(domain, value));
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
        defineOwnProp(out as Record<string, unknown>, key, validated[key as Domain]!);
      }
      continue;
    }
    if (TARGET_CONTROL_CHARS_RE.test(entry)) throw configError("Target map entry must not contain control characters.");
    const eqIdx = entry.indexOf("=");
    if (eqIdx === -1) throw configError('Invalid target map entry: expected "<domain>=<target>" or a JSON object.');
    const domain = validateDomainKey(entry.slice(0, eqIdx).trim());
    defineOwnProp(out as Record<string, unknown>, domain, validateTargetValue(domain, entry.slice(eqIdx + 1)));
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
  const entries = ownDataEntries(raw, "Runtime variables must be a plain object mapping variable names to strings.");
  const out: Record<string, string> = {};
  const state = { count: 0 };
  for (const [key, value] of entries) {
    validateVarName(key, "vars object");
    setRuntimeVar(out, key, validateVarValue(key, value), state);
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
    for (const [key, value] of stringDataEntries(source)) defineOwnProp(out, key, value);
  }
  return out;
}

/** Collect unique non-trivial runtime var values (length >= 4) sorted longest-first for scrubbing. */
export function collectRuntimeSecretValues(vars?: Record<string, string>): string[] {
  const unique = new Set<string>();
  for (const [, value] of stringDataEntries(vars)) {
    if (value.length >= 4 && value.trim().length > 0) unique.add(value);
  }
  return [...unique].sort(byLengthDesc);
}

/**
 * Scrub runtime var values (raw & encoded) in O(N) per needle, then apply standard secret/vault redaction.
 * All needles are located in the ORIGINAL text and their spans unioned before any replacement, so a
 * replacement token can never be re-matched (sentinel collisions such as a var equal to "REDACTED") and
 * overlapping/prefix-colliding secrets (e.g. "supersecret" + "supersecret_admin") never leave fragments.
 */
export function redactRuntimeVars(text: string, vars?: Record<string, string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";

  const baseValues = collectRuntimeSecretValues(vars);
  if (baseValues.length === 0) return redactSensitiveText(raw);

  // If any var value itself contains stripped control/escape chars, match raw spans first so
  // control-char values are explicitly marked [REDACTED_VAR] before terminal-escape stripping
  // reassembles ANSI-split secrets for the main pass.
  const hasControlVar = baseValues.some((v) => stripTerminalEscapes(v) !== v);
  const preScrubbed = hasControlVar ? redactSecretSpans(raw, baseValues, REDACTED_VAR_TOKEN) : raw;
  const cleaned = stripTerminalEscapes(preScrubbed);
  if (!cleaned) return "";
  return redactSensitiveText(redactSecretSpans(cleaned, baseValues, REDACTED_VAR_TOKEN));
}
