/**
 * Zero-dependency ParityReport-to-ParityReport regression comparator,
 * pretty terminal formatter, and PR/CI Markdown renderer.
 */

import type { GateStatus, InvariantResult, ParityReport } from "./types.js";

export interface RegressionInvariantChange {
  id: string;
  severity: string;
  beforeStatus: string | null;
  afterStatus: string | null;
  beforeScore: number | null;
  afterScore: number | null;
  redacted?: boolean;
  failures?: string[];
}

export interface ReportRegressionResult {
  ok: boolean;
  regressed: boolean;
  improved: boolean;
  gateBefore: GateStatus;
  gateAfter: GateStatus;
  gateChanged: boolean;
  hardParityBefore: number;
  hardParityAfter: number;
  hardParityDelta: number;
  compositeScoreBefore: number;
  compositeScoreAfter: number;
  compositeScoreDelta: number;
  newlyBroken: RegressionInvariantChange[];
  newlyFixed: RegressionInvariantChange[];
  stillFailing: RegressionInvariantChange[];
  stillPassing: string[];
  addedInvariants: string[];
  removedInvariants: string[];
  summary: string;
}

export interface CompareReportsOptions {
  strict?: boolean;
}

export interface FormatPrettyRegressionOptions {
  color?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

const REDACTED_HOLDOUT_TOKEN = "[REDACTED_HOLDOUT]";
const MAX_LISTED_CHANGES = 15;
const MAX_FAILURES_PER_CHANGE = 5;

// Defense-in-depth sanitization patterns for holdout paths, credentials, cookies, headers, and API keys.
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const VAULT_DIR_RE = /[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const VAULT_PATH_RE = /(?:[A-Za-z]:\\|\/|\.?\.?[\\/])[^\s"'`<>()[\]{}]*holdouts?(?:-[a-f0-9]+)?\.json/gi;
const HOLDOUT_FILENAME_RE = /\bholdouts?(?:-[a-f0-9]+)?\.json\b/gi;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access_token|id_token|refresh_token|token|api[_-]?key|apikey|secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|client[_-]?secret)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE =
  /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_QUOTED_HEADER_RE =
  /(["']\s*(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey)\s*[:=]\s*)(?:(?:bearer|basic|token|digest|apikey)\s+)?([^"'`\r\n]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{2,})/gi;
const STANDALONE_API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function roundNumber(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function finiteRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return roundNumber(Math.max(0, Math.min(1, value)));
}

function finiteScore(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return roundNumber(value);
}

function resolveGateStatus(status: unknown): GateStatus {
  if (
    status === "pass" ||
    status === "pass_with_warnings" ||
    status === "fail" ||
    status === "incomplete"
  ) {
    return status;
  }
  return "fail";
}

function sanitizeText(input: string): string {
  return String(input)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(VAULT_DIR_RE, "[REDACTED_VAULT]")
    .replace(VAULT_PATH_RE, "[REDACTED_VAULT]")
    .replace(HOLDOUT_FILENAME_RE, "[REDACTED_VAULT]")
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_QUOTED_HEADER_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(STANDALONE_API_KEY_RE, "[REDACTED]");
}

function sanitizeLine(input: string): string {
  return sanitizeText(input)
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeTableCell(input: string): string {
  return sanitizeLine(input)
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeMarkdownInline(input: string): string {
  return sanitizeLine(input)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\|/g, "\\|");
}

function formatCodeSpan(input: string): string {
  const clean = sanitizeLine(input);
  const longestBackticks = (clean.match(/`+/g) ?? []).reduce((max, s) => Math.max(max, s.length), 0);
  const fence = "`".repeat(longestBackticks + 1);
  const needsSpace = clean.startsWith("`") || clean.endsWith("`");
  return needsSpace ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function formatPercent(ratio: number): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

function formatSignedPercentDelta(delta: number): string {
  const safe = Number.isFinite(delta) ? delta : 0;
  const pct = safe * 100;
  if (Math.abs(pct) < 0.05) return safe < 0 ? "-0.0%" : "+0.0%";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function formatScoreValue(score: number | null): string {
  if (score === null || !Number.isFinite(score)) return "n/a";
  return formatPercent(score);
}

function isRedactedEntry(item: InvariantResult | undefined): boolean {
  if (!item) return false;
  const raw = item as unknown as Record<string, unknown>;
  return item.metrics?.redacted === true || item.metrics?.holdout === true || raw.holdout === true;
}

function isHardFailureStatus(status: string): boolean {
  return status === "fail" || status === "error";
}

function extractSanitizedFailures(item: InvariantResult | undefined, redacted: boolean): string[] | undefined {
  if (redacted) {
    return [REDACTED_HOLDOUT_TOKEN];
  }
  if (!item) return undefined;

  const collected: string[] = [];
  if (Array.isArray(item.failures)) {
    for (const f of item.failures) {
      if (typeof f === "string") {
        const clean = sanitizeLine(f);
        if (clean.length > 0) collected.push(clean);
      }
      if (collected.length >= MAX_FAILURES_PER_CHANGE) break;
    }
  }
  if (collected.length === 0 && typeof item.reason === "string") {
    const clean = sanitizeLine(item.reason);
    if (clean.length > 0) collected.push(clean);
  }
  if (collected.length === 0 && typeof item.diagnostic?.message === "string") {
    const clean = sanitizeLine(item.diagnostic.message);
    if (clean.length > 0) collected.push(clean);
  }
  return collected.length > 0 ? collected : undefined;
}

function buildInvariantChange(
  id: string,
  before: InvariantResult | undefined,
  after: InvariantResult | undefined,
  includeFailures: boolean
): RegressionInvariantChange {
  const redacted = isRedactedEntry(before) || isRedactedEntry(after);
  const severity = after?.severity ?? before?.severity ?? "hard";
  const change: RegressionInvariantChange = {
    id,
    severity,
    beforeStatus: before ? String(before.status) : null,
    afterStatus: after ? String(after.status) : null,
    beforeScore: before ? finiteScore(before.score) : null,
    afterScore: after ? finiteScore(after.score) : null
  };

  if (redacted) {
    change.redacted = true;
    if (includeFailures) {
      change.failures = [REDACTED_HOLDOUT_TOKEN];
    }
  } else if (includeFailures) {
    const failures = extractSanitizedFailures(after, false);
    if (failures && failures.length > 0) {
      change.failures = failures;
    }
  }

  return change;
}

function indexResults(report: ParityReport): Map<string, InvariantResult> {
  const map = new Map<string, InvariantResult>();
  if (!Array.isArray(report.results)) return map;
  for (const entry of report.results) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.id !== "string" || entry.id.trim().length === 0) continue;
    map.set(entry.id, entry);
  }
  return map;
}

function isGateDegraded(before: GateStatus, after: GateStatus, strict: boolean): boolean {
  if (before === "pass" && (after === "fail" || after === "incomplete")) return true;
  if (before === "pass_with_warnings" && (after === "fail" || after === "incomplete")) return true;
  if (strict && before === "pass" && after === "pass_with_warnings") return true;
  return false;
}

function isGateImproved(before: GateStatus, after: GateStatus): boolean {
  if ((before === "fail" || before === "incomplete") && (after === "pass" || after === "pass_with_warnings")) {
    return true;
  }
  if (before === "pass_with_warnings" && after === "pass") {
    return true;
  }
  return false;
}

function gateTone(status: GateStatus): string {
  switch (status) {
    case "pass":
      return ANSI.green;
    case "pass_with_warnings":
    case "incomplete":
      return ANSI.yellow;
    case "fail":
      return ANSI.red;
  }
}

function deltaTone(delta: number): string {
  if (delta < 0) return ANSI.red;
  if (delta > 0) return ANSI.green;
  return ANSI.dim;
}

function safeDisplayFailure(change: RegressionInvariantChange): string | null {
  if (change.redacted === true) {
    return REDACTED_HOLDOUT_TOKEN;
  }
  if (Array.isArray(change.failures) && change.failures.length > 0) {
    const first = sanitizeLine(change.failures[0] ?? "");
    return first.length > 0 ? first : null;
  }
  return null;
}

/**
 * Compare a baseline ParityReport against a current ParityReport to detect regressions and improvements.
 */
export function compareReports(
  baseline: ParityReport,
  current: ParityReport,
  options: CompareReportsOptions = {}
): ReportRegressionResult {
  if (!baseline || typeof baseline !== "object" || !current || typeof current !== "object") {
    throw new TypeError("compareReports requires valid baseline and current ParityReport objects");
  }

  const strict = options.strict === true;
  const gateBefore = resolveGateStatus(baseline.gate?.status);
  const gateAfter = resolveGateStatus(current.gate?.status);
  const gateChanged = gateBefore !== gateAfter;

  const hardParityBefore = finiteRatio(baseline.hard?.parity);
  const hardParityAfter = finiteRatio(current.hard?.parity);
  const hardParityDelta = roundNumber(hardParityAfter - hardParityBefore);

  const compositeScoreBefore = finiteRatio(baseline.compositeScore);
  const compositeScoreAfter = finiteRatio(current.compositeScore);
  const compositeScoreDelta = roundNumber(compositeScoreAfter - compositeScoreBefore);

  const baselineMap = indexResults(baseline);
  const currentMap = indexResults(current);

  const newlyBroken: RegressionInvariantChange[] = [];
  const newlyFixed: RegressionInvariantChange[] = [];
  const stillFailing: RegressionInvariantChange[] = [];
  const stillPassing: string[] = [];
  const addedInvariants: string[] = [];
  const removedInvariants: string[] = [];

  for (const [id, before] of baselineMap.entries()) {
    const after = currentMap.get(id);
    if (!after) {
      removedInvariants.push(id);
      continue;
    }

    const beforeStatus = String(before.status);
    const afterStatus = String(after.status);

    if (beforeStatus === "pass" && afterStatus === "pass") {
      stillPassing.push(id);
      continue;
    }

    if (beforeStatus === "pass" && afterStatus !== "pass") {
      if (afterStatus === "warn") {
        if (strict) {
          newlyBroken.push(buildInvariantChange(id, before, after, true));
        }
      } else {
        // pass -> fail | error | skipped
        newlyBroken.push(buildInvariantChange(id, before, after, true));
      }
      continue;
    }

    if (beforeStatus !== "pass" && afterStatus === "pass") {
      newlyFixed.push(buildInvariantChange(id, before, after, false));
      continue;
    }

    if (isHardFailureStatus(beforeStatus) && isHardFailureStatus(afterStatus)) {
      stillFailing.push(buildInvariantChange(id, before, after, true));
      continue;
    }

    if ((beforeStatus === "warn" || beforeStatus === "skipped") && isHardFailureStatus(afterStatus)) {
      newlyBroken.push(buildInvariantChange(id, before, after, true));
      continue;
    }

    if (strict && beforeStatus === "skipped" && afterStatus === "warn") {
      newlyBroken.push(buildInvariantChange(id, before, after, true));
    }
  }

  let addedHardFailed = false;
  for (const [id, after] of currentMap.entries()) {
    if (baselineMap.has(id)) continue;
    addedInvariants.push(id);

    const afterStatus = String(after.status);
    const isFailingHard = after.severity === "hard" && isHardFailureStatus(afterStatus);
    const isStrictAddedFailure = strict && (isHardFailureStatus(afterStatus) || afterStatus === "warn");

    if (isFailingHard) {
      addedHardFailed = true;
    }
    if (isFailingHard || isStrictAddedFailure) {
      newlyBroken.push(buildInvariantChange(id, undefined, after, true));
    }
  }

  const gateDegraded = isGateDegraded(gateBefore, gateAfter, strict);
  const antiCheatDegraded =
    baseline.antiCheat?.status === "clean" && current.antiCheat?.status === "suspected";

  const regressed =
    newlyBroken.length > 0 ||
    gateDegraded ||
    hardParityAfter < hardParityBefore ||
    antiCheatDegraded ||
    addedHardFailed;

  const improved =
    !regressed &&
    (newlyFixed.length > 0 ||
      hardParityAfter > hardParityBefore ||
      compositeScoreAfter > compositeScoreBefore ||
      isGateImproved(gateBefore, gateAfter));

  const ok = !regressed;

  const summaryParts: string[] = [];
  if (gateChanged) {
    summaryParts.push(`gate ${gateBefore} -> ${gateAfter}`);
  } else {
    summaryParts.push(`gate ${gateAfter} (unchanged)`);
  }
  summaryParts.push(
    `hard parity ${formatPercent(hardParityBefore)} -> ${formatPercent(hardParityAfter)} (${formatSignedPercentDelta(hardParityDelta)})`
  );
  summaryParts.push(
    `composite ${formatPercent(compositeScoreBefore)} -> ${formatPercent(compositeScoreAfter)} (${formatSignedPercentDelta(compositeScoreDelta)})`
  );
  if (newlyBroken.length > 0) {
    summaryParts.push(`${newlyBroken.length} newly broken`);
  }
  if (newlyFixed.length > 0) {
    summaryParts.push(`${newlyFixed.length} newly fixed`);
  }
  if (stillFailing.length > 0) {
    summaryParts.push(`${stillFailing.length} still failing`);
  }
  if (antiCheatDegraded) {
    summaryParts.push("anti-cheat clean -> suspected");
  }
  if (addedInvariants.length > 0) {
    summaryParts.push(`+${addedInvariants.length} added`);
  }
  if (removedInvariants.length > 0) {
    summaryParts.push(`-${removedInvariants.length} removed`);
  }

  const prefix = regressed ? "Regression detected" : improved ? "Improved" : "No regression";
  const summary = sanitizeLine(`${prefix}: ${summaryParts.join(", ")}`);

  return {
    ok,
    regressed,
    improved,
    gateBefore,
    gateAfter,
    gateChanged,
    hardParityBefore,
    hardParityAfter,
    hardParityDelta,
    compositeScoreBefore,
    compositeScoreAfter,
    compositeScoreDelta,
    newlyBroken,
    newlyFixed,
    stillFailing,
    stillPassing,
    addedInvariants,
    removedInvariants,
    summary
  };
}

function formatChangeListPretty(
  title: string,
  tagLabel: string,
  tagColor: string,
  items: RegressionInvariantChange[],
  includeDetail: boolean,
  useColor: boolean
): string[] {
  if (items.length === 0) return [];
  const lines: string[] = [`${style(`${title} (${items.length}):`, ANSI.bold, useColor)}`];
  const shown = items.slice(0, MAX_LISTED_CHANGES);
  for (const item of shown) {
    const tag = style(tagLabel, `${ANSI.bold}${tagColor}`, useColor);
    const id = sanitizeLine(item.id);
    const sev = style(`(${sanitizeLine(item.severity)})`, ANSI.dim, useColor);
    const fromStatus = sanitizeLine(item.beforeStatus ?? "added");
    const toStatus = sanitizeLine(item.afterStatus ?? "removed");
    const scorePart = style(
      `[${formatScoreValue(item.beforeScore)} -> ${formatScoreValue(item.afterScore)}]`,
      ANSI.dim,
      useColor
    );
    let detailPart = "";
    if (item.redacted) {
      detailPart = includeDetail
        ? `: ${style(REDACTED_HOLDOUT_TOKEN, ANSI.dim, useColor)}`
        : ` ${style(REDACTED_HOLDOUT_TOKEN, ANSI.dim, useColor)}`;
    } else if (includeDetail) {
      const detail = safeDisplayFailure(item);
      if (detail) {
        detailPart = `: ${detail}`;
      }
    }
    lines.push(`  - ${tag} ${id} ${sev} ${fromStatus} -> ${toStatus} ${scorePart}${detailPart}`);
  }
  if (items.length > MAX_LISTED_CHANGES) {
    lines.push(`  ${style(`... and ${items.length - MAX_LISTED_CHANGES} more`, ANSI.dim, useColor)}`);
  }
  return lines;
}

/**
 * Format a ReportRegressionResult for terminal display (zero ANSI codes unless `options.color === true`).
 */
export function formatPrettyRegression(
  diff: ReportRegressionResult,
  options: FormatPrettyRegressionOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const statusText = diff.regressed ? "REGRESSION" : diff.improved ? "IMPROVED" : "NO REGRESSION";
  const statusColor = diff.regressed
    ? `${ANSI.bold}${ANSI.red}`
    : diff.improved
      ? `${ANSI.bold}${ANSI.green}`
      : `${ANSI.bold}${ANSI.cyan}`;

  lines.push(`${style(`[${statusText}]`, statusColor, useColor)} Parity Regression Diff`);

  const gateAfterStyled = style(diff.gateAfter, `${ANSI.bold}${gateTone(diff.gateAfter)}`, useColor);
  const gateUnchangedNote = diff.gateChanged ? "" : ` ${style("(unchanged)", ANSI.dim, useColor)}`;
  lines.push(`Gate:            ${diff.gateBefore} -> ${gateAfterStyled}${gateUnchangedNote}`);

  const hardDeltaStyled = style(
    formatSignedPercentDelta(diff.hardParityDelta),
    deltaTone(diff.hardParityDelta),
    useColor
  );
  lines.push(
    `Hard Parity:     ${formatPercent(diff.hardParityBefore)} -> ${formatPercent(diff.hardParityAfter)} (${hardDeltaStyled})`
  );

  const compositeDeltaStyled = style(
    formatSignedPercentDelta(diff.compositeScoreDelta),
    deltaTone(diff.compositeScoreDelta),
    useColor
  );
  lines.push(
    `Composite Score: ${formatPercent(diff.compositeScoreBefore)} -> ${formatPercent(diff.compositeScoreAfter)} (${compositeDeltaStyled})`
  );

  lines.push(
    `Invariants:      ${diff.stillPassing.length} still passing, ${diff.newlyBroken.length} newly broken, ${diff.newlyFixed.length} newly fixed, ${diff.stillFailing.length} still failing, +${diff.addedInvariants.length} added, -${diff.removedInvariants.length} removed`
  );

  lines.push(
    ...formatChangeListPretty("Newly Broken", "BROKEN", ANSI.red, diff.newlyBroken, true, useColor)
  );
  lines.push(
    ...formatChangeListPretty("Newly Fixed", "FIXED ", ANSI.green, diff.newlyFixed, false, useColor)
  );
  lines.push(
    ...formatChangeListPretty("Still Failing", "FAIL  ", ANSI.yellow, diff.stillFailing, true, useColor)
  );

  if (diff.addedInvariants.length > 0) {
    const shown = diff.addedInvariants.slice(0, MAX_LISTED_CHANGES).map(sanitizeLine);
    const extra = diff.addedInvariants.length > MAX_LISTED_CHANGES
      ? ` (+${diff.addedInvariants.length - MAX_LISTED_CHANGES} more)`
      : "";
    lines.push(`Added (${diff.addedInvariants.length}):       ${shown.join(", ")}${extra}`);
  }

  if (diff.removedInvariants.length > 0) {
    const shown = diff.removedInvariants.slice(0, MAX_LISTED_CHANGES).map(sanitizeLine);
    const extra = diff.removedInvariants.length > MAX_LISTED_CHANGES
      ? ` (+${diff.removedInvariants.length - MAX_LISTED_CHANGES} more)`
      : "";
    lines.push(`Removed (${diff.removedInvariants.length}):     ${shown.join(", ")}${extra}`);
  }

  lines.push(`Summary:         ${sanitizeLine(diff.summary)}`);

  return lines.join("\n");
}

function renderMarkdownChangeSection(
  heading: string,
  icon: string,
  items: RegressionInvariantChange[],
  includeDetail: boolean
): string[] {
  if (items.length === 0) return [];
  const lines: string[] = [`#### ${heading} (${items.length})`, ""];
  const shown = items.slice(0, MAX_LISTED_CHANGES);
  for (const item of shown) {
    const fromStatus = formatCodeSpan(item.beforeStatus ?? "added");
    const toStatus = formatCodeSpan(item.afterStatus ?? "removed");
    const sev = escapeMarkdownInline(item.severity);
    let suffix = "";
    if (item.redacted === true) {
      suffix = ` — ${REDACTED_HOLDOUT_TOKEN}`;
    } else if (includeDetail) {
      const detail = safeDisplayFailure(item);
      if (detail) {
        suffix = ` — ${escapeMarkdownInline(detail)}`;
      }
    }
    lines.push(`- ${icon} ${formatCodeSpan(item.id)} (${sev}): ${fromStatus} -> ${toStatus}${suffix}`);
  }
  if (items.length > MAX_LISTED_CHANGES) {
    lines.push("");
    lines.push(`_... and ${items.length - MAX_LISTED_CHANGES} more._`);
  }
  lines.push("");
  return lines;
}

/**
 * Render a self-contained PR/CI Markdown summary section for a ReportRegressionResult.
 */
export function renderRegressionMarkdown(diff: ReportRegressionResult): string {
  const lines: string[] = [];

  const statusBadge = diff.regressed
    ? "❌ **REGRESSION**"
    : diff.improved
      ? "✅ **IMPROVED**"
      : "➖ **NO REGRESSION**";

  lines.push("### Vibecode Regression Comparison");
  lines.push("");
  lines.push(`**Status:** ${statusBadge}`);
  lines.push("");
  lines.push(escapeMarkdownInline(diff.summary));
  lines.push("");

  lines.push("| Metric | Baseline | Current | Delta |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(
    `| Gate | ${formatCodeSpan(diff.gateBefore)} | ${formatCodeSpan(diff.gateAfter)} | ${diff.gateChanged ? "changed" : "unchanged"} |`
  );
  lines.push(
    `| Hard Parity | ${formatPercent(diff.hardParityBefore)} | ${formatPercent(diff.hardParityAfter)} | ${escapeTableCell(formatSignedPercentDelta(diff.hardParityDelta))} |`
  );
  lines.push(
    `| Composite Score | ${formatPercent(diff.compositeScoreBefore)} | ${formatPercent(diff.compositeScoreAfter)} | ${escapeTableCell(formatSignedPercentDelta(diff.compositeScoreDelta))} |`
  );
  lines.push(
    `| Invariants | ${diff.stillPassing.length} still passing | ${diff.newlyBroken.length} broken, ${diff.newlyFixed.length} fixed, ${diff.stillFailing.length} still failing | +${diff.addedInvariants.length} added / -${diff.removedInvariants.length} removed |`
  );
  lines.push("");

  lines.push(...renderMarkdownChangeSection("Newly Broken", "❌", diff.newlyBroken, true));
  lines.push(...renderMarkdownChangeSection("Newly Fixed", "✅", diff.newlyFixed, false));
  lines.push(...renderMarkdownChangeSection("Still Failing", "⚠️", diff.stillFailing, true));

  if (diff.addedInvariants.length > 0) {
    const shown = diff.addedInvariants.slice(0, MAX_LISTED_CHANGES).map(formatCodeSpan);
    const overflow =
      diff.addedInvariants.length > MAX_LISTED_CHANGES
        ? ` _(+${diff.addedInvariants.length - MAX_LISTED_CHANGES} more)_`
        : "";
    lines.push(`**Added Invariants (${diff.addedInvariants.length}):** ${shown.join(", ")}${overflow}`);
    lines.push("");
  }

  if (diff.removedInvariants.length > 0) {
    const shown = diff.removedInvariants.slice(0, MAX_LISTED_CHANGES).map(formatCodeSpan);
    const overflow =
      diff.removedInvariants.length > MAX_LISTED_CHANGES
        ? ` _(+${diff.removedInvariants.length - MAX_LISTED_CHANGES} more)_`
        : "";
    lines.push(`**Removed Invariants (${diff.removedInvariants.length}):** ${shown.join(", ")}${overflow}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}
