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
const MAX_VISUAL_ROUTES = 3;
const NOT_FOUND_PROBE_PATH = "/__vibecode_not_found_probe__";
const STATIC_ASSET_RE = /\.(css|js|mjs|png|jpg|jpeg|webp|svg|ico|woff2?|pdf)$/i;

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
  if (landmarks.length === 0) {
    const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    let m: RegExpExecArray | null;
    while ((m = pRe.exec(html)) !== null) {
      const text = stripTags(m[1]).slice(0, 120);
      if (text) landmarks.push({ tag: "p", text });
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
  if (landmarks.length === 0) {
    const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
    if (pMatch) {
      const text = stripTags(pMatch[1]).slice(0, 80);
      if (text) landmarks.push({ tag: "p", required: true, textContains: text });
    }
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

function dedupeId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let n = 2;
  while (usedIds.has(`${baseId}-${n}`)) n += 1;
  const unique = `${baseId}-${n}`;
  usedIds.add(unique);
  return unique;
}

function allocateSlug(routePath: string, usedSlugs: Set<string>): string {
  return dedupeId(slugify(routePath), usedSlugs);
}

export function normalizeSameOriginHref(href: string, baseUrl: string): string | null {
  const trimmed = String(href).trim();
  if (!trimmed || trimmed.startsWith("#") || /^(?:mailto|javascript|tel|data):/i.test(trimmed)) {
    return null;
  }
  try {
    const base = new URL(/^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`);
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin) return null;
    const pathname = resolved.pathname || "/";
    if (pathname === "/favicon.ico" || STATIC_ASSET_RE.test(pathname)) return null;
    return pathname;
  } catch {
    return null;
  }
}

export function extractHtmlHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"'#]+)"|'([^"'#]+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const href = (m[1] ?? m[2] ?? "").trim();
    if (href) hrefs.push(href);
  }
  return hrefs;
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
  const crawlDepth = options.crawlDepth === undefined ? 1 : options.crawlDepth;
  if (typeof crawlDepth !== "number" || !Number.isInteger(crawlDepth) || crawlDepth < 1 || crawlDepth > 3) {
    throw new VibecodeError("CONTRACT_INVALID", "crawlDepth must be an integer between 1 and 3");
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
  const rawInitialRoutes = (Array.isArray(options.routes) && options.routes.length ? options.routes : [defaultRoute]).map(normalizeRoute);
  const initialRoutes: NormalizedRoute[] = [];
  const visited = new Set<string>();
  const queue: Array<{ route: NormalizedRoute; depth: number }> = [];
  for (const route of rawInitialRoutes) {
    if (visited.has(route.path)) continue;
    visited.add(route.path);
    initialRoutes.push(route);
    queue.push({ route, depth: 0 });
  }
  const explicitVisualPaths = new Set(initialRoutes.slice(0, MAX_VISUAL_ROUTES).map((r) => r.path));
  const crawledPaths: string[] = [];
  const usedIds = new Set<string>();
  const usedRouteSlugs = new Set<string>();

  const pw = await getPlaywright(deps);
  let browser: PlaywrightBrowserLike | null = null;
  let playwrightActive = false;
  let launchFailureMessage: string | null = null;
  const invariants: Invariant[] = [];
  const artifacts: ContractArtifacts = { root: ".vibecode/artifacts", files: {} };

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

    if (browser) {
      while (queue.length > 0) {
        const { route, depth } = queue.shift()!;
        crawledPaths.push(route.path);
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

          if (depth < crawlDepth - 1 && visited.size < MAX_CRAWL_ROUTES) {
            const hrefs = await page
              .$$eval("a[href]", (els) => els.map((el) => el.getAttribute("href") || ""))
              .catch(() => [] as string[]);
            for (const href of hrefs) {
              if (visited.size >= MAX_CRAWL_ROUTES) break;
              const nextPath = normalizeSameOriginHref(href, url);
              if (!nextPath || visited.has(nextPath)) continue;
              visited.add(nextPath);
              queue.push({ route: normalizeRoute(nextPath), depth: depth + 1 });
            }
          }

          const slug = allocateSlug(route.path, usedRouteSlugs);
          const shotName = `web/${slug}.png`;
          try {
            const buf = await page.screenshot({ fullPage: false });
            if (buf) artifacts.files[`web-${slug}`] = saveArtifact(buf, shotName, cwd);
          } catch { /* screenshot optional */ }

          const titleVal = route.titleContains || (title ? title : undefined);
          const routeInv: Invariant = {
            id: dedupeId(route.id || `inv-web-${slug}`, usedIds),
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

          if (boundingBoxes.length) {
            invariants.push({
              id: dedupeId(`inv-web-${slug}-layout`, usedIds),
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

          if (artifacts.files[`web-${slug}`] && explicitVisualPaths.has(route.path)) {
            try {
              const absFile = artifactPath(artifacts.files[`web-${slug}`], cwd);
              const img = await decodeImage(absFile, { sharp: deps.sharp });
              const palette = extractPalette(img);
              invariants.push({
                id: dedupeId(`inv-web-visual-${slug}`, usedIds),
                domain: "web",
                type: "image_perceptual",
                severity: "soft",
                description: `Route ${route.path} preserves visual appearance`,
                tags: ["web", "visual", "soft"],
                sourceId: "src-1",
                input: { referenceArtifact: `web-${slug}`, urlPath: route.path },
                expected: { dimensions: { width: img.width, height: img.height }, nonBlank: true, palette },
                tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.25 }
              });
            } catch { /* ignore dummy non-PNG mock buffers */ }
          }

          const normalizedNet = (page.__networkCalls || network).map(normalizeNetworkEntry);
          if (normalizedNet.length) {
            invariants.push({
              id: dedupeId(`inv-web-${slug}-network`, usedIds),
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
        crawledPaths.push(route.path);
        const url = buildUrl(source, route.path);
        let obs: FetchRouteObservation;
        try {
          obs = await (deps.fetchRoute || fetchRoute)(url, route.viewport, route.timeoutMs ?? defaultTimeoutMs);
        } catch (err: unknown) {
          warnings.push({ code: "EXEC_ERROR", message: `Fetch failed for ${url}: ${errorMessage(err)}` });
          continue;
        }
        if (depth < crawlDepth - 1 && visited.size < MAX_CRAWL_ROUTES) {
          const hrefs = extractHtmlHrefs(obs.html || "");
          for (const href of hrefs) {
            if (visited.size >= MAX_CRAWL_ROUTES) break;
            const nextPath = normalizeSameOriginHref(href, url);
            if (!nextPath || visited.has(nextPath)) continue;
            visited.add(nextPath);
            queue.push({ route: normalizeRoute(nextPath), depth: depth + 1 });
          }
        }
        const slug = allocateSlug(route.path, usedRouteSlugs);
        const titleVal = route.titleContains || (obs.title ? obs.title : undefined);
        invariants.push({
          id: dedupeId(route.id || `inv-web-${slug}`, usedIds),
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

    // Explicit holdoutRoutes (emit only web_route holdout invariants, never layout/network/visual)
    const rawHoldouts = Array.isArray(options.holdoutRoutes) ? options.holdoutRoutes : [];
    const seenHoldouts = new Set<string>();
    for (const rawHoldout of rawHoldouts) {
      if (typeof rawHoldout !== "string") continue;
      const trimmed = rawHoldout.trim();
      if (!trimmed) continue;
      const routePath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      if (seenHoldouts.has(routePath)) continue;
      seenHoldouts.add(routePath);

      const url = buildUrl(source, routePath);
      const holdoutId = dedupeId(`inv-web-holdout-${slugify(routePath)}`, usedIds);
      const holdoutHint = `Holdout route ${routePath}`;

      if (browser) {
        const viewport = { width: 1280, height: 720 };
        const page = await browser.newPage({ viewport });
        try {
          let response: PlaywrightResponseLike | null = null;
          try {
            response = await page.goto(url, { waitUntil: "networkidle", timeout: defaultTimeoutMs });
          } catch (err: unknown) {
            warnings.push({ code: "EXEC_ERROR", message: `Navigation failed for ${url}: ${errorMessage(err)}` });
            continue;
          }
          const title = await page.title();
          const landmarks = await page.$$eval(LANDMARK_TAGS.join(","), (nodes) =>
            nodes.map((n) => ({ tag: n.tagName.toLowerCase(), text: (n.textContent || "").trim().slice(0, 80) }))
          ).catch(() => [] as Array<{ tag: string; text: string }>);

          invariants.push({
            id: holdoutId,
            domain: "web",
            type: "web_route",
            severity: "hard",
            holdout: true,
            holdoutHint,
            description: `Holdout route ${routePath} returns expected status and landmarks`,
            tags: ["web", "route", "hard", "holdout"],
            sourceId: "src-1",
            input: { path: routePath, viewport, waitUntil: "networkidle" },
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
        let obs: FetchRouteObservation;
        try {
          obs = await (deps.fetchRoute || fetchRoute)(url, undefined, defaultTimeoutMs);
        } catch (err: unknown) {
          warnings.push({ code: "EXEC_ERROR", message: `Fetch failed for ${url}: ${errorMessage(err)}` });
          continue;
        }
        invariants.push({
          id: holdoutId,
          domain: "web",
          type: "web_route",
          severity: "hard",
          holdout: true,
          holdoutHint,
          description: `Holdout route ${routePath} returns expected status and landmarks`,
          tags: ["web", "route", "hard", "holdout"],
          sourceId: "src-1",
          input: { path: routePath, waitUntil: "networkidle" },
          expected: {
            status: obs.status,
            ...(obs.title ? { titleContains: obs.title } : {}),
            landmarks: obs.landmarks
          },
          tolerance: {}
        });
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
          id: dedupeId(flow.id || "inv-web-flow", usedIds),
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

    // Auto 404 holdout probe via HTTP fetch (never open a Playwright page for this probe)
    try {
      const probeUrl = buildUrl(source, NOT_FOUND_PROBE_PATH);
      const probeObs = await (deps.fetchRoute || fetchRoute)(
        probeUrl,
        undefined,
        Math.min(defaultTimeoutMs, 5000)
      );
      if (probeObs.status === 404) {
        invariants.push({
          id: dedupeId("inv-web-holdout-404", usedIds),
          domain: "web",
          type: "web_route",
          severity: "hard",
          holdout: true,
          holdoutHint: "404 Not Found status handling",
          description: "Unknown route returns HTTP 404",
          tags: ["web", "route", "hard", "holdout", "404"],
          sourceId: "src-1",
          input: { path: NOT_FOUND_PROBE_PATH, waitUntil: "networkidle" },
          expected: { status: 404 },
          tolerance: {}
        });
      }
    } catch { /* ignore unreachable mock URL */ }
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
    sources: [{ id: "src-1", kind: "web", ref: source, meta: { routes: crawledPaths, playwright: playwrightActive } }],
    artifacts,
    invariants,
    warnings
  };
}

export { stripTags, extractTitle, extractLandmarks, extractAllLandmarks, normalizeNetworkEntry };
