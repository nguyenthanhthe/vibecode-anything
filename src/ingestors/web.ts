import { VibecodeError, errorMessage } from "../core/errors.js";
import { loadPlaywright } from "../core/adapters.js";
import { artifactPath, saveArtifact, ensureDir, resolveWorkspace } from "../core/store.js";
import { decodeImage, extractPalette } from "../core/visual.js";
import type {
  ContractArtifacts,
  Diagnostic,
  FetchRouteObservation,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  JsonSchema,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightResponseLike,
  Viewport,
  WebBoundingBox,
  WebLandmark,
  WebNetworkExpectation,
  WebRouteOption
} from "../core/types.js";

const LANDMARK_TAGS = ["header", "nav", "main", "footer", "h1", "h2", "form", "table", "ul"];
const PLAYWRIGHT_INSTALL_HINT = "npm install -D playwright && npx playwright install chromium";
const MAX_CRAWL_ROUTES = 12;
const ASSET_EXT_RE = /\.(css|js|mjs|png|jpg|jpeg|webp|svg|ico|woff2?|pdf)$/i;
const NOT_FOUND_PROBE_PATH = "/__vibecode_not_found_probe__";

function extractHtmlHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const re = /<a\s+[^>]*href=["']([^"'#]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    hrefs.push(m[1]);
  }
  return hrefs;
}

function normalizeSameOriginPath(href: string, baseUrl: string): string | null {
  try {
    const base = new URL(/^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`);
    const resolved = new URL(href, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.origin !== base.origin) return null;
    const pathname = resolved.pathname || "/";
    if (pathname === "/favicon.ico" || ASSET_EXT_RE.test(pathname)) return null;
    return pathname;
  } catch {
    return null;
  }
}

type WebRouteInput = WebRouteOption & { timeoutMs?: number };
type WebIngestOptions = Omit<IngestOptions, "routes"> & {
  routes?: Array<string | WebRouteInput>;
  timeoutMs?: number;
};

interface NormalizedRoute {
  path: string;
  viewport?: Viewport;
  waitUntil: string;
  id?: string;
  titleContains?: string;
  timeoutMs?: number;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function stripTags(html: unknown): string {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : "";
}

function extractAllLandmarks(html: string): Array<{ tag: string; text: string }> {
  const landmarks: Array<{ tag: string; text: string }> = [];
  for (const tag of LANDMARK_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      landmarks.push({ tag, text: stripTags(m[1]).slice(0, 120) });
    }
  }
  return landmarks;
}

function extractLandmarks(html: string): WebLandmark[] {
  const landmarks: WebLandmark[] = [];
  for (const tag of LANDMARK_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = re.exec(html);
    if (!m) continue;
    const entry: WebLandmark = { tag, required: true };
    const text = stripTags(m[1]).slice(0, 80);
    if (text && (tag === "h1" || tag === "h2" || tag === "main")) entry.textContains = text;
    landmarks.push(entry);
  }
  return landmarks;
}

function normalizeRoute(route: string | WebRouteInput): NormalizedRoute {
  if (typeof route === "string") return { path: route.startsWith("/") ? route : `/${route}`, waitUntil: "networkidle" };
  if (!route || typeof route !== "object" || Array.isArray(route)) return { path: "/", waitUntil: "networkidle" };
  const vp = route.viewport;
  const timeoutMs =
    typeof route.timeoutMs === "number" && Number.isFinite(route.timeoutMs) && route.timeoutMs > 0
      ? route.timeoutMs
      : undefined;
  return {
    path: route.path || "/",
    viewport: vp && typeof vp === "object" && typeof vp.width === "number" && typeof vp.height === "number" ? vp : undefined,
    waitUntil: route.waitUntil || "networkidle",
    id: route.id,
    titleContains: route.titleContains,
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  };
}

function buildUrl(base: string, routePath: string): string {
  if (/^https?:\/\//i.test(routePath)) return routePath;
  const baseUrl = /^https?:\/\//i.test(base) ? base : `http://${base}`;
  return new URL(routePath, baseUrl).toString();
}

async function fetchRoute(url: string, _viewport?: Viewport, timeoutMs = 15000): Promise<FetchRouteObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    const html = await res.text();
    return {
      status: res.status,
      title: extractTitle(html),
      landmarks: extractLandmarks(html),
      html,
      headers: Object.fromEntries([...res.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]))
    };
  } finally {
    clearTimeout(t);
  }
}

function slugify(text: string): string {
  return String(text).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "route";
}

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

async function getPlaywright(deps: IngestDeps): Promise<PlaywrightLike | null> {
  const explicit = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  if (explicit === null) return null;
  const loaded = explicit !== undefined ? explicit : await loadPlaywright(deps);
  return resolvePlaywright(loaded);
}

function isValidBBox(box: unknown): box is { x: number; y: number; w: number; h: number } {
  if (!isObject(box)) return false;
  const { x, y, w, h } = box as Record<string, unknown>;
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    typeof w === "number" &&
    typeof h === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  );
}

function normalizeNetworkEntry(entry: {
  method?: string;
  pathPattern?: string;
  path?: string;
  status?: number;
  contentType?: string;
  jsonSchema?: JsonSchema;
}): WebNetworkExpectation {
  const out: WebNetworkExpectation = {
    method: String(entry.method || "GET").toUpperCase(),
    pathPattern: entry.pathPattern || entry.path || "/",
    status: entry.status
  };
  if (entry.contentType) out.contentType = String(entry.contentType).split(";")[0].trim();
  if (isObject(entry.jsonSchema)) out.jsonSchema = entry.jsonSchema;
  return out;
}

export async function ingest(options: WebIngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Web ingestor requires --source <url>");
  }
  const cwd = options.cwd || process.cwd();
  const { artifactsDir } = resolveWorkspace(cwd);
  ensureDir(artifactsDir);

  const defaultTimeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
        ? deps.timeoutMs
        : 15000;

  const warnings: Diagnostic[] = [];
  let defaultRoute = "/";
  try {
    const parsed = new URL(/^https?:\/\//i.test(source) ? source : `http://${source}`);
    const p = `${parsed.pathname || "/"}${parsed.search || ""}`;
    if (p && p !== "/") defaultRoute = p;
  } catch { /* keep "/" */ }
  const routes = (Array.isArray(options.routes) && options.routes.length ? options.routes : [defaultRoute]).map(normalizeRoute);
  const crawlDepthRaw = options.crawlDepth ?? 1;
  if (!Number.isInteger(crawlDepthRaw) || crawlDepthRaw < 1 || crawlDepthRaw > 3) {
    throw new VibecodeError("CONFIG_INVALID", `Invalid crawlDepth: ${String(crawlDepthRaw)}. Expected integer 1..3.`);
  }
  const crawlDepth = crawlDepthRaw;
  const holdoutRoutePaths = (options.holdoutRoutes ?? []).map((r) => normalizeRoute(r).path);
  const holdoutRouteSet = new Set<string>(holdoutRoutePaths);

  const pw = await getPlaywright(deps);
  let browser: PlaywrightBrowserLike | null = null;
  let playwrightActive = false;
  let launchFailureMessage: string | null = null;
  const invariants: Invariant[] = [];
  const artifacts: ContractArtifacts = { root: ".vibecode/artifacts", files: {} };
  const visitedPaths = new Set<string>(routes.map((r) => r.path));
  const ingestedRoutes: NormalizedRoute[] = [];

  const enqueueDiscoveredLinks = (hrefs: string[], currentDepth: number, queue: Array<{ route: NormalizedRoute; depth: number }>): void => {
    if (currentDepth >= crawlDepth - 1) return;
    if (visitedPaths.size >= MAX_CRAWL_ROUTES) return;
    for (const href of hrefs) {
      if (visitedPaths.size >= MAX_CRAWL_ROUTES) break;
      const pathname = normalizeSameOriginPath(href, source);
      if (!pathname || visitedPaths.has(pathname) || holdoutRouteSet.has(pathname)) continue;
      visitedPaths.add(pathname);
      queue.push({ route: normalizeRoute(pathname), depth: currentDepth + 1 });
    }
  };

  try {
    if (pw) {
      try {
        browser = await pw.chromium.launch({ headless: true });
        playwrightActive = true;
      } catch (err: unknown) {
        browser = null;
        playwrightActive = false;
        launchFailureMessage = errorMessage(err);
      }
    }

    const queue: Array<{ route: NormalizedRoute; depth: number }> = routes.map((route) => ({ route, depth: 0 }));

    if (browser) {
      while (queue.length > 0) {
        const { route, depth } = queue.shift()!;
        ingestedRoutes.push(route);
        const url = buildUrl(source, route.path);
        const viewport = route.viewport || { width: 1280, height: 720 };
        const timeoutMs = route.timeoutMs ?? defaultTimeoutMs;
        const page = await browser.newPage({ viewport });
        try {
          const network: Array<{ method: string; pathPattern: string; status: number; contentType?: string }> = [];
          const consoleErrors: string[] = [];
          const pageErrors: string[] = [];
          const onResponse = (res: PlaywrightResponseLike): void => {
            try {
              const parsed = new URL(res.url());
              if (parsed.pathname === "/favicon.ico") return;
              network.push({
                method: res.request().method(),
                pathPattern: parsed.pathname,
                status: res.status(),
                contentType: res.headers()?.["content-type"]
              });
            } catch { /* ignore */ }
          };
          if (typeof page.on === "function") {
            page.on("response", onResponse);
            page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
            page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));
          }
          let response: PlaywrightResponseLike | null = null;
          try {
            response = await page.goto(url, { waitUntil: route.waitUntil, timeout: timeoutMs });
          } catch (err: unknown) {
            warnings.push({ code: "EXEC_ERROR", message: `Navigation failed for ${url}: ${errorMessage(err)}` });
            continue;
          }
          if (depth < crawlDepth - 1 && visitedPaths.size < MAX_CRAWL_ROUTES) {
            const hrefs = await page.$$eval("a[href]", (els) =>
              els.map((el) => (el as unknown as { getAttribute?: (k: string) => string | null }).getAttribute?.("href") || "")
            ).catch(() => [] as string[]);
            enqueueDiscoveredLinks(hrefs, depth, queue);
          }
          const title = await page.title();
          const landmarks = await page.$$eval(LANDMARK_TAGS.map((t) => t).join(","), (nodes) =>
            nodes.map((n) => ({ tag: n.tagName.toLowerCase(), text: (n.textContent || "").trim().slice(0, 80) }))
          ).catch(() => [] as Array<{ tag: string; text: string }>);
          const boundingBoxes: WebBoundingBox[] = [];
          const seenBoxTags = new Set<string>();
          for (const lm of landmarks) {
            if (seenBoxTags.has(lm.tag)) continue;
            seenBoxTags.add(lm.tag);
            const box = await page.$eval(lm.tag, (el) => {
              const r = el.getBoundingClientRect();
              const vw = window.innerWidth || 1;
              const vh = window.innerHeight || 1;
              return { x: r.x / vw, y: r.y / vh, w: r.width / vw, h: r.height / vh };
            }).catch(() => null);
            if (isValidBBox(box)) boundingBoxes.push({ selector: lm.tag, bbox: box });
          }

          const slug = slugify(route.path);
          const shotName = `web/${slug}.png`;
          try {
            const buf = await page.screenshot({ fullPage: false });
            if (buf) artifacts.files[`web-${slug}`] = saveArtifact(buf, shotName, cwd);
          } catch { /* screenshot optional */ }

          const titleVal = route.titleContains || (title ? title : undefined);
          const routeInv: Invariant = {
            id: route.id || `inv-web-${slug}`,
            domain: "web",
            type: "web_route",
            severity: "hard",
            description: `Route ${route.path} returns expected status and landmarks`,
            tags: ["web", "route", "hard"],
            sourceId: "src-1",
            input: { path: route.path, viewport, waitUntil: route.waitUntil },
            expected: {
              status: response?.status() ?? 200,
              ...(titleVal ? { titleContains: titleVal } : {}),
              landmarks: landmarks.map((lm) => ({
                tag: lm.tag,
                required: true,
                ...(lm.tag === "h1" || lm.tag === "h2" ? { textContains: lm.text } : {})
              }))
            },
            tolerance: {}
          };
          invariants.push(routeInv);

          if (artifacts.files[`web-${slug}`]) {
            try {
              const absFile = artifactPath(artifacts.files[`web-${slug}`], cwd);
              const img = await decodeImage(absFile, { sharp: deps.sharp });
              const palette = extractPalette(img);
              invariants.push({
                id: `inv-web-visual-${slug}`,
                domain: "web",
                type: "image_perceptual",
                severity: "soft",
                description: `Route ${route.path} preserves visual appearance`,
                tags: ["web", "visual", "soft"],
                sourceId: "src-1",
                input: { referenceArtifact: `web-${slug}`, urlPath: route.path },
                expected: {
                  dimensions: { width: img.width, height: img.height },
                  nonBlank: true,
                  palette
                },
                tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.25 }
              });
            } catch {
              // Mock or non-PNG screenshot buffers skip visual invariant cleanly.
            }
          }

          if (boundingBoxes.length) {
            invariants.push({
              id: `inv-web-${slug}-layout`,
              domain: "web",
              type: "web_route",
              severity: "soft",
              description: `Route ${route.path} preserves landmark layout`,
              tags: ["web", "layout", "soft"],
              sourceId: "src-1",
              input: { path: route.path, viewport, waitUntil: route.waitUntil },
              expected: { status: response?.status() ?? 200, boundingBoxes },
              tolerance: { minLayoutIoU: 0.75 }
            });
          }

          const normalizedNet = (page.__networkCalls || network).map(normalizeNetworkEntry);
          if (normalizedNet.length) {
            invariants.push({
              id: `inv-web-${slug}-network`,
              domain: "web",
              type: "web_network",
              severity: "hard",
              description: `Route ${route.path} issues expected network calls`,
              tags: ["web", "network", "hard"],
              sourceId: "src-1",
              input: { triggerPath: route.path, viewport, waitUntil: route.waitUntil },
              expected: { networkCalls: normalizedNet },
              tolerance: {}
            });
          }
        } finally {
          try { await page.close?.(); } catch { /* ignore */ }
        }
      }
    } else {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: launchFailureMessage
          ? `Playwright failed to launch Chromium (${launchFailureMessage}); using native fetch + HTML landmark fallback (web_flow/boundingBoxes unavailable).`
          : "Playwright is not installed; using native fetch + HTML landmark fallback (web_flow/boundingBoxes unavailable).",
        adapter: "playwright",
        installHint: PLAYWRIGHT_INSTALL_HINT
      });
      while (queue.length > 0) {
        const { route, depth } = queue.shift()!;
        ingestedRoutes.push(route);
        const url = buildUrl(source, route.path);
        let obs: FetchRouteObservation;
        try {
          obs = await (deps.fetchRoute || fetchRoute)(url, route.viewport, route.timeoutMs ?? defaultTimeoutMs);
        } catch (err: unknown) {
          warnings.push({ code: "EXEC_ERROR", message: `Fetch failed for ${url}: ${errorMessage(err)}` });
          continue;
        }
        if (depth < crawlDepth - 1 && visitedPaths.size < MAX_CRAWL_ROUTES && obs.html) {
          enqueueDiscoveredLinks(extractHtmlHrefs(obs.html), depth, queue);
        }
        const slug = slugify(route.path);
        const titleVal = route.titleContains || (obs.title ? obs.title : undefined);
        invariants.push({
          id: route.id || `inv-web-${slug}`,
          domain: "web",
          type: "web_route",
          severity: "hard",
          description: `Route ${route.path} returns expected status and landmarks (fetch fallback)`,
          tags: ["web", "route", "hard", "fetch-fallback"],
          sourceId: "src-1",
          input: { path: route.path, waitUntil: "networkidle" },
          expected: {
            status: obs.status,
            ...(titleVal ? { titleContains: titleVal } : {}),
            landmarks: obs.landmarks
          },
          tolerance: {}
        });
      }
    }

    // Explicit holdout routes
    for (const hPath of holdoutRoutePaths) {
      const url = buildUrl(source, hPath);
      const slug = slugify(hPath);
      try {
        if (browser) {
          const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
          try {
            const response = await page.goto(url, { waitUntil: "networkidle", timeout: defaultTimeoutMs });
            const title = await page.title();
            const landmarks = await page.$$eval(LANDMARK_TAGS.map((t) => t).join(","), (nodes) =>
              nodes.map((n) => ({ tag: n.tagName.toLowerCase(), text: (n.textContent || "").trim().slice(0, 80) }))
            ).catch(() => [] as Array<{ tag: string; text: string }>);
            invariants.push({
              id: `inv-web-holdout-${slug}`,
              domain: "web",
              type: "web_route",
              severity: "hard",
              holdout: true,
              holdoutHint: `Holdout route ${hPath}`,
              description: `Holdout route ${hPath} returns expected status and landmarks`,
              tags: ["web", "route", "holdout"],
              sourceId: "src-1",
              input: { path: hPath, viewport: { width: 1280, height: 720 }, waitUntil: "networkidle" },
              expected: {
                status: response?.status() ?? 200,
                ...(title ? { titleContains: title } : {}),
                landmarks: landmarks.map((lm) => ({
                  tag: lm.tag,
                  required: true,
                  ...(lm.tag === "h1" || lm.tag === "h2" ? { textContains: lm.text } : {})
                }))
              },
              tolerance: {}
            });
          } finally {
            try { await page.close?.(); } catch { /* ignore */ }
          }
        } else {
          const obs = await (deps.fetchRoute || fetchRoute)(url, undefined, defaultTimeoutMs);
          invariants.push({
            id: `inv-web-holdout-${slug}`,
            domain: "web",
            type: "web_route",
            severity: "hard",
            holdout: true,
            holdoutHint: `Holdout route ${hPath}`,
            description: `Holdout route ${hPath} returns expected status and landmarks`,
            tags: ["web", "route", "holdout", "fetch-fallback"],
            sourceId: "src-1",
            input: { path: hPath, waitUntil: "networkidle" },
            expected: {
              status: obs.status,
              ...(obs.title ? { titleContains: obs.title } : {}),
              landmarks: obs.landmarks
            },
            tolerance: {}
          });
        }
      } catch (err: unknown) {
        warnings.push({ code: "EXEC_ERROR", message: `Holdout route ${url} failed: ${errorMessage(err)}` });
      }
    }

    // Holdout 404 probe (HTTP check to avoid extra Playwright page churn)
    if (invariants.length > 0 || holdoutRoutePaths.length > 0) {
      try {
        const notFoundUrl = buildUrl(source, NOT_FOUND_PROBE_PATH);
        const obs = await (deps.fetchRoute || fetchRoute)(notFoundUrl, undefined, defaultTimeoutMs);
        if (obs.status === 404) {
          invariants.push({
            id: "inv-web-holdout-404",
            domain: "web",
            type: "web_route",
            severity: "hard",
            holdout: true,
            holdoutHint: "404 Not Found status handling",
            description: "Unknown route returns 404 Not Found",
            tags: ["web", "holdout", "404"],
            sourceId: "src-1",
            input: { path: NOT_FOUND_PROBE_PATH, waitUntil: "networkidle" },
            expected: { status: 404 },
            tolerance: {}
          });
        }
      } catch {
        // Optional 404 probe failures are ignored cleanly.
      }
    }

    // web flow from CLI --flow <file.json>
    if (options.flow && typeof options.flow === "object" && !Array.isArray(options.flow)) {
      const flow = options.flow;
      if (!browser) {
        warnings.push({
          code: "ADAPTER_MISSING",
          message: launchFailureMessage
            ? `web_flow verification requires Playwright Chromium (${launchFailureMessage}); flow invariant was not emitted.`
            : "web_flow verification requires Playwright; flow invariant was not emitted.",
          adapter: "playwright",
          installHint: PLAYWRIGHT_INSTALL_HINT
        });
      } else {
        invariants.push({
          id: flow.id || "inv-web-flow",
          domain: "web",
          type: "web_flow",
          severity: "hard",
          description: flow.description || "Interactive web flow matches reference",
          tags: ["web", "flow", "hard"],
          sourceId: "src-1",
          input: {
            startPath: flow.startPath || "/",
            viewport: flow.viewport || { width: 1280, height: 720 },
            steps: Array.isArray(flow.steps) ? flow.steps : []
          },
          expected: isObject(flow.expected) ? flow.expected : {},
          tolerance: {}
        });
      }
    }
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }

  if (invariants.length === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "Web ingestor produced no invariants." });
  }

  return {
    domain: "web",
    sources: [{ id: "src-1", kind: "web", ref: source, meta: { routes: ingestedRoutes.map((r) => r.path), playwright: playwrightActive } }],
    artifacts,
    invariants,
    warnings
  };
}

export { stripTags, extractTitle, extractLandmarks, extractAllLandmarks, normalizeNetworkEntry };
