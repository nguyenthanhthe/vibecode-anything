/**
 * Zero-dependency terminal summary formatter for `--pretty` CLI output.
 */

import type { GateStatus, InvariantResult, ParityReport, SliceSummary } from "./types.js";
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
const BAR_WIDTH = 10;

// Patterns for defense-in-depth sanitization of visible repro/failure lines.
const SENSITIVE_HEADER_VALUE_RE =
  /((?:authorization|cookie|set-cookie|x-api-key|proxy-authorization|x-auth-token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;]+)/gi;
const VAULT_PATH_RE = /(?:[A-Za-z]:\\|\/)[^\s"'`]*holdouts?(?:-[a-f0-9]+)?\.json/gi;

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

function sanitizeLine(text: string): string {
  return text
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(VAULT_PATH_RE, "[REDACTED_VAULT]")
    .replace(/\r?\n/g, " ")
    .trim();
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
