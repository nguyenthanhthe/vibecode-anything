/**
 * Zero-dependency terminal summary formatter for `--pretty` CLI output.
 */

import type {
  AdapterProbeResults,
  GateStatus,
  InvariantResult,
  ParityReport,
  SliceSummary
} from "./types.js";
import type { RunLoopResult } from "./run.js";

export interface FormatPrettyReportOptions {
  target?: string;
  contractName?: string;
  reportHtmlPath?: string;
  color?: boolean;
  slices?: SliceSummary;
}

export interface FormatPrettyRunOptions {
  reportHtmlPath?: string;
  color?: boolean;
}

export interface FormatPrettyStatusOptions {
  color?: boolean;
}

export interface PrettyStatusInput {
  ok?: boolean;
  command?: string;
  contract:
    | { exists: false }
    | {
        exists: true;
        name: string;
        schemaVersion?: string;
        domains?: string[];
        sources?: unknown[];
        invariants?: number;
        holdouts?: number;
        hard?: number;
        soft?: number;
        thresholds?: unknown;
        slices?: SliceSummary;
      };
  adapters?: AdapterProbeResults;
  lastReport?: {
    timestamp?: string;
    gate: {
      status: GateStatus;
      passed: boolean;
      exitCode: number;
      reasons?: string[];
    };
    hard?: {
      passed: number;
      total: number;
      evaluated?: number;
      failed?: number;
      skipped?: number;
      parity: number;
    };
    soft?: {
      passed?: number;
      warned?: number;
      failed?: number;
      skipped?: number;
      evaluated?: number;
      total: number;
      meanScore?: number;
      parity?: number;
    };
    compositeScore?: number;
    parity?: string | number;
    nextAction?: unknown;
  } | null;
}

export interface FormatPrettyDiffOptions {
  color?: boolean;
  maxDiffLines?: number;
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

const MAX_LISTED_INVARIANTS = 10;
const MAX_DIFF_LINES = 40;
const MAX_DIFF_ITEMS = 15;
const MAX_JSON_DIFF_LINES = 24;
const BAR_WIDTH = 10;

// Patterns for defense-in-depth sanitization of visible repro/failure/diff lines.
const VAULT_DIR_RE = /[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const VAULT_PATH_RE = /(?:[A-Za-z]:\\|\/|\.?\.?[\\/])[^\s"'`<>()[\]{}]*holdouts?(?:-[a-f0-9]+)?\.json/gi;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access_token|id_token|refresh_token|token|api[_-]?key|apikey|secret|password|passwd|auth|jwt|session[_-]?id|sig|signature)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE =
  /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi;
const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api[-_]?key|apikey|secret|client[-_]?secret|password|passwd|token|jwt|access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?key|session[-_]?id)$/i;

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatPercent(ratio: number): string {
  return `${(clamp01(ratio) * 100).toFixed(1)}%`;
}

function renderProgressBar(ratio: number, useColor: boolean): string {
  const clamped = clamp01(ratio);
  const filled = Math.round(clamped * BAR_WIDTH);
  const bar = `[${"#".repeat(filled)}${".".repeat(BAR_WIDTH - filled)}]`;
  if (!useColor) return bar;
  const tone = clamped >= 1 ? ANSI.green : clamped >= 0.7 ? ANSI.yellow : ANSI.red;
  return style(bar, tone, true);
}

function gateBannerText(status: GateStatus): string {
  switch (status) {
    case "pass":
      return "PASS";
    case "pass_with_warnings":
      return "PASS WITH WARNINGS";
    case "fail":
      return "FAIL";
    case "incomplete":
      return "INCOMPLETE";
  }
}

function gateBannerColor(status: GateStatus): string {
  switch (status) {
    case "pass":
      return `${ANSI.bold}${ANSI.green}`;
    case "pass_with_warnings":
      return `${ANSI.bold}${ANSI.yellow}`;
    case "fail":
      return `${ANSI.bold}${ANSI.red}`;
    case "incomplete":
      return `${ANSI.bold}${ANSI.yellow}`;
  }
}

function sanitizeText(text: string): string {
  return text
    .replace(VAULT_DIR_RE, "[REDACTED_VAULT]")
    .replace(VAULT_PATH_RE, "[REDACTED_VAULT]")
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]");
}

function sanitizeLine(text: string): string {
  return sanitizeText(text)
    .replace(/\r?\n/g, " ")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeDiffValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[TRUNCATED]";
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeDiffValue(entry, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = sanitizeDiffValue(entry, depth + 1);
  }
  return out;
}

function isRedactedHoldout(item: InvariantResult): boolean {
  return item.metrics?.redacted === true;
}

function summarizeInvariantIssue(item: InvariantResult): string {
  if (isRedactedHoldout(item)) {
    const raw = item.failures?.[0] || "Holdout invariant failed (expected details redacted)";
    return sanitizeLine(raw);
  }
  const raw = item.failures?.[0] || item.reason || item.diagnostic?.message || `status=${item.status}`;
  return sanitizeLine(raw);
}

function formatInvariantLine(item: InvariantResult, useColor: boolean): string[] {
  const tagRaw = item.status === "warn" ? "WARN" : item.status === "error" ? "ERR " : "FAIL";
  const tagColor = item.status === "warn" ? ANSI.yellow : ANSI.red;
  const tag = style(tagRaw, `${ANSI.bold}${tagColor}`, useColor);
  const sev = style(`(${item.severity})`, ANSI.dim, useColor);
  const redacted = isRedactedHoldout(item);
  const suffix = redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
  const summary = summarizeInvariantIssue(item);
  const lines = [`  - ${tag} ${item.id} ${sev}${suffix}: ${summary}`];

  if (!redacted && typeof item.repro === "string" && item.repro.trim().length > 0) {
    const reproClean = sanitizeLine(item.repro);
    lines.push(`    ${style("repro:", ANSI.dim, useColor)} ${reproClean}`);
  }
  return lines;
}

export function formatPrettyReport(
  report: ParityReport,
  options: FormatPrettyReportOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const banner = style(`[${gateBannerText(report.gate.status)}]`, gateBannerColor(report.gate.status), useColor);
  const titleParts = [banner];
  if (options.contractName) titleParts.push(style(options.contractName, ANSI.bold, useColor));
  if (options.target) titleParts.push(style(`-> ${options.target}`, ANSI.cyan, useColor));
  lines.push(titleParts.join(" "));

  const hardSkippedPart = report.hard.skipped > 0 ? `, ${report.hard.skipped} skipped` : "";
  lines.push(
    `Hard Parity:     ${renderProgressBar(report.hard.parity, useColor)} ${formatPercent(report.hard.parity)} (${report.hard.passed}/${report.hard.evaluated} passed${hardSkippedPart})`
  );
  lines.push(
    `Composite Score: ${renderProgressBar(report.compositeScore, useColor)} ${formatPercent(report.compositeScore)}`
  );

  if (report.soft.total > 0) {
    const softDetails = [`${report.soft.passed}/${report.soft.evaluated} passed`, `mean ${formatPercent(report.soft.meanScore)}`];
    if (report.soft.warned > 0) softDetails.push(`${report.soft.warned} warned`);
    if (report.soft.failed > 0) softDetails.push(`${report.soft.failed} failed`);
    if (report.soft.skipped > 0) softDetails.push(`${report.soft.skipped} skipped`);
    lines.push(`Soft Parity:     ${renderProgressBar(report.soft.meanScore, useColor)} ${formatPercent(report.soft.meanScore)} (${softDetails.join(", ")})`);
  }

  if (report.antiCheat) {
    const verdict =
      report.antiCheat.status === "clean"
        ? style("CLEAN", ANSI.green, useColor)
        : style("SUSPECTED", `${ANSI.bold}${ANSI.red}`, useColor);
    const reasonText =
      report.antiCheat.status === "suspected" && report.antiCheat.reasons.length > 0
        ? ` — ${report.antiCheat.reasons.map(sanitizeLine).join("; ")}`
        : "";
    lines.push(`Anti-Cheat:      ${verdict}${reasonText}`);
  }

  if (options.slices && options.slices.total > 0) {
    const s = options.slices;
    const parts = [`${s.passed}/${s.total} passed (${formatPercent(s.completionRatio)})`];
    if (s.failed > 0) parts.push(`${s.failed} failed`);
    if (s.inProgress > 0) parts.push(`${s.inProgress} in-progress`);
    if (s.pending > 0) parts.push(`${s.pending} pending`);
    if (s.nextSlice) parts.push(`next: ${s.nextSlice}`);
    lines.push(`Slices:          ${parts.join(", ")}`);
  }

  if (report.gate.reasons && report.gate.reasons.length > 0) {
    lines.push(`Reasons:         ${report.gate.reasons.map(sanitizeLine).join("; ")}`);
  }

  if (report.nextAction && report.nextAction !== "none") {
    lines.push(`Next Action:     ${report.nextAction}`);
  }

  const issues = (report.results || [])
    .filter((r) => r.status === "fail" || r.status === "error" || r.status === "warn")
    .sort((a, b) => {
      const rank = (s: InvariantResult["status"]) => (s === "fail" || s === "error" ? 0 : 1);
      return rank(a.status) - rank(b.status);
    });

  if (issues.length > 0) {
    lines.push(`Issues (${issues.length}):`);
    const visible = issues.slice(0, MAX_LISTED_INVARIANTS);
    for (const item of visible) {
      lines.push(...formatInvariantLine(item, useColor));
    }
    if (issues.length > MAX_LISTED_INVARIANTS) {
      lines.push(`  ... and ${issues.length - MAX_LISTED_INVARIANTS} more`);
    }
  }

  if (options.reportHtmlPath && options.reportHtmlPath.trim().length > 0) {
    lines.push(`HTML Report:     ${options.reportHtmlPath.trim()}`);
  }

  return lines.join("\n");
}

export function formatPrettyRun(
  result: RunLoopResult,
  options: FormatPrettyRunOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const statusLabel = result.dryRun ? "DRY RUN" : result.ok ? "RUN PASS" : "RUN STOPPED";
  const statusColor = result.dryRun
    ? `${ANSI.bold}${ANSI.cyan}`
    : result.ok
      ? `${ANSI.bold}${ANSI.green}`
      : `${ANSI.bold}${ANSI.red}`;

  lines.push(
    `${style(`[${statusLabel}]`, statusColor, useColor)} agent=${result.agent} reason=${result.stoppedReason}`
  );

  const metaParts = [`iterations=${result.iterations.length}`];
  if (result.plannedSlices.length > 0) {
    metaParts.push(`plannedSlices=${result.plannedSlices.length}`);
  }
  if (result.iterations.length > 0) {
    const totalMs = result.iterations.reduce((acc, it) => acc + (Number.isFinite(it.durationMs) ? it.durationMs : 0), 0);
    metaParts.push(`duration=${(totalMs / 1000).toFixed(1)}s`);
  }
  lines.push(`Summary:         ${metaParts.join(", ")}`);

  if (result.iterations.length > 0) {
    lines.push("Iterations:");
    const shown = result.iterations.slice(-MAX_LISTED_INVARIANTS);
    if (result.iterations.length > MAX_LISTED_INVARIANTS) {
      lines.push(`  ... (${result.iterations.length - MAX_LISTED_INVARIANTS} earlier iteration(s) omitted)`);
    }
    for (const it of shown) {
      const sliceTag = it.sliceId ? ` [${it.sliceId}]` : "";
      lines.push(
        `  #${it.iteration}${sliceTag} hard=${it.hardPassed}/${it.hardTotal} (${formatPercent(it.parity)}) composite=${formatPercent(it.compositeScore)} gate=${it.gateStatus}`
      );
    }
  }

  if (result.tamperedFiles && result.tamperedFiles.length > 0) {
    lines.push(
      `${style("Tampered Files:", `${ANSI.bold}${ANSI.red}`, useColor)} ${result.tamperedFiles.map(sanitizeLine).join(", ")}`
    );
  }

  if (result.diagnostic) {
    lines.push(`Diagnostic:      [${result.diagnostic.code}] ${sanitizeLine(result.diagnostic.message)}`);
    if (result.diagnostic.installHint) {
      lines.push(`Install Hint:    ${sanitizeLine(result.diagnostic.installHint)}`);
    }
  }

  if (result.specPath) {
    lines.push(`Spec:            ${result.specPath}`);
  }
  if (result.historyPath) {
    lines.push(`History:         ${result.historyPath}`);
  }

  if (result.finalReport) {
    lines.push("");
    lines.push(
      formatPrettyReport(result.finalReport, {
        ...(options.reportHtmlPath ? { reportHtmlPath: options.reportHtmlPath } : {}),
        color: useColor
      })
    );
  } else if (options.reportHtmlPath && options.reportHtmlPath.trim().length > 0) {
    lines.push(`HTML Report:     ${options.reportHtmlPath.trim()}`);
  }

  return lines.join("\n");
}

export function formatPrettyStatus(
  status: PrettyStatusInput,
  options: FormatPrettyStatusOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  if (status.contract.exists) {
    const c = status.contract;
    const headerParts = [
      style("[CONTRACT]", `${ANSI.bold}${ANSI.cyan}`, useColor),
      style(sanitizeLine(c.name), ANSI.bold, useColor)
    ];
    if (c.schemaVersion) {
      headerParts.push(style(`(v${sanitizeLine(c.schemaVersion)})`, ANSI.dim, useColor));
    }
    lines.push(headerParts.join(" "));

    if (c.domains && c.domains.length > 0) {
      lines.push(`Domains:         ${c.domains.map(sanitizeLine).join(", ")}`);
    }

    const total =
      typeof c.invariants === "number"
        ? c.invariants
        : (c.hard ?? 0) + (c.soft ?? 0);
    const breakdown: string[] = [];
    if (typeof c.hard === "number") breakdown.push(`${c.hard} hard`);
    if (typeof c.soft === "number") breakdown.push(`${c.soft} soft`);
    if (typeof c.holdouts === "number") {
      breakdown.push(`${c.holdouts} ${c.holdouts === 1 ? "holdout" : "holdouts"}`);
    }
    const suffix = breakdown.length > 0 ? ` (${breakdown.join(", ")})` : "";
    lines.push(`Invariants:      ${total} total${suffix}`);

    if (c.slices && c.slices.total > 0) {
      const s = c.slices;
      const ratio = Number.isFinite(s.completionRatio)
        ? s.completionRatio
        : s.total > 0
          ? s.passed / s.total
          : 0;
      const sliceParts = [`${s.passed}/${s.total} passed`];
      if (s.failed > 0) sliceParts.push(`${s.failed} failed`);
      if (s.inProgress > 0) sliceParts.push(`${s.inProgress} in-progress`);
      if (s.pending > 0) sliceParts.push(`${s.pending} pending`);
      if (s.nextSlice) sliceParts.push(`next: ${sanitizeLine(s.nextSlice)}`);
      lines.push(
        `Slices:          ${renderProgressBar(ratio, useColor)} ${formatPercent(ratio)} (${sliceParts.join(", ")})`
      );
    }
  } else {
    lines.push(
      `${style("[NO CONTRACT]", `${ANSI.bold}${ANSI.yellow}`, useColor)} No .vibecode/contract.json found`
    );
  }

  if (status.adapters) {
    const adapterKeys = ["playwright", "ffmpeg", "ffprobe", "sharp"] as const;
    const adapterParts: string[] = [];
    for (const key of adapterKeys) {
      const entry = status.adapters[key];
      if (!entry) continue;
      const badge = entry.available
        ? style("ok", ANSI.green, useColor)
        : style("missing", ANSI.yellow, useColor);
      adapterParts.push(`${key} (${badge})`);
    }
    if (adapterParts.length > 0) {
      lines.push(`Adapters:        ${adapterParts.join(", ")}`);
    }
  }

  if (status.lastReport) {
    const lr = status.lastReport;
    const gateBadge = style(
      `[${gateBannerText(lr.gate.status)}]`,
      gateBannerColor(lr.gate.status),
      useColor
    );
    const tsPart = lr.timestamp ? ` ${style(sanitizeLine(lr.timestamp), ANSI.dim, useColor)}` : "";
    lines.push(`Last Report:     ${gateBadge}${tsPart}`);

    if (lr.hard) {
      const denom = lr.hard.evaluated ?? lr.hard.total;
      const hardSkipped = lr.hard.skipped && lr.hard.skipped > 0 ? `, ${lr.hard.skipped} skipped` : "";
      lines.push(
        `Hard Parity:     ${renderProgressBar(lr.hard.parity, useColor)} ${formatPercent(lr.hard.parity)} (${lr.hard.passed}/${denom} passed${hardSkipped})`
      );
    }

    if (lr.soft && lr.soft.total > 0) {
      const softRatio =
        typeof lr.soft.meanScore === "number"
          ? lr.soft.meanScore
          : typeof lr.soft.parity === "number"
            ? lr.soft.parity
            : typeof lr.soft.passed === "number" && lr.soft.total > 0
              ? lr.soft.passed / lr.soft.total
              : 0;
      const softDenom = lr.soft.evaluated ?? lr.soft.total;
      const softDetails: string[] = [];
      if (typeof lr.soft.passed === "number") {
        softDetails.push(`${lr.soft.passed}/${softDenom} passed`);
      } else {
        softDetails.push(`${lr.soft.total} total`);
      }
      if (typeof lr.soft.warned === "number" && lr.soft.warned > 0) {
        softDetails.push(`${lr.soft.warned} warned`);
      }
      if (typeof lr.soft.failed === "number" && lr.soft.failed > 0) {
        softDetails.push(`${lr.soft.failed} failed`);
      }
      if (typeof lr.soft.skipped === "number" && lr.soft.skipped > 0) {
        softDetails.push(`${lr.soft.skipped} skipped`);
      }
      lines.push(
        `Soft Parity:     ${renderProgressBar(softRatio, useColor)} ${formatPercent(softRatio)} (${softDetails.join(", ")})`
      );
    }

    if (typeof lr.compositeScore === "number" && Number.isFinite(lr.compositeScore)) {
      lines.push(
        `Composite Score: ${renderProgressBar(lr.compositeScore, useColor)} ${formatPercent(lr.compositeScore)}`
      );
    } else if (typeof lr.parity === "number" && Number.isFinite(lr.parity)) {
      lines.push(
        `Parity:          ${renderProgressBar(lr.parity, useColor)} ${formatPercent(lr.parity)}`
      );
    } else if (typeof lr.parity === "string" && lr.parity.trim().length > 0) {
      lines.push(`Parity:          ${sanitizeLine(lr.parity)}`);
    }

    if (typeof lr.nextAction === "string" && lr.nextAction.trim().length > 0 && lr.nextAction !== "none") {
      lines.push(`Next Action:     ${sanitizeLine(lr.nextAction)}`);
    }
  } else {
    lines.push(`Last Report:     ${style("No parity report yet", ANSI.dim, useColor)}`);
  }

  return lines.join("\n");
}

function invariantStatusBadge(status: InvariantResult["status"], useColor: boolean): string {
  switch (status) {
    case "pass":
      return style("[PASS]", `${ANSI.bold}${ANSI.green}`, useColor);
    case "warn":
      return style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "skipped":
      return style("[SKIP]", `${ANSI.bold}${ANSI.dim}`, useColor);
    case "error":
      return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
    case "fail":
      return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
  }
}

function formatCompactJson(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    const raw = JSON.stringify(sanitizeDiffValue(value));
    if (raw === undefined) return "undefined";
    return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  } catch {
    return sanitizeLine(String(value));
  }
}

function extractUnifiedDiff(diff: Record<string, unknown>): { text: string; sourceKey: string } | null {
  const candidates: Array<[string, unknown]> = [
    ["unified", diff.unified],
    ["goldenStdout", isRecord(diff.goldenStdout) ? diff.goldenStdout.unified : undefined],
    ["stdout", isRecord(diff.stdout) ? diff.stdout.unified : undefined],
    ["body", isRecord(diff.body) ? diff.body.unified : undefined]
  ];
  for (const [sourceKey, candidate] of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { text: candidate, sourceKey };
    }
  }
  return null;
}

function formatUnifiedDiffLines(unified: string, useColor: boolean, maxLines: number): string[] {
  const rawLines = unified.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty line caused by trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const shown = rawLines.slice(0, maxLines);
  const out: string[] = [];

  for (const raw of shown) {
    let formatted: string;
    if (raw.startsWith("@@")) {
      formatted = style(sanitizeText(raw), ANSI.cyan, useColor);
    } else if (raw.startsWith("+++ ")) {
      formatted = style(`+++ ${sanitizeText(raw.slice(4))}`, ANSI.bold, useColor);
    } else if (raw.startsWith("--- ")) {
      formatted = style(`--- ${sanitizeText(raw.slice(4))}`, ANSI.bold, useColor);
    } else if (raw.startsWith("+")) {
      formatted = style(`+${sanitizeText(raw.slice(1))}`, ANSI.green, useColor);
    } else if (raw.startsWith("-")) {
      formatted = style(`-${sanitizeText(raw.slice(1))}`, ANSI.red, useColor);
    } else if (raw.startsWith(" ")) {
      formatted = ` ${sanitizeText(raw.slice(1))}`;
    } else {
      formatted = sanitizeText(raw);
    }
    out.push(`    ${formatted}`);
  }

  if (rawLines.length > maxLines) {
    out.push(
      `    ${style(`... (${rawLines.length - maxLines} more diff line(s) truncated)`, ANSI.dim, useColor)}`
    );
  }
  return out;
}

function formatJsonDiffEntries(
  label: string,
  entries: unknown[],
  useColor: boolean
): string[] {
  const out: string[] = [`  ${style(label, ANSI.bold, useColor)}`];
  const shown = entries.slice(0, MAX_DIFF_ITEMS);
  for (const entry of shown) {
    if (isRecord(entry)) {
      const entryPath = sanitizeLine(String(entry.path ?? "$"));
      if (typeof entry.message === "string") {
        out.push(`    - ${entryPath}: ${sanitizeLine(entry.message)}`);
      } else {
        const expectedVal = Object.prototype.hasOwnProperty.call(entry, "expected")
          ? entry.expected
          : entry.matches;
        const expStr = formatCompactJson(expectedVal);
        const actStr = formatCompactJson(entry.actual);
        out.push(`    - ${entryPath}: expected ${expStr}, got ${actStr}`);
      }
    } else {
      out.push(`    - ${formatCompactJson(entry)}`);
    }
  }
  if (entries.length > MAX_DIFF_ITEMS) {
    out.push(`    ${style(`... and ${entries.length - MAX_DIFF_ITEMS} more`, ANSI.dim, useColor)}`);
  }
  return out;
}

function formatSingleInvariantDiff(
  item: InvariantResult,
  useColor: boolean,
  maxDiffLines: number
): string[] {
  const lines: string[] = [];
  const redacted = isRedactedHoldout(item);
  const badge = invariantStatusBadge(item.status, useColor);
  const meta = style(`(${item.type}, ${item.severity})`, ANSI.dim, useColor);
  const redactedTag = redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
  lines.push(`${badge} ${sanitizeLine(item.id)} ${meta}${redactedTag}`);

  if (redacted) {
    if (item.failures && item.failures.length > 0) {
      for (const f of item.failures.slice(0, MAX_DIFF_ITEMS)) {
        lines.push(`  - ${sanitizeLine(f)}`);
      }
    } else if (item.status === "fail" || item.status === "error") {
      lines.push("  - Holdout invariant failed (expected details redacted)");
    } else if (item.status === "pass") {
      lines.push("  No differences.");
    }
    return lines;
  }

  let hasDetails = false;

  if (item.failures && item.failures.length > 0) {
    hasDetails = true;
    const shownFailures = item.failures.slice(0, MAX_DIFF_ITEMS);
    for (const f of shownFailures) {
      lines.push(`  - ${sanitizeLine(f)}`);
    }
    if (item.failures.length > MAX_DIFF_ITEMS) {
      lines.push(
        `  ${style(`... and ${item.failures.length - MAX_DIFF_ITEMS} more failure(s)`, ANSI.dim, useColor)}`
      );
    }
  } else if (item.reason) {
    hasDetails = true;
    lines.push(`  - ${sanitizeLine(item.reason)}`);
  } else if (item.diagnostic?.message) {
    hasDetails = true;
    lines.push(`  - [${sanitizeLine(item.diagnostic.code)}] ${sanitizeLine(item.diagnostic.message)}`);
  }

  if (typeof item.repro === "string" && item.repro.trim().length > 0) {
    hasDetails = true;
    lines.push(`  ${style("repro:", ANSI.dim, useColor)} ${sanitizeLine(item.repro)}`);
  }

  if (isRecord(item.diff)) {
    const unified = extractUnifiedDiff(item.diff);
    const handledKeys = new Set<string>(["diffPng", "diffPath", "diffPngPath", "candidatePath", "referencePath"]);

    if (Array.isArray(item.diff.jsonPaths) && item.diff.jsonPaths.length > 0) {
      hasDetails = true;
      handledKeys.add("jsonPaths");
      lines.push(...formatJsonDiffEntries("JSON Path Diff:", item.diff.jsonPaths, useColor));
    }
    if (Array.isArray(item.diff.jsonSubset) && item.diff.jsonSubset.length > 0) {
      hasDetails = true;
      handledKeys.add("jsonSubset");
      lines.push(...formatJsonDiffEntries("JSON Subset Diff:", item.diff.jsonSubset, useColor));
    }
    if (Array.isArray(item.diff.jsonSchema) && item.diff.jsonSchema.length > 0) {
      hasDetails = true;
      handledKeys.add("jsonSchema");
      lines.push(...formatJsonDiffEntries("JSON Schema Diff:", item.diff.jsonSchema, useColor));
    }

    if (unified) {
      hasDetails = true;
      handledKeys.add(unified.sourceKey);
      lines.push(`  ${style("Unified Diff:", ANSI.bold, useColor)}`);
      lines.push(...formatUnifiedDiffLines(unified.text, useColor, maxDiffLines));
    }

    const rest: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(item.diff)) {
      if (handledKeys.has(key) || val === undefined) continue;
      if (SENSITIVE_KEY_RE.test(key)) {
        rest[key] = "[REDACTED]";
      } else {
        rest[key] = sanitizeDiffValue(val);
      }
    }

    if (Object.keys(rest).length > 0) {
      hasDetails = true;
      const serialized = JSON.stringify(rest, null, 2);
      if (serialized && serialized !== "{}") {
        const jsonLines = serialized.split("\n");
        lines.push(`  ${style("Diff:", ANSI.bold, useColor)}`);
        for (const jl of jsonLines.slice(0, MAX_JSON_DIFF_LINES)) {
          lines.push(`    ${sanitizeText(jl)}`);
        }
        if (jsonLines.length > MAX_JSON_DIFF_LINES) {
          lines.push(
            `    ${style(`... (${jsonLines.length - MAX_JSON_DIFF_LINES} more JSON line(s) truncated)`, ANSI.dim, useColor)}`
          );
        }
      }
    }
  }

  if (!hasDetails && item.status === "pass") {
    lines.push("  No differences.");
  }

  return lines;
}

function isParityReport(target: ParityReport | InvariantResult): target is ParityReport {
  return "results" in target && Array.isArray(target.results);
}

export function formatPrettyDiff(
  target: ParityReport | InvariantResult,
  options: FormatPrettyDiffOptions = {}
): string {
  const useColor = options.color === true;
  const maxDiffLines =
    typeof options.maxDiffLines === "number" && Number.isFinite(options.maxDiffLines) && options.maxDiffLines > 0
      ? Math.floor(options.maxDiffLines)
      : MAX_DIFF_LINES;

  if (isParityReport(target)) {
    const report = target;
    const lines: string[] = [];
    const banner = style(
      `[${gateBannerText(report.gate.status)}]`,
      gateBannerColor(report.gate.status),
      useColor
    );
    lines.push(
      `${banner} Parity Diff (${report.hard.passed}/${report.hard.evaluated} hard passed, ${formatPercent(report.hard.parity)})`
    );
    lines.push(
      `Hard Parity:     ${renderProgressBar(report.hard.parity, useColor)} ${formatPercent(report.hard.parity)} (${report.hard.passed}/${report.hard.evaluated} passed)`
    );

    const issues = report.results
      .filter((r) => r.status === "fail" || r.status === "error" || r.status === "warn")
      .sort((a, b) => {
        const rank = (s: InvariantResult["status"]) => (s === "fail" || s === "error" ? 0 : 1);
        return rank(a.status) - rank(b.status);
      });

    if (issues.length === 0) {
      lines.push("No failing or warning invariants.");
      return lines.join("\n");
    }

    lines.push(`Issues (${issues.length}):`);
    const shown = issues.slice(0, MAX_LISTED_INVARIANTS);
    for (const item of shown) {
      lines.push("");
      lines.push(...formatSingleInvariantDiff(item, useColor, maxDiffLines));
    }
    if (issues.length > MAX_LISTED_INVARIANTS) {
      lines.push("");
      lines.push(`... and ${issues.length - MAX_LISTED_INVARIANTS} more invariant(s) omitted`);
    }
    return lines.join("\n");
  }

  return formatSingleInvariantDiff(target, useColor, maxDiffLines).join("\n");
}
