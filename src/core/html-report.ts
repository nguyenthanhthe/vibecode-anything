import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveWorkspace } from "./store.js";
import type { ContractV02, InvariantResult, ParityReport } from "./types.js";

export interface HtmlReportInput {
  contract: ContractV02;
  report: ParityReport;
  workspaceDir: string;
}

const MAX_EMBED_BYTES = 2 * 1024 * 1024;

function escapeHtml(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface EmbeddedImage {
  uri: string | null;
  relPath: string;
  byteSize: number | null;
  reason?: string;
}

function tryEmbedPng(relPath: unknown, workspaceDir: string): EmbeddedImage | null {
  if (typeof relPath !== "string" || !relPath.trim()) return null;
  const abs = path.resolve(workspaceDir, relPath);
  if (!fs.existsSync(abs)) {
    return { uri: null, relPath, byteSize: null, reason: "missing" };
  }
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return { uri: null, relPath, byteSize: null, reason: "not a file" };
    if (stat.size > MAX_EMBED_BYTES) {
      return { uri: null, relPath, byteSize: stat.size, reason: "exceeds 2 MB embed limit" };
    }
    const buf = fs.readFileSync(abs);
    return {
      uri: `data:image/png;base64,${buf.toString("base64")}`,
      relPath,
      byteSize: stat.size
    };
  } catch {
    return { uri: null, relPath, byteSize: null, reason: "read error" };
  }
}

function statusPillClass(status: string): string {
  if (status === "pass" || status === "passed") return "pill pass";
  if (status === "fail" || status === "failed" || status === "error") return "pill fail";
  return "pill neutral";
}

function renderVisualBlock(res: InvariantResult, workspaceDir: string, idx: number): string {
  const metrics = res.metrics || {};
  const refImg = tryEmbedPng(metrics.referencePath, workspaceDir);
  const candImg = tryEmbedPng(metrics.candidatePath, workspaceDir);
  const diffRel = res.diff?.diffPng ?? metrics.diffPng;
  const diffImg = tryEmbedPng(diffRel, workspaceDir);

  if (!refImg && !candImg) return "";

  if (refImg?.uri && candImg?.uri) {
    const heatmapAttr = diffImg?.uri ? `<img class="layer heatmap" src="${diffImg.uri}" alt="Pixel diff heatmap">` : "";
    const toggleBtn = diffImg?.uri
      ? `<label class="toggle"><input type="checkbox" data-heatmap-for="cmp-${idx}"> Show pixel-diff heatmap</label>`
      : "";
    return `
      <div class="visual-compare" id="cmp-${idx}" style="--pos: 50%;">
        <div class="compare-controls">
          <label class="slider-label">Before / After <input type="range" min="0" max="100" value="50" data-slider-for="cmp-${idx}"></label>
          ${toggleBtn}
        </div>
        <div class="compare-stage">
          <img class="layer ref" src="${refImg.uri}" alt="Reference (${escapeHtml(refImg.relPath)})">
          <img class="layer cand" src="${candImg.uri}" alt="Candidate (${escapeHtml(candImg.relPath)})">
          ${heatmapAttr}
        </div>
        <div class="compare-caption">
          <span>Ref: <code>${escapeHtml(refImg.relPath)}</code></span>
          <span>Target: <code>${escapeHtml(candImg.relPath)}</code></span>
        </div>
      </div>`;
  }

  const fallbacks = [refImg, candImg, diffImg]
    .filter((item): item is EmbeddedImage => item !== null)
    .map(
      (item) =>
        `<div class="img-fallback"><code>${escapeHtml(item.relPath)}</code> (${item.byteSize !== null ? `${item.byteSize} bytes` : "unavailable"}${item.reason ? ` — ${escapeHtml(item.reason)}` : ""})</div>`
    )
    .join("");
  return `<div class="visual-fallback">${fallbacks}</div>`;
}

function renderResultCard(res: InvariantResult, workspaceDir: string, idx: number): string {
  const failures = Array.isArray(res.failures) ? res.failures : [];
  const goldenDiff = res.diff?.goldenStdout;
  const unifiedDiff =
    goldenDiff && typeof goldenDiff === "object" && !Array.isArray(goldenDiff) && typeof (goldenDiff as Record<string, unknown>).unified === "string"
      ? ((goldenDiff as Record<string, unknown>).unified as string)
      : undefined;
  const diag = res.diagnostic ? `${res.diagnostic.code}: ${res.diagnostic.message}` : "";
  const visualHtml = renderVisualBlock(res, workspaceDir, idx);
  const hasDetails = failures.length > 0 || Boolean(unifiedDiff) || Boolean(diag);

  const detailsHtml = hasDetails
    ? `<details${res.status === "fail" ? " open" : ""}>
        <summary>Diagnostics &amp; Diffs</summary>
        ${failures.length ? `<ul class="failures">${failures.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : ""}
        ${diag ? `<div class="diag">${escapeHtml(diag)}</div>` : ""}
        ${unifiedDiff ? `<pre class="diff-block">${escapeHtml(unifiedDiff)}</pre>` : ""}
      </details>`
    : "";

  return `
    <article class="card result-card">
      <div class="result-head">
        <div>
          <span class="inv-id">${escapeHtml(res.id)}</span>
          <span class="meta">${escapeHtml(res.type)} · ${escapeHtml(res.severity)} · ${res.durationMs ?? 0}ms</span>
        </div>
        <span class="${statusPillClass(res.status)}">${escapeHtml(res.status)} (${(res.score * 100).toFixed(0)}%)</span>
      </div>
      ${visualHtml}
      ${detailsHtml}
    </article>`;
}

export function buildHtmlReport(input: HtmlReportInput): string {
  const { contract, report, workspaceDir } = input;
  const totalDurationMs = (report.results || []).reduce((acc, r) => acc + (r.durationMs || 0), 0);
  const holdoutCount = (contract.invariants || []).filter((inv) => inv.holdout === true).length;
  const slices = contract.slices || [];

  const slicePills = slices.length
    ? slices
        .map(
          (s) =>
            `<span class="${statusPillClass(s.status)}">${escapeHtml(s.id)}: ${escapeHtml(s.status)}</span>`
        )
        .join("")
    : `<span class="pill neutral">No slices defined</span>`;

  const resultCards = (report.results || [])
    .map((r, idx) => renderResultCard(r, workspaceDir, idx))
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(contract.target?.name || "vibecode-anything")} — Parity Report</title>
  <style>
    :root {
      --canvas: #fafafa;
      --surface: #ffffff;
      --border: #ebebeb;
      --ink: #171717;
      --body: #4d4d4d;
      --mute: #888888;
      --fail-ink: #c50000;
      --fail-bg: #fef2f2;
      --pass-ink: #15803d;
      --pass-bg: #f0fdf4;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 24px;
      background: var(--canvas);
      color: var(--body);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .container { max-width: 1040px; margin: 0 auto; }
    header { margin-bottom: 24px; }
    h1 { margin: 0 0 6px; font-size: 24px; color: var(--ink); font-weight: 600; }
    .subtitle { color: var(--mute); font-size: 13px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 12px; color: var(--mute); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 20px; font-weight: 600; color: var(--ink); margin-top: 4px; }
    .slices { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
    .pill {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid var(--border);
    }
    .pill.pass { color: var(--pass-ink); background: var(--pass-bg); border-color: #bbf7d0; }
    .pill.fail { color: var(--fail-ink); background: var(--fail-bg); border-color: #fecaca; }
    .pill.neutral { color: var(--body); background: var(--surface); }
    .results { display: flex; flex-direction: column; gap: 12px; }
    .result-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .inv-id { font-weight: 600; color: var(--ink); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
    .meta { margin-left: 8px; font-size: 12px; color: var(--mute); }
    details { margin-top: 10px; border-top: 1px solid var(--border); padding-top: 8px; }
    summary { cursor: pointer; font-size: 13px; color: var(--ink); font-weight: 500; }
    .failures { margin: 8px 0 0; padding-left: 18px; color: var(--fail-ink); font-size: 13px; }
    .diag { margin-top: 8px; font-size: 12px; color: var(--fail-ink); }
    .diff-block {
      margin: 8px 0 0;
      padding: 10px 12px;
      background: var(--canvas);
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--ink);
    }
    .visual-compare { margin-top: 12px; }
    .compare-controls { display: flex; gap: 16px; align-items: center; margin-bottom: 8px; font-size: 12px; color: var(--ink); flex-wrap: wrap; }
    .compare-stage { position: relative; overflow: hidden; border: 1px solid var(--border); border-radius: 6px; background: var(--canvas); }
    .compare-stage img.layer { display: block; width: 100%; height: auto; }
    .compare-stage img.cand { position: absolute; inset: 0; clip-path: inset(0 calc(100% - var(--pos)) 0 0); }
    .compare-stage img.heatmap { position: absolute; inset: 0; opacity: 0.65; display: none; }
    .visual-compare.show-heatmap .compare-stage img.heatmap { display: block; }
    .compare-caption { display: flex; justify-content: space-between; font-size: 11px; color: var(--mute); margin-top: 4px; }
    .visual-fallback { margin-top: 10px; font-size: 12px; color: var(--mute); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>${escapeHtml(contract.target?.name || "vibecode-anything")} — Parity Report</h1>
      <div class="subtitle">Schema v${escapeHtml(report.schemaVersion)} · Gate: ${escapeHtml(report.gate.status)}</div>
    </header>

    <section class="kpis">
      <div class="card"><div class="kpi-label">Gate Status</div><div class="kpi-value">${escapeHtml(report.gate.status)}</div></div>
      <div class="card"><div class="kpi-label">Hard Parity</div><div class="kpi-value">${report.hard.passed}/${report.hard.total}</div></div>
      <div class="card"><div class="kpi-label">Soft Mean Score</div><div class="kpi-value">${(report.soft.meanScore * 100).toFixed(1)}%</div></div>
      <div class="card"><div class="kpi-label">Holdout Invariants</div><div class="kpi-value">${holdoutCount}</div></div>
      <div class="card"><div class="kpi-label">Total Duration</div><div class="kpi-value">${totalDurationMs}ms</div></div>
    </section>

    <section class="slices">${slicePills}</section>
    <section class="results">${resultCards}</section>
  </div>

  <script>
    document.querySelectorAll('input[data-slider-for]').forEach(function (input) {
      input.addEventListener('input', function () {
        var target = document.getElementById(input.getAttribute('data-slider-for'));
        if (target) target.style.setProperty('--pos', input.value + '%');
      });
    });
    document.querySelectorAll('input[data-heatmap-for]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var target = document.getElementById(cb.getAttribute('data-heatmap-for'));
        if (target) target.classList.toggle('show-heatmap', cb.checked);
      });
    });
  </script>
</body>
</html>
`;
}

export function writeHtmlReport(input: HtmlReportInput, outPath?: string): string {
  const targetPath = outPath || resolveWorkspace(input.workspaceDir).htmlReportPath;
  ensureDir(path.dirname(targetPath));
  const html = buildHtmlReport(input);
  const tmp = targetPath + ".tmp";
  fs.writeFileSync(tmp, html, "utf8");
  fs.renameSync(tmp, targetPath);
  return targetPath;
}
