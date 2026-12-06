/**
 * Zero-dependency contract security & quality auditor for `vibecode-anything lint`.
 *
 * Audits `.vibecode/contract.json` for schema validity, secret/vault leaks,
 * inline holdouts, duplicate IDs/probes, weak assertions, soft-only gates,
 * and slice graph integrity without ever echoing raw secret literals.
 */

import { validateContract } from "./schema.js";
import { validateContractFixtures } from "./fixtures.js";
import {
  ANSI,
  isRecordSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactSensitiveText,
  styleAnsi
} from "./security.js";

export type LintSeverity = "error" | "warn";

export interface ContractLintIssue {
  code: string;
  severity: LintSeverity;
  path: string;
  message: string;
  suggestion?: string;
}

export interface ContractLintOptions {
  strict?: boolean;
}

export interface ContractLintReport {
  ok: boolean;
  strict: boolean;
  exitCode: number;
  summary: {
    invariants: number;
    hard: number;
    soft: number;
    errors: number;
    warnings: number;
  };
  issues: ContractLintIssue[];
}

export interface FormatPrettyLintOptions {
  color?: boolean;
}

const MAX_WALK_DEPTH = 32;

const SAFE_PLACEHOLDER_RE = /^\[REDACTED[^\]]*\]$/i;
const SAFE_TEMPLATE_RE = /^\{\{[^{}]+\}\}$/;
const SAFE_AUTH_SCHEME_PLACEHOLDER_RE =
  /^(?:Bearer|Basic|Token|ApiKey|Digest)\s+(?:\[REDACTED[^\]]*\]|\{\{[^{}]+\}\})$/i;

const URL_BASIC_AUTH_RE = /\b[a-z][a-z0-9+.-]*:\/\/([^:@\s"'`<>\/]+):([^@\s"'`<>\/]+)@/gi;
const QUERY_PARAM_RE = /(?:[?&])([A-Za-z0-9_.-]+)=([^&#\s"'`<>]+)/g;
const BEARER_TOKEN_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{6,})/gi;
const COOKIE_STRING_RE =
  /(?:^|[\s"'`{,;(\[])["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?([^\r\n"'`}]+)/gi;
const INLINE_SENSITIVE_HEADER_LINE_RE =
  /^\s*(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)\s*:\s*(.+)$/i;

const VAULT_DIR_RE = /\.vibecode-vault\b/i;
const HOLDOUTS_FILE_RE = /\bholdouts\.json\b/i;
const HOLDOUT_SHARD_RE = /\bholdout-[A-Za-z0-9._-]+\.json\b/i;

// Defense-in-depth sanitizer for messages originating from schema validation or external callers.
const SANITIZE_VAULT_DIR_RE = /[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const SANITIZE_VAULT_FILE_RE = /[^\s"'`<>()[\]{}]*holdouts?(?:-[A-Za-z0-9._-]+)?\.json/gi;
const SANITIZE_URL_AUTH_RE = /([a-z][a-z0-9+.-]*:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const SANITIZE_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi;
const SANITIZE_COOKIE_RE = /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|AUTH_HEADER|AUTHORIZATION|COOKIE)(?:$|_)/i;
// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function isObject(value: unknown): value is Record<string, unknown> {
  return isRecordSafe(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}

function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length > 0;
}

function formatPropPath(base: string, key: string): string {
  return /^[A-Za-z0-9_$-]+$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isSafePlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (SAFE_PLACEHOLDER_RE.test(trimmed)) return true;
  if (SAFE_TEMPLATE_RE.test(trimmed)) return true;
  if (SAFE_AUTH_SCHEME_PLACEHOLDER_RE.test(trimmed)) return true;
  return false;
}

function isSafeCookieValue(raw: string): boolean {
  const trimmed = raw.trim();
  return isSafePlaceholder(trimmed) || trimmed.toUpperCase().startsWith("[REDACTED");
}

function sanitizeText(text: string): string {
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(SANITIZE_VAULT_DIR_RE, "[REDACTED_VAULT]")
    .replace(SANITIZE_VAULT_FILE_RE, "[REDACTED_VAULT]")
    .replace(SANITIZE_URL_AUTH_RE, "$1[REDACTED]$3")
    .replace(QUERY_PARAM_RE, (match, key: string, rawVal: string) => {
      if (!isSensitiveQueryParamName(key)) return match;
      const decoded = safeDecodeURIComponent(rawVal);
      if (isSafePlaceholder(rawVal) || isSafePlaceholder(decoded)) return match;
      return `${match[0]}${key}=[REDACTED]`;
    })
    .replace(SANITIZE_COOKIE_RE, (match, prefix: string, rawVal: string) => {
      if (isSafeCookieValue(rawVal)) return match;
      return `${prefix}[REDACTED]`;
    })
    .replace(SANITIZE_BEARER_RE, "$1[REDACTED]");
}

function sanitizeLine(text: string): string {
  return sanitizeText(text).replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : String(value);
  if (typeof value === "undefined") return "undefined";
  if (Array.isArray(value)) {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const parts = value.map((item) => (item === undefined ? "null" : canonicalJson(item, seen)));
    seen.delete(value);
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (obj[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(obj[key], seen)}`);
    }
    seen.delete(value);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function scanStringForSecrets(
  value: string,
  path: string,
  issues: ContractLintIssue[],
  options: { allowInlineHeaderLine?: boolean; skipRawBearerAndCookie?: boolean } = {}
): void {
  if (!value) return;

  // 1. Exposed vault / holdout paths
  if (VAULT_DIR_RE.test(value) || HOLDOUTS_FILE_RE.test(value) || HOLDOUT_SHARD_RE.test(value)) {
    issues.push({
      code: "SECRET_EXPOSED",
      severity: "error",
      path,
      message: "Exposed holdout vault path reference detected in contract.",
      suggestion: "Remove holdout vault file paths from the visible contract so agents cannot locate holdouts."
    });
  }

  // 2. URL basic-auth credentials (e.g. https://user:pass@host)
  URL_BASIC_AUTH_RE.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  let reportedBasicAuth = false;
  while ((urlMatch = URL_BASIC_AUTH_RE.exec(value)) !== null) {
    const rawPass = urlMatch[2] ?? "";
    const decodedPass = safeDecodeURIComponent(rawPass);
    if (!isSafePlaceholder(rawPass) && !isSafePlaceholder(decodedPass)) {
      if (!reportedBasicAuth) {
        reportedBasicAuth = true;
        issues.push({
          code: "SECRET_EXPOSED",
          severity: "error",
          path,
          message: "URL contains embedded basic-auth credentials.",
          suggestion: "Strip credentials from URLs and inject auth at runtime via environment variables."
        });
      }
    }
  }

  // 3. Sensitive query parameters in URLs/paths
  QUERY_PARAM_RE.lastIndex = 0;
  let queryMatch: RegExpExecArray | null;
  const reportedQueryKeys = new Set<string>();
  while ((queryMatch = QUERY_PARAM_RE.exec(value)) !== null) {
    const paramKey = queryMatch[1] ?? "";
    const rawVal = queryMatch[2] ?? "";
    if (!paramKey || !isSensitiveQueryParamName(paramKey)) continue;
    const decodedVal = safeDecodeURIComponent(rawVal);
    if (isSafePlaceholder(rawVal) || isSafePlaceholder(decodedVal)) continue;
    const normKey = paramKey.toLowerCase();
    if (reportedQueryKeys.has(normKey)) continue;
    reportedQueryKeys.add(normKey);
    issues.push({
      code: "SECRET_EXPOSED",
      severity: "error",
      path,
      message: `Sensitive query parameter "${paramKey}" contains an unredacted value.`,
      suggestion: `Remove "${paramKey}" or replace its value with "[REDACTED]" or a "{{...}}" placeholder.`
    });
  }

  if (options.skipRawBearerAndCookie) return;

  // 4. Optional single-line header argument (e.g. CLI `-H "X-Api-Key: secret"`)
  if (options.allowInlineHeaderLine) {
    const headerLineMatch = INLINE_SENSITIVE_HEADER_LINE_RE.exec(value);
    if (headerLineMatch) {
      const headerName = headerLineMatch[1];
      const headerVal = headerLineMatch[2];
      if (!isSafePlaceholder(headerVal)) {
        issues.push({
          code: "SECRET_EXPOSED",
          severity: "error",
          path,
          message: `Sensitive HTTP header "${headerName}" contains an unredacted value.`,
          suggestion: `Replace the "${headerName}" value with "[REDACTED]" or a "{{...}}" template placeholder.`
        });
        return;
      }
      return;
    }
  }

  // 5. Raw Bearer tokens
  BEARER_TOKEN_RE.lastIndex = 0;
  let bearerMatch: RegExpExecArray | null;
  let reportedBearer = false;
  while ((bearerMatch = BEARER_TOKEN_RE.exec(value)) !== null) {
    const token = bearerMatch[1] ?? "";
    if (isSafePlaceholder(token)) continue;
    if (!reportedBearer) {
      reportedBearer = true;
      issues.push({
        code: "SECRET_EXPOSED",
        severity: "error",
        path,
        message: "Unredacted Bearer token detected in contract string.",
        suggestion: 'Replace the token with "Bearer [REDACTED]" or a "{{...}}" template placeholder.'
      });
    }
  }

  // 6. Raw Cookie / Set-Cookie strings
  COOKIE_STRING_RE.lastIndex = 0;
  let cookieMatch: RegExpExecArray | null;
  let reportedCookie = false;
  while ((cookieMatch = COOKIE_STRING_RE.exec(value)) !== null) {
    const cookieVal = (cookieMatch[1] ?? "").trim();
    if (isSafeCookieValue(cookieVal)) continue;
    if (!reportedCookie) {
      reportedCookie = true;
      issues.push({
        code: "SECRET_EXPOSED",
        severity: "error",
        path,
        message: "Unredacted Cookie value detected in contract string.",
        suggestion: 'Replace the cookie value with "[REDACTED]" or a "{{...}}" template placeholder.'
      });
    }
  }
}

function scanValueForSecrets(
  value: unknown,
  path: string,
  issues: ContractLintIssue[],
  seen: WeakSet<object>,
  depth = 0,
  context: { inHeaders?: boolean; inQuery?: boolean; inArgs?: boolean; inEnv?: boolean; inVars?: boolean } = {}
): void {
  if (depth > MAX_WALK_DEPTH || value === null || value === undefined) return;

  if (typeof value === "string") {
    scanStringForSecrets(value, path, issues, { allowInlineHeaderLine: context.inArgs === true });
    return;
  }

  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanValueForSecrets(value[i], `${path}[${i}]`, issues, seen, depth + 1, {
        inArgs: context.inArgs
      });
    }
    seen.delete(value);
    return;
  }

  const obj = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(obj)) {
    const childPath = formatPropPath(path, key);

    if (context.inHeaders && isSensitiveHeaderName(key)) {
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        const strVal = String(entry);
        if (strVal.trim().length > 0 && !isSafePlaceholder(strVal)) {
          issues.push({
            code: "SECRET_EXPOSED",
            severity: "error",
            path: childPath,
            message: `Sensitive HTTP header "${key}" contains an unredacted value.`,
            suggestion: `Remove header "${key}" or replace its value with "[REDACTED]" or a "{{...}}" placeholder.`
          });
          // Still check for vault path leaks in this string without double-reporting Bearer/Cookie.
          if (typeof entry === "string") {
            scanStringForSecrets(entry, childPath, issues, { skipRawBearerAndCookie: true });
          }
          continue;
        }
      }
    }

    if (context.inQuery && isSensitiveQueryParamName(key)) {
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        const strVal = String(entry);
        if (strVal.trim().length > 0 && !isSafePlaceholder(strVal)) {
          issues.push({
            code: "SECRET_EXPOSED",
            severity: "error",
            path: childPath,
            message: `Sensitive query parameter "${key}" contains an unredacted value.`,
            suggestion: `Remove query parameter "${key}" or replace its value with "[REDACTED]" or a "{{...}}" placeholder.`
          });
          continue;
        }
      }
    }

    if (context.inEnv && (SENSITIVE_ENV_KEY_RE.test(key) || isSensitiveHeaderName(key) || isSensitiveQueryParamName(key))) {
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        const strVal = String(entry);
        if (strVal.trim().length > 0 && !isSafePlaceholder(strVal)) {
          issues.push({
            code: "SECRET_EXPOSED",
            severity: "error",
            path: childPath,
            message: `Sensitive environment variable "${sanitizeLine(key)}" contains an unredacted value.`,
            suggestion: `Remove "${sanitizeLine(key)}" from input.env or replace its value with "[REDACTED]" or a "{{...}}" placeholder.`
          });
          if (typeof entry === "string") {
            scanStringForSecrets(entry, childPath, issues, { skipRawBearerAndCookie: true });
          }
          continue;
        }
      }
    }

    if (
      context.inVars &&
      (isSensitiveKeyName(key) ||
        SENSITIVE_ENV_KEY_RE.test(key) ||
        isSensitiveHeaderName(key) ||
        isSensitiveQueryParamName(key))
    ) {
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        const strVal = String(entry);
        if (strVal.trim().length > 0 && !isSafePlaceholder(strVal)) {
          issues.push({
            code: "SECRET_EXPOSED",
            severity: "error",
            path: childPath,
            message: `Sensitive workflow variable "${sanitizeLine(key)}" contains an unredacted value.`,
            suggestion: `Remove "${sanitizeLine(key)}" from input.vars or replace its value with "[REDACTED]" or a "{{...}}" placeholder.`
          });
          if (typeof entry === "string") {
            scanStringForSecrets(entry, childPath, issues, { skipRawBearerAndCookie: true });
          }
          continue;
        }
      }
    }

    const lowerKey = key.toLowerCase();
    scanValueForSecrets(entry, childPath, issues, seen, depth + 1, {
      inHeaders: lowerKey === "headers",
      inQuery: lowerKey === "query",
      inArgs: lowerKey === "args",
      inEnv: lowerKey === "env",
      inVars: lowerKey === "vars"
    });
  }

  seen.delete(value);
}

function hasHttpExpectation(expected: Record<string, unknown>): boolean {
  return (
    typeof expected.status === "number" ||
    isNonEmptyArray(expected.status) ||
    isNonEmptyObject(expected.jsonSchema) ||
    expected.jsonSubset !== undefined ||
    isNonEmptyArray(expected.jsonPaths) ||
    isNonEmptyString(expected.bodyContains) ||
    isNonEmptyArray(expected.bodyContains) ||
    typeof expected.bodyExact === "string" ||
    isNonEmptyObject(expected.headers) ||
    typeof expected.maxLatencyMs === "number"
  );
}

function hasStreamEventExpectation(rule: unknown): boolean {
  if (!isObject(rule)) return false;
  return (
    isNonEmptyString(rule.event) ||
    typeof rule.dataExact === "string" ||
    isNonEmptyString(rule.dataContains) ||
    isNonEmptyObject(rule.jsonSchema) ||
    rule.jsonSubset !== undefined ||
    isNonEmptyArray(rule.jsonPaths)
  );
}

function hasMeaningfulAssertion(type: string, expected: Record<string, unknown>, input: Record<string, unknown>): boolean {
  switch (type) {
    case "command":
      return (
        typeof expected.exitCode === "number" ||
        isNonEmptyArray(expected.exitCode) ||
        typeof expected.stdoutExact === "string" ||
        isNonEmptyArray(expected.stdoutContains) ||
        isNonEmptyArray(expected.stdoutNotContains) ||
        isNonEmptyArray(expected.stdoutRegex) ||
        isNonEmptyString(expected.goldenStdout) ||
        typeof expected.stderrExact === "string" ||
        isNonEmptyArray(expected.stderrContains) ||
        isNonEmptyObject(expected.jsonSchema) ||
        expected.jsonSubset !== undefined ||
        isNonEmptyArray(expected.jsonPaths) ||
        Array.isArray(expected.fsEffects)
      );

    case "http":
      return hasHttpExpectation(expected);

    case "http_workflow": {
      if (!isNonEmptyArray(input.steps)) return false;
      const allSteps = [
        ...input.steps,
        ...(Array.isArray(input.finallySteps) ? input.finallySteps : [])
      ];
      return allSteps.some((step) => {
        if (!isObject(step)) return false;
        if (isObject(step.expected) && hasHttpExpectation(step.expected)) return true;
        if (
          isObject(step.poll) &&
          (isNonEmptyArray(step.poll.untilJsonPath) ||
            isNonEmptyString(step.poll.untilBodyContains) ||
            isNonEmptyArray(step.poll.untilBodyContains))
        ) {
          return true;
        }
        if (isObject(step.callback) && isNonEmptyObject(step.callback.hmac)) {
          return true;
        }
        return false;
      });
    }

    case "http_stream":
      return (
        typeof expected.status === "number" ||
        isNonEmptyArray(expected.status) ||
        isNonEmptyObject(expected.headers) ||
        (typeof expected.minEvents === "number" && Number.isFinite(expected.minEvents) && expected.minEvents > 0) ||
        (typeof expected.maxEvents === "number" && Number.isFinite(expected.maxEvents) && expected.maxEvents >= 0) ||
        (typeof expected.maxDurationMs === "number" && Number.isFinite(expected.maxDurationMs) && expected.maxDurationMs > 0) ||
        expected.forbidMalformedEvents === true ||
        hasStreamEventExpectation(expected.terminalEvent) ||
        (Array.isArray(expected.orderedEvents) && expected.orderedEvents.some((ev) => hasStreamEventExpectation(ev)))
      );

    case "ws_protocol": {
      const hasExpectStep =
        Array.isArray(input.steps) &&
        input.steps.some((step) => isObject(step) && step.action === "expect");
      return (
        hasExpectStep ||
        (typeof expected.closeCode === "number" && Number.isFinite(expected.closeCode)) ||
        (typeof expected.maxDurationMs === "number" && Number.isFinite(expected.maxDurationMs) && expected.maxDurationMs > 0)
      );
    }

    case "perf_budget":
      return (
        (typeof expected.maxP50Ms === "number" && Number.isFinite(expected.maxP50Ms) && expected.maxP50Ms >= 0) ||
        (typeof expected.maxP95Ms === "number" && Number.isFinite(expected.maxP95Ms) && expected.maxP95Ms >= 0) ||
        (typeof expected.maxP99Ms === "number" && Number.isFinite(expected.maxP99Ms) && expected.maxP99Ms >= 0) ||
        (typeof expected.maxMeanMs === "number" && Number.isFinite(expected.maxMeanMs) && expected.maxMeanMs >= 0) ||
        (typeof expected.maxDurationMs === "number" && Number.isFinite(expected.maxDurationMs) && expected.maxDurationMs >= 0) ||
        (typeof expected.maxBytes === "number" && Number.isFinite(expected.maxBytes) && expected.maxBytes >= 0) ||
        (typeof expected.minBytes === "number" && Number.isFinite(expected.minBytes) && expected.minBytes >= 0) ||
        typeof expected.status === "number" ||
        isNonEmptyArray(expected.status) ||
        typeof expected.exitCode === "number" ||
        isNonEmptyArray(expected.exitCode)
      );

    case "web_route":
      return (
        typeof expected.status === "number" ||
        isNonEmptyArray(expected.status) ||
        isNonEmptyString(expected.titleContains) ||
        isNonEmptyArray(expected.landmarks) ||
        isNonEmptyArray(expected.interactiveLandmarks) ||
        isNonEmptyString(expected.textContains) ||
        isNonEmptyArray(expected.textContains) ||
        isNonEmptyArray(expected.visibleText) ||
        isNonEmptyArray(expected.hiddenText) ||
        isNonEmptyArray(expected.domAssertions) ||
        isNonEmptyArray(expected.boundingBoxes) ||
        isNonEmptyString(expected.finalUrlIncludes) ||
        typeof expected.maxConsoleErrors === "number" ||
        typeof expected.maxPageErrors === "number" ||
        expected.noConsoleErrors === true ||
        expected.noPageErrors === true ||
        expected.noServerErrors === true ||
        expected.noUncaughtExceptions === true
      );

    case "web_flow":
      return (
        isNonEmptyString(expected.finalUrlIncludes) ||
        isNonEmptyString(expected.titleContains) ||
        isNonEmptyString(expected.textContains) ||
        isNonEmptyArray(expected.textContains) ||
        isNonEmptyArray(expected.visibleText) ||
        isNonEmptyArray(expected.hiddenText) ||
        isNonEmptyArray(expected.domAssertions) ||
        isNonEmptyArray(expected.landmarks) ||
        isNonEmptyArray(expected.interactiveLandmarks) ||
        isNonEmptyArray(expected.networkCalls) ||
        isNonEmptyArray(expected.assertions) ||
        typeof expected.maxConsoleErrors === "number" ||
        typeof expected.maxPageErrors === "number" ||
        expected.noConsoleErrors === true ||
        expected.noPageErrors === true ||
        expected.noUncaughtExceptions === true
      );

    case "web_network":
      return (
        isNonEmptyArray(expected.networkCalls) ||
        typeof expected.status === "number" ||
        isNonEmptyArray(expected.status) ||
        isNonEmptyObject(expected.jsonSchema) ||
        expected.jsonSubset !== undefined ||
        isNonEmptyArray(expected.jsonPaths) ||
        expected.noServerErrors === true
      );

    case "repo_exports":
      return (
        isNonEmptyArray(expected.exports) ||
        typeof expected.exportCount === "number" ||
        isNonEmptyArray(expected.filesPresent) ||
        isNonEmptyArray(expected.assertions)
      );

    case "image_layout":
      return (
        isNonEmptyObject(expected.dimensions) ||
        expected.nonBlank === true ||
        isNonEmptyArray(expected.palette) ||
        isNonEmptyArray(expected.regions) ||
        isNonEmptyArray(expected.typographyHierarchy)
      );

    case "image_perceptual":
      return (
        isNonEmptyString(expected.referenceHash) ||
        isNonEmptyString(input.referenceArtifact) ||
        isNonEmptyObject(expected.dimensions) ||
        expected.nonBlank === true ||
        isNonEmptyArray(expected.palette) ||
        isNonEmptyArray(expected.regions)
      );

    case "video_timeline":
      return (
        isNonEmptyArray(expected.states) ||
        isNonEmptyArray(expected.transitions) ||
        typeof expected.durationMs === "number"
      );

    case "mcp_protocol":
      return (
        isNonEmptyString(expected.protocolVersion) ||
        isNonEmptyArray(expected.protocolVersion) ||
        isNonEmptyArray(expected.capabilities) ||
        isNonEmptyObject(expected.serverInfo) ||
        isNonEmptyArray(expected.tools) ||
        isNonEmptyArray(expected.exactToolNames) ||
        isNonEmptyArray(expected.resources) ||
        isNonEmptyArray(expected.exactResourceUris) ||
        isNonEmptyArray(expected.prompts) ||
        isNonEmptyArray(expected.exactPromptNames) ||
        expected.expectRpcError === true ||
        typeof expected.rpcErrorCode === "number" ||
        isNonEmptyArray(expected.rpcErrorCode) ||
        expected.expectToolIsError === true ||
        expected.allowToolOrRpcError === true ||
        isNonEmptyObject(expected.jsonSchema) ||
        expected.jsonSubset !== undefined ||
        isNonEmptyArray(expected.jsonPaths) ||
        typeof expected.textExact === "string" ||
        isNonEmptyArray(expected.textContains) ||
        expected.mustSurviveAfter === true
      );

    case "plugin_svg_a11y":
    case "plugin_state_file":
      return isNonEmptyObject(expected) || isNonEmptyObject(input);

    default:
      if (type.startsWith("plugin_")) {
        return isNonEmptyObject(expected) || isNonEmptyObject(input);
      }
      return Object.keys(expected).length > 0;
  }
}

const SENSITIVE_UI_FIELD_RE = /password|passwd|secret|token|otp|one-time|pin\b|cvv|cvc|card|ssn|api[_-]?key|credential/i;
const SENSITIVE_STORAGE_KEY_RE = /token|auth|secret|session|password|passwd|cookie|jwt|key|credential|bearer|private/i;

/** Audit web_ui_states checks: empty checks, and literal secrets in trigger.value / storage expectations. */
function auditUiStatesChecks(input: Record<string, unknown>, inputPath: string, invId: string, issues: ContractLintIssue[]): void {
  const checks = input.checks;
  // Empty/missing checks are already reported as SCHEMA_INVALID ("web_ui_states requires a non-empty checks array").
  if (!isNonEmptyArray(checks)) return;
  const alreadyFlagged = (path: string): boolean => issues.some((i) => i.code === "SECRET_EXPOSED" && i.path === path);
  const flagLiteral = (value: unknown, path: string, sensitiveContext: boolean, what: string): void => {
    if (typeof value !== "string" || value.trim().length === 0 || isSafePlaceholder(value)) return;
    if (!sensitiveContext && redactSensitiveText(value) === value) return;
    if (alreadyFlagged(path)) return;
    issues.push({
      code: "SECRET_EXPOSED",
      severity: "error",
      path,
      message: `web_ui_states ${what} in "${sanitizeLine(invId)}" contains a literal secret value.`,
      suggestion: 'Replace the literal with a "{{vars.NAME}}" placeholder and supply it at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
    });
  };
  checks.forEach((check, i) => {
    if (!isObject(check)) return;
    const cp = `${inputPath}.checks[${i}]`;
    if (isObject(check.trigger)) {
      const sel = typeof check.trigger.selector === "string" ? check.trigger.selector : "";
      flagLiteral(check.trigger.value, `${cp}.trigger.value`, SENSITIVE_UI_FIELD_RE.test(sel), "trigger.value");
    }
    const sensitiveKey = check.kind === "storage" && typeof check.key === "string" && SENSITIVE_STORAGE_KEY_RE.test(check.key);
    flagLiteral(check.expectEquals, `${cp}.expectEquals`, sensitiveKey, "expectEquals");
    flagLiteral(check.expectContains, `${cp}.expectContains`, sensitiveKey, "expectContains");
  });
}

/** Audit perf_budget headers/env/query for embedded secret tokens even under non-standard key names. */
function auditPerfBudgetSecrets(
  input: Record<string, unknown>,
  inputPath: string,
  invId: string,
  issues: ContractLintIssue[]
): void {
  const alreadyFlagged = (p: string): boolean => issues.some((i) => i.code === "SECRET_EXPOSED" && i.path === p);
  for (const section of ["headers", "env", "query"] as const) {
    const rec = input[section];
    if (!isObject(rec)) continue;
    const sectionPath = `${inputPath}.${section}`;
    for (const [key, entry] of Object.entries(rec)) {
      if (typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean") continue;
      const strVal = String(entry);
      if (strVal.trim().length === 0 || isSafePlaceholder(strVal)) continue;
      const childPath = formatPropPath(sectionPath, key);
      if (alreadyFlagged(childPath)) continue;
      if (redactSensitiveText(strVal) !== strVal) {
        issues.push({
          code: "SECRET_EXPOSED",
          severity: "error",
          path: childPath,
          message: `perf_budget input.${section} entry "${sanitizeLine(key)}" in "${sanitizeLine(invId)}" contains a literal secret value.`,
          suggestion: 'Replace the literal with a "{{vars.NAME}}" placeholder and supply it at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
        });
      }
    }
  }
}

function auditHttpWorkflowHmac(
  input: Record<string, unknown>,
  inputPath: string,
  invId: string,
  issues: ContractLintIssue[]
): void {
  const alreadyFlagged = (p: string): boolean => issues.some((i) => i.code === "SECRET_EXPOSED" && i.path === p);
  const checkHmac = (hmacObj: unknown, hmacPath: string, label: string): void => {
    if (!isObject(hmacObj)) return;
    const secretVal = hmacObj.secret;
    if (typeof secretVal !== "string" || secretVal.trim().length === 0 || isSafePlaceholder(secretVal)) return;
    const secretPath = `${hmacPath}.secret`;
    if (alreadyFlagged(secretPath)) return;
    issues.push({
      code: "SECRET_EXPOSED",
      severity: "error",
      path: secretPath,
      message: `http_workflow ${label} in "${sanitizeLine(invId)}" contains an inline hardcoded HMAC secret.`,
      suggestion: 'Use "secretVar" (or "{{vars.NAME}}") instead of an inline literal secret, and pass it at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
    });
  };
  for (const listKey of ["steps", "finallySteps"] as const) {
    const stepList = input[listKey];
    if (!Array.isArray(stepList)) continue;
    stepList.forEach((step, j) => {
      if (!isObject(step)) return;
      const sp = `${inputPath}.${listKey}[${j}]`;
      if (isObject(step.hmacSign)) {
        checkHmac(step.hmacSign, `${sp}.hmacSign`, `${listKey}[${j}].hmacSign.secret`);
      }
      if (isObject(step.callback) && isObject(step.callback.hmac)) {
        checkHmac(step.callback.hmac, `${sp}.callback.hmac`, `${listKey}[${j}].callback.hmac.secret`);
      }
    });
  }
}

function auditFixtureStringSecret(
  value: unknown,
  path: string,
  label: string,
  issues: ContractLintIssue[],
  alreadyFlagged: (p: string) => boolean
): void {
  if (typeof value !== "string" || value.trim().length === 0 || isSafePlaceholder(value)) return;
  if (alreadyFlagged(path)) return;
  if (redactSensitiveText(value) !== value) {
    issues.push({
      code: "SECRET_EXPOSED",
      severity: "error",
      path,
      message: `${label} contains an unredacted secret value.`,
      suggestion: 'Replace literal secrets with "{{vars.NAME}}" placeholders and supply them at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
    });
  }
}

function walkFixtureBodySecrets(
  value: unknown,
  path: string,
  issues: ContractLintIssue[],
  alreadyFlagged: (p: string) => boolean,
  seen: WeakSet<object>,
  depth = 0
): void {
  if (depth > MAX_WALK_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    auditFixtureStringSecret(value, path, "Fixture HTTP body field", issues, alreadyFlagged);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        walkFixtureBodySecrets(value[i], `${path}[${i}]`, issues, alreadyFlagged, seen, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkFixtureBodySecrets(v, formatPropPath(path, k), issues, alreadyFlagged, seen, depth + 1);
    }
  } finally {
    seen.delete(value);
  }
}

function auditFixtures(rawFixtures: unknown, issues: ContractLintIssue[], secretSeen: WeakSet<object>): void {
  const validation = validateContractFixtures(rawFixtures);
  if (!validation.valid) {
    for (const rawErr of validation.errors) {
      const match = rawErr.match(/^(fixtures(?:\.[A-Za-z0-9_]+|\[\d+\]|\[[^\]]+\])*):\s*(.*)$/);
      const errPath = match ? `$.${match[1]}` : "$.fixtures";
      const errMsg = match && match[2] ? match[2] : rawErr;
      issues.push({
        code: "FIXTURE_INVALID",
        severity: "error",
        path: errPath,
        message: sanitizeLine(errMsg),
        suggestion: "Fix contract.fixtures so all paths stay inside the workspace, HTTP hooks use relative origin paths, and hook limits are satisfied."
      });
    }
  }

  if (!isObject(rawFixtures)) return;

  // Generic secret & vault path sweep (headers, query, args, env, Bearer, Cookie, vault paths)
  try {
    scanValueForSecrets(rawFixtures, "$.fixtures", issues, secretSeen);
  } catch {
    // Ignore hostile accessor traps already reported by validateContractFixtures.
  }

  const alreadyFlagged = (p: string): boolean => issues.some((i) => i.code === "SECRET_EXPOSED" && i.path === p);
  const bodySeen = new WeakSet<object>();

  try {
    for (const section of ["httpSetup", "httpTeardown"] as const) {
      const hooks = rawFixtures[section];
      if (!Array.isArray(hooks)) continue;
      hooks.forEach((hook, i) => {
        if (!isObject(hook)) return;
        const hp = `$.fixtures.${section}[${i}]`;
        auditFixtureStringSecret(hook.path, `${hp}.path`, `fixtures.${section} path`, issues, alreadyFlagged);
        if (isObject(hook.headers)) {
          for (const [k, v] of Object.entries(hook.headers)) {
            if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
            const strVal = String(v);
            if (strVal.trim().length === 0 || isSafePlaceholder(strVal)) continue;
            const childPath = formatPropPath(`${hp}.headers`, k);
            if (alreadyFlagged(childPath)) continue;
            if (isSensitiveHeaderName(k) || redactSensitiveText(strVal) !== strVal) {
              issues.push({
                code: "SECRET_EXPOSED",
                severity: "error",
                path: childPath,
                message: `Sensitive fixture HTTP header "${sanitizeLine(k)}" contains an unredacted value.`,
                suggestion: 'Replace literal header secrets with "{{vars.NAME}}" and pass values at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
              });
            }
          }
        }
        if (hook.body !== undefined) {
          walkFixtureBodySecrets(hook.body, `${hp}.body`, issues, alreadyFlagged, bodySeen);
        }
      });
    }

    if (Array.isArray(rawFixtures.seedFiles)) {
      rawFixtures.seedFiles.forEach((seed, i) => {
        if (!isObject(seed) || typeof seed.content !== "string") return;
        const cp = `$.fixtures.seedFiles[${i}].content`;
        auditFixtureStringSecret(seed.content, cp, "fixtures.seedFiles content", issues, alreadyFlagged);
        if (seed.encoding === "base64" && !alreadyFlagged(cp)) {
          const compact = seed.content.replace(/\s+/g, "");
          if (compact.length > 0 && compact.length <= 350_000) {
            try {
              const decoded = Buffer.from(compact, "base64").toString("utf8");
              scanStringForSecrets(decoded, cp, issues);
              auditFixtureStringSecret(decoded, cp, "fixtures.seedFiles base64 content", issues, alreadyFlagged);
            } catch {
              // Invalid base64 is already reported by FIXTURE_INVALID.
            }
          }
        }
      });
    }

    for (const section of ["commandSetup", "commandTeardown"] as const) {
      const hooks = rawFixtures[section];
      if (!Array.isArray(hooks)) continue;
      hooks.forEach((hook, i) => {
        if (!isObject(hook)) return;
        const hp = `$.fixtures.${section}[${i}]`;
        if (Array.isArray(hook.args)) {
          hook.args.forEach((arg, j) => {
            auditFixtureStringSecret(arg, `${hp}.args[${j}]`, `fixtures.${section} arg`, issues, alreadyFlagged);
          });
        }
        if (isObject(hook.env)) {
          for (const [k, v] of Object.entries(hook.env)) {
            if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
            const strVal = String(v);
            if (strVal.trim().length === 0 || isSafePlaceholder(strVal)) continue;
            const childPath = formatPropPath(`${hp}.env`, k);
            if (alreadyFlagged(childPath)) continue;
            if (isSensitiveHeaderName(k) || isSensitiveKeyName(k) || redactSensitiveText(strVal) !== strVal) {
              issues.push({
                code: "SECRET_EXPOSED",
                severity: "error",
                path: childPath,
                message: `Sensitive fixture command env "${sanitizeLine(k)}" contains an unredacted value.`,
                suggestion: 'Replace literal env secrets with "{{vars.NAME}}" and pass values at runtime via --var NAME=... or VIBECODE_VAR_NAME.'
              });
            }
          }
        }
      });
    }

    if (isNonEmptyArray(rawFixtures.httpSetup) && !isNonEmptyArray(rawFixtures.httpTeardown)) {
      issues.push({
        code: "FIXTURE_NO_TEARDOWN",
        severity: "warn",
        path: "$.fixtures.httpSetup",
        message: "fixtures.httpSetup is defined without fixtures.httpTeardown.",
        suggestion: "Add fixtures.httpTeardown hooks so external HTTP state is cleaned up after verification."
      });
    }
    if (isNonEmptyArray(rawFixtures.commandSetup) && !isNonEmptyArray(rawFixtures.commandTeardown)) {
      issues.push({
        code: "FIXTURE_NO_TEARDOWN",
        severity: "warn",
        path: "$.fixtures.commandSetup",
        message: "fixtures.commandSetup is defined without fixtures.commandTeardown.",
        suggestion: "Add fixtures.commandTeardown hooks so setup side effects are rolled back after verification."
      });
    }
  } catch {
    // Ignore hostile accessor traps already reported by validateContractFixtures.
  }
}

function isHandledByDedicatedRule(path: string, message: string): boolean {
  if (path === "$.fixtures" || path.startsWith("$.fixtures.")) {
    return true;
  }
  if (/^\$\.invariants\[\d+\]\.id$/.test(path) && message.startsWith("Duplicate invariant id:")) {
    return true;
  }
  if (/^\$\.slices\[\d+\]\.invariantIds\[\d+\]$/.test(path) && message.startsWith("Unknown invariant id:")) {
    return true;
  }
  if (/^\$\.slices\[\d+\]\.dependsOn$/.test(path) && message.startsWith("Dependency cycle detected:")) {
    return true;
  }
  return false;
}

/** Audit a raw or normalized contract object for schema, security, and quality issues. */
export function lintContract(contract: unknown, options: ContractLintOptions = {}): ContractLintReport {
  const strict = options.strict === true;
  const issues: ContractLintIssue[] = [];

  // a. Schema validation (gracefully handles non-object / malformed inputs without throwing)
  const validation = validateContract(contract);
  if (!validation.ok) {
    for (const err of validation.errors) {
      if (isHandledByDedicatedRule(err.path, err.message)) continue;
      issues.push({
        code: "SCHEMA_INVALID",
        severity: "error",
        path: err.path,
        message: sanitizeLine(err.message),
        suggestion: "Fix the contract structure to match the vibecode-anything v0.2 schema."
      });
    }
  }

  if (!isObject(contract)) {
    const errors = issues.filter((i) => i.severity === "error").length;
    const warnings = issues.filter((i) => i.severity === "warn").length;
    const exitCode = errors > 0 || (strict && warnings > 0) ? 1 : 0;
    return {
      ok: exitCode === 0,
      strict,
      exitCode,
      summary: { invariants: 0, hard: 0, soft: 0, errors, warnings },
      issues
    };
  }

  const secretSeen = new WeakSet<object>();

  // b. Secret & vault path scanning across target.sources and artifacts
  if (isObject(contract.target) && contract.target.sources !== undefined) {
    scanValueForSecrets(contract.target.sources, "$.target.sources", issues, secretSeen);
  }
  if (contract.artifacts !== undefined) {
    scanValueForSecrets(contract.artifacts, "$.artifacts", issues, secretSeen);
  }
  if (contract.fixtures !== undefined) {
    auditFixtures(contract.fixtures, issues, secretSeen);
  }

  const rawInvariants = Array.isArray(contract.invariants) ? contract.invariants : null;
  let invariantCount = 0;
  let hardCount = 0;
  let softCount = 0;

  const knownInvariantIds = new Set<string>();
  const seenIds = new Map<string, number>();
  const seenProbes = new Map<string, { index: number; id: string }>();

  if (rawInvariants) {
    invariantCount = rawInvariants.length;

    for (let i = 0; i < rawInvariants.length; i++) {
      const inv = rawInvariants[i];
      const basePath = `$.invariants[${i}]`;
      if (!isObject(inv)) continue;

      const invId = typeof inv.id === "string" && inv.id.length > 0 ? inv.id : `#${i}`;
      if (inv.severity === "hard") hardCount++;
      else if (inv.severity === "soft") softCount++;

      // d. DUPLICATE_ID
      if (typeof inv.id === "string" && inv.id.length > 0) {
        knownInvariantIds.add(inv.id);
        const firstIdx = seenIds.get(inv.id);
        if (firstIdx !== undefined) {
          issues.push({
            code: "DUPLICATE_ID",
            severity: "error",
            path: `${basePath}.id`,
            message: `Duplicate invariant id "${sanitizeLine(inv.id)}" (already defined at $.invariants[${firstIdx}]).`,
            suggestion: "Assign a unique id to every invariant."
          });
        } else {
          seenIds.set(inv.id, i);
        }
      }

      // c. INLINE_HOLDOUT
      if (inv.holdout === true) {
        issues.push({
          code: "INLINE_HOLDOUT",
          severity: "warn",
          path: `${basePath}.holdout`,
          message: `Invariant "${sanitizeLine(invId)}" has holdout: true inline inside contract.json instead of the isolated holdout vault.`,
          suggestion: "Move holdout invariants out of .vibecode/contract.json into the isolated ~/.vibecode-vault/ store."
        });
      }

      // b. Secret scanning across invariant input, expected, description (and holdoutHint)
      if (inv.description !== undefined) {
        scanValueForSecrets(inv.description, `${basePath}.description`, issues, secretSeen);
      }
      if (inv.holdoutHint !== undefined) {
        scanValueForSecrets(inv.holdoutHint, `${basePath}.holdoutHint`, issues, secretSeen);
      }
      if (inv.input !== undefined) {
        scanValueForSecrets(inv.input, `${basePath}.input`, issues, secretSeen);
      }
      if (inv.expected !== undefined) {
        scanValueForSecrets(inv.expected, `${basePath}.expected`, issues, secretSeen);
      }
      if (inv.tolerance !== undefined) {
        scanValueForSecrets(inv.tolerance, `${basePath}.tolerance`, issues, secretSeen);
      }
      if (inv.type === "web_ui_states" && isObject(inv.input)) {
        auditUiStatesChecks(inv.input, `${basePath}.input`, invId, issues);
      }
      if (inv.type === "perf_budget" && isObject(inv.input)) {
        auditPerfBudgetSecrets(inv.input, `${basePath}.input`, invId, issues);
      }
      if (inv.type === "http_workflow" && isObject(inv.input)) {
        auditHttpWorkflowHmac(inv.input, `${basePath}.input`, invId, issues);
      }

      // e. DUPLICATE_PROBE
      if (typeof inv.domain === "string" && typeof inv.type === "string" && isObject(inv.input)) {
        const probeKey = `${inv.domain}\0${inv.type}\0${canonicalJson(inv.input)}`;
        const prior = seenProbes.get(probeKey);
        if (prior) {
          issues.push({
            code: "DUPLICATE_PROBE",
            severity: "warn",
            path: `${basePath}.input`,
            message: `Invariant "${sanitizeLine(invId)}" duplicates the ${inv.domain}/${inv.type} probe of "${sanitizeLine(prior.id)}" ($.invariants[${prior.index}]).`,
            suggestion: "Merge assertions into a single invariant or differentiate the input probe."
          });
        } else {
          seenProbes.set(probeKey, { index: i, id: invId });
        }
      }

      // f. WEAK_INVARIANT
      // web_ui_states assertions live in input.checks and are audited by auditUiStatesChecks.
      if (typeof inv.type === "string" && inv.type !== "web_ui_states" && isObject(inv.expected)) {
        const inputObj = isObject(inv.input) ? inv.input : {};
        if (!hasMeaningfulAssertion(inv.type, inv.expected, inputObj)) {
          issues.push({
            code: "WEAK_INVARIANT",
            severity: "warn",
            path: `${basePath}.expected`,
            message: `Invariant "${sanitizeLine(invId)}" (${inv.type}) has no meaningful expected assertions.`,
            suggestion: `Add concrete expected assertions for "${inv.type}" so parity verification actually checks behavior.`
          });
        }
      }
    }

    // g. NO_HARD_INVARIANTS
    if (hardCount === 0) {
      issues.push({
        code: "NO_HARD_INVARIANTS",
        severity: "warn",
        path: "$.invariants",
        message:
          invariantCount === 0
            ? "Contract contains 0 invariants (0 hard invariants); parity gate cannot verify behavior."
            : `Contract has 0 hard invariants (${softCount} soft only); soft-only contracts never fail default parity gates.`,
        suggestion: 'Add at least one hard invariant (severity: "hard") to enforce behavioral parity.'
      });
    }
  }

  // b + h. Slices secret scan and slice graph validation
  if (Array.isArray(contract.slices)) {
    scanValueForSecrets(contract.slices, "$.slices", issues, secretSeen);

    if (contract.slices.length > 0) {
      const slices = contract.slices as unknown[];
      const coveredInvariantIds = new Set<string>();
      const sliceIndexById = new Map<string, number>();
      const dependencyLists: string[][] = [];

      for (let i = 0; i < slices.length; i++) {
        const entry = slices[i];
        const deps: string[] = [];
        dependencyLists.push(deps);
        if (!isObject(entry)) continue;

        const sliceId = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : `#${i}`;
        if (typeof entry.id === "string" && entry.id.length > 0 && !sliceIndexById.has(entry.id)) {
          sliceIndexById.set(entry.id, i);
        }

        if (Array.isArray(entry.invariantIds)) {
          for (let j = 0; j < entry.invariantIds.length; j++) {
            const id = entry.invariantIds[j];
            if (typeof id !== "string" || id.length === 0) continue;
            if (rawInvariants && !knownInvariantIds.has(id)) {
              issues.push({
                code: "SLICE_UNKNOWN_INVARIANT",
                severity: "error",
                path: `$.slices[${i}].invariantIds[${j}]`,
                message: `Slice "${sanitizeLine(sliceId)}" references unknown invariant id "${sanitizeLine(id)}".`,
                suggestion: `Remove "${sanitizeLine(id)}" from slice.invariantIds or define a matching invariant.`
              });
            } else {
              coveredInvariantIds.add(id);
            }
          }
        }

        if (Array.isArray(entry.dependsOn)) {
          for (const dep of entry.dependsOn) {
            if (typeof dep === "string" && dep.length > 0) deps.push(dep);
          }
        }
      }

      // Cycle detection over slice dependsOn graph
      const visiting = new Map<string, number>();
      const stack: string[] = [];
      const reportedCycles = new Set<string>();

      const visit = (id: string): void => {
        visiting.set(id, 1);
        stack.push(id);
        const index = sliceIndexById.get(id);
        const deps = index === undefined ? [] : (dependencyLists[index] ?? []);
        for (const dep of deps) {
          if (!sliceIndexById.has(dep)) continue;
          const state = visiting.get(dep) ?? 0;
          if (state === 0) {
            visit(dep);
          } else if (state === 1) {
            const start = stack.indexOf(dep);
            const cycle = start >= 0 ? [...stack.slice(start), dep] : [dep, dep];
            const key = [...new Set(cycle)].sort().join("|");
            if (!reportedCycles.has(key)) {
              reportedCycles.add(key);
              const at = sliceIndexById.get(id) ?? 0;
              issues.push({
                code: "SLICE_CYCLE",
                severity: "error",
                path: `$.slices[${at}].dependsOn`,
                message: `Slice dependency cycle detected: ${cycle.map(sanitizeLine).join(" -> ")}.`,
                suggestion: "Remove one of the circular dependsOn edges so slices form an acyclic graph."
              });
            }
          }
        }
        stack.pop();
        visiting.set(id, 2);
      };

      for (const id of sliceIndexById.keys()) {
        if ((visiting.get(id) ?? 0) === 0) visit(id);
      }

      // Orphan visible invariants (not covered by any slice)
      if (rawInvariants) {
        const checkedOrphans = new Set<string>();
        for (let i = 0; i < rawInvariants.length; i++) {
          const inv = rawInvariants[i];
          if (!isObject(inv) || typeof inv.id !== "string" || inv.id.length === 0) continue;
          if (inv.holdout === true) continue;
          if (checkedOrphans.has(inv.id)) continue;
          checkedOrphans.add(inv.id);
          if (!coveredInvariantIds.has(inv.id)) {
            issues.push({
              code: "SLICE_ORPHAN_INVARIANT",
              severity: "warn",
              path: `$.invariants[${i}]`,
              message: `Visible invariant "${sanitizeLine(inv.id)}" is not covered by any slice.`,
              suggestion: `Add "${sanitizeLine(inv.id)}" to a slice's invariantIds or create a slice for it.`
            });
          }
        }
      }
    }
  }

  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warn").length;
  const exitCode = errors > 0 || (strict && warnings > 0) ? 1 : 0;
  const ok = exitCode === 0;

  return {
    ok,
    strict,
    exitCode,
    summary: {
      invariants: invariantCount,
      hard: hardCount,
      soft: softCount,
      errors,
      warnings
    },
    issues
  };
}

/** Render a human-friendly terminal summary for `vibecode-anything lint --pretty`. */
export function formatPrettyLint(report: ContractLintReport, options: FormatPrettyLintOptions = {}): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const statusBadge =
    !report.ok || report.summary.errors > 0
      ? { label: "[FAIL]", color: `${ANSI.bold}${ANSI.red}` }
      : report.summary.warnings > 0
        ? { label: "[WARN]", color: `${ANSI.bold}${ANSI.yellow}` }
        : { label: "[PASS]", color: `${ANSI.bold}${ANSI.green}` };

  lines.push(
    `${styleAnsi("vibecode-anything lint", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${styleAnsi(statusBadge.label, statusBadge.color, useColor)}`
  );
  lines.push(
    `Invariants: ${report.summary.invariants} total (${report.summary.hard} hard, ${report.summary.soft} soft) | Strict: ${report.strict ? "on" : "off"}`
  );

  const errPart = styleAnsi(
    `${report.summary.errors} ${report.summary.errors === 1 ? "error" : "errors"}`,
    report.summary.errors > 0 ? ANSI.red : ANSI.green,
    useColor
  );
  const warnPart = styleAnsi(
    `${report.summary.warnings} ${report.summary.warnings === 1 ? "warning" : "warnings"}`,
    report.summary.warnings > 0 ? ANSI.yellow : ANSI.dim,
    useColor
  );
  lines.push(`Summary: ${errPart}, ${warnPart} (exit ${report.exitCode})`);

  const errorIssues = report.issues.filter((issue) => issue.severity === "error");
  const warnIssues = report.issues.filter((issue) => issue.severity === "warn");

  if (errorIssues.length === 0 && warnIssues.length === 0) {
    lines.push("");
    lines.push(styleAnsi("No contract issues detected.", ANSI.green, useColor));
    return lines.join("\n");
  }

  if (errorIssues.length > 0) {
    lines.push("");
    lines.push(styleAnsi(`Errors (${errorIssues.length}):`, `${ANSI.bold}${ANSI.red}`, useColor));
    for (const issue of errorIssues) {
      const badge = styleAnsi("[ERROR]", `${ANSI.bold}${ANSI.red}`, useColor);
      const code = styleAnsi(issue.code, ANSI.bold, useColor);
      const issuePath = styleAnsi(sanitizeLine(issue.path), ANSI.dim, useColor);
      lines.push(`  ${badge} ${code} ${issuePath} - ${sanitizeLine(issue.message)}`);
      if (issue.suggestion) {
        lines.push(`          ${styleAnsi("suggestion:", ANSI.dim, useColor)} ${sanitizeLine(issue.suggestion)}`);
      }
    }
  }

  if (warnIssues.length > 0) {
    lines.push("");
    lines.push(styleAnsi(`Warnings (${warnIssues.length}):`, `${ANSI.bold}${ANSI.yellow}`, useColor));
    for (const issue of warnIssues) {
      const badge = styleAnsi("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor);
      const code = styleAnsi(issue.code, ANSI.bold, useColor);
      const issuePath = styleAnsi(sanitizeLine(issue.path), ANSI.dim, useColor);
      lines.push(`  ${badge}  ${code} ${issuePath} - ${sanitizeLine(issue.message)}`);
      if (issue.suggestion) {
        lines.push(`          ${styleAnsi("suggestion:", ANSI.dim, useColor)} ${sanitizeLine(issue.suggestion)}`);
      }
    }
  }

  return lines.join("\n");
}
