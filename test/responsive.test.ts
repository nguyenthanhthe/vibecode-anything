import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_RESPONSIVE_VIEWPORTS,
  auditResponsiveViewport,
  auditResponsiveViewports,
  detectClippedOrTinyTargets,
  detectElementOverlaps,
  detectHorizontalOverflow,
  extractResponsiveSnapshotFromHtml,
  formatPrettyResponsive,
  type ResponsiveElementBox,
  type ResponsiveViewportSnapshot,
  type ResponsiveViewportSpec
} from "../dist/core/responsive.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;
const [MOBILE, TABLET, DESKTOP] = DEFAULT_RESPONSIVE_VIEWPORTS;

function makeCleanSnapshot(viewport: ResponsiveViewportSpec): ResponsiveViewportSnapshot {
  const pad = 16;
  const contentW = viewport.width - pad * 2;
  return {
    viewport,
    scrollWidth: viewport.width,
    scrollHeight: Math.max(viewport.height, 1200),
    hasViewportMeta: true,
    elements: [
      { id: "header", tag: "header", bbox: { x: 0, y: 0, w: viewport.width, h: 64 } },
      { id: "nav-cta", tag: "button", interactive: true, bbox: { x: viewport.width - 116, y: 12, w: 100, h: 40 } },
      { id: "hero-card", tag: "section", bbox: { x: pad, y: 80, w: contentW, h: 240 } },
      { id: "hero-btn", tag: "button", interactive: true, bbox: { x: pad + 16, y: 240, w: 140, h: 44 } },
      { id: "footer", tag: "footer", bbox: { x: 0, y: 360, w: viewport.width, h: 80 } }
    ]
  };
}

test("DEFAULT_RESPONSIVE_VIEWPORTS exposes frozen mobile, tablet, and desktop specs", () => {
  assert.equal(DEFAULT_RESPONSIVE_VIEWPORTS.length, 3);
  assert.deepEqual(DEFAULT_RESPONSIVE_VIEWPORTS, [
    { name: "mobile", width: 390, height: 844 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "desktop", width: 1440, height: 900 }
  ]);
  assert.equal(Object.isFrozen(DEFAULT_RESPONSIVE_VIEWPORTS), true);
  assert.equal(Object.isFrozen(MOBILE), true);
});

test("clean 3-viewport layout (mobile, tablet, desktop) passes with score 1", () => {
  const report = auditResponsiveViewports([
    makeCleanSnapshot(MOBILE),
    makeCleanSnapshot(TABLET),
    makeCleanSnapshot(DESKTOP)
  ]);

  assert.equal(report.passed, true);
  assert.equal(report.score, 1);
  assert.equal(report.viewportsChecked, 3);
  assert.deepEqual(report.failedViewports, []);
  assert.equal(report.totalErrors, 0);
  assert.equal(report.totalWarnings, 0);
  assert.equal(report.issues.length, 0);
  assert.equal(report.viewports.every((v) => v.passed && v.elementCount === 5), true);
});

test("mobile horizontal scrollWidth overflow and overflowing card fail mobile while desktop passes", () => {
  const brokenMobile: ResponsiveViewportSnapshot = {
    viewport: MOBILE,
    scrollWidth: 520,
    scrollHeight: 900,
    hasViewportMeta: true,
    elements: [
      { id: "fixed-card", tag: "div", bbox: { x: 20, y: 80, w: 420, h: 160 } },
      { id: "left-bleed", tag: "aside", bbox: { x: -24, y: 260, w: 120, h: 60 } },
      { id: "hidden-wide", tag: "div", visible: false, bbox: { x: 0, y: 0, w: 2000, h: 50 } }
    ]
  };

  const report = auditResponsiveViewports([brokenMobile, makeCleanSnapshot(DESKTOP)]);

  assert.equal(report.passed, false);
  assert.deepEqual(report.failedViewports, ["mobile"]);
  assert.equal(report.viewports[0].passed, false);
  assert.equal(report.viewports[1].passed, true);
  assert.ok(report.score > 0 && report.score < 1);

  const mobileIssues = report.viewports[0].issues;
  const hOverflow = mobileIssues.find((i) => i.kind === "HORIZONTAL_OVERFLOW");
  assert.ok(hOverflow);
  assert.equal(hOverflow.severity, "error");
  assert.equal(hOverflow.metrics?.overflowPx, 130);

  const cardOverflow = mobileIssues.find((i) => i.kind === "ELEMENT_OVERFLOW" && i.elementId === "fixed-card");
  assert.ok(cardOverflow);
  assert.equal(cardOverflow.metrics?.overflowPx, 50);

  const leftOverflow = mobileIssues.find((i) => i.kind === "ELEMENT_OVERFLOW" && i.elementId === "left-bleed");
  assert.ok(leftOverflow);
  assert.equal(leftOverflow.metrics?.overflowPx, 24);

  assert.equal(mobileIssues.some((i) => i.elementId === "hidden-wide"), false);

  // Tolerance behavior: 1px drift passes default tolerance (1px), fails with tolerance 0
  const subpixelSnap: ResponsiveViewportSnapshot = {
    viewport: MOBILE,
    scrollWidth: 390.8,
    scrollHeight: 844,
    elements: []
  };
  assert.equal(detectHorizontalOverflow(subpixelSnap).length, 0);
  assert.equal(detectHorizontalOverflow(subpixelSnap, 0).length, 1);
});

test("overlap detector flags interactive collisions and sibling overlaps while ignoring parent-child containment", () => {
  // Interactive button-on-button collision (30% overlap) -> error
  const collidingButtons: ResponsiveElementBox[] = [
    { id: "btn-save", tag: "button", interactive: true, bbox: { x: 10, y: 10, w: 100, h: 40 } },
    { id: "btn-cancel", tag: "button", interactive: true, bbox: { x: 80, y: 10, w: 100, h: 40 } }
  ];
  const btnIssues = detectElementOverlaps(collidingButtons, "mobile");
  assert.equal(btnIssues.length, 1);
  assert.equal(btnIssues[0].kind, "ELEMENT_OVERLAP");
  assert.equal(btnIssues[0].severity, "error");
  assert.equal(btnIssues[0].elementId, "btn-save");
  assert.equal(btnIssues[0].otherElementId, "btn-cancel");
  assert.equal(btnIssues[0].metrics?.overlapRatio, 0.3);

  // Two stacked interactive buttons (100% overlap) -> STILL error!
  const stackedInteractive: ResponsiveElementBox[] = [
    { id: "cta-a", interactive: true, bbox: { x: 20, y: 20, w: 120, h: 44 } },
    { id: "cta-b", interactive: true, bbox: { x: 20, y: 20, w: 120, h: 44 } }
  ];
  assert.equal(detectElementOverlaps(stackedInteractive, "mobile")[0]?.severity, "error");

  // Parent non-interactive card containing child button (100% containment) + 96% badge -> ZERO false positives
  const nestedCard: ResponsiveElementBox[] = [
    { id: "card", tag: "article", interactive: false, bbox: { x: 16, y: 16, w: 358, h: 240 } },
    { id: "card-cta", tag: "button", interactive: true, bbox: { x: 32, y: 180, w: 120, h: 44 } },
    { id: "card-title-wrap", tag: "div", bbox: { x: 32, y: 32, w: 200, h: 28 } },
    { id: "card-title-span", tag: "span", bbox: { x: 32, y: 32, w: 200, h: 28 } },
    { id: "card-badge", tag: "span", bbox: { x: 350, y: 20, w: 25, h: 20 } } // 24/25 = 96% inside card
  ];
  assert.deepEqual(detectElementOverlaps(nestedCard, "mobile"), []);

  // Non-interactive sibling overlap: 20% -> warn; 50% -> error
  const siblingWarn: ResponsiveElementBox[] = [
    { id: "col-a", bbox: { x: 0, y: 0, w: 100, h: 50 } },
    { id: "col-b", bbox: { x: 80, y: 0, w: 100, h: 50 } }
  ];
  const warnIssues = detectElementOverlaps(siblingWarn, "tablet");
  assert.equal(warnIssues.length, 1);
  assert.equal(warnIssues[0].severity, "warn");
  assert.equal(warnIssues[0].metrics?.overlapRatio, 0.2);

  const siblingError: ResponsiveElementBox[] = [
    { id: "panel-a", bbox: { x: 0, y: 0, w: 100, h: 50 } },
    { id: "panel-b", bbox: { x: 50, y: 0, w: 100, h: 50 } }
  ];
  const errIssues = detectElementOverlaps(siblingError, "tablet");
  assert.equal(errIssues.length, 1);
  assert.equal(errIssues[0].severity, "error");
  assert.equal(errIssues[0].metrics?.overlapRatio, 0.5);
});

test("clipped/collapsed detector catches zero-size and off-canvas boxes plus tiny mobile touch targets", () => {
  const elements: ResponsiveElementBox[] = [
    { id: "collapsed-w", bbox: { x: 10, y: 10, w: 0, h: 32 } },
    { id: "collapsed-interactive", interactive: true, bbox: { x: 10, y: 60, w: 20, h: 0 } },
    { id: "off-left", bbox: { x: -200, y: 100, w: 50, h: 40 } },
    { id: "off-top", bbox: { x: 10, y: -60, w: 80, h: 40 } },
    { id: "off-right", bbox: { x: 390, y: 100, w: 80, h: 40 } },
    { id: "tiny-btn", tag: "button", interactive: true, bbox: { x: 20, y: 200, w: 16, h: 16 } },
    { id: "tiny-icon", tag: "span", interactive: false, bbox: { x: 60, y: 200, w: 14, h: 14 } },
    { id: "ok-btn", tag: "button", interactive: true, bbox: { x: 100, y: 200, w: 24, h: 24 } }
  ];

  const mobileIssues = detectClippedOrTinyTargets(elements, MOBILE);
  const clippedIds = mobileIssues.filter((i) => i.kind === "CLIPPED_OR_COLLAPSED").map((i) => i.elementId);
  assert.deepEqual(clippedIds, ["collapsed-w", "collapsed-interactive", "off-left", "off-top", "off-right"]);

  const tinyIssues = mobileIssues.filter((i) => i.kind === "INTERACTIVE_TARGET_TOO_SMALL");
  assert.equal(tinyIssues.length, 1);
  assert.equal(tinyIssues[0].elementId, "tiny-btn");
  assert.equal(tinyIssues[0].severity, "warn");
  assert.equal(tinyIssues[0].metrics?.minTouchTargetPx, 24);

  // Opt-out and desktop viewport skip touch target warnings
  assert.equal(
    detectClippedOrTinyTargets([elements[5]], MOBILE, { checkTouchTargets: false }).length,
    0
  );
  assert.equal(detectClippedOrTinyTargets([elements[5]], DESKTOP).length, 0);

  // Custom stricter touch target threshold (44px)
  assert.equal(
    detectClippedOrTinyTargets([elements[7]], MOBILE, { minTouchTargetPx: 44 })[0]?.kind,
    "INTERACTIVE_TARGET_TOO_SMALL"
  );
});

test("static HTML fallback detects missing viewport meta and fixed-width overflow on mobile while passing desktop", () => {
  const html = `<!doctype html>
  <html>
    <head>
      <style>
        @import url("base.css");
        /* width: 5000px; */
        .hero { width: 1200px; }
        .responsive-card { width: 1100px; max-width: 100%; }
        .hidden-modal { display: none; width: 1800px; }
        .border-only { border-width: 600px; max-width: 1200px; }
        @media (min-width: 1024px) { .desktop-only { width: 1300px; } }
      </style>
    </head>
    <body>
      <!-- <meta name="viewport" content="width=device-width"> <div style="width: 3000px"></div> -->
      <script>const decoy = '<meta name="viewport"><div style="width: 4000px"></div>';</script>
      <div id="wide-box" style="min-width: 900px; padding: 8px">Wide</div>
      <div title="style='width: 2500px'" data-style="width: 2500px">Safe</div>
    </body>
  </html>`;

  const mobileSnap = extractResponsiveSnapshotFromHtml(html, MOBILE);
  assert.equal(mobileSnap.hasViewportMeta, false);
  assert.equal(mobileSnap.scrollWidth, 1200);
  assert.deepEqual(mobileSnap.cssFixedWidthOverflowPx, [1200, 900]);
  assert.equal(mobileSnap.elements.length, 1);
  assert.equal(mobileSnap.elements[0].id, "wide-box");

  const desktopSnap = extractResponsiveSnapshotFromHtml(html, DESKTOP);
  assert.equal(desktopSnap.hasViewportMeta, false);
  assert.equal(desktopSnap.scrollWidth, 1440);
  assert.deepEqual(desktopSnap.cssFixedWidthOverflowPx, []);
  assert.equal(desktopSnap.elements.length, 0);

  const report = auditResponsiveViewports([mobileSnap, desktopSnap]);
  assert.equal(report.passed, false);
  assert.deepEqual(report.failedViewports, ["mobile"]);
  assert.equal(report.viewports[0].issues.some((i) => i.kind === "MISSING_VIEWPORT_META"), true);
  assert.equal(report.viewports[0].issues.some((i) => i.kind === "HORIZONTAL_OVERFLOW"), true);
  assert.equal(report.viewports[0].issues.some((i) => i.kind === "ELEMENT_OVERFLOW"), true);
  assert.equal(report.viewports[1].passed, true);

  // Explicit requireViewportMeta toggles
  assert.equal(auditResponsiveViewport(desktopSnap, { requireViewportMeta: true }).passed, false);
  const mobileNoOverflow = extractResponsiveSnapshotFromHtml("<html><body><p>OK</p></body></html>", MOBILE);
  assert.equal(auditResponsiveViewport(mobileNoOverflow, { requireViewportMeta: false }).passed, true);

  // Valid viewport meta + responsive CSS passes across all viewports
  const cleanHtml = `<!doctype html><html><head>
    <META CONTENT="width=device-width, initial-scale=1" NAME='viewport' />
    <style>.wrap { width: 1200px; max-width: 100%; } @media (max-width: 600px) { .wrap { width: 100%; } }</style>
  </head><body><main class="wrap">Responsive</main></body></html>`;
  const cleanReport = auditResponsiveViewports(
    DEFAULT_RESPONSIVE_VIEWPORTS.map((vp) => extractResponsiveSnapshotFromHtml(cleanHtml, vp))
  );
  assert.equal(cleanReport.passed, true);
  assert.equal(cleanReport.score, 1);

  // @media (max-width: 600px) fixed overflow triggers on mobile only, not desktop
  const mobileMediaHtml = `<html><head><meta name="viewport" content="width=device-width"><style>@media (max-width: 600px) { .bad { width: 900px; } }</style></head><body></body></html>`;
  assert.equal(auditResponsiveViewport(extractResponsiveSnapshotFromHtml(mobileMediaHtml, MOBILE)).passed, false);
  assert.equal(auditResponsiveViewport(extractResponsiveSnapshotFromHtml(mobileMediaHtml, DESKTOP)).passed, true);
});

test("static HTML fallback runs in O(N) time (< 300ms) on 250KB HTML and resists ReDoS / malformed inputs", () => {
  // Brief JIT warmup to avoid cold-start spikes under parallel CI execution
  extractResponsiveSnapshotFromHtml(`<meta name="viewport" content="width=device-width"><div>ok</div>`, MOBILE);

  const chunk = `<div class="item" title="style='width:9999px'"><span>Item</span></div>\n`;
  const bigHtml =
    `<meta name="viewport" content="width=device-width">` +
    `<style>${"/* ".repeat(500)}.a{width:100%}</style>` +
    chunk.repeat(Math.ceil((250 * 1024) / chunk.length));
  assert.ok(bigHtml.length >= 250 * 1024);

  const start = performance.now();
  const snap = extractResponsiveSnapshotFromHtml(bigHtml, MOBILE);
  const elapsedMs = performance.now() - start;

  assert.equal(snap.hasViewportMeta, true);
  assert.equal(snap.scrollWidth, MOBILE.width);
  assert.ok(elapsedMs < 300, `Expected < 300ms on 250KB HTML, got ${elapsedMs.toFixed(2)}ms`);

  // Malformed unclosed tags/comments/quotes & >512KB cap terminate cleanly
  const adversarial = `<div ===="unclosed` + `<!-- `.repeat(1000) + `x`.repeat(600 * 1024);
  const advSnap = extractResponsiveSnapshotFromHtml(adversarial, MOBILE);
  assert.equal(advSnap.scrollWidth, MOBILE.width);
});

test("handles NaN, Infinity, negative dimensions, >500 element cap, and empty viewport list safely", () => {
  const weirdElements: ResponsiveElementBox[] = [
    { id: "nan-x", bbox: { x: Number.NaN, y: 0, w: 100, h: 40 } },
    { id: "inf-w", bbox: { x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 40 } },
    { id: "huge-sum", bbox: { x: 1e308, y: 0, w: 1e308, h: 40 } },
    { id: "neg-dim", bbox: { x: 10, y: 10, w: -20, h: 30 } }
  ];

  const weirdResult = auditResponsiveViewport({
    viewport: MOBILE,
    scrollWidth: Number.NaN,
    scrollHeight: Number.POSITIVE_INFINITY,
    elements: weirdElements
  });
  assert.equal(weirdResult.passed, false);
  assert.equal(weirdResult.issues.some((i) => i.kind === "CLIPPED_OR_COLLAPSED" && i.elementId === "neg-dim"), true);
  for (const issue of weirdResult.issues) {
    for (const val of Object.values(issue.metrics ?? {})) {
      assert.equal(Number.isFinite(val), true);
    }
  }

  // >500 overlapping elements capped cleanly (both default 500 cap and explicit custom cap)
  const crowd: ResponsiveElementBox[] = Array.from({ length: 650 }, (_, idx) => ({
    id: `btn-${idx}`,
    interactive: true,
    bbox: { x: 10 + (idx % 20), y: 10, w: 40, h: 40 }
  }));
  const capStart = performance.now();
  const capped = auditResponsiveViewport({ viewport: MOBILE, scrollWidth: 390, scrollHeight: 844, elements: crowd });
  assert.ok(performance.now() - capStart < 100);
  assert.equal(capped.elementCount, 650);
  assert.ok(capped.issues.length > 0 && capped.issues.length <= 250);

  const tinyCapIssues = detectElementOverlaps(crowd, "mobile", { maxElements: 4 });
  assert.equal(tinyCapIssues.length, 6); // C(4, 2) = 6 pairs

  // Invalid viewport width/height handled gracefully
  assert.deepEqual(detectHorizontalOverflow({ viewport: { name: "bad", width: 0, height: 0 }, scrollWidth: 500, scrollHeight: 500, elements: [] }), []);
  assert.deepEqual(detectClippedOrTinyTargets(weirdElements, { name: "bad", width: Number.NaN, height: 800 }), []);

  // Empty viewport list fails closed with score 0
  const emptyReport = auditResponsiveViewports([]);
  assert.equal(emptyReport.passed, false);
  assert.equal(emptyReport.score, 0);
  assert.equal(emptyReport.viewportsChecked, 0);
});

test("formatPrettyResponsive renders clean plain text and ANSI-colored output while sanitizing escapes", () => {
  const passReport = auditResponsiveViewports([makeCleanSnapshot(MOBILE), makeCleanSnapshot(DESKTOP)]);
  const plainPass = formatPrettyResponsive(passReport);
  assert.equal(ANSI_RE.test(plainPass), false);
  assert.match(plainPass, /\[PASS\]/);
  assert.match(plainPass, /Score: 100\.0%/);
  assert.match(plainPass, /No responsive layout issues detected\./);

  const colorPass = formatPrettyResponsive(passReport, { color: true });
  assert.equal(ANSI_RE.test(colorPass), true);
  assert.match(colorPass, /\[PASS\]/);

  const failReport = auditResponsiveViewports([
    {
      viewport: { name: "mobile\x1b[31m-evil", width: 390, height: 844 },
      scrollWidth: 520,
      scrollHeight: 844,
      elements: [{ id: "bad\x1b[2Jcard", bbox: { x: 0, y: 0, w: 520, h: 40 } }]
    }
  ]);
  const plainFail = formatPrettyResponsive(failReport, { color: false });
  assert.equal(ANSI_RE.test(plainFail), false);
  assert.equal(plainFail.includes("\x1b"), false);
  assert.match(plainFail, /\[FAIL\]/);
  assert.match(plainFail, /HORIZONTAL_OVERFLOW/);
  assert.match(plainFail, /ELEMENT_OVERFLOW/);

  const colorFail = formatPrettyResponsive(failReport, { color: true });
  assert.equal(ANSI_RE.test(colorFail), true);
  assert.match(colorFail, /\[ERROR\]/);

  // Warning-only state renders [WARN] and truncation note triggers above 30 issues
  const warnReport = auditResponsiveViewports([
    {
      viewport: MOBILE,
      scrollWidth: 390,
      scrollHeight: 844,
      elements: [{ id: "small-icon-btn", interactive: true, bbox: { x: 10, y: 10, w: 16, h: 16 } }]
    }
  ]);
  assert.match(formatPrettyResponsive(warnReport), /\[WARN\]/);

  const manyOverflow = auditResponsiveViewports([
    {
      viewport: MOBILE,
      scrollWidth: 390,
      scrollHeight: 844,
      elements: Array.from({ length: 35 }, (_, i) => ({ id: `ov-${i}`, bbox: { x: 350, y: i * 20, w: 100, h: 16 } }))
    }
  ]);
  assert.match(formatPrettyResponsive(manyOverflow), /\.\.\. and 5 more issues/);
});
