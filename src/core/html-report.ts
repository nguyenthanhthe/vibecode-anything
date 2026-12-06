import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { artifactPath, writeTextFileAtomically } from "./store.js";
import {
  STRICT_CONTROL_CHARS_RE,
  escapeHtml,
  hasCrossPlatformPathEscape,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  redactDeepValue,
  redactSensitiveTextWithOptions,
  resolvePathViaExistingAncestor
} from "./security.js";
import { redactHeaders } from "../ingestors/trace.js";
import type {
  ContractSlice,
  ContractV02,
  FixtureRunSummary,
  GateStatus,
  Invariant,
  InvariantResult,
  ParityReport
} from "./types.js";

export { escapeHtml };

const MAX_PNG_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface RunHistoryEntry {
  iteration: number;
  sliceId?: string;
  agent?: string;
  timestamp: string;
  durationMs: number;
  parity: number;
  compositeScore: number;
  hardPassed: number;
  hardTotal: number;
  gateStatus: string;
  failingInvariantIds: string[];
  diffPngPaths?: string[];
}

export interface BuildHtmlReportOptions {
  contract: ContractV02;
  report: ParityReport;
  history?: RunHistoryEntry[];
  workspaceDir?: string;
}

export interface WriteHtmlReportOptions extends BuildHtmlReportOptions {
  outPath?: string;
}

interface VisualBundle {
  referenceUri: string | null;
  candidateUri: string | null;
  diffUri: string | null;
  omittedNotes: string[];
}

interface PreparedInvariantView {
  id: string;
  type: string;
  severity: string;
  status: string;
  score: number;
  durationMs: number;
  isHoldout: boolean;
  label: string;
  failures: string[];
  reason: string | null;
  metrics: Array<[string, string]>;
  unifiedDiff: string | null;
  jsonDiff: string | null;
  repro: string | null;
  headers: Record<string, string> | null;
  visuals: VisualBundle;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redactSensitiveText(input: string): string {
  return redactSensitiveTextWithOptions(input, { vaultToken: "[REDACTED_VAULT_PATH]" });
}

function redactHeaderRecord(headers: Record<string, string> | undefined): Record<string, string> {
  if (!isRecord(headers)) return {};
  const masked = redactHeaders(headers, "mask");
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(masked)) {
    if (isForbiddenObjectKey(key)) continue;
    const safeKey = redactSensitiveText(key);
    if (isForbiddenObjectKey(safeKey)) continue;
    if (isSensitiveHeaderName(key) || isSensitiveKeyName(key)) {
      out[safeKey] = "[REDACTED]";
    } else {
      out[safeKey] = redactSensitiveText(val);
    }
  }
  return out;
}

function clampRatio(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(1, n));
}

function formatPercent(ratio: number): string {
  return `${(clampRatio(ratio) * 100).toFixed(1)}%`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function gateBadgeMeta(status: GateStatus | string): { label: string; cls: string } {
  switch (status) {
    case "pass":
      return { label: "PASS", cls: "badge-pass" };
    case "pass_with_warnings":
      return { label: "PASS WITH WARNINGS", cls: "badge-warn" };
    case "incomplete":
      return { label: "INCOMPLETE", cls: "badge-skip" };
    case "fail":
    default:
      return { label: "FAIL", cls: "badge-fail" };
  }
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "pass":
    case "passed":
      return "badge-pass";
    case "warn":
    case "in_progress":
      return "badge-warn";
    case "skipped":
    case "pending":
      return "badge-skip";
    case "fail":
    case "failed":
    case "error":
    default:
      return "badge-fail";
  }
}

interface PngCandidate {
  filePath: string;
  allowOsTmp: boolean;
}

function resolveRealBaseDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    if (fs.existsSync(resolved)) {
      return fs.realpathSync(resolved);
    }
  } catch {
    // ignore realpath error
  }
  return resolvePathViaExistingAncestor(resolved) ?? resolved;
}

function readPngDataUri(
  filePath: string,
  options: { workspaceDir?: string; allowOsTmp?: boolean } = {}
): { uri: string | null; note?: string } {
  let fd: number | null = null;
  try {
    if (!filePath || STRICT_CONTROL_CHARS_RE.test(filePath)) return { uri: null };
    if (isInsideVaultDirectory(filePath)) return { uri: null };

    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size <= 0) return { uri: null };

    const viaAncestor = resolvePathViaExistingAncestor(filePath);
    if (!viaAncestor || isInsideVaultDirectory(viaAncestor)) return { uri: null };
    const realFile = fs.realpathSync(filePath);
    if (isInsideVaultDirectory(realFile)) return { uri: null };

    const realWorkspace = resolveRealBaseDir(options.workspaceDir ?? process.cwd());
    let allowed = isPathWithinDir(realFile, realWorkspace, { allowEqual: false });
    if (!allowed && options.allowOsTmp) {
      const realTmp = resolveRealBaseDir(os.tmpdir());
      allowed = isPathWithinDir(realFile, realTmp, { allowEqual: false });
    }
    if (!allowed) return { uri: null };

    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return { uri: null };
    if (stat.size > MAX_PNG_BYTES) {
      return { uri: null, note: `Skipped PNG larger than 2 MB (${(stat.size / (1024 * 1024)).toFixed(2)} MB)` };
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset < PNG_SIGNATURE.length || !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      return { uri: null };
    }
    return { uri: `data:image/png;base64,${buf.subarray(0, offset).toString("base64")}` };
  } catch {
    return { uri: null };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function resolveArtifactPaths(rawPath: string, workspaceDir?: string): PngCandidate[] {
  if (typeof rawPath !== "string" || STRICT_CONTROL_CHARS_RE.test(rawPath)) return [];
  const trimmed = rawPath.trim();
  if (!trimmed || path.isAbsolute(trimmed) || hasCrossPlatformPathEscape(trimmed) || isInsideVaultDirectory(trimmed)) {
    return [];
  }
  const baseDir = workspaceDir ? path.resolve(workspaceDir) : process.cwd();
  return [
    { filePath: artifactPath(trimmed, baseDir), allowOsTmp: false },
    { filePath: path.resolve(baseDir, trimmed), allowOsTmp: false }
  ];
}

function resolveCandidateFilePaths(rawPath: string, workspaceDir?: string): PngCandidate[] {
  if (typeof rawPath !== "string" || STRICT_CONTROL_CHARS_RE.test(rawPath)) return [];
  const trimmed = rawPath.trim();
  if (!trimmed || isInsideVaultDirectory(trimmed)) return [];
  if (path.isAbsolute(trimmed)) {
    return [{ filePath: trimmed, allowOsTmp: true }];
  }
  if (hasCrossPlatformPathEscape(trimmed)) return [];
  const baseDir = workspaceDir ? path.resolve(workspaceDir) : process.cwd();
  return [
    { filePath: path.resolve(baseDir, trimmed), allowOsTmp: false },
    { filePath: artifactPath(trimmed, baseDir), allowOsTmp: false }
  ];
}

function firstExistingPng(pathsToTry: PngCandidate[], workspaceDir?: string): { uri: string | null; note?: string } {
  const seen = new Set<string>();
  for (const candidate of pathsToTry) {
    if (!candidate.filePath || seen.has(candidate.filePath)) continue;
    seen.add(candidate.filePath);
    const loaded = readPngDataUri(candidate.filePath, {
      workspaceDir,
      allowOsTmp: candidate.allowOsTmp
    });
    if (loaded.uri || loaded.note) return loaded;
  }
  return { uri: null };
}

function resolveVisualBundle(
  contract: ContractV02,
  invariant: Invariant | undefined,
  result: InvariantResult,
  workspaceDir: string | undefined
): VisualBundle {
  const omittedNotes: string[] = [];

  // Reference PNG candidates
  const refPaths: PngCandidate[] = [];
  const refKey = invariant?.input?.referenceArtifact;
  if (typeof refKey === "string" && refKey.trim()) {
    const mapped = contract.artifacts?.files?.[refKey];
    if (typeof mapped === "string" && mapped.trim()) {
      refPaths.push(...resolveArtifactPaths(mapped, workspaceDir));
    }
    refPaths.push(...resolveArtifactPaths(refKey, workspaceDir));
  }
  const refFromMetrics =
    (typeof result.metrics?.referencePath === "string" && result.metrics.referencePath) ||
    (typeof result.metrics?.referencePng === "string" && result.metrics.referencePng) ||
    (typeof result.diff?.referencePath === "string" && result.diff.referencePath) ||
    null;
  if (refFromMetrics) {
    refPaths.push(...resolveCandidateFilePaths(refFromMetrics, workspaceDir));
  }

  // Candidate PNG candidates
  const candPaths: PngCandidate[] = [];
  const candRaw = [
    result.metrics?.candidatePath,
    result.metrics?.candidatePngPath,
    result.metrics?.candidatePng,
    result.diff?.candidatePath,
    result.diff?.candidatePngPath,
    result.diff?.candidatePng
  ];
  for (const raw of candRaw) {
    if (typeof raw === "string" && raw.trim()) {
      candPaths.push(...resolveCandidateFilePaths(raw, workspaceDir));
    }
  }

  // Diff Heatmap PNG candidates
  const diffPaths: PngCandidate[] = [];
  const diffRaw = [
    result.metrics?.diffPngPath,
    result.metrics?.diffPng,
    result.diff?.diffPath,
    result.diff?.diffPngPath,
    result.diff?.diffPng
  ];
  for (const raw of diffRaw) {
    if (typeof raw === "string" && raw.trim()) {
      diffPaths.push(...resolveCandidateFilePaths(raw, workspaceDir));
    }
  }

  const refLoaded = firstExistingPng(refPaths, workspaceDir);
  const candLoaded = firstExistingPng(candPaths, workspaceDir);
  const diffLoaded = firstExistingPng(diffPaths, workspaceDir);

  if (refLoaded.note) omittedNotes.push(`Reference: ${refLoaded.note}`);
  if (candLoaded.note) omittedNotes.push(`Candidate: ${candLoaded.note}`);
  if (diffLoaded.note) omittedNotes.push(`Diff: ${diffLoaded.note}`);

  return {
    referenceUri: refLoaded.uri,
    candidateUri: candLoaded.uri,
    diffUri: diffLoaded.uri,
    omittedNotes
  };
}

function extractDiffViews(diff: Record<string, unknown> | undefined): {
  unifiedDiff: string | null;
  jsonDiff: string | null;
} {
  if (!isRecord(diff)) return { unifiedDiff: null, jsonDiff: null };

  const unifiedCandidates: unknown[] = [
    isRecord(diff.goldenStdout) ? diff.goldenStdout.unified : undefined,
    diff.unified,
    isRecord(diff.stdout) ? diff.stdout.unified : undefined,
    isRecord(diff.body) ? diff.body.unified : undefined
  ];

  let unifiedDiff: string | null = null;
  for (const candidate of unifiedCandidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      unifiedDiff = redactSensitiveText(candidate);
      break;
    }
  }

  const restRaw: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(diff)) {
    if (isForbiddenObjectKey(key) || val === undefined) continue;
    if (key === "diffPng" || key === "diffPath" || key === "diffPngPath" || key === "candidatePath" || key === "referencePath") {
      continue;
    }
    if (unifiedDiff && (key === "goldenStdout" || key === "unified")) continue;
    restRaw[key] = val;
  }

  const rest =
    Object.keys(restRaw).length > 0
      ? (redactDeepValue(restRaw, {
          maxDepth: 8,
          redactText: redactSensitiveText,
          sensitiveKeyMode: "value",
          sanitizeNonFiniteNumbers: true,
          truncatedToken: "[TRUNCATED]"
        }) as Record<string, unknown>)
      : {};

  const jsonDiff = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : null;
  return { unifiedDiff, jsonDiff };
}

function formatMetricsEntries(metrics: Record<string, unknown> | undefined): Array<[string, string]> {
  if (!isRecord(metrics)) return [];
  const skipKeys = new Set([
    "candidatePath",
    "candidatePngPath",
    "candidatePng",
    "diffPngPath",
    "diffPng",
    "referencePath",
    "referencePng",
    "matchedRegions"
  ]);
  const out: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(metrics)) {
    if (val === undefined || skipKeys.has(key) || isForbiddenObjectKey(key)) continue;
    const safeKey = redactSensitiveText(key);
    if (isSensitiveHeaderName(key) || isSensitiveKeyName(key)) {
      out.push([safeKey, "[REDACTED]"]);
      continue;
    }
    if (typeof val === "number") {
      out.push([safeKey, Number.isInteger(val) ? String(val) : val.toFixed(4)]);
    } else if (typeof val === "boolean") {
      out.push([safeKey, val ? "true" : "false"]);
    } else if (typeof val === "string") {
      out.push([safeKey, redactSensitiveText(val)]);
    } else if (isRecord(val) && typeof val.width === "number" && typeof val.height === "number") {
      out.push([safeKey, `${val.width}x${val.height}`]);
    }
  }
  return out;
}

function prepareInvariantView(
  contract: ContractV02,
  invariant: Invariant | undefined,
  result: InvariantResult,
  workspaceDir: string | undefined
): PreparedInvariantView {
  const isHoldout = invariant?.holdout === true || result.metrics?.redacted === true;
  const durationMs = typeof result.durationMs === "number" && Number.isFinite(result.durationMs) ? result.durationMs : 0;

  const safeId = redactSensitiveText(String(result.id ?? "unknown"));
  const safeType = redactSensitiveText(String(result.type ?? "unknown"));
  const safeSeverity = redactSensitiveText(String(result.severity ?? "hard"));
  const safeStatus = redactSensitiveText(String(result.status ?? "fail"));

  if (isHoldout) {
    const rawHint =
      typeof invariant?.holdoutHint === "string" && invariant.holdoutHint.trim()
        ? redactSensitiveText(invariant.holdoutHint.trim())
        : null;
    const safeHint = rawHint && !rawHint.includes("[REDACTED_VAULT_PATH]") ? rawHint : null;
    const redactedFailures: string[] = [];
    if (result.status === "fail" || result.status === "error") {
      if (safeHint) {
        redactedFailures.push(safeHint);
      } else if (
        result.metrics?.redacted === true &&
        Array.isArray(result.failures) &&
        typeof result.failures[0] === "string" &&
        result.failures[0].trim() &&
        !/\.vibecode-vault/i.test(result.failures[0])
      ) {
        const scrubbed = redactSensitiveText(result.failures[0].trim());
        redactedFailures.push(
          scrubbed && !scrubbed.includes("[REDACTED_VAULT_PATH]")
            ? scrubbed
            : "Holdout invariant failed (expected details redacted)"
        );
      } else {
        redactedFailures.push("Holdout invariant failed (expected details redacted)");
      }
    }
    return {
      id: safeId,
      type: safeType,
      severity: safeSeverity,
      status: safeStatus,
      score: typeof result.score === "number" ? result.score : 0,
      durationMs,
      isHoldout: true,
      label: safeHint ?? "Holdout invariant (details redacted)",
      failures: redactedFailures,
      reason: null,
      metrics: [["redacted", "true"]],
      unifiedDiff: null,
      jsonDiff: null,
      repro: null,
      headers: null,
      visuals: { referenceUri: null, candidateUri: null, diffUri: null, omittedNotes: [] }
    };
  }

  const label =
    typeof invariant?.description === "string" && invariant.description.trim()
      ? redactSensitiveText(invariant.description.trim())
      : safeId;

  const failures = Array.isArray(result.failures)
    ? result.failures.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map(redactSensitiveText)
    : [];

  const reasonParts: string[] = [];
  if (typeof result.reason === "string" && result.reason.trim()) {
    reasonParts.push(redactSensitiveText(result.reason.trim()));
  }
  if (result.diagnostic?.message) {
    const cleanDiagMsg = redactSensitiveText(result.diagnostic.message);
    if (!reasonParts.includes(cleanDiagMsg)) reasonParts.push(cleanDiagMsg);
  }

  const { unifiedDiff, jsonDiff } = extractDiffViews(result.diff);
  const repro = typeof result.repro === "string" && result.repro.trim() ? redactSensitiveText(result.repro.trim()) : null;
  const maskedHeaders = invariant?.input?.headers ? redactHeaderRecord(invariant.input.headers) : null;
  const headers = maskedHeaders && Object.keys(maskedHeaders).length > 0 ? maskedHeaders : null;
  const visuals = resolveVisualBundle(contract, invariant, result, workspaceDir);

  return {
    id: safeId,
    type: safeType,
    severity: safeSeverity,
    status: safeStatus,
    score: typeof result.score === "number" ? result.score : 0,
    durationMs,
    isHoldout: false,
    label,
    failures,
    reason: reasonParts.length > 0 ? reasonParts.join(" — ") : null,
    metrics: formatMetricsEntries(result.metrics),
    unifiedDiff,
    jsonDiff,
    repro,
    headers,
    visuals
  };
}

function renderUnifiedDiffHtml(unified: string): string {
  const lines = unified.replace(/\r\n?/g, "\n").split("\n");
  const rendered = lines
    .map((line) => {
      let cls = "diff-ctx";
      if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-meta";
      else if (line.startsWith("@@")) cls = "diff-hunk";
      else if (line.startsWith("+")) cls = "diff-add";
      else if (line.startsWith("-")) cls = "diff-del";
      return `<div class="diff-line ${cls}">${escapeHtml(line || " ")}</div>`;
    })
    .join("");
  return `<div class="diff-block" role="region" aria-label="Unified diff">${rendered}</div>`;
}

function renderVisualCompareHtml(invId: string, visuals: VisualBundle): string {
  const hasRef = Boolean(visuals.referenceUri);
  const hasCand = Boolean(visuals.candidateUri);
  const hasDiff = Boolean(visuals.diffUri);

  if (!hasRef && !hasCand && !hasDiff) {
    if (visuals.omittedNotes.length === 0) return "";
    return `<p class="muted-note">${escapeHtml(visuals.omittedNotes.join(" · "))}</p>`;
  }

  const safeId = escapeHtml(invId);
  const noteHtml =
    visuals.omittedNotes.length > 0
      ? `<p class="muted-note">${escapeHtml(visuals.omittedNotes.join(" · "))}</p>`
      : "";

  if (hasRef && hasCand) {
    const diffToggleBtn = hasDiff
      ? `<button type="button" class="btn-ghost diff-toggle-btn" data-diff-toggle aria-pressed="false">Diff Heatmap</button>`
      : "";
    const diffLayer = hasDiff
      ? `<img class="compare-img compare-diff-layer" src="${escapeHtml(visuals.diffUri!)}" alt="Pixel diff heatmap for ${safeId}" hidden>`
      : "";

    return `
      <div class="visual-compare" data-visual-compare>
        <div class="visual-toolbar">
          <span class="visual-title">Visual Comparison</span>
          <div class="visual-actions">
            <span class="visual-split-readout" data-split-readout>50%</span>
            ${diffToggleBtn}
          </div>
        </div>
        <div class="compare-stage" style="--pos: 50%;" data-compare-stage>
          <img class="compare-img compare-base" src="${escapeHtml(visuals.candidateUri!)}" alt="Candidate image for ${safeId}">
          <div class="compare-overlay" data-compare-overlay>
            <img class="compare-img compare-ref" src="${escapeHtml(visuals.referenceUri!)}" alt="Reference image for ${safeId}">
          </div>
          ${diffLayer}
          <div class="compare-divider" data-compare-divider aria-hidden="true">
            <span class="compare-handle">&#8596;</span>
          </div>
          <span class="compare-tag compare-tag-left">Reference</span>
          <span class="compare-tag compare-tag-right">Candidate</span>
          <input
            type="range"
            min="0"
            max="100"
            value="50"
            class="compare-range"
            data-compare-range
            aria-label="Before and after comparison slider for ${safeId}"
          >
        </div>
        ${noteHtml}
      </div>
    `;
  }

  const singleCards: string[] = [];
  if (hasRef) {
    singleCards.push(
      `<figure class="single-img-card"><figcaption>Reference</figcaption><img src="${escapeHtml(visuals.referenceUri!)}" alt="Reference image for ${safeId}"></figure>`
    );
  }
  if (hasCand) {
    singleCards.push(
      `<figure class="single-img-card"><figcaption>Candidate</figcaption><img src="${escapeHtml(visuals.candidateUri!)}" alt="Candidate image for ${safeId}"></figure>`
    );
  }
  if (hasDiff) {
    singleCards.push(
      `<figure class="single-img-card"><figcaption>Diff Heatmap</figcaption><img src="${escapeHtml(visuals.diffUri!)}" alt="Diff heatmap for ${safeId}"></figure>`
    );
  }

  return `<div class="single-img-grid">${singleCards.join("")}</div>${noteHtml}`;
}

function renderConvergenceChart(history: RunHistoryEntry[] | undefined): string {
  if (!Array.isArray(history) || history.length < 2) return "";

  const width = 760;
  const height = 220;
  const padLeft = 48;
  const padRight = 24;
  const padTop = 20;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const count = history.length;
  const xFor = (idx: number): number => (count === 1 ? padLeft : padLeft + (idx / (count - 1)) * plotW);
  const yFor = (ratio: number): number => padTop + (1 - clampRatio(ratio)) * plotH;

  const parityPoints = history.map((entry, idx) => ({
    x: xFor(idx),
    y: yFor(entry.parity),
    entry
  }));
  const compositePoints = history.map((entry, idx) => ({
    x: xFor(idx),
    y: yFor(entry.compositeScore),
    entry
  }));

  const toPolyline = (pts: Array<{ x: number; y: number }>): string =>
    pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((tick) => {
      const y = yFor(tick).toFixed(1);
      return `<g>
        <line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" class="chart-grid" />
        <text x="${padLeft - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" class="chart-axis">${Math.round(tick * 100)}%</text>
      </g>`;
    })
    .join("");

  const xLabels = history
    .map((entry, idx) => {
      if (count > 12 && idx !== 0 && idx !== count - 1 && idx % Math.ceil(count / 8) !== 0) {
        return "";
      }
      const x = xFor(idx).toFixed(1);
      return `<text x="${x}" y="${height - 10}" text-anchor="middle" class="chart-axis">#${escapeHtml(String(entry.iteration))}</text>`;
    })
    .join("");

  const parityDots = parityPoints
    .map(
      (pt) =>
        `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.5" class="chart-dot-parity"><title>Iter #${escapeHtml(String(pt.entry.iteration))}: Hard Parity ${formatPercent(pt.entry.parity)} (${pt.entry.hardPassed}/${pt.entry.hardTotal})</title></circle>`
    )
    .join("");

  const compositeDots = compositePoints
    .map(
      (pt) =>
        `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.5" class="chart-dot-composite"><title>Iter #${escapeHtml(String(pt.entry.iteration))}: Composite ${formatPercent(pt.entry.compositeScore)} (${escapeHtml(redactSensitiveText(pt.entry.gateStatus))})</title></circle>`
    )
    .join("");

  const first = history[0];
  const latest = history[history.length - 1];
  const deltaParity = (clampRatio(latest.parity) - clampRatio(first.parity)) * 100;
  const deltaLabel = `${deltaParity >= 0 ? "+" : ""}${deltaParity.toFixed(1)}%`;

  return `
    <section class="panel" aria-label="Iteration convergence">
      <div class="panel-head">
        <h2>Iteration Convergence</h2>
        <div class="chart-legend">
          <span class="legend-item"><span class="legend-dot legend-parity"></span>Hard Parity (${formatPercent(latest.parity)}, ${escapeHtml(deltaLabel)})</span>
          <span class="legend-item"><span class="legend-dot legend-composite"></span>Composite Score (${formatPercent(latest.compositeScore)})</span>
        </div>
      </div>
      <div class="chart-wrap">
        <svg viewBox="0 0 ${width} ${height}" class="convergence-svg" role="img" aria-label="Hard parity and composite score across ${count} iterations">
          ${gridLines}
          <polyline fill="none" class="chart-line-composite" points="${toPolyline(compositePoints)}" />
          <polyline fill="none" class="chart-line-parity" points="${toPolyline(parityPoints)}" />
          ${compositeDots}
          ${parityDots}
          ${xLabels}
        </svg>
      </div>
    </section>
  `;
}

function renderSlicesSection(slices: ContractSlice[] | undefined): string {
  if (!Array.isArray(slices) || slices.length === 0) return "";
  const pills = slices
    .map((slice) => {
      const cls = statusBadgeClass(slice.status);
      const scoreText = typeof slice.lastScore === "number" ? ` · ${formatPercent(slice.lastScore)}` : "";
      return `
        <div class="slice-pill">
          <span class="badge ${cls}">${escapeHtml(redactSensitiveText(slice.status.replace(/_/g, " ")))}</span>
          <span class="slice-id">${escapeHtml(redactSensitiveText(slice.id))}</span>
          <span class="slice-title">${escapeHtml(redactSensitiveText(slice.title))}</span>
          <span class="slice-meta">${slice.invariantIds.length} inv${escapeHtml(scoreText)}</span>
        </div>
      `;
    })
    .join("");

  return `
    <section class="panel" aria-label="Slice progress">
      <div class="panel-head">
        <h2>Slices</h2>
        <span class="muted-note">${slices.filter((s) => s.status === "passed").length}/${slices.length} passed</span>
      </div>
      <div class="slice-grid">${pills}</div>
    </section>
  `;
}

function renderFixtureSummarySection(fixtureSummary: FixtureRunSummary | undefined): string {
  if (!fixtureSummary || fixtureSummary.applied !== true) return "";
  const statusBadge = fixtureSummary.rolledBack
    ? `<span class="badge badge-pass">ROLLED BACK</span>`
    : `<span class="badge badge-warn">ROLLBACK INCOMPLETE</span>`;
  const failedBadge =
    fixtureSummary.failedHooks > 0
      ? `<span class="badge badge-fail">${fixtureSummary.failedHooks} HOOK FAILED</span>`
      : "";
  const items: Array<[string, string]> = [
    ["Seeded Files", String(fixtureSummary.seededFiles)],
    ["Restored Paths", String(fixtureSummary.restoredPaths)],
    ["Removed Paths", String(fixtureSummary.removedNewPaths)],
    ["HTTP Hooks", `${fixtureSummary.httpSetupCount} setup / ${fixtureSummary.httpTeardownCount} teardown`],
    ["Command Hooks", `${fixtureSummary.commandSetupCount} setup / ${fixtureSummary.commandTeardownCount} teardown`],
    ["Duration", formatDuration(fixtureSummary.totalDurationMs)]
  ];
  const warnings = Array.isArray(fixtureSummary.warnings)
    ? fixtureSummary.warnings
        .filter((w): w is string => typeof w === "string" && w.trim().length > 0)
        .map((w) => redactSensitiveText(w.trim()))
    : [];
  const warningsHtml =
    warnings.length > 0
      ? `<ul class="failure-list">${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
      : "";

  return `
    <section class="panel" aria-label="Fixtures and rollback summary">
      <div class="panel-head">
        <h2>Fixtures &amp; Rollback</h2>
        <div class="header-controls">${statusBadge}${failedBadge}</div>
      </div>
      <div class="kv-grid">${items
        .map(([k, v]) => `<div class="kv-item"><span class="kv-key">${escapeHtml(k)}</span><span class="kv-val">${escapeHtml(v)}</span></div>`)
        .join("")}</div>
      ${warningsHtml}
    </section>
  `;
}

function renderInvariantCard(view: PreparedInvariantView): string {
  const statusCls = statusBadgeClass(view.status);
  const isFailed = view.status === "fail" || view.status === "error";
  const isPassed = view.status === "pass";
  const openAttr = isFailed && !view.isHoldout ? " open" : "";

  const holdoutBadge = view.isHoldout ? `<span class="badge badge-holdout">HOLDOUT</span>` : "";
  const metricsHtml =
    view.metrics.length > 0
      ? `<div class="kv-grid">${view.metrics
          .map(
            ([k, v]) =>
              `<div class="kv-item"><span class="kv-key">${escapeHtml(k)}</span><span class="kv-val">${escapeHtml(v)}</span></div>`
          )
          .join("")}</div>`
      : "";

  let bodyHtml = "";
  if (view.isHoldout) {
    const failureHtml =
      view.failures.length > 0
        ? `<ul class="failure-list">${view.failures.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`
        : "";
    bodyHtml = `
      <div class="holdout-notice">
        <strong>Redacted Holdout Invariant</strong>
        <p>${escapeHtml(view.label)}</p>
        ${failureHtml}
        <p class="muted-note">Expected outputs, inputs, raw diffs, and repro commands are withheld for holdout integrity.</p>
      </div>
    `;
  } else {
    const failuresHtml =
      view.failures.length > 0
        ? `<div class="sub-section"><div class="sub-label">Failures</div><ul class="failure-list">${view.failures
            .map((f) => `<li>${escapeHtml(f)}</li>`)
            .join("")}</ul></div>`
        : "";

    const reasonHtml = view.reason
      ? `<div class="sub-section"><div class="sub-label">Diagnostic</div><p class="reason-text">${escapeHtml(view.reason)}</p></div>`
      : "";

    const headersHtml = view.headers
      ? `<div class="sub-section"><div class="sub-label">Request Headers</div><div class="kv-grid">${Object.entries(view.headers)
          .map(
            ([k, v]) =>
              `<div class="kv-item"><span class="kv-key">${escapeHtml(k)}</span><span class="kv-val">${escapeHtml(v)}</span></div>`
          )
          .join("")}</div></div>`
      : "";

    const visualHtml = renderVisualCompareHtml(view.id, view.visuals);

    const unifiedDiffHtml = view.unifiedDiff
      ? `<div class="sub-section"><div class="sub-label">Unified Diff</div>${renderUnifiedDiffHtml(view.unifiedDiff)}</div>`
      : "";

    const jsonDiffHtml = view.jsonDiff
      ? `<div class="sub-section"><div class="sub-label">Diff Details</div><pre class="code-block">${escapeHtml(view.jsonDiff)}</pre></div>`
      : "";

    const reproHtml = view.repro
      ? `<div class="sub-section">
          <div class="sub-label">Reproduce</div>
          <div class="repro-bar">
            <code class="repro-cmd" data-repro-text>${escapeHtml(view.repro)}</code>
            <button type="button" class="btn-ghost copy-btn" data-copy-repro>Copy</button>
          </div>
        </div>`
      : "";

    bodyHtml = `
      ${failuresHtml}
      ${reasonHtml}
      ${metricsHtml ? `<div class="sub-section"><div class="sub-label">Metrics</div>${metricsHtml}</div>` : ""}
      ${headersHtml}
      ${visualHtml}
      ${unifiedDiffHtml}
      ${jsonDiffHtml}
      ${reproHtml}
    `;
  }

  return `
    <details
      class="inv-card"
      data-inv-card
      data-status="${escapeHtml(view.status)}"
      data-failed="${isFailed ? "true" : "false"}"
      data-passed="${isPassed ? "true" : "false"}"
      data-holdout="${view.isHoldout ? "true" : "false"}"
      data-search="${escapeHtml(`${view.id} ${view.type} ${view.severity} ${view.label}`.toLowerCase())}"
      ${openAttr}
    >
      <summary class="inv-summary">
        <div class="inv-summary-left">
          <span class="badge ${statusCls}">${escapeHtml(view.status.toUpperCase())}</span>
          <span class="inv-id">${escapeHtml(view.id)}</span>
          <span class="pill pill-subtle">${escapeHtml(view.severity)}</span>
          <span class="pill pill-subtle">${escapeHtml(view.type)}</span>
          ${holdoutBadge}
          <span class="inv-desc">${escapeHtml(view.label)}</span>
        </div>
        <div class="inv-summary-right">
          <span class="inv-score">${formatPercent(view.score)}</span>
          <span class="inv-dur">${escapeHtml(formatDuration(view.durationMs))}</span>
        </div>
      </summary>
      <div class="inv-body">${bodyHtml}</div>
    </details>
  `;
}

const REPORT_CSS = `
:root {
  color-scheme: dark light;
  --bg: #0a0a0c;
  --surface: #111114;
  --surface-2: #17171c;
  --border: #26262e;
  --border-strong: #3a3a46;
  --text: #f4f4f6;
  --text-muted: #9a9aa8;
  --accent: #38bdf8;
  --pass: #22c55e;
  --pass-bg: rgba(34, 197, 94, 0.14);
  --fail: #ef4444;
  --fail-bg: rgba(239, 68, 68, 0.15);
  --warn: #f59e0b;
  --warn-bg: rgba(245, 158, 11, 0.15);
  --skip: #94a3b8;
  --skip-bg: rgba(148, 163, 184, 0.15);
  --holdout: #a855f7;
  --holdout-bg: rgba(168, 85, 247, 0.16);
  --diff-add-bg: rgba(34, 197, 94, 0.14);
  --diff-add-fg: #86efac;
  --diff-del-bg: rgba(239, 68, 68, 0.14);
  --diff-del-fg: #fca5a5;
  --diff-hunk-fg: #38bdf8;
  --font-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    --bg: #fafafa;
    --surface: #ffffff;
    --surface-2: #f4f4f6;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #111114;
    --text-muted: #52525b;
    --accent: #0284c7;
    --pass: #15803d;
    --pass-bg: rgba(21, 128, 61, 0.12);
    --fail: #b91c1c;
    --fail-bg: rgba(185, 28, 28, 0.12);
    --warn: #b45309;
    --warn-bg: rgba(180, 83, 9, 0.12);
    --skip: #475569;
    --skip-bg: rgba(71, 85, 105, 0.12);
    --holdout: #7e22ce;
    --holdout-bg: rgba(126, 34, 206, 0.12);
    --diff-add-bg: rgba(21, 128, 61, 0.1);
    --diff-add-fg: #166534;
    --diff-del-bg: rgba(185, 28, 28, 0.1);
    --diff-del-fg: #991b1b;
    --diff-hunk-fg: #0369a1;
  }
}
:root[data-theme="light"] {
  --bg: #fafafa;
  --surface: #ffffff;
  --surface-2: #f4f4f6;
  --border: #e4e4e7;
  --border-strong: #d4d4d8;
  --text: #111114;
  --text-muted: #52525b;
  --accent: #0284c7;
  --pass: #15803d;
  --pass-bg: rgba(21, 128, 61, 0.12);
  --fail: #b91c1c;
  --fail-bg: rgba(185, 28, 28, 0.12);
  --warn: #b45309;
  --warn-bg: rgba(180, 83, 9, 0.12);
  --skip: #475569;
  --skip-bg: rgba(71, 85, 105, 0.12);
  --holdout: #7e22ce;
  --holdout-bg: rgba(126, 34, 206, 0.12);
  --diff-add-bg: rgba(21, 128, 61, 0.1);
  --diff-add-fg: #166534;
  --diff-del-bg: rgba(185, 28, 28, 0.1);
  --diff-del-fg: #991b1b;
  --diff-hunk-fg: #0369a1;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.shell {
  max-width: 1120px;
  margin: 0 auto;
  padding: 28px 20px 64px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  padding: 20px 22px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
}
.title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
}
.meta-row {
  margin-top: 8px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--text-muted);
  font-size: 12px;
}
.header-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
}
.kpi-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
}
.kpi-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
}
.kpi-value {
  margin-top: 4px;
  font-size: 24px;
  font-weight: 650;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}
.kpi-sub {
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-muted);
}
.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px 18px;
}
.panel-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.badge, .pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  white-space: nowrap;
}
.badge-pass { background: var(--pass-bg); color: var(--pass); }
.badge-fail { background: var(--fail-bg); color: var(--fail); }
.badge-warn { background: var(--warn-bg); color: var(--warn); }
.badge-skip { background: var(--skip-bg); color: var(--skip); }
.badge-holdout { background: var(--holdout-bg); color: var(--holdout); }
.pill-subtle {
  background: var(--surface-2);
  color: var(--text-muted);
  border: 1px solid var(--border);
  font-weight: 500;
}
.btn-ghost {
  appearance: none;
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.btn-ghost:hover { border-color: var(--border-strong); }
.btn-ghost[aria-pressed="true"], .filter-pill.active {
  background: var(--text);
  color: var(--bg);
  border-color: var(--text);
}
.gate-reasons {
  margin: 0;
  padding-left: 18px;
  color: var(--fail);
  font-size: 13px;
}
.slice-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.slice-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
}
.slice-id { font-family: var(--font-mono); font-weight: 600; }
.slice-meta { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.chart-wrap { width: 100%; overflow-x: auto; }
.convergence-svg { width: 100%; height: auto; display: block; }
.chart-grid { stroke: var(--border); stroke-width: 1; stroke-dasharray: 3 3; }
.chart-axis { fill: var(--text-muted); font-size: 11px; font-family: var(--font-mono); }
.chart-line-parity { stroke: var(--pass); stroke-width: 2.25; }
.chart-line-composite { stroke: var(--accent); stroke-width: 2; stroke-dasharray: 5 3; }
.chart-dot-parity { fill: var(--pass); }
.chart-dot-composite { fill: var(--accent); }
.chart-legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: var(--text-muted); }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.legend-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
.legend-parity { background: var(--pass); }
.legend-composite { background: var(--accent); }
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.filter-group { display: flex; flex-wrap: wrap; gap: 6px; }
.search-input {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  min-width: 200px;
}
.inv-list { display: flex; flex-direction: column; gap: 8px; }
.inv-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
  overflow: hidden;
}
.inv-card[hidden] { display: none; }
.inv-summary {
  list-style: none;
  cursor: pointer;
  padding: 11px 14px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.inv-summary::-webkit-details-marker { display: none; }
.inv-summary-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.inv-id { font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; }
.inv-desc { color: var(--text-muted); font-size: 12.5px; }
.inv-summary-right {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
}
.inv-body {
  border-top: 1px solid var(--border);
  padding: 14px;
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sub-section { display: flex; flex-direction: column; gap: 6px; }
.sub-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  font-weight: 600;
}
.failure-list { margin: 0; padding-left: 18px; color: var(--fail); font-size: 13px; }
.reason-text { margin: 0; color: var(--text); font-size: 13px; }
.muted-note { margin: 0; color: var(--text-muted); font-size: 12px; }
.holdout-notice {
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px dashed var(--holdout);
  background: var(--holdout-bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 8px;
}
.kv-item {
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.kv-key { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); }
.kv-val { font-size: 12.5px; font-family: var(--font-mono); word-break: break-word; }
.diff-block {
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.45;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
  background: var(--bg);
  padding: 8px 0;
}
.diff-line { padding: 1px 12px; white-space: pre; }
.diff-add { background: var(--diff-add-bg); color: var(--diff-add-fg); }
.diff-del { background: var(--diff-del-bg); color: var(--diff-del-fg); }
.diff-hunk { color: var(--diff-hunk-fg); font-weight: 600; }
.diff-meta { color: var(--text-muted); font-weight: 600; }
.code-block {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.repro-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
}
.repro-cmd {
  font-family: var(--font-mono);
  font-size: 12px;
  word-break: break-all;
}
.visual-compare {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  background: var(--surface-2);
}
.visual-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.visual-title { font-size: 12px; font-weight: 600; }
.visual-actions { display: flex; align-items: center; gap: 10px; }
.visual-split-readout { font-family: var(--font-mono); font-size: 12px; color: var(--text-muted); }
.compare-stage {
  position: relative;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: repeating-conic-gradient(var(--surface) 0% 25%, var(--bg) 0% 50%) 50% / 16px 16px;
  user-select: none;
}
.compare-img {
  display: block;
  width: 100%;
  height: auto;
  image-rendering: pixelated;
}
.compare-overlay {
  position: absolute;
  inset: 0;
  clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
}
.compare-diff-layer {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: var(--bg);
  z-index: 4;
}
.compare-diff-layer[hidden] { display: none; }
.compare-divider {
  position: absolute;
  top: 0;
  bottom: 0;
  left: var(--pos, 50%);
  width: 2px;
  background: var(--accent);
  transform: translateX(-1px);
  pointer-events: none;
  z-index: 3;
}
.compare-handle {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--accent);
  color: #0a0a0c;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 13px;
}
.compare-tag {
  position: absolute;
  top: 8px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(10, 10, 12, 0.72);
  color: #fff;
  z-index: 3;
  pointer-events: none;
}
.compare-tag-left { left: 8px; }
.compare-tag-right { right: 8px; }
.compare-range {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: ew-resize;
  z-index: 5;
}
.single-img-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.single-img-card {
  margin: 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-2);
}
.single-img-card figcaption {
  font-size: 11px;
  color: var(--text-muted);
  margin-bottom: 6px;
}
.single-img-card img {
  width: 100%;
  height: auto;
  border-radius: 4px;
  display: block;
}
`;

const REPORT_JS = `
(function () {
  var root = document.documentElement;
  var themeBtn = document.getElementById("theme-toggle");
  try {
    var saved = localStorage.getItem("vibecode-report-theme");
    if (saved === "light" || saved === "dark") {
      root.setAttribute("data-theme", saved);
    }
  } catch (e) {}

  function currentTheme() {
    var attr = root.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }

  function syncThemeLabel() {
    if (!themeBtn) return;
    themeBtn.textContent = currentTheme() === "dark" ? "Light theme" : "Dark theme";
  }
  syncThemeLabel();

  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var next = currentTheme() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("vibecode-report-theme", next); } catch (e) {}
      syncThemeLabel();
    });
  }

  var activeFilter = "all";
  var searchQuery = "";
  var cards = Array.prototype.slice.call(document.querySelectorAll("[data-inv-card]"));
  var filterButtons = Array.prototype.slice.call(document.querySelectorAll("[data-filter]"));
  var searchInput = document.getElementById("inv-search");

  function applyFilters() {
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var matchFilter =
        activeFilter === "all" ||
        (activeFilter === "failed" && card.getAttribute("data-failed") === "true") ||
        (activeFilter === "passed" && card.getAttribute("data-passed") === "true") ||
        (activeFilter === "holdout" && card.getAttribute("data-holdout") === "true");
      var haystack = card.getAttribute("data-search") || "";
      var matchSearch = !searchQuery || haystack.indexOf(searchQuery) !== -1;
      card.hidden = !(matchFilter && matchSearch);
    }
  }

  for (var f = 0; f < filterButtons.length; f++) {
    filterButtons[f].addEventListener("click", function (ev) {
      var btn = ev.currentTarget;
      activeFilter = btn.getAttribute("data-filter") || "all";
      for (var j = 0; j < filterButtons.length; j++) {
        filterButtons[j].classList.toggle("active", filterButtons[j] === btn);
      }
      applyFilters();
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", function () {
      searchQuery = String(searchInput.value || "").trim().toLowerCase();
      applyFilters();
    });
  }

  var compares = Array.prototype.slice.call(document.querySelectorAll("[data-visual-compare]"));
  for (var c = 0; c < compares.length; c++) {
    (function (box) {
      var range = box.querySelector("[data-compare-range]");
      var stage = box.querySelector("[data-compare-stage]");
      var readout = box.querySelector("[data-split-readout]");
      var diffBtn = box.querySelector("[data-diff-toggle]");
      var diffLayer = box.querySelector(".compare-diff-layer");

      if (range && stage) {
        range.addEventListener("input", function () {
          var val = Number(range.value);
          if (!Number.isFinite(val)) val = 50;
          var clamped = Math.max(0, Math.min(100, val));
          stage.style.setProperty("--pos", clamped + "%");
          if (readout) readout.textContent = clamped + "%";
        });
      }
      if (diffBtn && diffLayer) {
        diffBtn.addEventListener("click", function () {
          var pressed = diffBtn.getAttribute("aria-pressed") === "true";
          var next = !pressed;
          diffBtn.setAttribute("aria-pressed", next ? "true" : "false");
          diffLayer.hidden = !next;
        });
      }
    })(compares[c]);
  }

  var copyButtons = Array.prototype.slice.call(document.querySelectorAll("[data-copy-repro]"));
  for (var b = 0; b < copyButtons.length; b++) {
    copyButtons[b].addEventListener("click", function (ev) {
      var btn = ev.currentTarget;
      var bar = btn.parentElement;
      var codeEl = bar ? bar.querySelector("[data-repro-text]") : null;
      var text = codeEl ? codeEl.textContent || "" : "";
      if (!text) return;
      function markCopied() {
        var prev = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(function () { btn.textContent = prev || "Copy"; }, 1400);
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).then(markCopied, markCopied);
      } else {
        try {
          var ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          markCopied();
        } catch (e) {}
      }
    });
  }
})();
`;

export function buildHtmlReport(options: BuildHtmlReportOptions): string {
  const { contract, report, history, workspaceDir } = options;
  const invMap = new Map<string, Invariant>();
  for (const inv of contract.invariants || []) {
    invMap.set(inv.id, inv);
  }

  const results = Array.isArray(report.results) ? report.results : [];
  const views = results.map((res) => prepareInvariantView(contract, invMap.get(res.id), res, workspaceDir));

  const totalDurationMs = views.reduce((sum, v) => sum + v.durationMs, 0);
  const failedCount = views.filter((v) => v.status === "fail" || v.status === "error").length;
  const passedCount = views.filter((v) => v.status === "pass").length;
  const holdoutCount = views.filter((v) => v.isHoldout).length;

  const targetName = redactSensitiveText(contract.target?.name || "Unnamed Target");
  const domains = Array.isArray(contract.target?.domains) ? contract.target.domains : [];
  const gateMeta = gateBadgeMeta(report.gate?.status || "fail");
  const antiCheat = report.antiCheat;
  const antiCheatHtml = antiCheat
    ? `<span class="badge ${antiCheat.status === "clean" ? "badge-pass" : "badge-fail"}">ANTI-CHEAT: ${escapeHtml(
        redactSensitiveText(antiCheat.status).toUpperCase()
      )}</span>`
    : "";

  const gateReasons: string[] = [];
  const rawReasons = [
    ...(Array.isArray(report.gate?.reasons) ? report.gate.reasons : []),
    ...(antiCheat?.status === "suspected" && Array.isArray(antiCheat.reasons) ? antiCheat.reasons : [])
  ];
  for (const r of rawReasons) {
    if (typeof r !== "string" || !r.trim()) continue;
    const scrubbed = redactSensitiveText(r.trim());
    if (!gateReasons.includes(scrubbed)) gateReasons.push(scrubbed);
  }

  const gateReasonsSection =
    gateReasons.length > 0
      ? `<section class="panel" aria-label="Gate reasons">
          <div class="panel-head"><h2>Gate Diagnostics</h2></div>
          <ul class="gate-reasons">${gateReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
        </section>`
      : "";

  const domainBadgesHtml = domains
    .map((domain) => `<span class="pill pill-subtle">${escapeHtml(redactSensitiveText(String(domain)))}</span>`)
    .join("");

  const safeSchemaVersion = redactSensitiveText(report.schemaVersion || contract.schemaVersion || "0.2.0");
  const safeTimestamp = redactSensitiveText(report.timestamp || "");
  const safeGateStatus = redactSensitiveText(report.gate?.status || "fail");

  // Compact safe telemetry JSON (strictly free of holdout details or secrets)
  const safeMeta = {
    target: targetName,
    gate: safeGateStatus,
    hardParity: clampRatio(report.hard?.parity ?? report.parity),
    compositeScore: clampRatio(report.compositeScore),
    total: views.length,
    passed: passedCount,
    failed: failedCount,
    holdout: holdoutCount,
    timestamp: safeTimestamp
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(targetName)} — Vibecode Parity Report</title>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <main class="shell">
    <header class="header">
      <div>
        <div class="title-row">
          <h1>${escapeHtml(targetName)}</h1>
          <span class="badge ${gateMeta.cls}">${escapeHtml(gateMeta.label)}</span>
          ${antiCheatHtml}
          ${domainBadgesHtml}
        </div>
        <div class="meta-row">
          <span>Schema ${escapeHtml(safeSchemaVersion)}</span>
          <span>&middot;</span>
          <span>Verified ${escapeHtml(safeTimestamp)}</span>
          <span>&middot;</span>
          <span>Total duration ${escapeHtml(formatDuration(totalDurationMs))}</span>
        </div>
      </div>
      <div class="header-controls">
        <button type="button" id="theme-toggle" class="btn-ghost">Light theme</button>
      </div>
    </header>

    <section class="kpi-grid" aria-label="Parity summary">
      <div class="kpi-card">
        <div class="kpi-label">Hard Parity</div>
        <div class="kpi-value">${formatPercent(report.hard?.parity ?? report.parity)}</div>
        <div class="kpi-sub">${report.hard?.passed ?? 0} / ${report.hard?.total ?? 0} hard passed</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Composite Score</div>
        <div class="kpi-value">${formatPercent(report.compositeScore)}</div>
        <div class="kpi-sub">Overall parity ${formatPercent(report.parity)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Soft Perceptual</div>
        <div class="kpi-value">${formatPercent(report.soft?.meanScore ?? 1)}</div>
        <div class="kpi-sub">${report.soft?.passed ?? 0} / ${report.soft?.total ?? 0} soft passed</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Invariants</div>
        <div class="kpi-value">${passedCount} / ${views.length}</div>
        <div class="kpi-sub">${failedCount} failed &middot; ${holdoutCount} holdout</div>
      </div>
    </section>

    ${gateReasonsSection}
    ${renderSlicesSection(contract.slices)}${report.fixtureSummary?.applied ? `\n    ${renderFixtureSummarySection(report.fixtureSummary)}` : ""}
    ${renderConvergenceChart(history)}

    <section class="panel" aria-label="Invariants">
      <div class="filter-bar">
        <div class="filter-group" role="tablist" aria-label="Filter invariants">
          <button type="button" class="btn-ghost filter-pill active" data-filter="all">All (${views.length})</button>
          <button type="button" class="btn-ghost filter-pill" data-filter="failed">Failed (${failedCount})</button>
          <button type="button" class="btn-ghost filter-pill" data-filter="passed">Passed (${passedCount})</button>
          <button type="button" class="btn-ghost filter-pill" data-filter="holdout">Holdout (${holdoutCount})</button>
        </div>
        <input type="search" id="inv-search" class="search-input" placeholder="Filter by id, type, or description..." aria-label="Search invariants">
      </div>
      <div class="inv-list">
        ${views.length > 0 ? views.map(renderInvariantCard).join("") : `<p class="muted-note">No invariant results recorded.</p>`}
      </div>
    </section>
  </main>
  <script id="vibecode-report-meta" type="application/json">${safeJsonForScript(safeMeta)}</script>
  <script>${REPORT_JS}</script>
</body>
</html>
`;
}

export function writeHtmlReport(workspaceDir: string, options: WriteHtmlReportOptions): string {
  const resolvedWorkspace = path.resolve(workspaceDir);
  const outPath = options.outPath
    ? path.resolve(options.outPath)
    : path.join(resolvedWorkspace, ".vibecode", "report.html");
  const html = buildHtmlReport({
    ...options,
    workspaceDir: options.workspaceDir ?? resolvedWorkspace
  });
  return writeTextFileAtomically(outPath, html);
}
