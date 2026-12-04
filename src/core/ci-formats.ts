/**
 * Zero-dependency SARIF 2.1.0 JSON and JUnit XML exporters for CI platforms
 * (GitHub Code Scanning, GitLab CI, Jenkins, Azure DevOps, Buildkite).
 *
 * Strictly preserves holdout redaction and strips secrets/vault paths.
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "./store.js";
import type { InvariantResult, ParityReport } from "./types.js";

export interface SarifReportOptions {
  contractName?: string;
  target?: string;
  toolVersion?: string;
  uriBaseId?: string;
}

export interface JunitXmlOptions {
  suiteName?: string;
  target?: string;
}

interface SarifMessage {
  text: string;
}

interface SarifReportingDescriptor {
  id: string;
  shortDescription: SarifMessage;
  defaultConfiguration: {
    level: "error" | "warning" | "note";
  };
  properties: Record<string, unknown>;
}

interface SarifArtifactLocation {
  uri: string;
  uriBaseId?: string;
}

interface SarifLocation {
  physicalLocation: {
    artifactLocation: SarifArtifactLocation;
  };
}

interface SarifResult {
  ruleId: string;
  level: "error" | "warning" | "note";
  message: SarifMessage;
  locations: SarifLocation[];
  properties: Record<string, unknown>;
}

interface SarifInvocation {
  executionSuccessful: boolean;
  endTimeUtc?: string;
}

interface SarifRun {
  tool: {
    driver: {
      name: string;
      version: string;
      informationUri: string;
      rules: SarifReportingDescriptor[];
    };
  };
  invocations: SarifInvocation[];
  results: SarifResult[];
  properties?: Record<string, unknown>;
}

interface SarifLog {
  $schema: string;
  version: string;
  runs: SarifRun[];
}

const SARIF_SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";
const SARIF_VERSION = "2.1.0";
const TOOL_NAME = "vibecode-anything";
const DEFAULT_TOOL_VERSION = "0.4.0";
const TOOL_INFO_URI = "https://github.com/nguyenthanhthe/vibecode-anything";
const DEFAULT_SPEC_URI = ".vibecode/contract.json";
const DEFAULT_HOLDOUT_MESSAGE = "Holdout invariant failed (expected details redacted)";
const DEFAULT_HOLDOUT_SKIPPED_MESSAGE = "Holdout invariant skipped (details redacted)";
const DEFAULT_ANTICHEAT_REASON = "Anti-cheat check suspected bypass or tampering";
const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const VAULT_PATH_RE = /\.vibecode-vault\b|holdouts?(?:-[a-f0-9]+)?\.json/i;

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stripControlChars(text: string): string {
  return String(text).replace(INVALID_XML_CONTROL_RE, "");
}

function normalizeSingleLine(text: string): string {
  return stripControlChars(text)
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMultiLine(text: string): string {
  return stripControlChars(text)
    .replace(/\r\n?/g, "\n")
    .trim();
}

function escapeXml(value: string): string {
  return stripControlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function redactSensitiveText(input: string): string {
  let out = String(input);
  // Mask vault paths (.vibecode-vault/... and holdouts[-hash].json paths)
  out = out.replace(/[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi, "[REDACTED_VAULT_PATH]");
  out = out.replace(/[^\s"'`<>()[\]{}]*\bholdouts?(?:-[a-f0-9]+)?\.json\b/gi, "[REDACTED_VAULT_PATH]");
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
    if (hint && !hint.includes("[REDACTED_VAULT_PATH]")) {
      return hint;
    }
  }
  if (
    item.metrics?.redacted === true &&
    Array.isArray(item.failures) &&
    typeof item.failures[0] === "string" &&
    item.failures[0].trim().length > 0 &&
    !VAULT_PATH_RE.test(item.failures[0])
  ) {
    const candidate = normalizeSingleLine(redactSensitiveText(item.failures[0]));
    if (candidate && !candidate.includes("[REDACTED_VAULT_PATH]")) {
      return candidate;
    }
  }
  return DEFAULT_HOLDOUT_MESSAGE;
}

function summarizeVisibleIssue(item: InvariantResult): string {
  const raw =
    (Array.isArray(item.failures) && typeof item.failures[0] === "string" && item.failures[0].trim()) ||
    (typeof item.reason === "string" && item.reason.trim()) ||
    (typeof item.diagnostic?.message === "string" && item.diagnostic.message.trim()) ||
    `status=${item.status}`;
  return normalizeSingleLine(redactSensitiveText(raw));
}

function collectVisibleDetails(item: InvariantResult): string {
  const parts: string[] = [];
  if (Array.isArray(item.failures)) {
    for (const failure of item.failures) {
      if (typeof failure === "string" && failure.trim().length > 0) {
        const clean = normalizeMultiLine(redactSensitiveText(failure));
        if (clean && !parts.includes(clean)) {
          parts.push(clean);
        }
      }
    }
  }
  if (parts.length === 0 && typeof item.reason === "string" && item.reason.trim().length > 0) {
    const clean = normalizeMultiLine(redactSensitiveText(item.reason));
    if (clean) parts.push(clean);
  }
  if (parts.length === 0 && typeof item.diagnostic?.message === "string" && item.diagnostic.message.trim().length > 0) {
    const clean = normalizeMultiLine(redactSensitiveText(item.diagnostic.message));
    if (clean) parts.push(clean);
  }
  if (parts.length === 0) {
    parts.push(`status=${item.status}`);
  }
  if (typeof item.repro === "string" && item.repro.trim().length > 0) {
    const cleanRepro = normalizeSingleLine(redactSensitiveText(item.repro));
    if (cleanRepro) {
      parts.push(`Repro: ${cleanRepro}`);
    }
  }
  return parts.join("\n");
}

function sanitizeId(raw: string): string {
  const clean = normalizeSingleLine(redactSensitiveText(raw))
    .replace(/\.{2,}/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return clean || "unknown";
}

function sanitizeArtifactUri(target?: string): string {
  if (typeof target !== "string" || target.trim().length === 0) {
    return DEFAULT_SPEC_URI;
  }
  const clean = normalizeSingleLine(redactSensitiveText(target));
  if (!clean || clean.includes("[REDACTED_VAULT_PATH]")) {
    return DEFAULT_SPEC_URI;
  }
  const normalized = clean.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized || DEFAULT_SPEC_URI;
}

function sanitizeAntiCheatReasonText(report: ParityReport): string {
  const reasons = (report.antiCheat?.reasons ?? [])
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    .map((r) => normalizeSingleLine(redactSensitiveText(r)))
    .filter((r) => r.length > 0);
  return reasons.length > 0 ? reasons.join("; ") : DEFAULT_ANTICHEAT_REASON;
}

function formatDurationSeconds(durationMs: unknown): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return "0.000";
  }
  return (durationMs / 1000).toFixed(3);
}

function writeFileAtomically(outPath: string, content: string): string {
  const resolved = path.resolve(outPath);
  ensureDir(path.dirname(resolved));
  const tmpPath = `${resolved}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

export function renderSarifReport(report: ParityReport, options: SarifReportOptions = {}): string {
  const toolVersion = normalizeSingleLine(options.toolVersion ?? "") || DEFAULT_TOOL_VERSION;
  const cleanContractName = options.contractName?.trim()
    ? normalizeSingleLine(redactSensitiveText(options.contractName))
    : "";
  const cleanUriBaseId = options.uriBaseId?.trim()
    ? sanitizeId(options.uriBaseId)
    : "";
  const artifactUri = sanitizeArtifactUri(options.target);
  const artifactLocation: SarifArtifactLocation = {
    uri: artifactUri,
    ...(cleanUriBaseId ? { uriBaseId: cleanUriBaseId } : {})
  };

  const ruleMap = new Map<string, SarifReportingDescriptor>();
  const sarifResults: SarifResult[] = [];
  const items = Array.isArray(report.results) ? report.results : [];

  for (const item of items) {
    if (item.status !== "fail" && item.status !== "error" && item.status !== "warn") {
      continue;
    }

    const holdout = isHoldoutResult(item);
    const cleanId = normalizeSingleLine(redactSensitiveText(item.id)) || "unknown";
    const cleanType = normalizeSingleLine(redactSensitiveText(String(item.type))) || "unknown";
    const ruleId = `vibecode/${sanitizeId(item.id)}`;
    const typeTag = `vibecode/${sanitizeId(String(item.type))}`;
    const level: "error" | "warning" =
      item.status === "warn" ? "warning" : item.severity === "hard" ? "error" : "warning";

    if (!ruleMap.has(ruleId)) {
      ruleMap.set(ruleId, {
        id: ruleId,
        shortDescription: {
          text: holdout
            ? `Holdout ${item.severity} parity invariant (${cleanType})`
            : `Parity invariant ${cleanId} (${item.severity}, ${cleanType})`
        },
        defaultConfiguration: { level },
        properties: {
          category: typeTag,
          invariantType: cleanType,
          severity: item.severity,
          tags: [typeTag, item.severity, ...(holdout ? ["holdout"] : [])]
        }
      });
    }

    const messageText = holdout ? getSafeHoldoutHint(item) : collectVisibleDetails(item);

    sarifResults.push({
      ruleId,
      level,
      message: { text: messageText },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { ...artifactLocation }
          }
        }
      ],
      properties: {
        invariantId: cleanId,
        invariantType: cleanType,
        severity: item.severity,
        status: item.status,
        score: finiteNumber(item.score, 0),
        redacted: holdout
      }
    });
  }

  if (report.antiCheat?.status === "suspected") {
    const antiCheatRuleId = "vibecode/anti-cheat";
    if (!ruleMap.has(antiCheatRuleId)) {
      ruleMap.set(antiCheatRuleId, {
        id: antiCheatRuleId,
        shortDescription: {
          text: "Anti-cheat integrity check detected suspected bypass or tampering"
        },
        defaultConfiguration: { level: "error" },
        properties: {
          category: antiCheatRuleId,
          tags: [antiCheatRuleId, "integrity", "security"]
        }
      });
    }

    sarifResults.push({
      ruleId: antiCheatRuleId,
      level: "error",
      message: { text: sanitizeAntiCheatReasonText(report) },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { ...artifactLocation }
          }
        }
      ],
      properties: {
        antiCheatStatus: "suspected",
        severity: "hard",
        status: "fail",
        redacted: false
      }
    });
  }

  const cleanTimestamp = typeof report.timestamp === "string" ? normalizeSingleLine(report.timestamp) : "";
  const invocation: SarifInvocation = {
    executionSuccessful: Boolean(report.gate?.passed),
    ...(cleanTimestamp ? { endTimeUtc: cleanTimestamp } : {})
  };

  const run: SarifRun = {
    tool: {
      driver: {
        name: TOOL_NAME,
        version: toolVersion,
        informationUri: TOOL_INFO_URI,
        rules: [...ruleMap.values()]
      }
    },
    invocations: [invocation],
    results: sarifResults,
    properties: {
      ...(cleanContractName ? { contractName: cleanContractName } : {}),
      gateStatus: report.gate?.status ?? "fail",
      compositeScore: finiteNumber(report.compositeScore, 0),
      hardParity: finiteNumber(report.hard?.parity, 0),
      softMeanScore: finiteNumber(report.soft?.meanScore, 0)
    }
  };

  const sarifLog: SarifLog = {
    $schema: SARIF_SCHEMA_URI,
    version: SARIF_VERSION,
    runs: [run]
  };

  return `${JSON.stringify(sarifLog, null, 2)}\n`;
}

export function writeSarifReport(
  report: ParityReport,
  outPath: string,
  options: SarifReportOptions = {}
): string {
  const sarif = renderSarifReport(report, options);
  return writeFileAtomically(outPath, sarif);
}

export function renderJunitXml(report: ParityReport, options: JunitXmlOptions = {}): string {
  const suiteName = options.suiteName?.trim()
    ? normalizeSingleLine(redactSensitiveText(options.suiteName))
    : TOOL_NAME;
  const cleanTarget = options.target?.trim()
    ? normalizeSingleLine(redactSensitiveText(options.target))
    : "";
  const timestamp =
    (typeof report.timestamp === "string" && normalizeSingleLine(report.timestamp)) ||
    new Date().toISOString();

  const items = Array.isArray(report.results) ? report.results : [];
  const antiCheatSuspected = report.antiCheat?.status === "suspected";

  let failuresCount = 0;
  let errorsCount = 0;
  let skippedCount = 0;
  let totalDurationMs = 0;

  const testcaseLines: string[] = [];

  for (const item of items) {
    const holdout = isHoldoutResult(item);
    const cleanType = sanitizeId(String(item.type));
    const classname = `vibecode.${cleanType}`;
    const name = normalizeSingleLine(redactSensitiveText(item.id)) || "unknown";
    const durationMs =
      typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? item.durationMs
        : 0;
    totalDurationMs += durationMs;
    const timeAttr = formatDurationSeconds(durationMs);

    const openAttrs = `classname="${escapeXml(classname)}" name="${escapeXml(name)}" time="${timeAttr}"`;

    if (item.status === "pass") {
      testcaseLines.push(`    <testcase ${openAttrs}/>`);
    } else if (item.status === "skipped") {
      skippedCount += 1;
      const skipMsg = holdout
        ? DEFAULT_HOLDOUT_SKIPPED_MESSAGE
        : normalizeSingleLine(
            redactSensitiveText(
              (typeof item.reason === "string" && item.reason.trim()) ||
                (typeof item.diagnostic?.message === "string" && item.diagnostic.message.trim()) ||
                "Skipped"
            )
          );
      testcaseLines.push(`    <testcase ${openAttrs}>`);
      testcaseLines.push(`      <skipped message="${escapeXml(skipMsg)}"/>`);
      testcaseLines.push(`    </testcase>`);
    } else if (item.status === "warn") {
      const warnBody = holdout ? getSafeHoldoutHint(item) : collectVisibleDetails(item);
      testcaseLines.push(`    <testcase ${openAttrs}>`);
      testcaseLines.push(`      <system-out>${escapeXml(warnBody)}</system-out>`);
      testcaseLines.push(`    </testcase>`);
    } else if (item.status === "error") {
      errorsCount += 1;
      const errMsg = holdout ? getSafeHoldoutHint(item) : summarizeVisibleIssue(item);
      const errBody = holdout ? getSafeHoldoutHint(item) : collectVisibleDetails(item);
      const errType = `${item.severity}:${cleanType}`;
      testcaseLines.push(`    <testcase ${openAttrs}>`);
      testcaseLines.push(
        `      <error message="${escapeXml(errMsg)}" type="${escapeXml(errType)}">${escapeXml(errBody)}</error>`
      );
      testcaseLines.push(`    </testcase>`);
    } else {
      failuresCount += 1;
      const failMsg = holdout ? getSafeHoldoutHint(item) : summarizeVisibleIssue(item);
      const failBody = holdout ? getSafeHoldoutHint(item) : collectVisibleDetails(item);
      const failType = `${item.severity}:${cleanType}`;
      testcaseLines.push(`    <testcase ${openAttrs}>`);
      testcaseLines.push(
        `      <failure message="${escapeXml(failMsg)}" type="${escapeXml(failType)}">${escapeXml(failBody)}</failure>`
      );
      testcaseLines.push(`    </testcase>`);
    }
  }

  if (antiCheatSuspected) {
    failuresCount += 1;
    const reasonText = sanitizeAntiCheatReasonText(report);
    testcaseLines.push(`    <testcase classname="vibecode.antiCheat" name="anti-cheat-gate" time="0.000">`);
    testcaseLines.push(
      `      <failure message="${escapeXml(reasonText)}" type="anti-cheat">${escapeXml(reasonText)}</failure>`
    );
    testcaseLines.push(`    </testcase>`);
  }

  const totalTests = items.length + (antiCheatSuspected ? 1 : 0);
  const totalTime = formatDurationSeconds(totalDurationMs);

  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="${escapeXml(suiteName)}" tests="${totalTests}" failures="${failuresCount}" errors="${errorsCount}" skipped="${skippedCount}" time="${totalTime}">`,
    `  <testsuite name="${escapeXml(suiteName)}" tests="${totalTests}" failures="${failuresCount}" errors="${errorsCount}" skipped="${skippedCount}" time="${totalTime}" timestamp="${escapeXml(timestamp)}">`
  ];

  if (cleanTarget) {
    lines.push(`    <properties>`);
    lines.push(`      <property name="target" value="${escapeXml(cleanTarget)}"/>`);
    lines.push(`      <property name="gateStatus" value="${escapeXml(String(report.gate?.status ?? "fail"))}"/>`);
    lines.push(`    </properties>`);
  }

  for (const tc of testcaseLines) {
    lines.push(tc);
  }

  lines.push(`  </testsuite>`);
  lines.push(`</testsuites>`);

  return `${lines.join("\n")}\n`;
}

export function writeJunitXml(
  report: ParityReport,
  outPath: string,
  options: JunitXmlOptions = {}
): string {
  const xml = renderJunitXml(report, options);
  return writeFileAtomically(outPath, xml);
}
