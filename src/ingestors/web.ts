import { VibecodeError, errorMessage } from "../core/errors.js";
import { loadPlaywright } from "../core/adapters.js";
import { saveArtifact, ensureDir, resolveWorkspace } from "../core/store.js";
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

interface NormalizedRoute {
  path: string;
  viewport?: Viewport;
  waitUntil: string;
  id?: string;
  titleContains?: string;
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

function normalizeRoute(route: string | WebRouteOption): NormalizedRoute {
  if (typeof route === "string") return { path: route.startsWith("/") ? route : `/${route}`, waitUntil: "networkidle" };
  if (!route || typeof route !== "object" || Array.isArray(route)) return { path: "/", waitUntil: "networkidle" };
  const vp = route.viewport;
  return {
    path: route.path || "/",
    viewport: vp && typeof vp === "object" && typeof vp.width === "number" && typeof vp.height === "number" ? vp : undefined,
    waitUntil: route.waitUntil || "networkidle",
    id: route.id,
    titleContains: route.titleContains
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

async function getPlaywright(deps: IngestDeps): Promise<PlaywrightLike | null> {
  const explicit = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  if (explicit === null) return null;
  return explicit || (await loadPlaywright(deps));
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

export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Web ingestor requires --source <url>");
  }
  const cwd = options.cwd || process.cwd();
  const { artifactsDir } = resolveWorkspace(cwd);
  ensureDir(artifactsDir);

  const warnings: Diagnostic[] = [];
  let defaultRoute = "/";
  try {
    const parsed = new URL(/^https?:\/\//i.test(source) ? source : `http://${source}`);
    const p = `${parsed.pathname || "/"}${parsed.search || ""}`;
    if (p && p !== "/") defaultRoute = p;
  } catch { /* keep "/" */ }
  const routes = (Array.isArray(options.routes) && options.routes.length ? options.routes : [defaultRoute]).map(normalizeRoute);

  const pw = await getPlaywright(deps);
  let browser: PlaywrightBrowserLike | null = null;
  const invariants: Invariant[] = [];
  const artifacts: ContractArtifacts = { root: ".vibecode/artifacts", files: {} };

  try {
    if (pw) {
      browser = await pw.chromium.launch({ headless: true });
      for (const route of routes) {
        const url = buildUrl(source, route.path);
        const viewport = route.viewport || { width: 1280, height: 720 };
        const page = await browser.newPage({ viewport });
        const network: Array<{ method: string; pathPattern: string; status: number; contentType?: string }> = [];
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const onResponse = (res: PlaywrightResponseLike): void => {
          try {
            const parsed = new URL(res.url());
            network.push({
              method: res.request().method(),
              pathPattern: parsed.pathname,
              status: res.status(),
              contentType: res.headers()["content-type"]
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
          response = await page.goto(url, { waitUntil: route.waitUntil, timeout: 15000 });
        } catch (err: unknown) {
          warnings.push({ code: "EXEC_ERROR", message: `Navigation failed for ${url}: ${errorMessage(err)}` });
          await page.close?.();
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
          if (box) boundingBoxes.push({ selector: lm.tag, bbox: box });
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

        await page.close?.();
      }
    } else {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: "Playwright is not installed; using native fetch + HTML landmark fallback (web_flow/boundingBoxes unavailable).",
        adapter: "playwright",
        installHint: "npm install -D playwright && npx playwright install chromium"
      });
      for (const route of routes) {
        const url = buildUrl(source, route.path);
        let obs: FetchRouteObservation;
        try {
          obs = await (deps.fetchRoute || fetchRoute)(url, route.viewport);
        } catch (err: unknown) {
          warnings.push({ code: "EXEC_ERROR", message: `Fetch failed for ${url}: ${errorMessage(err)}` });
          continue;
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

    // web flow from CLI --flow <file.json>
    if (options.flow && typeof options.flow === "object" && !Array.isArray(options.flow)) {
      const flow = options.flow;
      if (!pw) {
        warnings.push({
          code: "ADAPTER_MISSING",
          message: "web_flow verification requires Playwright; flow invariant was not emitted.",
          adapter: "playwright",
          installHint: "npm install -D playwright && npx playwright install chromium"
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
    sources: [{ id: "src-1", kind: "web", ref: source, meta: { routes: routes.map((r) => r.path), playwright: Boolean(pw) } }],
    artifacts,
    invariants,
    warnings
  };
}

export { stripTags, extractTitle, extractLandmarks, extractAllLandmarks, normalizeNetworkEntry };
