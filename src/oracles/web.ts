import { VibecodeError, errorMessage } from "../core/errors.js";
import { loadPlaywright } from "../core/adapters.js";
import { compareRegionsIoU } from "../core/visual.js";
import { extractTitle, extractAllLandmarks } from "../ingestors/web.js";
import type {
  FetchRouteObservation,
  Invariant,
  LayoutRegion,
  OracleContext,
  OracleInvariantOutcome,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  VerifyDeps,
  WebBoundingBox,
  WebLandmark
} from "../core/types.js";

const PLAYWRIGHT_INSTALL_HINT = "npm install -D playwright && npx playwright install chromium";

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

async function getPlaywright(deps: VerifyDeps): Promise<PlaywrightLike | null> {
  const explicit = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  if (explicit === null) return null;
  const loaded = explicit !== undefined ? explicit : await loadPlaywright(deps);
  return resolvePlaywright(loaded);
}

async function launchBrowser(pw: PlaywrightLike, featureName: string): Promise<PlaywrightBrowserLike> {
  try {
    return await pw.chromium.launch({ headless: true });
  } catch (err: unknown) {
    throw new VibecodeError(
      "ADAPTER_MISSING",
      `${featureName} requires Playwright Chromium (${errorMessage(err)})`,
      {
        adapter: "playwright",
        installHint: PLAYWRIGHT_INSTALL_HINT
      }
    );
  }
}

function buildUrl(base: string, routePath: string): string {
  if (/^https?:\/\//i.test(routePath)) return routePath;
  const baseUrl = /^https?:\/\//i.test(base) ? base : `http://${base}`;
  return new URL(routePath, baseUrl).toString();
}

async function fetchRoute(url: string, timeoutMs = 15000): Promise<FetchRouteObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    const html = await res.text();
    return { status: res.status, title: extractTitle(html), landmarks: extractAllLandmarks(html), html };
  } finally {
    clearTimeout(t);
  }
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

async function verifyRouteWithFetch(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const url = buildUrl(ctx.target, input.path || "/");
  let obs: FetchRouteObservation;
  try {
    obs = await (deps.fetchRoute || fetchRoute)(url, input.timeoutMs || 15000);
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [`request failed: ${errorMessage(err)}`],
      metrics: { backend: "fetch", url }
    };
  }
  const failures: string[] = [];
  const statusErr = checkStatus(expected.status, obs.status);
  if (statusErr) failures.push(statusErr);
  if (expected.titleContains && !String(obs.title).includes(expected.titleContains)) {
    failures.push(`title missing ${JSON.stringify(expected.titleContains)} (got ${JSON.stringify(obs.title)})`);
  }
  failures.push(...checkLandmarks(expected.landmarks, obs.landmarks));
  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures,
    metrics: { backend: "fetch", status: obs.status, title: obs.title, landmarkCount: obs.landmarks.length }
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
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const url = buildUrl(ctx.target, input.path || "/");
  const viewport = input.viewport || { width: 1280, height: 720 };
  const browser = await launchBrowser(pw, "web_route verification");
  try {
    const page = await browser.newPage({ viewport });
    try {
      let response: PlaywrightResponseLike | null = null;
      try {
        response = await page.goto(url, { waitUntil: input.waitUntil || "networkidle", timeout: input.timeoutMs || 15000 });
      } catch (err: unknown) {
        return { status: "fail", score: 0, failures: [`navigation failed: ${errorMessage(err)}`], metrics: { backend: "playwright" } };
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
      const metrics: Record<string, unknown> = { backend: "playwright", status, title, landmarkCount: found.length };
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
      const score =
        invariant.severity === "soft" && typeof metrics.layoutIoU === "number"
          ? metrics.layoutIoU
          : (failures.length ? 0 : 1);
      return { status: failures.length ? "fail" : "pass", score, failures, metrics };
    } finally {
      try { await page.close?.(); } catch { /* ignore */ }
    }
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
  }
}

async function verifyRoute(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web verification.");
  const pw = await getPlaywright(deps);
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
    throw new VibecodeError("ADAPTER_MISSING", "web_route boundingBoxes verification requires Playwright", {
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
  collect(): { network: NetworkCallRecord[]; consoleErrors: string[]; pageErrors: string[] };
}> {
  const network: NetworkCallRecord[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  if (typeof page.on === "function") {
    page.on("response", (res) => {
      try {
        const parsed = new URL(res.url());
        network.push({ method: res.request().method(), pathPattern: parsed.pathname, status: res.status(), contentType: res.headers()?.["content-type"] });
      } catch { /* ignore */ }
    });
    page.on("console", (msg) => { if (msg.type?.() === "error") consoleErrors.push(msg.text?.() ?? String(msg)); });
    page.on("pageerror", (err) => pageErrors.push(err?.message || String(err)));
  }
  return {
    collect() {
      return {
        network: Array.isArray(page.__networkCalls) ? page.__networkCalls : network,
        consoleErrors: Array.isArray(page.__consoleErrors) ? page.__consoleErrors : consoleErrors,
        pageErrors: Array.isArray(page.__pageErrors) ? page.__pageErrors : pageErrors
      };
    }
  };
}

async function verifyFlow(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web flow verification.");
  const pw = await getPlaywright(deps);
  if (!pw) {
    throw new VibecodeError("ADAPTER_MISSING", "web_flow verification requires Playwright", {
      adapter: "playwright",
      installHint: PLAYWRIGHT_INSTALL_HINT
    });
  }
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const startUrl = buildUrl(ctx.target, input.startPath || "/");
  const viewport = input.viewport || { width: 1280, height: 720 };

  const browser = await launchBrowser(pw, "web_flow verification");
  try {
    const page = await browser.newPage({ viewport });
    try {
      const actionPage = page as unknown as PlaywrightActionPage;
      const telemetry = await attachTelemetry(page);
      const failures: string[] = [];
      const navTimeoutMs = input.timeoutMs || 15000;
      try {
        await page.goto(startUrl, { waitUntil: input.waitUntil || "networkidle", timeout: navTimeoutMs });
      } catch (err: unknown) {
        return {
          status: "fail",
          score: 0,
          failures: [`navigation failed: ${errorMessage(err)}`],
          metrics: { backend: "playwright" }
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
            await page.goto(buildUrl(ctx.target, step.url || step.path || "/"), {
              waitUntil: step.waitUntil || "networkidle",
              timeout: step.timeoutMs || input.timeoutMs || 15000
            });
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
          failures.push(`step ${step.action} failed: ${errorMessage(err)}`);
        }
      }

      const finalUrl = typeof page.url === "function" ? page.url() : startUrl;
      if (expected.finalUrlIncludes && !String(finalUrl).includes(expected.finalUrlIncludes)) {
        failures.push(`finalUrl ${finalUrl} does not include ${expected.finalUrlIncludes}`);
      }

      let bodyText = "";
      try {
        bodyText = await page.evaluate(() => document.body ? document.body.innerText : "");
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
        } else if (count < (assertion.minCount || 1)) {
          failures.push(`domAssertion ${assertion.selector}: found ${count} < ${assertion.minCount || 1}`);
        }
      }

      const telemetryNow = telemetry.collect();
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
      if (expected.noUncaughtExceptions) {
        for (const err of telemetryNow.pageErrors) failures.push(`uncaught exception: ${err}`);
      }

      const metrics = {
        backend: "playwright",
        finalUrl,
        visibleTextLength: bodyText.length,
        domCounts,
        networkCalls: networkCalls.length,
        consoleErrors: telemetryNow.consoleErrors.length,
        pageErrors: telemetryNow.pageErrors.length
      };
      return { status: failures.length ? "fail" : "pass", score: failures.length ? 0 : 1, failures, metrics };
    } finally {
      try { await page.close?.(); } catch { /* ignore */ }
    }
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
  }
}

async function verifyNetwork(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web network verification.");
  const pw = await getPlaywright(deps);
  if (!pw) {
    throw new VibecodeError("ADAPTER_MISSING", "web_network verification requires Playwright", {
      adapter: "playwright",
      installHint: PLAYWRIGHT_INSTALL_HINT
    });
  }
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const url = buildUrl(ctx.target, input.triggerPath || input.path || "/");
  const browser = await launchBrowser(pw, "web_network verification");
  try {
    const page = await browser.newPage({ viewport: input.viewport || { width: 1280, height: 720 } });
    try {
      const telemetry = await attachTelemetry(page);
      try {
        await page.goto(url, { waitUntil: input.waitUntil || "networkidle", timeout: input.timeoutMs || 15000 });
      } catch (err: unknown) {
        return {
          status: "fail",
          score: 0,
          failures: [`navigation failed: ${errorMessage(err)}`],
          metrics: { backend: "playwright" }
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
        metrics: { backend: "playwright", networkCalls: collected.length }
      };
    } finally {
      try { await page.close?.(); } catch { /* ignore */ }
    }
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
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
