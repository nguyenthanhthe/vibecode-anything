/**
 * Zero-dependency multi-viewport responsive overflow, overlap & breakpoint audit engine.
 */

import type { BBox, Viewport } from "./types.js";

export type ResponsiveViewportName = "mobile" | "tablet" | "desktop" | (string & {});

export interface ResponsiveViewportSpec extends Viewport {
  name: ResponsiveViewportName;
}

export const DEFAULT_RESPONSIVE_VIEWPORTS: readonly ResponsiveViewportSpec[] = Object.freeze([
  Object.freeze({ name: "mobile", width: 390, height: 844 }),
  Object.freeze({ name: "tablet", width: 768, height: 1024 }),
  Object.freeze({ name: "desktop", width: 1440, height: 900 })
]);

export interface ResponsiveElementBox {
  id: string;
  selector?: string;
  tag?: string;
  role?: string;
  text?: string;
  interactive?: boolean;
  visible?: boolean;
  bbox: BBox;
}

export interface ResponsiveViewportSnapshot {
  viewport: ResponsiveViewportSpec;
  scrollWidth: number;
  scrollHeight: number;
  elements: readonly ResponsiveElementBox[];
  hasViewportMeta?: boolean;
  cssFixedWidthOverflowPx?: number[];
}

export type ResponsiveIssueKind =
  | "HORIZONTAL_OVERFLOW"
  | "ELEMENT_OVERFLOW"
  | "ELEMENT_OVERLAP"
  | "CLIPPED_OR_COLLAPSED"
  | "INTERACTIVE_TARGET_TOO_SMALL"
  | "MISSING_VIEWPORT_META";

export interface ResponsiveIssue {
  viewport: string;
  kind: ResponsiveIssueKind;
  severity: "error" | "warn";
  elementId?: string;
  otherElementId?: string;
  message: string;
  metrics?: Record<string, number>;
}

export interface ResponsiveAuditOptions {
  overflowTolerancePx?: number;
  minOverlapRatio?: number;
  minTouchTargetPx?: number;
  maxElements?: number;
  checkTouchTargets?: boolean;
  requireViewportMeta?: boolean;
}

export interface ViewportAuditResult {
  viewport: ResponsiveViewportSpec;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  elementCount: number;
  scrollWidth: number;
  issues: ResponsiveIssue[];
}

export interface ResponsiveAuditReport {
  passed: boolean;
  score: number;
  viewportsChecked: number;
  failedViewports: string[];
  totalErrors: number;
  totalWarnings: number;
  viewports: ViewportAuditResult[];
  issues: ResponsiveIssue[];
}

const DEFAULTS = {
  overflowTolerancePx: 1,
  minOverlapRatio: 0.15,
  siblingErrorRatio: 0.35,
  containmentRatio: 0.95,
  minTouchTargetPx: 24,
  narrowMaxPx: 768,
  maxElements: 500,
  maxOverlapIssues: 250,
  maxHtmlBytes: 512 * 1024,
  maxSyntheticElements: 50,
  maxCssEntries: 100,
  maxPrettyIssues: 30
} as const;

const ANSI = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" } as const;
// eslint-disable-next-line no-control-regex
const UNSAFE_TERMINAL_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x1f\x7f]/g;
const POSITIVE_PX_RE = /^(\d+(?:\.\d+)?)px$/;
const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea"]);

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const hasBBox = (b: BBox | null | undefined): b is BBox => Boolean(b) && isNum(b!.x) && isNum(b!.y) && isNum(b!.w) && isNum(b!.h);
const isVisible = (el: ResponsiveElementBox | null | undefined): el is ResponsiveElementBox => Boolean(el) && el!.visible !== false;
const round2 = (n: number): number => (Number.isFinite(n * 100) ? Math.round(n * 100) / 100 : n);
const round3 = (n: number): number => (Number.isFinite(n * 1000) ? Math.round(n * 1000) / 1000 : n);
const clean = (s: string): string => s.replace(UNSAFE_TERMINAL_RE, " ").trim();
const vpNameOf = (vp: ResponsiveViewportSpec | null | undefined): string => (typeof vp?.name === "string" && vp.name.trim() ? clean(vp.name) : "unknown");
const elLabel = (el: ResponsiveElementBox): string => clean(el.id || el.selector || el.tag || "element") || "element";
const resolveCap = (n: number | undefined): number => (isNum(n) ? Math.max(0, Math.floor(n)) : DEFAULTS.maxElements);

function takeVisible(elements: readonly ResponsiveElementBox[] | null | undefined, cap: number): ResponsiveElementBox[] {
  const out: ResponsiveElementBox[] = [];
  if (!Array.isArray(elements) || cap <= 0) return out;
  for (let i = 0; i < elements.length && out.length < cap; i++) {
    const el = elements[i];
    if (isVisible(el) && hasBBox(el.bbox)) out.push(el);
  }
  return out;
}

/** Detect page-level horizontal scroll overflow and visible elements extending past viewport bounds. */
export function detectHorizontalOverflow(snapshot: ResponsiveViewportSnapshot, tolerancePx: number = DEFAULTS.overflowTolerancePx): ResponsiveIssue[] {
  const vw = snapshot?.viewport?.width;
  if (!isNum(vw) || vw <= 0) return [];
  const vpName = vpNameOf(snapshot.viewport);
  const tol = isNum(tolerancePx) && tolerancePx >= 0 ? tolerancePx : DEFAULTS.overflowTolerancePx;
  const issues: ResponsiveIssue[] = [];

  let scrollW = isNum(snapshot.scrollWidth) ? snapshot.scrollWidth : 0;
  if (Array.isArray(snapshot.cssFixedWidthOverflowPx)) {
    for (const px of snapshot.cssFixedWidthOverflowPx) if (isNum(px) && px > scrollW) scrollW = px;
  }
  if (scrollW > vw + tol) {
    const overflowPx = round2(scrollW - vw);
    issues.push({
      viewport: vpName,
      kind: "HORIZONTAL_OVERFLOW",
      severity: "error",
      message: `Horizontal overflow on ${vpName}: scrollWidth ${round2(scrollW)}px exceeds viewport ${round2(vw)}px by ${overflowPx}px`,
      metrics: { scrollWidth: round2(scrollW), viewportWidth: round2(vw), overflowPx }
    });
  }

  for (const el of Array.isArray(snapshot.elements) ? snapshot.elements : []) {
    if (!isVisible(el) || !hasBBox(el.bbox)) continue;
    const { x, w } = el.bbox;
    const right = x + Math.max(0, w);
    if (!Number.isFinite(right)) continue;
    const overLeft = x < -tol;
    const overRight = right > vw + tol;
    if (!overLeft && !overRight) continue;
    const overflowPx = round2(Math.max(overLeft ? -x : 0, overRight ? right - vw : 0));
    const side = overLeft && overRight ? "both edges" : overLeft ? "left edge" : "right edge";
    issues.push({
      viewport: vpName,
      kind: "ELEMENT_OVERFLOW",
      severity: "error",
      elementId: el.id,
      message: `Element "${elLabel(el)}" overflows ${vpName} ${side} by ${overflowPx}px`,
      metrics: { x: round2(x), width: round2(w), right: round2(right), viewportWidth: round2(vw), overflowPx }
    });
  }
  return issues;
}

/** Detect colliding visible elements via X-axis sweep-and-prune, ignoring non-interactive parent-child nesting. */
export function detectElementOverlaps(
  elements: readonly ResponsiveElementBox[],
  viewportName: string,
  options?: { minOverlapRatio?: number; maxElements?: number }
): ResponsiveIssue[] {
  const cap = resolveCap(options?.maxElements);
  const minRatio = isNum(options?.minOverlapRatio) && options.minOverlapRatio > 0 && options.minOverlapRatio <= 1 ? options.minOverlapRatio : DEFAULTS.minOverlapRatio;
  const vpName = clean(viewportName) || "unknown";
  const boxes: Array<{ el: ResponsiveElementBox; idx: number; x1: number; y1: number; x2: number; y2: number; area: number; interactive: boolean }> = [];

  for (let i = 0; Array.isArray(elements) && i < elements.length && boxes.length < cap; i++) {
    const el = elements[i];
    if (!isVisible(el) || !hasBBox(el.bbox)) continue;
    const { x, y, w, h } = el.bbox;
    const x2 = x + w;
    const y2 = y + h;
    const area = w * h;
    if (w > 0 && h > 0 && Number.isFinite(x2) && Number.isFinite(y2) && Number.isFinite(area) && area > 0) {
      boxes.push({ el, idx: i, x1: x, y1: y, x2, y2, area, interactive: el.interactive === true });
    }
  }

  boxes.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1 || a.idx - b.idx);
  const issues: ResponsiveIssue[] = [];

  for (let i = 0; i < boxes.length && issues.length < DEFAULTS.maxOverlapIssues; i++) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length && issues.length < DEFAULTS.maxOverlapIssues; j++) {
      const b = boxes[j];
      if (b.x1 >= a.x2) break;
      const iy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      if (iy <= 0) continue;
      const ix = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      if (ix <= 0) continue;
      const interArea = ix * iy;
      const minArea = Math.min(a.area, b.area);
      if (!Number.isFinite(interArea) || minArea <= 0) continue;
      const ratio = Math.min(1, interArea / minArea);
      const bothInteractive = a.interactive && b.interactive;
      if ((!bothInteractive && ratio >= DEFAULTS.containmentRatio) || ratio < minRatio) continue;
      issues.push({
        viewport: vpName,
        kind: "ELEMENT_OVERLAP",
        severity: bothInteractive || ratio >= DEFAULTS.siblingErrorRatio ? "error" : "warn",
        elementId: a.el.id,
        otherElementId: b.el.id,
        message: `${bothInteractive ? "Interactive targets" : "Elements"} "${elLabel(a.el)}" and "${elLabel(b.el)}" overlap (${Math.round(ratio * 100)}%)`,
        metrics: { overlapRatio: round3(ratio), intersectionArea: round2(interArea), intersectionWidth: round2(ix), intersectionHeight: round2(iy) }
      });
    }
  }
  return issues;
}

/** Detect collapsed/off-canvas elements and undersized interactive touch targets on narrow viewports (<= 768px). */
export function detectClippedOrTinyTargets(
  elements: readonly ResponsiveElementBox[],
  viewport: ResponsiveViewportSpec,
  options?: { minTouchTargetPx?: number; checkTouchTargets?: boolean }
): ResponsiveIssue[] {
  const vw = viewport?.width;
  if (!isNum(vw) || vw <= 0 || !Array.isArray(elements)) return [];
  const vpName = vpNameOf(viewport);
  const minTouch = isNum(options?.minTouchTargetPx) && options.minTouchTargetPx > 0 ? options.minTouchTargetPx : DEFAULTS.minTouchTargetPx;
  const checkTouch = options?.checkTouchTargets !== false && vw <= DEFAULTS.narrowMaxPx;
  const issues: ResponsiveIssue[] = [];

  for (const el of elements) {
    if (!isVisible(el) || !hasBBox(el.bbox)) continue;
    const { x, y, w, h } = el.bbox;
    const collapsed = w <= 0 || h <= 0;
    if (collapsed || x + w <= 0 || y + h <= 0 || x >= vw) {
      issues.push({
        viewport: vpName,
        kind: "CLIPPED_OR_COLLAPSED",
        severity: "error",
        elementId: el.id,
        message: collapsed
          ? `Element "${elLabel(el)}" is collapsed (${round2(w)}x${round2(h)}px) on ${vpName}`
          : `Element "${elLabel(el)}" is off-canvas at (${round2(x)}, ${round2(y)}) on ${vpName}`,
        metrics: { x: round2(x), y: round2(y), width: round2(w), height: round2(h) }
      });
    } else if (checkTouch && el.interactive === true && (w < minTouch || h < minTouch)) {
      issues.push({
        viewport: vpName,
        kind: "INTERACTIVE_TARGET_TOO_SMALL",
        severity: "warn",
        elementId: el.id,
        message: `Interactive target "${elLabel(el)}" is ${round2(w)}x${round2(h)}px on ${vpName} (min ${round2(minTouch)}px)`,
        metrics: { width: round2(w), height: round2(h), minTouchTargetPx: round2(minTouch) }
      });
    }
  }
  return issues;
}

/** Audit a single viewport snapshot across all responsive detectors. */
export function auditResponsiveViewport(snapshot: ResponsiveViewportSnapshot, options?: ResponsiveAuditOptions): ViewportAuditResult {
  const vw = isNum(snapshot?.viewport?.width) ? snapshot.viewport.width : 0;
  const vh = isNum(snapshot?.viewport?.height) ? snapshot.viewport.height : 0;
  const vp: ResponsiveViewportSpec = { name: vpNameOf(snapshot?.viewport), width: vw, height: vh };
  const rawElements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
  const cap = resolveCap(options?.maxElements);
  const bounded = takeVisible(rawElements, cap);
  const issues: ResponsiveIssue[] = [];

  const checkMeta = options?.requireViewportMeta === true || (options?.requireViewportMeta !== false && vw > 0 && vw <= DEFAULTS.narrowMaxPx);
  if (checkMeta && snapshot?.hasViewportMeta === false) {
    issues.push({ viewport: vp.name, kind: "MISSING_VIEWPORT_META", severity: "error", message: `Missing <meta name="viewport"> tag on ${vp.name} (${round2(vw)}x${round2(vh)})` });
  }
  issues.push(
    ...detectHorizontalOverflow({ ...snapshot, viewport: vp, elements: bounded }, options?.overflowTolerancePx),
    ...detectElementOverlaps(bounded, vp.name, { minOverlapRatio: options?.minOverlapRatio, maxElements: cap }),
    ...detectClippedOrTinyTargets(bounded, vp, { minTouchTargetPx: options?.minTouchTargetPx, checkTouchTargets: options?.checkTouchTargets })
  );

  const errorCount = issues.filter((i) => i.severity === "error").length;
  return {
    viewport: vp,
    passed: errorCount === 0,
    errorCount,
    warningCount: issues.length - errorCount,
    elementCount: rawElements.length,
    scrollWidth: isNum(snapshot?.scrollWidth) ? snapshot.scrollWidth : vw,
    issues
  };
}

/** Audit multiple viewport snapshots and aggregate pass/fail status and normalized score. */
export function auditResponsiveViewports(snapshots: readonly ResponsiveViewportSnapshot[], options?: ResponsiveAuditOptions): ResponsiveAuditReport {
  const viewports = (Array.isArray(snapshots) ? snapshots : []).map((s) => auditResponsiveViewport(s, options));
  const failedViewports: string[] = [];
  const issues: ResponsiveIssue[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let scoreSum = 0;

  for (const res of viewports) {
    if (!res.passed) failedViewports.push(res.viewport.name);
    totalErrors += res.errorCount;
    totalWarnings += res.warningCount;
    issues.push(...res.issues);
    scoreSum += Math.max(0, 1 - res.errorCount * 0.25 - res.warningCount * 0.05);
  }
  const viewportsChecked = viewports.length;
  return {
    passed: viewportsChecked > 0 && failedViewports.length === 0,
    score: viewportsChecked > 0 ? round3(scoreSum / viewportsChecked) : 0,
    viewportsChecked,
    failedViewports,
    totalErrors,
    totalWarnings,
    viewports,
    issues
  };
}

// --- Linear-time O(N), ReDoS-free static HTML/CSS fallback ---

function parsePositivePx(raw: string): number | null {
  const m = POSITIVE_PX_RE.exec(raw.trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function stripCssComments(css: string): string {
  if (!css.includes("/*")) return css;
  let out = "";
  for (let i = 0; i < css.length; ) {
    const s = css.indexOf("/*", i);
    if (s === -1) return out + css.slice(i);
    out += css.slice(i, s);
    const e = css.indexOf("*/", s + 2);
    if (e === -1) return out;
    i = e + 2;
  }
  return out;
}

function extractCssDeclarationOverflows(declBlock: string, vw: number): number[] {
  const fixed: number[] = [];
  const mins: number[] = [];
  let hidden = false;
  let constrainedMax = false;
  for (const part of stripCssComments(declBlock).split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (prop !== "width" && prop !== "min-width" && prop !== "max-width" && prop !== "display") continue;
    let val = part.slice(colon + 1).trim().toLowerCase();
    if (val.endsWith("!important")) val = val.slice(0, -10).trim();
    if (prop === "display" && val === "none") hidden = true;
    else if (prop === "width") { const px = parsePositivePx(val); if (px !== null && px > vw) fixed.push(px); }
    else if (prop === "min-width") { const px = parsePositivePx(val); if (px !== null && px > vw) mins.push(px); }
    else if (prop === "max-width") { const px = parsePositivePx(val); if (val === "100%" || val === "100vw" || (px !== null && px <= vw)) constrainedMax = true; }
  }
  return hidden ? [] : constrainedMax ? mins : [...mins, ...fixed];
}

function matchesMediaPrelude(prelude: string, vw: number): boolean {
  const rest = prelude.slice(6).trim().toLowerCase();
  if (!rest) return true;
  for (const raw of rest.split(",")) {
    const branch = raw.trim();
    if (!branch || branch === "print" || branch.startsWith("print ") || branch.startsWith("only print")) continue;
    let matched = true;
    for (let pos = 0; pos < branch.length; ) {
      const open = branch.indexOf("(", pos);
      const close = open === -1 ? -1 : branch.indexOf(")", open + 1);
      if (close === -1) break;
      const clause = branch.slice(open + 1, close);
      const colon = clause.indexOf(":");
      if (colon !== -1) {
        const feat = clause.slice(0, colon).trim();
        const px = parsePositivePx(clause.slice(colon + 1));
        if (px !== null && ((feat === "min-width" && vw < px) || (feat === "max-width" && vw > px))) matched = false;
      }
      pos = close + 1;
    }
    if (branch.startsWith("not ") ? !matched : matched) return true;
  }
  return false;
}

function scanStyleSheet(css: string, vw: number, recordWidth: (px: number) => void): void {
  const cleaned = stripCssComments(css);
  const stack: Array<{ active: boolean; isAtRule: boolean }> = [];
  let segStart = 0;
  let quote = "";
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ";" && (stack.length === 0 || stack[stack.length - 1].isAtRule)) {
      segStart = i + 1;
    } else if (ch === "{") {
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      if (parent && parent.active && !parent.isAtRule) for (const px of extractCssDeclarationOverflows(cleaned.slice(segStart, i), vw)) recordWidth(px);
      const prelude = cleaned.slice(segStart, i).trim();
      const lower = prelude.toLowerCase();
      const parentActive = parent === null || parent.active;
      const isKeyframes = lower.startsWith("@keyframes") || lower.startsWith("@-webkit-keyframes");
      const active = lower.startsWith("@media") ? parentActive && matchesMediaPrelude(prelude, vw) : isKeyframes ? false : parentActive;
      stack.push({ active, isAtRule: lower.startsWith("@") });
      segStart = i + 1;
    } else if (ch === "}") {
      const frame = stack.pop();
      if (frame && frame.active && !frame.isAtRule) for (const px of extractCssDeclarationOverflows(cleaned.slice(segStart, i), vw)) recordWidth(px);
      segStart = i + 1;
    }
  }
}

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

function scanTagAttrs(src: string, lower: string, start: number, tag: string): { endPos: number; metaName: string; styleAttr: string; idAttr: string } {
  let pos = start;
  let metaName = "";
  let styleAttr = "";
  let idAttr = "";
  while (pos < src.length) {
    while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
    if (pos >= src.length) break;
    const ch = src.charCodeAt(pos);
    if (ch === 62) { pos++; break; }
    if (ch === 47) { pos++; continue; }
    const kStart = pos;
    while (pos < src.length && !isSpace(src.charCodeAt(pos)) && src.charCodeAt(pos) !== 61 && src.charCodeAt(pos) !== 62 && src.charCodeAt(pos) !== 47) pos++;
    const key = lower.slice(kStart, pos);
    while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
    let val = "";
    if (pos < src.length && src.charCodeAt(pos) === 61) {
      pos++;
      while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
      const q = pos < src.length ? src.charCodeAt(pos) : 0;
      if (q === 34 || q === 39) {
        const close = src.indexOf(src[pos], pos + 1);
        val = close === -1 ? src.slice(pos + 1) : src.slice(pos + 1, close);
        pos = close === -1 ? src.length : close + 1;
      } else {
        const vStart = pos;
        while (pos < src.length && !isSpace(src.charCodeAt(pos)) && src.charCodeAt(pos) !== 62) pos++;
        val = src.slice(vStart, pos);
      }
    }
    if (tag === "meta" && key === "name") metaName = val.trim().toLowerCase();
    else if (key === "style") styleAttr = val;
    else if (key === "id") idAttr = val.trim();
  }
  return { endPos: pos, metaName, styleAttr, idAttr };
}

/** Linear-time O(N), ReDoS-free static HTML/CSS fallback synthesizing a viewport snapshot without Playwright. */
export function extractResponsiveSnapshotFromHtml(html: string, viewport: ResponsiveViewportSpec): ResponsiveViewportSnapshot {
  const vw = isNum(viewport?.width) && viewport.width > 0 ? viewport.width : 0;
  const vh = isNum(viewport?.height) && viewport.height > 0 ? viewport.height : 0;
  const vp: ResponsiveViewportSpec = { name: vpNameOf(viewport), width: vw, height: vh };
  const source = typeof html === "string" ? (html.length > DEFAULTS.maxHtmlBytes ? html.slice(0, DEFAULTS.maxHtmlBytes) : html) : "";
  const lower = source.toLowerCase();

  let hasViewportMeta = false;
  let maxWidth = vw;
  const overflowSet = new Set<number>();
  const elements: ResponsiveElementBox[] = [];
  const recordWidth = (px: number): void => {
    if (vw <= 0 || px <= vw) return;
    if (px > maxWidth) maxWidth = px;
    if (overflowSet.size < DEFAULTS.maxCssEntries) overflowSet.add(round2(px));
  };

  for (let i = 0; i < source.length; ) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;
    if (source.startsWith("<!--", lt)) { const end = source.indexOf("-->", lt + 4); if (end === -1) break; i = end + 3; continue; }
    const ch1 = lower[lt + 1] ?? "";
    if (ch1 === "!" || ch1 === "?" || ch1 === "/") { const gt = source.indexOf(">", lt + 2); if (gt === -1) break; i = gt + 1; continue; }
    if (ch1 < "a" || ch1 > "z") { i = lt + 1; continue; }

    let nameEnd = lt + 1;
    while (nameEnd < source.length && /[a-z0-9:_-]/.test(lower[nameEnd])) nameEnd++;
    const tag = lower.slice(lt + 1, nameEnd);
    const { endPos, metaName, styleAttr, idAttr } = scanTagAttrs(source, lower, nameEnd, tag);

    if (tag === "meta" && metaName === "viewport") hasViewportMeta = true;
    if (styleAttr && vw > 0) {
      let maxInline = 0;
      for (const px of extractCssDeclarationOverflows(styleAttr, vw)) { recordWidth(px); if (px > maxInline) maxInline = px; }
      if (maxInline > vw && elements.length < DEFAULTS.maxSyntheticElements) {
        const idx = elements.length;
        elements.push({ id: idAttr || `${tag}-inline-${idx + 1}`, tag, visible: true, interactive: INTERACTIVE_TAGS.has(tag), bbox: { x: 0, y: idx * 48, w: round2(maxInline), h: 32 } });
      }
    }

    if (tag === "script" || tag === "style") {
      const needle = tag === "script" ? "</script" : "</style";
      const closeIdx = lower.indexOf(needle, endPos);
      const bodyEnd = closeIdx === -1 ? source.length : closeIdx;
      if (tag === "style" && vw > 0 && bodyEnd > endPos) scanStyleSheet(source.slice(endPos, bodyEnd), vw, recordWidth);
      if (closeIdx === -1) break;
      const closeGt = source.indexOf(">", closeIdx + needle.length);
      i = closeGt === -1 ? source.length : closeGt + 1;
      continue;
    }
    i = endPos;
  }

  return { viewport: vp, scrollWidth: round2(maxWidth), scrollHeight: round2(vh), elements, hasViewportMeta, cssFixedWidthOverflowPx: Array.from(overflowSet) };
}

const style = (text: string, codes: string, useColor: boolean): string => (useColor ? `${codes}${text}${ANSI.reset}` : text);
const statusBadge = (passed: boolean, warns: number, c: boolean): string =>
  !passed ? style("[FAIL]", `${ANSI.bold}${ANSI.red}`, c) : warns > 0 ? style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, c) : style("[PASS]", `${ANSI.bold}${ANSI.green}`, c);

/** Format a responsive audit report for terminal display (plain or ANSI colored). */
export function formatPrettyResponsive(report: ResponsiveAuditReport, options?: { color?: boolean }): string {
  const c = options?.color === true;
  const scorePct = `${(Math.max(0, Math.min(1, isNum(report.score) ? report.score : 0)) * 100).toFixed(1)}%`;
  const failedNote = report.failedViewports.length > 0 ? ` | Failed: ${report.failedViewports.map(clean).join(", ")}` : "";
  const lines: string[] = [
    `${style("vibecode-anything responsive", `${ANSI.bold}${ANSI.cyan}`, c)} ${statusBadge(report.passed, report.totalWarnings, c)}`,
    `Score: ${style(scorePct, ANSI.bold, c)} | Viewports: ${report.viewportsChecked} checked | Errors: ${report.totalErrors}, Warnings: ${report.totalWarnings}${failedNote}`
  ];

  if (report.viewports.length > 0) {
    lines.push("");
    for (const vp of report.viewports) {
      lines.push(
        `  ${statusBadge(vp.passed, vp.warningCount, c)} ${clean(vp.viewport.name)} (${round2(vp.viewport.width)}x${round2(vp.viewport.height)}) scrollWidth=${round2(vp.scrollWidth)}px elements=${vp.elementCount} (${vp.errorCount} errors, ${vp.warningCount} warnings)`
      );
    }
  }

  if (report.issues.length === 0) {
    lines.push("", report.passed ? style("No responsive layout issues detected.", ANSI.green, c) : style("No viewports audited.", ANSI.yellow, c));
    return lines.join("\n");
  }

  lines.push("", style(`Issues (${report.issues.length}):`, ANSI.bold, c));
  for (const issue of report.issues.slice(0, DEFAULTS.maxPrettyIssues)) {
    const sev = issue.severity === "error" ? style("[ERROR]", `${ANSI.bold}${ANSI.red}`, c) : style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, c);
    const target = issue.elementId ? (issue.otherElementId ? ` (${clean(issue.elementId)} <-> ${clean(issue.otherElementId)})` : ` (${clean(issue.elementId)})`) : "";
    lines.push(`  ${sev} ${style(issue.kind, ANSI.bold, c)} [${style(clean(issue.viewport), ANSI.dim, c)}]${target} - ${clean(issue.message)}`);
  }
  if (report.issues.length > DEFAULTS.maxPrettyIssues) {
    lines.push(style(`  ... and ${report.issues.length - DEFAULTS.maxPrettyIssues} more issues`, ANSI.dim, c));
  }
  return lines.join("\n");
}
