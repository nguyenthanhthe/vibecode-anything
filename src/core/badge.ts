/**
 * Zero-dependency GitHub parity SVG badge and PR/CI Markdown summary generators.
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "./store.js";
import type { GateStatus, InvariantResult, ParityReport, SliceStatus, SliceSummary } from "./types.js";

export interface BadgeOptions {
  label?: string;
}

export interface PrSummaryOptions {
  contractName?: string;
  target?: string;
  slices?: SliceSummary;
  reportHtmlPath?: string;
  holdoutCount?: number;
}

const DEFAULT_BADGE_LABEL = "vibecode parity";
const BADGE_HEIGHT = 20;
const BADGE_LABEL_BG = "#555555";
const MAX_VISIBLE_ISSUES = 15;
const MAX_HOLDOUT_ISSUES = 15;

const STATUS_STYLE: Record<GateStatus, { color: string; shortLabel: string; icon: string; banner: string }> = {
  pass: {
    color: "#16a34a",
    shortLabel: "PASS",
    icon: "✅",
    banner: "PASS"
  },
  pass_with_warnings: {
    color: "#d97706",
    shortLabel: "WARN",
    icon: "⚠️",
    banner: "PASS WITH WARNINGS"
  },
  fail: {
    color: "#dc2626",
    shortLabel: "FAIL",
    icon: "❌",
    banner: "FAIL"
  },
  incomplete: {
    color: "#64748b",
    shortLabel: "INCOMPLETE",
    icon: "⚪",
    banner: "INCOMPLETE"
  }
};

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatPercent(ratio: unknown): string {
  return `${(clamp01(ratio) * 100).toFixed(1)}%`;
}

function resolveGateStyle(status: GateStatus | string): { color: string; shortLabel: string; icon: string; banner: string } {
  if (status === "pass" || status === "pass_with_warnings" || status === "fail" || status === "incomplete") {
    return STATUS_STYLE[status];
  }
  return STATUS_STYLE.fail;
}

function normalizeSingleLine(text: string): string {
  return String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeXml(value: string): string {
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function estimateCharWidth(ch: string, bold: boolean): number {
  const factor = bold ? 1.06 : 1.0;
  if ("ilI1.,:;!|'`".includes(ch)) return 4.2 * factor;
  if ("fjrt()-/\\[]".includes(ch)) return 4.8 * factor;
  if (ch === " ") return 4.0 * factor;
  if ("mwMW%@".includes(ch)) return 9.4 * factor;
  if (ch >= "A" && ch <= "Z") return 7.6 * factor;
  if (ch.charCodeAt(0) > 127) return 8.8 * factor;
  return 6.5 * factor;
}

function computeSegmentWidth(text: string, bold: boolean): number {
  let width = 0;
  for (const ch of text) {
    width += estimateCharWidth(ch, bold);
  }
  const padded = Math.ceil(width) + 14;
  return Math.max(36, padded);
}

function formatCoord(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

function redactSensitiveText(input: string): string {
  let out = String(input);
  // Mask vault paths (.vibecode-vault/... and holdouts.json paths)
  out = out.replace(/[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi, "[REDACTED_VAULT_PATH]");
  out = out.replace(/(?:[A-Za-z]:\\|\/)[^\s"'`<>()[\]{}]*holdouts?(?:-[a-f0-9]+)?\.json/gi, "[REDACTED_VAULT_PATH]");
  // Mask URL basic auth credentials (scheme://user:pass@host)
  out = out.replace(/(https?:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi, "$1[REDACTED]$3");
  // Mask sensitive URL query parameters
  out = out.replace(
    /([?&](?:access_token|id_token|refresh_token|token|api[_-]?key|apikey|secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|client_secret)=)([^&#\s"'`<>]+)/gi,
    "$1[REDACTED]"
  );
  // Mask Cookie / Set-Cookie header values (may contain semicolons and spaces)
  out = out.replace(
    /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi,
    "$1[REDACTED]"
  );
  // Mask quoted header strings such as -H "Authorization: Bearer ..." or -H 'X-Api-Key: ...'
  out = out.replace(
    /(["']\s*(?:authorization|proxy-authorization|x-api-key|x-auth-token)\s*[:=]\s*)(?:(?:bearer|basic|token|digest|apikey)\s+)?([^"'`\r\n]+)/gi,
    "$1[REDACTED]"
  );
  // Mask JSON/object header pairs such as "Authorization": "Bearer ..."
  out = out.replace(
    /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token)\b["']\s*[:=]\s*["'])(?:(?:bearer|basic|token|digest|apikey)\s+)?([^"'`\r\n]+)/gi,
    "$1[REDACTED]"
  );
  // Mask unquoted header assignments such as Authorization: Bearer ... or X-Api-Key=abc
  out = out.replace(
    /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token)\b\s*[:=]\s*)(?:(?:bearer|basic|token|digest|apikey)\s+)?([^\s"'`;&,}\r\n]+)/gi,
    "$1[REDACTED]"
  );
  // Mask standalone Bearer tokens
  out = out.replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]{2,})/gi, "$1[REDACTED]");
  return out;
}

function escapeTableCell(value: string): string {
  return normalizeSingleLine(redactSensitiveText(value)).replace(/\|/g, "\\|");
}

function formatCodeSpan(value: string): string {
  const clean = normalizeSingleLine(redactSensitiveText(value));
  const longestBackticks = (clean.match(/`+/g) ?? []).reduce((max, s) => Math.max(max, s.length), 0);
  const fence = "`".repeat(longestBackticks + 1);
  const needsSpace = clean.startsWith("`") || clean.endsWith("`");
  return needsSpace ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function formatCodeBlock(value: string, lang = "sh"): string {
  const clean = redactSensitiveText(value).replace(/\r\n?/g, "\n").trim();
  const longestBackticks = (clean.match(/`+/g) ?? []).reduce((max, s) => Math.max(max, s.length), 0);
  const fence = "`".repeat(Math.max(3, longestBackticks + 1));
  return `${fence}${lang}\n${clean}\n${fence}`;
}

function isHoldoutResult(item: InvariantResult): boolean {
  const raw = item as unknown as Record<string, unknown>;
  return (
    item.metrics?.redacted === true ||
    item.metrics?.holdout === true ||
    raw.holdout === true
  );
}

function getSafeHoldoutHint(item: InvariantResult): string {
  const raw = item as unknown as Record<string, unknown>;
  if (typeof raw.holdoutHint === "string" && raw.holdoutHint.trim().length > 0) {
    const hint = normalizeSingleLine(redactSensitiveText(raw.holdoutHint));
    if (hint && !/\[REDACTED_VAULT_PATH\]/.test(hint)) {
      return hint;
    }
  }
  if (
    item.metrics?.redacted === true &&
    Array.isArray(item.failures) &&
    typeof item.failures[0] === "string" &&
    item.failures[0].trim().length > 0 &&
    !/\.vibecode-vault|holdouts?(?:-[a-f0-9]+)?\.json/i.test(item.failures[0])
  ) {
    return normalizeSingleLine(redactSensitiveText(item.failures[0]));
  }
  return "Holdout invariant failed (expected details redacted)";
}

function summarizeVisibleIssue(item: InvariantResult): string {
  const raw =
    (Array.isArray(item.failures) && typeof item.failures[0] === "string" && item.failures[0].trim()) ||
    (typeof item.reason === "string" && item.reason.trim()) ||
    (typeof item.diagnostic?.message === "string" && item.diagnostic.message.trim()) ||
    `status=${item.status}`;
  return normalizeSingleLine(redactSensitiveText(raw));
}

function formatSliceStatus(status: SliceStatus): string {
  switch (status) {
    case "passed":
      return "✅ passed";
    case "failed":
      return "❌ failed";
    case "in_progress":
      return "🔄 in_progress";
    case "skipped":
      return "⏭️ skipped";
    case "pending":
    default:
      return "⏳ pending";
  }
}

function issueRank(item: InvariantResult): number {
  const statusRank = item.status === "fail" || item.status === "error" ? 0 : 1;
  const sevRank = item.severity === "hard" ? 0 : 1;
  return statusRank * 2 + sevRank;
}

function writeFileAtomically(outPath: string, content: string): string {
  const resolved = path.resolve(outPath);
  ensureDir(path.dirname(resolved));
  const tmpPath = `${resolved}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

export function renderParityBadgeSvg(report: ParityReport, options: BadgeOptions = {}): string {
  const rawLabel = normalizeSingleLine(options.label ?? "") || DEFAULT_BADGE_LABEL;
  const status = report.gate?.status ?? "fail";
  const style = resolveGateStyle(status);
  const pct = Math.round(clamp01(report.compositeScore) * 100);
  const rawMessage = status === "incomplete" ? style.shortLabel : `${pct}% ${style.shortLabel}`;

  const leftWidth = computeSegmentWidth(rawLabel, false);
  const rightWidth = computeSegmentWidth(rawMessage, true);
  const totalWidth = leftWidth + rightWidth;

  const leftTextX = formatCoord(leftWidth / 2);
  const rightTextX = formatCoord(leftWidth + rightWidth / 2);

  const escapedLabel = escapeXml(rawLabel);
  const escapedMessage = escapeXml(rawMessage);
  const escapedTitle = escapeXml(`${rawLabel}: ${rawMessage}`);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${BADGE_HEIGHT}" role="img" aria-label="${escapedTitle}">`,
    `  <title>${escapedTitle}</title>`,
    `  <g shape-rendering="crispEdges">`,
    `    <rect width="${leftWidth}" height="${BADGE_HEIGHT}" fill="${BADGE_LABEL_BG}"/>`,
    `    <rect x="${leftWidth}" width="${rightWidth}" height="${BADGE_HEIGHT}" fill="${style.color}"/>`,
    `  </g>`,
    `  <g fill="#ffffff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,system-ui,-apple-system,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `    <text x="${leftTextX}" y="14" fill="#ffffff">${escapedLabel}</text>`,
    `    <text x="${rightTextX}" y="14" fill="#ffffff" font-weight="600">${escapedMessage}</text>`,
    `  </g>`,
    `</svg>`,
    ""
  ].join("\n");
}

export function writeParityBadgeSvg(outPath: string, report: ParityReport, options: BadgeOptions = {}): string {
  const svg = renderParityBadgeSvg(report, options);
  return writeFileAtomically(outPath, svg);
}

export function renderPrCommentMarkdown(report: ParityReport, options: PrSummaryOptions = {}): string {
  const status = report.gate?.status ?? "fail";
  const style = resolveGateStyle(status);
  const lines: string[] = [];

  const contractSuffix = options.contractName?.trim()
    ? ` — ${formatCodeSpan(options.contractName)}`
    : "";
  lines.push(`## ${style.icon} Vibecode Parity: ${style.banner}${contractSuffix}`);
  lines.push("");

  const metaParts: string[] = [];
  if (options.target?.trim()) {
    metaParts.push(`**Target:** ${formatCodeSpan(options.target)}`);
  }
  if (typeof options.holdoutCount === "number" && Number.isFinite(options.holdoutCount) && options.holdoutCount > 0) {
    metaParts.push(`**Holdouts:** ${Math.floor(options.holdoutCount)} hidden`);
  }
  if (options.reportHtmlPath?.trim()) {
    metaParts.push(`**HTML Report:** ${formatCodeSpan(options.reportHtmlPath)}`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(" · "));
    lines.push("");
  }

  // Metrics summary table
  const hard = report.hard ?? { passed: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, parity: 0 };
  const soft = report.soft ?? { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 0, parity: 0 };

  const hardDetailParts = [`${hard.passed}/${hard.evaluated} passed`];
  if (hard.failed > 0) hardDetailParts.push(`${hard.failed} failed`);
  if (hard.skipped > 0) hardDetailParts.push(`${hard.skipped} skipped`);
  const hardCell = hard.total > 0
    ? `${formatPercent(hard.parity)} (${hardDetailParts.join(", ")})`
    : "N/A (0 hard)";

  let softCell = "N/A (0 soft)";
  if (soft.total > 0) {
    const softDetailParts = [`${soft.passed}/${soft.evaluated} passed`];
    if (soft.warned > 0) softDetailParts.push(`${soft.warned} warned`);
    if (soft.failed > 0) softDetailParts.push(`${soft.failed} failed`);
    if (soft.skipped > 0) softDetailParts.push(`${soft.skipped} skipped`);
    softCell = `${formatPercent(soft.meanScore)} (${softDetailParts.join(", ")})`;
  }

  const compositeCell = `${formatPercent(report.compositeScore)} (${report.passed}/${report.total} passed)`;

  let antiCheatCell = "N/A";
  if (report.antiCheat) {
    if (report.antiCheat.status === "clean") {
      antiCheatCell = "✅ Clean";
    } else {
      const reasons = (report.antiCheat.reasons ?? [])
        .map((r) => escapeTableCell(r))
        .filter((r) => r.length > 0);
      antiCheatCell = reasons.length > 0
        ? `🚨 Suspected — ${reasons.join("; ")}`
        : "🚨 Suspected";
    }
  }

  const exitCode = typeof report.gate?.exitCode === "number" ? report.gate.exitCode : status === "fail" ? 1 : status === "incomplete" ? 2 : 0;
  const gateExitCell = `\`${exitCode}\` (${style.banner})`;

  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Hard Parity | ${escapeTableCell(hardCell)} |`);
  lines.push(`| Soft Perceptual | ${escapeTableCell(softCell)} |`);
  lines.push(`| Composite Score | ${escapeTableCell(compositeCell)} |`);
  lines.push(`| Anti-Cheat | ${antiCheatCell} |`);
  lines.push(`| Gate Exit Code | ${gateExitCell} |`);
  lines.push("");

  if (Array.isArray(report.gate?.reasons) && report.gate.reasons.length > 0) {
    lines.push("**Gate Reasons:**");
    for (const reason of report.gate.reasons) {
      const clean = normalizeSingleLine(redactSensitiveText(reason));
      if (clean) lines.push(`- ${clean}`);
    }
    lines.push("");
  }

  if (report.nextAction && report.nextAction !== "none") {
    lines.push(`**Next Action:** ${formatCodeSpan(report.nextAction)}`);
    lines.push("");
  }

  // Optional Slices progress table
  if (options.slices && options.slices.total > 0) {
    const s = options.slices;
    const nextPart = s.nextSlice ? ` · Next: ${formatCodeSpan(s.nextSlice)}` : "";
    lines.push(`### Slices Progress (${s.passed}/${s.total} passed — ${formatPercent(s.completionRatio)})${nextPart}`);
    lines.push("");
    if (Array.isArray(s.slices) && s.slices.length > 0) {
      lines.push("| Slice | Title | Status | Invariants | Score |");
      lines.push("| --- | --- | --- | ---: | ---: |");
      for (const slice of s.slices) {
        const scoreCell = typeof slice.lastScore === "number" && Number.isFinite(slice.lastScore)
          ? formatPercent(slice.lastScore)
          : "—";
        lines.push(
          `| ${formatCodeSpan(slice.id)} | ${escapeTableCell(slice.title)} | ${formatSliceStatus(slice.status)} | ${slice.invariantCount} | ${scoreCell} |`
        );
      }
      lines.push("");
    }
  }

  // Failing / warned invariants (visible vs redacted holdouts)
  const issues = (report.results ?? [])
    .filter((r) => r.status === "fail" || r.status === "error" || r.status === "warn")
    .sort((a, b) => issueRank(a) - issueRank(b));

  const visibleIssues = issues.filter((r) => !isHoldoutResult(r));
  const holdoutIssues = issues.filter((r) => isHoldoutResult(r));

  if (visibleIssues.length > 0) {
    lines.push(`### Failing & Warned Invariants (${visibleIssues.length})`);
    lines.push("");
    const shown = visibleIssues.slice(0, MAX_VISIBLE_ISSUES);
    for (const item of shown) {
      const badge = item.status === "warn" ? "⚠️ WARN" : item.status === "error" ? "❌ ERROR" : "❌ FAIL";
      const summary = summarizeVisibleIssue(item);
      lines.push(`- **${badge}** ${formatCodeSpan(item.id)} (${item.severity}, ${escapeTableCell(String(item.type))}): ${summary}`);
      if (typeof item.repro === "string" && item.repro.trim().length > 0) {
        lines.push("");
        lines.push("  Repro:");
        const block = formatCodeBlock(item.repro, "sh")
          .split("\n")
          .map((l) => `  ${l}`)
          .join("\n");
        lines.push(block);
      }
    }
    if (visibleIssues.length > MAX_VISIBLE_ISSUES) {
      lines.push("");
      lines.push(`_... and ${visibleIssues.length - MAX_VISIBLE_ISSUES} more visible failing/warned invariant(s)._`);
    }
    lines.push("");
  }

  if (holdoutIssues.length > 0) {
    lines.push(`### Holdout Failures (${holdoutIssues.length} redacted)`);
    lines.push("");
    const shownHoldouts = holdoutIssues.slice(0, MAX_HOLDOUT_ISSUES);
    for (const item of shownHoldouts) {
      const badge = item.status === "warn" ? "⚠️ WARN" : "❌ FAIL";
      const hint = getSafeHoldoutHint(item);
      lines.push(`- **${badge}** ${formatCodeSpan(item.id)} (${item.severity}) _[holdout redacted]_: ${hint}`);
    }
    if (holdoutIssues.length > MAX_HOLDOUT_ISSUES) {
      lines.push("");
      lines.push(`_... and ${holdoutIssues.length - MAX_HOLDOUT_ISSUES} more redacted holdout failure(s)._`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function writePrCommentMarkdown(outPath: string, report: ParityReport, options: PrSummaryOptions = {}): string {
  const markdown = renderPrCommentMarkdown(report, options);
  return writeFileAtomically(outPath, markdown);
}
