import { VibecodeError, errorMessage } from "../core/errors.js";
import { safeFetchBounded } from "../core/http-client.js";
import { getPlaywrightBackend, loadPlaywright, launchBrowser } from "../core/adapters.js";
import { isRecordSafe, redactSensitiveText, resolveSafeTargetUrl } from "../core/security.js";
import { compareRegionsIoU } from "../core/visual.js";
import {
  auditResponsiveViewports,
  extractResponsiveSnapshotFromHtml,
  type ResponsiveAuditReport,
  type ResponsiveElementBox,
  type ResponsiveViewportSnapshot,
  type ResponsiveViewportSpec
} from "../core/responsive.js";
import {
  extractTitle,
  extractAllLandmarks,
  extractBodyText,
  computeWebOutputHash,
  openBrowserPage,
  gotoWithSpaFallback,
  extractInteractiveLandmarks
} from "../ingestors/web.js";
import { filterRuntimeHeaders, mergeHeaders } from "../ingestors/trace.js";
import type {
  FetchRouteObservation,
  Invariant,
  LayoutRegion,
  OracleContext,
  OracleInvariantOutcome,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  VerifyDeps,
  WebBoundingBox,
  WebInteractiveLandmark,
  WebLandmark
} from "../core/types.js";

const PLAYWRIGHT_INSTALL_HINT = "Install Google Chrome/Microsoft Edge or run: npm install -D playwright && npx playwright install chromium";

type PlaywrightActionPage = Omit<PlaywrightPageLike, "fill" | "click" | "press" | "selectOption"> & {
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, options?: { timeout?: number }): Promise<void>;
  selectOption(selector: string, value: string, options?: { timeout?: number }): Promise<unknown>;
};

function resolvePlaywright(candidate: unknown): PlaywrightLike | null {
  if (!candidate || typeof candidate !== "object") return null;
  const mod = candidate as Partial<PlaywrightLike> & { default?: Partial<PlaywrightLike> };
  if (mod.chromium && typeof mod.chromium.launch === "function") {
    return mod as PlaywrightLike;
  }
  if (mod.default?.chromium && typeof mod.default.chromium.launch === "function") {
    return mod.default as PlaywrightLike;
  }
  return null;
}

async function getPlaywright(deps: VerifyDeps, cwd?: string): Promise<PlaywrightLike | null> {
  const explicit = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  if (explicit === null) return null;
  const loaded = explicit !== undefined ? explicit : await loadPlaywright(cwd ? { ...deps, cwd } : deps);
  return resolvePlaywright(loaded);
}

const isObject = isRecordSafe;

function expectsStatusGe500(expectedStatus: number | number[] | undefined): boolean {
  if (typeof expectedStatus === "number") return expectedStatus >= 500;
  if (Array.isArray(expectedStatus)) return expectedStatus.some((s) => typeof s === "number" && s >= 500);
  return false;
}

function isCompatibleInteractiveTag(expRole: string, expTag: string, actRole: string, actTag: string): boolean {
  if (!expTag || actTag === expTag) return true;
  if (expRole === "button" && actRole === "button") {
    const buttonTags = new Set(["button", "a"]);
    return buttonTags.has(expTag) && buttonTags.has(actTag);
  }
  return false;
}

function checkInteractiveLandmarks(
  expected: readonly WebInteractiveLandmark[] | undefined,
  actual: readonly WebInteractiveLandmark[] | undefined
): string[] {
  const failures: string[] = [];
  const list = actual || [];
  const collectNames = (lm: WebInteractiveLandmark): string[] => {
    const out: string[] = [];
    if (lm.name && String(lm.name).trim()) out.push(String(lm.name).trim().toLowerCase());
    if (Array.isArray(lm.altNames)) {
      for (const a of lm.altNames) {
        if (typeof a === "string" && a.trim()) out.push(a.trim().toLowerCase());
      }
    }
    return out;
  };
  for (const exp of expected || []) {
    if (!exp || (!exp.role && !exp.tag)) continue;
    const expRole = exp.role ? String(exp.role).toLowerCase() : "";
    const expTag = exp.tag ? String(exp.tag).toLowerCase() : "";
    const expNames = collectNames(exp);
    const matched = list.some((act) => {
      const actRole = String(act.role || "").toLowerCase();
      const actTag = String(act.tag || "").toLowerCase();
      if (expRole && actRole !== expRole) return false;
      if (!isCompatibleInteractiveTag(expRole, expTag, actRole, actTag)) return false;
      if (expNames.length > 0) {
        const actNames = collectNames(act);
        if (!expNames.some((en) => actNames.some((an) => an.includes(en)))) return false;
      }
      return true;
    });
    if (!matched) {
      failures.push(
        `missing interactive landmark ${exp.role || "*"} <${exp.tag || "*"}>${exp.name ? ` (${JSON.stringify(exp.name)})` : ""}`
      );
    }
  }
  return failures;
}

function buildUrl(base: string, routePath: string): string {
  return resolveSafeTargetUrl(routePath || "/", base).toString();
}

async function fetchRoute(url: string, timeoutMs = 15000, headers?: Record<string, string>): Promise<FetchRouteObservation> {
  const cleanHeaders = filterRuntimeHeaders(headers);
  const res = await safeFetchBounded(url, {
    headers: cleanHeaders,
    timeoutMs,
    redirectPolicy: "same-origin"
  });
  const html = res.text;
  return { status: res.status, title: extractTitle(html), landmarks: extractAllLandmarks(html), html };
}

function checkLandmarks(
  expected: readonly WebLandmark[] | undefined,
  actualList: readonly WebLandmark[] | undefined
): string[] {
  const failures: string[] = [];
  const list = actualList || [];
  const have = new Set(list.map((l) => String(l.tag).toLowerCase()));
  for (const lm of expected || []) {
    if (!lm || !lm.tag || lm.required === false) continue;
    const tag = String(lm.tag).toLowerCase();
    if (!have.has(tag)) {
      failures.push(`missing landmark <${lm.tag}>`);
      continue;
    }
    if (lm.textContains) {
      const ok = list.some(
        (f) => String(f.tag).toLowerCase() === tag && String((f as { text?: string }).text || "").includes(lm.textContains!)
      );
      if (!ok) failures.push(`landmark <${lm.tag}> missing text ${JSON.stringify(lm.textContains)}`);
    }
  }
  return failures;
}

function checkStatus(expectedStatus: number | number[] | undefined, actualStatus: number): string | null {
  if (typeof expectedStatus === "number") {
    return actualStatus === expectedStatus ? null : `status expected ${expectedStatus}, got ${actualStatus}`;
  }
  if (Array.isArray(expectedStatus) && expectedStatus.length > 0) {
    return expectedStatus.includes(actualStatus)
      ? null
      : `status expected ${JSON.stringify(expectedStatus)}, got ${actualStatus}`;
  }
  return null;
}

function normalizeResponsiveViewports(
  raw: Array<{ name: string; width: number; height: number }> | undefined
): ResponsiveViewportSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ResponsiveViewportSpec[] = [];
  for (const vp of raw) {
    if (
      vp &&
      typeof vp === "object" &&
      typeof vp.name === "string" &&
      vp.name.trim().length > 0 &&
      typeof vp.width === "number" &&
      Number.isFinite(vp.width) &&
      vp.width > 0 &&
      typeof vp.height === "number" &&
      Number.isFinite(vp.height) &&
      vp.height > 0
    ) {
      out.push({ name: vp.name.trim(), width: vp.width, height: vp.height });
    }
  }
  return out;
}

function applyResponsiveReport(
  responsive: ResponsiveAuditReport,
  failures: string[],
  metrics: Record<string, unknown>,
  diff: Record<string, unknown>
): void {
  metrics.responsive = {
    passed: responsive.passed,
    score: responsive.score,
    viewportsChecked: responsive.viewportsChecked,
    failedViewports: responsive.failedViewports,
    totalErrors: responsive.totalErrors,
    totalWarnings: responsive.totalWarnings,
    viewports: responsive.viewports.map((v) => ({
      name: v.viewport.name,
      width: v.viewport.width,
      height: v.viewport.height,
      passed: v.passed,
      errorCount: v.errorCount,
      warningCount: v.warningCount,
      scrollWidth: v.scrollWidth
    }))
  };
  if (!responsive.passed) {
    const errorIssues = responsive.issues.filter((i) => i.severity === "error");
    const toReport = errorIssues.length > 0 ? errorIssues : responsive.issues;
    for (const issue of toReport.slice(0, 15)) {
      failures.push(`responsive [${issue.viewport}] ${issue.kind}: ${issue.message}`);
    }
    if (toReport.length > 15) {
      failures.push(`responsive: ${toReport.length - 15} more responsive layout issues`);
    }
    diff.responsiveIssues = responsive.issues;
  }
}

async function readPageHtmlFallback(page: PlaywrightPageLike): Promise<string> {
  if (typeof page.content === "function") {
    try {
      const html = await page.content();
      if (typeof html === "string") return html;
    } catch {
      // fall through
    }
  }
  try {
    const html = await page.evaluate(() => {
      if (typeof document === "undefined") return "";
      if (document.documentElement && typeof document.documentElement.outerHTML === "string") {
        return document.documentElement.outerHTML;
      }
      if (document.body && typeof document.body.innerHTML === "string") {
        return document.body.innerHTML;
      }
      return "";
    });
    return typeof html === "string" ? html : "";
  } catch {
    return "";
  }
}

async function capturePlaywrightResponsiveSnapshots(
  page: PlaywrightPageLike,
  viewports: readonly ResponsiveViewportSpec[],
  originalViewport: { width: number; height: number }
): Promise<ResponsiveViewportSnapshot[]> {
  let cachedFallbackHtml: string | null = null;
  const getFallbackHtml = async (): Promise<string> => {
    if (cachedFallbackHtml === null) cachedFallbackHtml = await readPageHtmlFallback(page);
    return cachedFallbackHtml;
  };

  if (typeof page.setViewportSize !== "function") {
    const html = await getFallbackHtml();
    return viewports.map((vp) => extractResponsiveSnapshotFromHtml(html, vp));
  }

  const snapshots: ResponsiveViewportSnapshot[] = [];
  try {
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      let evaluated: {
        scrollWidth?: unknown;
        scrollHeight?: unknown;
        hasViewportMeta?: unknown;
        elements?: unknown;
      } | null = null;
      try {
        evaluated = await page.evaluate(() => {
          if (typeof document === "undefined" || !document.documentElement) return null;
          const docEl = document.documentElement;
          const body = document.body;
          const scrollWidth = Math.max(Number(docEl.scrollWidth || 0), Number(body?.scrollWidth || 0));
          const scrollHeight = Math.max(Number(docEl.scrollHeight || 0), Number(body?.scrollHeight || 0));
          let hasViewportMeta: boolean | undefined;
          if (typeof document.querySelectorAll === "function") {
            const metas = document.querySelectorAll("meta");
            hasViewportMeta = false;
            for (let m = 0; m < metas.length; m++) {
              const nameAttr = metas[m]?.getAttribute?.("name");
              if (typeof nameAttr === "string" && nameAttr.trim().toLowerCase() === "viewport") {
                hasViewportMeta = true;
                break;
              }
            }
          }
          const elements: ResponsiveElementBox[] = [];
          if (typeof document.querySelectorAll === "function") {
            const nodes = document.querySelectorAll(
              "header,nav,main,footer,section,article,aside,form,table,h1,h2,h3,p,a,button,input,select,textarea,[role='button'],[role='link'],[data-testid]"
            );
            const interactiveSet = new Set(["a", "button", "input", "select", "textarea"]);
            const limit = Math.min(nodes.length, 500);
            for (let i = 0; i < limit; i++) {
              const el = nodes[i] as Element & {
                id?: string;
                getBoundingClientRect?: () => { x: number; y: number; width: number; height: number };
              };
              if (!el || typeof el.getBoundingClientRect !== "function") continue;
              if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
                const cs = window.getComputedStyle(el);
                if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) continue;
              }
              const r = el.getBoundingClientRect();
              const tag = String(el.tagName || "").toLowerCase();
              const role = typeof el.getAttribute === "function" ? (el.getAttribute("role") || undefined) : undefined;
              const interactive = interactiveSet.has(tag) || role === "button" || role === "link";
              const idAttr = typeof el.getAttribute === "function" ? el.getAttribute("id") : el.id;
              const testId = typeof el.getAttribute === "function" ? el.getAttribute("data-testid") : null;
              const id = (idAttr && idAttr.trim()) || (testId && testId.trim()) || `${tag || "el"}-${i + 1}`;
              elements.push({
                id,
                ...(tag ? { tag } : {}),
                ...(role ? { role } : {}),
                interactive,
                visible: true,
                bbox: { x: r.x, y: r.y, w: r.width, h: r.height }
              });
            }
          }
          return { scrollWidth, scrollHeight, hasViewportMeta, elements };
        });
      } catch {
        evaluated = null;
      }

      if (
        evaluated &&
        typeof evaluated === "object" &&
        typeof evaluated.scrollWidth === "number" &&
        Number.isFinite(evaluated.scrollWidth) &&
        Array.isArray(evaluated.elements)
      ) {
        snapshots.push({
          viewport: vp,
          scrollWidth: evaluated.scrollWidth,
          scrollHeight:
            typeof evaluated.scrollHeight === "number" && Number.isFinite(evaluated.scrollHeight)
              ? evaluated.scrollHeight
              : vp.height,
          elements: evaluated.elements as ResponsiveElementBox[],
          ...(typeof evaluated.hasViewportMeta === "boolean" ? { hasViewportMeta: evaluated.hasViewportMeta } : {})
        });
      } else {
        const html = await getFallbackHtml();
        snapshots.push(extractResponsiveSnapshotFromHtml(html, vp));
      }
    }
  } finally {
    try {
      await page.setViewportSize(originalViewport);
    } catch {
      // ignore viewport restore errors
    }
  }
  return snapshots;
}

async function verifyRouteWithFetch(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web verification.");
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  let url: string;
  try {
    url = buildUrl(ctx.target, input.path || "/");
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(`invalid URL: ${errorMessage(err)}`)],
      metrics: { backend: "fetch", url: redactSensitiveText(String(input.path || ctx.target)) }
    };
  }
  const safeUrl = redactSensitiveText(url);
  const mergedHeaders = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  let obs: FetchRouteObservation;
  try {
    const timeout = input.timeoutMs || 15000;
    obs =
      Object.keys(mergedHeaders).length > 0
        ? await (deps.fetchRoute || fetchRoute)(url, timeout, mergedHeaders)
        : await (deps.fetchRoute || fetchRoute)(url, timeout);
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(`request failed: ${errorMessage(err)}`)],
      metrics: { backend: "fetch", url: safeUrl }
    };
  }
  const failures: string[] = [];
  const statusErr = checkStatus(expected.status, obs.status);
  if (statusErr) failures.push(statusErr);
  const enforceNoServerErrors =
    !expectsStatusGe500(expected.status) &&
    (expected.noServerErrors === true || (expected.noServerErrors !== false && invariant.severity === "hard"));
  if (obs.status >= 500 && enforceNoServerErrors) {
    failures.push(`server error response: HTTP ${obs.status}`);
  }
  if (expected.titleContains && !String(obs.title).includes(expected.titleContains)) {
    failures.push(`title missing ${JSON.stringify(expected.titleContains)} (got ${JSON.stringify(obs.title)})`);
  }
  failures.push(...checkLandmarks(expected.landmarks, obs.landmarks));
  const candidateOutputHash = computeWebOutputHash(obs.title || "", extractBodyText(obs.html || ""));
  const metrics: Record<string, unknown> = {
    backend: "fetch",
    status: obs.status,
    title: obs.title,
    landmarkCount: obs.landmarks.length,
    ...(candidateOutputHash ? { candidateOutputHash } : {})
  };
  const diff: Record<string, unknown> = {};
  const responsiveViewports = normalizeResponsiveViewports(expected.responsiveViewports);
  let responsiveReport: ResponsiveAuditReport | null = null;
  if (responsiveViewports.length > 0) {
    const snapshots = responsiveViewports.map((vp) => extractResponsiveSnapshotFromHtml(obs.html || "", vp));
    responsiveReport = auditResponsiveViewports(snapshots);
    applyResponsiveReport(responsiveReport, failures, metrics, diff);
  }
  const hasDiff = Object.keys(diff).length > 0;
  const score =
    failures.length === 0
      ? 1
      : invariant.severity === "soft" && responsiveReport
        ? responsiveReport.score
        : 0;
  return {
    status: failures.length ? "fail" : "pass",
    score,
    failures,
    metrics,
    ...(hasDiff ? { diff } : {})
  };
}

function dedupeBoxes(boxes: readonly WebBoundingBox[] | undefined): LayoutRegion[] {
  const seen = new Set<string>();
  const out: LayoutRegion[] = [];
  for (const b of boxes || []) {
    const key = b.selector || b.id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: key, bbox: b.bbox });
  }
  return out;
}

async function verifyRouteWithPlaywright(
  invariant: Invariant,
  ctx: OracleContext,
  _deps: VerifyDeps,
  pw: PlaywrightLike
): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web verification.");
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const backend = getPlaywrightBackend(pw);
  let url: string;
  try {
    url = buildUrl(ctx.target, input.path || "/");
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(`invalid URL: ${errorMessage(err)}`)],
      metrics: { backend }
    };
  }
  const viewport = input.viewport || { width: 1280, height: 720 };
  const mergedHeaders = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  const storageState = ctx.storageState || input.storageState;
  const usesShared = Boolean(_deps.getSharedBrowser);
  const browser = usesShared
    ? await _deps.getSharedBrowser!(pw, "web_route verification")
    : await launchBrowser(pw, { headless: true, featureName: "web_route verification" });
  try {
    const pageHandle = await openBrowserPage(browser, { viewport, headers: mergedHeaders, storageState });
    const { page } = pageHandle;
    try {
      const telemetry = await attachTelemetry(page);
      let response: PlaywrightResponseLike | null = null;
      try {
        response = await gotoWithSpaFallback(page, url, input.waitUntil || "networkidle", input.timeoutMs || 15000);
      } catch (err: unknown) {
        return { status: "fail", score: 0, failures: [redactSensitiveText(`navigation failed: ${errorMessage(err)}`)], metrics: { backend } };
      }
      const failures: string[] = [];
      const status = response?.status?.() ?? 200;
      const statusErr = checkStatus(expected.status, status);
      if (statusErr) failures.push(statusErr);
      const title = await page.title();
      if (expected.titleContains && !String(title).includes(expected.titleContains)) {
        failures.push(`title missing ${JSON.stringify(expected.titleContains)} (got ${JSON.stringify(title)})`);
      }
      const wantsParagraph = (expected.landmarks || []).some((l) => String(l.tag).toLowerCase() === "p");
      const selector = wantsParagraph
        ? "header,nav,main,footer,h1,h2,form,table,ul,p"
        : "header,nav,main,footer,h1,h2,form,table,ul";
      const found = await page.$$eval(selector, (nodes) =>
        nodes.map((n) => ({ tag: n.tagName.toLowerCase(), text: (n.textContent || "").trim().slice(0, 120) }))
      ).catch(() => [] as Array<{ tag: string; text: string }>);
      failures.push(...checkLandmarks(expected.landmarks, found));

      const metrics: Record<string, unknown> = { backend, status, title, landmarkCount: found.length };
      const diff: Record<string, unknown> = {};
      if (Array.isArray(expected.interactiveLandmarks) && expected.interactiveLandmarks.length > 0) {
        const foundInteractive = await extractInteractiveLandmarks(page);
        metrics.interactiveLandmarkCount = foundInteractive.length;
        failures.push(...checkInteractiveLandmarks(expected.interactiveLandmarks, foundInteractive));
      }

      if (Array.isArray(expected.boundingBoxes) && expected.boundingBoxes.length) {
        const actualBoxes: WebBoundingBox[] = [];
        for (const item of expected.boundingBoxes) {
          const sel = item.selector;
          if (!sel) continue;
          const box = await page.$eval(sel, (el) => {
            const r = el.getBoundingClientRect();
            return { x: r.x / (window.innerWidth || 1), y: r.y / (window.innerHeight || 1), w: r.width / (window.innerWidth || 1), h: r.height / (window.innerHeight || 1) };
          }).catch(() => null);
          if (
            box &&
            Number.isFinite(box.x) &&
            Number.isFinite(box.y) &&
            Number.isFinite(box.w) &&
            Number.isFinite(box.h) &&
            box.w > 0 &&
            box.h > 0
          ) {
            actualBoxes.push({ selector: sel, bbox: box });
          }
        }
        const cmp = compareRegionsIoU(dedupeBoxes(expected.boundingBoxes), dedupeBoxes(actualBoxes));
        metrics.layoutIoU = cmp.meanIoU;
        const minIoU = invariant.tolerance?.minLayoutIoU ?? 0.75;
        if (cmp.meanIoU < minIoU) failures.push(`layoutIoU ${cmp.meanIoU.toFixed(3)} < ${minIoU}`);
      }

      const responsiveViewports = normalizeResponsiveViewports(expected.responsiveViewports);
      let responsiveReport: ResponsiveAuditReport | null = null;
      if (responsiveViewports.length > 0) {
        const snapshots = await capturePlaywrightResponsiveSnapshots(page, responsiveViewports, viewport);
        responsiveReport = auditResponsiveViewports(snapshots);
        applyResponsiveReport(responsiveReport, failures, metrics, diff);
      }

      const telemetryNow = telemetry.collect();
      const enforceNoPageErrors =
        expected.noPageErrors === true || (expected.noPageErrors !== false && invariant.severity === "hard");
      if (enforceNoPageErrors) {
        for (const err of telemetryNow.pageErrors) {
          failures.push(`uncaught page error: ${err}`);
        }
      }

      const serverErrorResponses = telemetryNow.network.filter((c) => c.status >= 500);
      if (status >= 500 && !serverErrorResponses.some((c) => c.status === status)) {
        let reqPath = "/";
        try { reqPath = new URL(url).pathname; } catch { /* keep "/" */ }
        serverErrorResponses.push({ method: "GET", pathPattern: reqPath, status });
      }
      const enforceNoServerErrors =
        !expectsStatusGe500(expected.status) &&
        (expected.noServerErrors === true || (expected.noServerErrors !== false && invariant.severity === "hard"));
      if (enforceNoServerErrors) {
        for (const errRes of serverErrorResponses) {
          failures.push(`server error response: ${errRes.method} ${errRes.pathPattern} returned HTTP ${errRes.status}`);
        }
      }

      let bodyText = "";
      try {
        bodyText = await page.evaluate(() =>
          typeof document !== "undefined" && document.body ? (document.body.innerText || document.body.textContent || "") : ""
        );
      } catch { /* ignore */ }
      const candidateOutputHash = computeWebOutputHash(title || "", bodyText || "");
      if (candidateOutputHash) {
        metrics.candidateOutputHash = candidateOutputHash;
      }
      metrics.pageErrors = telemetryNow.pageErrors.length;
      metrics.serverErrors = serverErrorResponses.length;

      const hasDiff = Object.keys(diff).length > 0;
      const score =
        invariant.severity === "soft" && typeof metrics.layoutIoU === "number"
          ? (responsiveReport ? Math.min(metrics.layoutIoU, responsiveReport.score) : metrics.layoutIoU)
          : invariant.severity === "soft" && responsiveReport
            ? (failures.length ? responsiveReport.score : 1)
            : (failures.length ? 0 : 1);
      return { status: failures.length ? "fail" : "pass", score, failures, metrics, ...(hasDiff ? { diff } : {}) };
    } finally {
      await pageHandle.close();
    }
  } finally {
    if (!usesShared) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }
}

function isStatusOnlyRouteInvariant(invariant: Invariant): boolean {
  const exp = invariant.expected || {};
  if (exp.status === undefined) return false;
  if (exp.titleContains) return false;
  if (Array.isArray(exp.landmarks) && exp.landmarks.length > 0) return false;
  if (Array.isArray(exp.interactiveLandmarks) && exp.interactiveLandmarks.length > 0) return false;
  if (Array.isArray(exp.boundingBoxes) && exp.boundingBoxes.length > 0) return false;
  if (Array.isArray(exp.responsiveViewports) && exp.responsiveViewports.length > 0) return false;
  if (Array.isArray(exp.networkCalls) && exp.networkCalls.length > 0) return false;
  if (exp.wcagLevel || exp.noConsoleErrors === true || exp.noPageErrors === true) return false;
  return true;
}

async function verifyRoute(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web verification.");
  // Status-only probes (e.g. inv-web-holdout-404) skip launching a headless browser.
  const explicitMockPw = Object.prototype.hasOwnProperty.call(deps, "playwright") && deps.playwright !== undefined;
  const is404Status = invariant.expected?.status === 404;
  if (
    isStatusOnlyRouteInvariant(invariant) &&
    (is404Status || !explicitMockPw) &&
    !ctx.storageState &&
    !invariant.input?.storageState &&
    !ctx.wcagLevel
  ) {
    return verifyRouteWithFetch(invariant, ctx, deps);
  }
  const pw = await getPlaywright(deps, ctx.cwd);
  if (pw) {
    try {
      return await verifyRouteWithPlaywright(invariant, ctx, deps, pw);
    } catch (err: unknown) {
      if (err instanceof VibecodeError && err.code !== "ADAPTER_MISSING") throw err;
      if (Array.isArray(invariant.expected?.boundingBoxes) && invariant.expected.boundingBoxes.length > 0) {
        if (err instanceof VibecodeError) throw err;
      }
      // fall through to fetch fallback
    }
  }
  if (Array.isArray(invariant.expected?.boundingBoxes) && invariant.expected.boundingBoxes.length > 0) {
    throw new VibecodeError("ADAPTER_MISSING", "web_route boundingBoxes verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright", {
      adapter: "playwright",
      installHint: PLAYWRIGHT_INSTALL_HINT
    });
  }
  return verifyRouteWithFetch(invariant, ctx, deps);
}

interface NetworkCallRecord {
  method: string;
  pathPattern: string;
  status: number;
  contentType?: string;
}

async function attachTelemetry(page: PlaywrightPageLike): Promise<{
  collect(): { network: NetworkCallRecord[]; consoleErrors: string[]; pageErrors: string[]; dialogs: string[] };
}> {
  const network: NetworkCallRecord[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const dialogs: string[] = [];
  if (typeof page.on === "function") {
    page.on("response", (res) => {
      try {
        const resRec = res as unknown as {
          url?: (() => string) | string;
          status?: (() => number) | number;
          request?: () => { method?: (() => string) | string };
          headers?: (() => Record<string, string>) | Record<string, string>;
        };
        const rawUrl = typeof resRec.url === "function" ? resRec.url() : String(resRec.url ?? "");
        const parsed = new URL(rawUrl);
        const reqObj = typeof resRec.request === "function" ? resRec.request() : undefined;
        const method =
          reqObj && typeof reqObj.method === "function"
            ? reqObj.method()
            : String(reqObj?.method ?? "GET");
        const status = typeof resRec.status === "function" ? resRec.status() : Number(resRec.status ?? 200);
        const headersObj = typeof resRec.headers === "function" ? resRec.headers() : resRec.headers;
        network.push({ method, pathPattern: parsed.pathname, status, contentType: headersObj?.["content-type"] });
      } catch { /* ignore */ }
    });
    page.on("console", (msg) => { if (msg.type?.() === "error") consoleErrors.push(msg.text?.() ?? String(msg)); });
    page.on("pageerror", (err) => pageErrors.push(err?.message || String(err)));
    (page.on as (event: string, listener: (dlg: unknown) => void) => void)("dialog", (dlg: unknown) => {
      const d = dlg as { message?: () => string; accept?: () => Promise<void> };
      dialogs.push(typeof d?.message === "function" ? String(d.message()) : String(dlg ?? ""));
      if (typeof d?.accept === "function") void d.accept().catch(() => {});
    });
  }
  return {
    collect() {
      return {
        network: network.length > 0 ? network : (Array.isArray(page.__networkCalls) ? page.__networkCalls : network),
        consoleErrors: consoleErrors.length > 0 ? consoleErrors : (Array.isArray(page.__consoleErrors) ? page.__consoleErrors : consoleErrors),
        pageErrors: pageErrors.length > 0 ? pageErrors : (Array.isArray(page.__pageErrors) ? page.__pageErrors : pageErrors),
        dialogs
      };
    }
  };
}

async function verifyFlow(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web flow verification.");
  const pw = await getPlaywright(deps, ctx.cwd);
  if (!pw) {
    throw new VibecodeError("ADAPTER_MISSING", "web_flow verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright", {
      adapter: "playwright",
      installHint: PLAYWRIGHT_INSTALL_HINT
    });
  }
  const backend = getPlaywrightBackend(pw);
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  let startUrl: string;
  try {
    startUrl = buildUrl(ctx.target, input.startPath || "/");
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(`invalid startPath URL: ${errorMessage(err)}`)],
      metrics: { backend }
    };
  }
  const viewport = input.viewport || { width: 1280, height: 720 };
  const mergedHeaders = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  const storageState = ctx.storageState || input.storageState;

  const usesShared = Boolean(deps.getSharedBrowser);
  const browser = usesShared
    ? await deps.getSharedBrowser!(pw, "web_flow verification")
    : await launchBrowser(pw, { headless: true, featureName: "web_flow verification" });
  try {
    const pageHandle = await openBrowserPage(browser, { viewport, headers: mergedHeaders, storageState });
    const { page } = pageHandle;
    try {
      const actionPage = page as unknown as PlaywrightActionPage;
      const telemetry = await attachTelemetry(page);
      const failures: string[] = [];
      const navTimeoutMs = input.timeoutMs || 15000;
      try {
        await gotoWithSpaFallback(page, startUrl, input.waitUntil || "networkidle", navTimeoutMs);
      } catch (err: unknown) {
        return {
          status: "fail",
          score: 0,
          failures: [redactSensitiveText(`navigation failed: ${errorMessage(err)}`)],
          metrics: { backend }
        };
      }

      for (const step of input.steps || []) {
        try {
          const selector = step.selector ?? "";
          const stepTimeoutMs = step.timeoutMs || input.timeoutMs || 5000;
          if (step.action === "fill") await actionPage.fill(selector, String(step.value ?? ""), { timeout: stepTimeoutMs });
          else if (step.action === "click") await actionPage.click(selector, { timeout: stepTimeoutMs });
          else if (step.action === "press") await actionPage.press(selector, step.key || "Enter", { timeout: stepTimeoutMs });
          else if (step.action === "goto") {
            await gotoWithSpaFallback(
              page,
              buildUrl(ctx.target, step.url || step.path || "/"),
              step.waitUntil || "networkidle",
              step.timeoutMs || input.timeoutMs || 15000
            );
          } else if (step.action === "setValue") {
            const valStr = String(step.value ?? "");
            await (page.evaluate as unknown as <R, A>(fn: (arg: A) => R, arg: A) => Promise<R>)(
              ({ sel, val }: { sel: string; val: string }) => {
                const el = document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
                if (!el) throw new Error(`Element not found: ${sel}`);
                el.value = val;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              },
              { sel: selector, val: valStr }
            );
          } else if (step.action === "select") {
            await actionPage.selectOption(selector, String(step.value ?? ""), { timeout: stepTimeoutMs });
          } else if (step.action === "waitFor") {
            const timeout = step.timeoutMs || input.timeoutMs || 3000;
            if (typeof page.waitForFunction === "function") {
              await page.waitForFunction(
                (txt) => Boolean(document.body && document.body.innerText.includes(txt)),
                String(step.text ?? step.value ?? ""),
                { timeout }
              );
            } else if (typeof page.waitForTimeout === "function") {
              await page.waitForTimeout(Math.min(timeout, 50));
            }
          } else if (step.action === "waitForSelector") {
            await page.waitForSelector(selector, { timeout: step.timeoutMs || input.timeoutMs || 3000 });
          } else {
            failures.push(`unsupported flow step action: ${step.action}`);
          }
        } catch (err: unknown) {
          failures.push(redactSensitiveText(`step ${step.action} failed: ${errorMessage(err)}`));
        }
      }

      const rawFinalUrl = typeof page.url === "function" ? page.url() : startUrl;
      const finalUrl = redactSensitiveText(String(rawFinalUrl));
      if (expected.finalUrlIncludes && !String(rawFinalUrl).includes(expected.finalUrlIncludes)) {
        failures.push(`finalUrl ${finalUrl} does not include ${expected.finalUrlIncludes}`);
      }

      let bodyText = "";
      try {
        bodyText = await page.evaluate(() =>
          typeof document !== "undefined" && document.body ? (document.body.innerText || document.body.textContent || "") : ""
        );
      } catch { /* ignore */ }

      for (const text of expected.visibleText || []) {
        if (!bodyText.includes(text)) failures.push(`visibleText missing ${JSON.stringify(text)}`);
      }
      for (const text of expected.hiddenText || []) {
        if (bodyText.includes(text)) failures.push(`hiddenText present ${JSON.stringify(text)}`);
      }

      const domCounts: Record<string, number> = {};
      for (const assertion of expected.domAssertions || []) {
        const count = await page.$$eval(assertion.selector, (els) => els.length).catch(() => 0);
        domCounts[assertion.selector] = count;
        if (typeof assertion.count === "number" && count !== assertion.count) {
          failures.push(`domAssertion ${assertion.selector}: expected count ${assertion.count}, found ${count}`);
        } else if (count < (assertion.minCount ?? 1)) {
          failures.push(`domAssertion ${assertion.selector}: found ${count} < ${assertion.minCount ?? 1}`);
        }
        if (count > 0 && assertion.value !== undefined) {
          const actualVal = await page
            .$eval(assertion.selector, (el) => String((el as HTMLInputElement).value ?? ""))
            .catch(() => "");
          if (actualVal !== String(assertion.value)) {
            failures.push(`domAssertion ${assertion.selector}.value: expected ${JSON.stringify(assertion.value)}, got ${JSON.stringify(actualVal)}`);
          }
        }
        if (count > 0 && assertion.textContains !== undefined) {
          const actualText = await page
            .$eval(assertion.selector, (el) => String(el.textContent ?? ""))
            .catch(() => "");
          if (!actualText.includes(String(assertion.textContains))) {
            failures.push(`domAssertion ${assertion.selector}.text missing ${JSON.stringify(assertion.textContains)}`);
          }
        }
        if (count > 0 && assertion.attr && typeof assertion.attr.name === "string") {
          const actualAttr = await (page.$eval as unknown as <R, A>(sel: string, fn: (el: Element, arg: A) => R, arg: A) => Promise<R>)(
            assertion.selector,
            (el, attrName: string) => el.getAttribute(attrName),
            assertion.attr.name
          ).catch(() => null);
          if (actualAttr !== assertion.attr.equals) {
            failures.push(
              `domAssertion ${assertion.selector}[${assertion.attr.name}]: expected ${JSON.stringify(assertion.attr.equals)}, got ${JSON.stringify(actualAttr)}`
            );
          }
        }
      }

      for (const st of expected.storageAssertions || []) {
        const area = st.storage === "session" ? "sessionStorage" : "localStorage";
        const val = await (page.evaluate as unknown as <R, A>(fn: (arg: A) => R, arg: A) => Promise<R>)(
          ({ a, k }: { a: string; k: string }) => {
            const store = a === "sessionStorage" ? window.sessionStorage : window.localStorage;
            return store.getItem(k);
          },
          { a: area, k: st.key }
        ).catch(() => null);
        if (st.exists === true && val === null) {
          failures.push(`storageAssertion ${area}[${JSON.stringify(st.key)}] missing`);
        } else if (st.exists === false && val !== null) {
          failures.push(`storageAssertion ${area}[${JSON.stringify(st.key)}] unexpectedly present`);
        }
        if (st.equals !== undefined && val !== st.equals) {
          failures.push(`storageAssertion ${area}[${JSON.stringify(st.key)}]: expected ${JSON.stringify(st.equals)}, got ${JSON.stringify(val)}`);
        }
        if (st.contains !== undefined && (val === null || !val.includes(st.contains))) {
          failures.push(`storageAssertion ${area}[${JSON.stringify(st.key)}] missing substring ${JSON.stringify(st.contains)}`);
        }
      }

      const telemetryNow = telemetry.collect();
      for (const expectedDlg of expected.dialogs || []) {
        if (!telemetryNow.dialogs.some((d) => d.includes(expectedDlg))) {
          failures.push(`dialog missing ${JSON.stringify(expectedDlg)}`);
        }
      }
      const networkCalls = telemetryNow.network || [];
      for (const expectedCall of expected.networkCalls || []) {
        const method = String(expectedCall.method || "GET").toUpperCase();
        let re: RegExp | null = null;
        if (expectedCall.pathPattern) {
          try { re = new RegExp(expectedCall.pathPattern); } catch { failures.push(`invalid pathPattern ${expectedCall.pathPattern}`); continue; }
        }
        const match = networkCalls.find((c) => String(c.method).toUpperCase() === method && (!re || re.test(c.pathPattern)) && (expectedCall.status === undefined || c.status === expectedCall.status));
        if (!match) failures.push(`missing network call ${method} ${expectedCall.pathPattern || ""}${expectedCall.status !== undefined ? " " + expectedCall.status : ""}`);
      }
      if (expected.noConsoleErrors) {
        for (const err of telemetryNow.consoleErrors) failures.push(`console error: ${err}`);
      }
      const enforceNoPageErrors =
        Boolean(expected.noUncaughtExceptions) ||
        expected.noPageErrors === true ||
        (expected.noPageErrors !== false && invariant.severity === "hard");
      if (enforceNoPageErrors) {
        for (const err of telemetryNow.pageErrors) failures.push(`uncaught exception: ${err}`);
      }

      const expected500Matchers = (expected.networkCalls || []).filter(
        (c) => typeof c.status === "number" && c.status >= 500
      );
      const serverErrorResponses = networkCalls.filter((c) => {
        if (c.status < 500) return false;
        return !expected500Matchers.some((exp) => {
          const methodOk = !exp.method || String(exp.method).toUpperCase() === String(c.method).toUpperCase();
          if (!methodOk || exp.status !== c.status) return false;
          if (!exp.pathPattern) return true;
          try {
            return new RegExp(exp.pathPattern).test(c.pathPattern);
          } catch {
            return false;
          }
        });
      });
      const enforceNoServerErrors =
        !expectsStatusGe500(expected.status) &&
        (expected.noServerErrors === true || (expected.noServerErrors !== false && invariant.severity === "hard"));
      if (enforceNoServerErrors) {
        for (const errRes of serverErrorResponses) {
          failures.push(`server error response: ${errRes.method} ${errRes.pathPattern} returned HTTP ${errRes.status}`);
        }
      }

      const metrics = {
        backend,
        finalUrl,
        visibleTextLength: bodyText.length,
        domCounts,
        networkCalls: networkCalls.length,
        consoleErrors: telemetryNow.consoleErrors.length,
        pageErrors: telemetryNow.pageErrors.length,
        serverErrors: serverErrorResponses.length
      };
      return { status: failures.length ? "fail" : "pass", score: failures.length ? 0 : 1, failures, metrics };
    } finally {
      await pageHandle.close();
    }
  } finally {
    if (!usesShared) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }
}

async function verifyNetwork(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web network verification.");
  const pw = await getPlaywright(deps, ctx.cwd);
  if (!pw) {
    throw new VibecodeError("ADAPTER_MISSING", "web_network verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright", {
      adapter: "playwright",
      installHint: PLAYWRIGHT_INSTALL_HINT
    });
  }
  const backend = getPlaywrightBackend(pw);
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  let url: string;
  try {
    url = buildUrl(ctx.target, input.triggerPath || input.path || "/");
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(`invalid URL: ${errorMessage(err)}`)],
      metrics: { backend }
    };
  }
  const mergedHeaders = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  const storageState = ctx.storageState || input.storageState;
  const usesShared = Boolean(deps.getSharedBrowser);
  const browser = usesShared
    ? await deps.getSharedBrowser!(pw, "web_network verification")
    : await launchBrowser(pw, { headless: true, featureName: "web_network verification" });
  try {
    const pageHandle = await openBrowserPage(browser, {
      viewport: input.viewport || { width: 1280, height: 720 },
      headers: mergedHeaders,
      storageState
    });
    const { page } = pageHandle;
    try {
      const telemetry = await attachTelemetry(page);
      try {
        await gotoWithSpaFallback(page, url, input.waitUntil || "networkidle", input.timeoutMs || 15000);
      } catch (err: unknown) {
        return {
          status: "fail",
          score: 0,
          failures: [redactSensitiveText(`navigation failed: ${errorMessage(err)}`)],
          metrics: { backend }
        };
      }
      const collected = telemetry.collect().network;
      const failures: string[] = [];
      for (const expectedCall of expected.networkCalls || []) {
        const method = String(expectedCall.method || "GET").toUpperCase();
        let re: RegExp | null = null;
        if (expectedCall.pathPattern) {
          try { re = new RegExp(expectedCall.pathPattern); } catch { failures.push(`invalid pathPattern ${expectedCall.pathPattern}`); continue; }
        }
        const match = collected.find((c) => String(c.method).toUpperCase() === method && (!re || re.test(c.pathPattern)) && (expectedCall.status === undefined || c.status === expectedCall.status));
        if (!match) failures.push(`missing network call ${method} ${expectedCall.pathPattern || ""}${expectedCall.status !== undefined ? " " + expectedCall.status : ""}`);
      }
      return {
        status: failures.length ? "fail" : "pass",
        score: failures.length ? 0 : 1,
        failures,
        metrics: { backend, networkCalls: collected.length }
      };
    } finally {
      await pageHandle.close();
    }
  } finally {
    if (!usesShared) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (invariant.type === "web_route") return verifyRoute(invariant, ctx, deps);
  if (invariant.type === "web_flow") return verifyFlow(invariant, ctx, deps);
  if (invariant.type === "web_network") return verifyNetwork(invariant, ctx, deps);
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported web invariant type: ${invariant.type}`);
}
