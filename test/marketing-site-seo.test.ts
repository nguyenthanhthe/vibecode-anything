import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../dist/core/png.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const SITE_DIR = path.join(ROOT, "site");
const SITE_PUBLIC_DIR = path.join(SITE_DIR, "public");
const SITE_INDEX_PATH = path.join(SITE_DIR, "index.html");
const SITE_DIST_INDEX_PATH = path.join(SITE_DIR, "dist", "index.html");
const DOCS_DIR = path.join(ROOT, "docs");
const DOCS_INDEX_PATH = path.join(DOCS_DIR, "index.html");
const ASSETS_DIR = path.join(ROOT, "assets");
const MARKETING_DIR = path.join(ROOT, "marketing");

function walkFiles(dir: string, exts?: Set<string>): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (!exts || exts.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results.sort();
}

function stripMarkdownCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      out.push(line.replace(/`[^`]*`/g, ""));
    }
  }
  return out.join("\n");
}

function isSkippableLink(target: string): boolean {
  const t = target.trim();
  if (!t) return true;
  if (t.startsWith("#")) return true;
  if (/^(?:https?:|mailto:|data:|javascript:|vibecode:|tel:)/i.test(t)) return true;
  if (t.includes("${") || (t.startsWith("<") && t.endsWith(">"))) return true;
  return false;
}

function cleanRelativeTarget(raw: string): string {
  // Strip optional markdown link title: path/to/file "title"
  let target = raw.trim().replace(/\s+["'][^"']*["']\s*$/, "");
  // Strip query and fragment
  target = target.split("#")[0].split("?")[0].trim();
  return target;
}

test("site/public/ and assets/ required files exist, og-image.png decodes to 1200x630, and all SVGs are XSS-safe", () => {
  const requiredPublic = [
    "favicon.svg",
    "og-image.svg",
    "og-image.png",
    "_headers",
    "_redirects",
    "architecture-v05.svg",
    "v05-capabilities-card.svg",
    "record-mock-symmetry.svg",
    "managed-serve-lifecycle.svg",
    "ci-vault-export-gate.svg",
    "redteam-hardening-preview.svg",
    "report-artifacts-anatomy.svg",
    "live-compare-preview.svg",
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "mcp-protocol-preview.svg",
    "api-mock-and-lint-strength.svg",
    "test-import-watch-smart.svg",
  ];
  for (const name of requiredPublic) {
    const filePath = path.join(SITE_PUBLIC_DIR, name);
    assert.equal(fs.existsSync(filePath), true, `Expected site/public/${name} to exist`);
    assert.ok(fs.statSync(filePath).size > 0, `Expected site/public/${name} to be non-empty`);
  }

  const requiredAssets = [
    "architecture-v04.svg",
    "architecture-v05.svg",
    "v05-capabilities-card.svg",
    "record-mock-symmetry.svg",
    "managed-serve-lifecycle.svg",
    "ci-vault-export-gate.svg",
    "redteam-hardening-preview.svg",
    "report-artifacts-anatomy.svg",
    "live-compare-preview.svg",
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "mcp-protocol-preview.svg",
    "api-mock-and-lint-strength.svg",
    "test-import-watch-smart.svg",
    "report-preview.svg",
  ];
  for (const name of requiredAssets) {
    const filePath = path.join(ASSETS_DIR, name);
    assert.equal(fs.existsSync(filePath), true, `Expected assets/${name} to exist`);
    assert.ok(fs.statSync(filePath).size > 0, `Expected assets/${name} to be non-empty`);
  }

  const mirroredSvgs = [
    "architecture-v05.svg",
    "v05-capabilities-card.svg",
    "record-mock-symmetry.svg",
    "managed-serve-lifecycle.svg",
    "ci-vault-export-gate.svg",
    "redteam-hardening-preview.svg",
    "report-artifacts-anatomy.svg",
    "live-compare-preview.svg",
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "mcp-protocol-preview.svg",
    "api-mock-and-lint-strength.svg",
    "test-import-watch-smart.svg",
  ];
  for (const name of mirroredSvgs) {
    const assetNorm = fs.readFileSync(path.join(ASSETS_DIR, name), "utf8").replace(/\r\n/g, "\n");
    const publicNorm = fs.readFileSync(path.join(SITE_PUBLIC_DIR, name), "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      publicNorm,
      assetNorm,
      `site/public/${name} must match assets/${name} byte-for-byte (after CRLF normalization)`
    );
  }

  const recordSymmetrySvg = fs.readFileSync(path.join(ASSETS_DIR, "record-mock-symmetry.svg"), "utf8");
  assert.match(recordSymmetrySvg, /\bPreview\b/i, "assets/record-mock-symmetry.svg must display Preview badge");
  assert.ok(
    recordSymmetrySvg.includes("feat/team-technical"),
    "assets/record-mock-symmetry.svg must tag feat/team-technical"
  );

  const managedServeSvg = fs.readFileSync(path.join(ASSETS_DIR, "managed-serve-lifecycle.svg"), "utf8");
  assert.match(managedServeSvg, /\bPreview\b/i, "assets/managed-serve-lifecycle.svg must display Preview badge");
  assert.ok(
    managedServeSvg.includes("feat/team-technical"),
    "assets/managed-serve-lifecycle.svg must tag feat/team-technical"
  );

  const redteamPreviewSvg = fs.readFileSync(path.join(ASSETS_DIR, "redteam-hardening-preview.svg"), "utf8");
  assert.match(
    redteamPreviewSvg,
    /\bPreview\b/i,
    "assets/redteam-hardening-preview.svg must display Preview badge"
  );
  assert.ok(
    redteamPreviewSvg.includes("feat/team-technical"),
    "assets/redteam-hardening-preview.svg must tag feat/team-technical"
  );

  const liveComparePreviewSvg = fs.readFileSync(path.join(ASSETS_DIR, "live-compare-preview.svg"), "utf8");
  assert.match(
    liveComparePreviewSvg,
    /\bPreview\b/i,
    "assets/live-compare-preview.svg must display Preview badge"
  );
  assert.ok(
    liveComparePreviewSvg.includes("feat/team-technical"),
    "assets/live-compare-preview.svg must tag feat/team-technical"
  );
  assert.ok(
    liveComparePreviewSvg.includes("bf505cc"),
    "assets/live-compare-preview.svg must cite bf505cc"
  );

  const mcpPreviewSvg = fs.readFileSync(path.join(ASSETS_DIR, "mcp-protocol-preview.svg"), "utf8");
  assert.match(mcpPreviewSvg, /\bPreview\b/i, "assets/mcp-protocol-preview.svg must display Preview badge");
  assert.ok(
    mcpPreviewSvg.includes("feat/team-technical"),
    "assets/mcp-protocol-preview.svg must tag feat/team-technical"
  );
  assert.ok(
    mcpPreviewSvg.includes("1c6bb6a"),
    "assets/mcp-protocol-preview.svg must cite 1c6bb6a"
  );

  const ogPngPath = path.join(SITE_PUBLIC_DIR, "og-image.png");
  const ogPngBytes = fs.readFileSync(ogPngPath);
  assert.ok(ogPngBytes.length < 500 * 1024, `site/public/og-image.png must be < 500 KB, got ${ogPngBytes.length} bytes`);
  const decoded = decodePng(ogPngBytes);
  assert.equal(decoded.width, 1200, `og-image.png width must be 1200, got ${decoded.width}`);
  assert.equal(decoded.height, 630, `og-image.png height must be 630, got ${decoded.height}`);

  // Validate every SVG in assets/ and site/public/ for XSS & external refs
  const svgFiles = [
    ...walkFiles(ASSETS_DIR, new Set([".svg"])),
    ...walkFiles(SITE_PUBLIC_DIR, new Set([".svg"])),
  ];
  assert.ok(svgFiles.length >= 5, `Expected >= 5 SVG files across assets/ and site/public/, got ${svgFiles.length}`);

  for (const svgPath of svgFiles) {
    const rel = path.relative(ROOT, svgPath).replace(/\\/g, "/");
    const svg = fs.readFileSync(svgPath, "utf8");
    assert.match(svg, /<svg\b/i, `${rel} must contain <svg`);
    assert.match(svg, /<\/svg>/i, `${rel} must contain </svg>`);
    assert.equal(/<script\b/i.test(svg), false, `${rel} must not contain <script>`);
    assert.equal(/\bon(?:load|error|click|mouseover|focus)\s*=/i.test(svg), false, `${rel} must not contain inline event handlers`);
    assert.equal(/javascript:/i.test(svg), false, `${rel} must not contain javascript: URIs`);
    assert.equal(/<foreignObject\b/i.test(svg), false, `${rel} must not contain <foreignObject>`);
    assert.equal(
      /<(?:image|use|script)\b[^>]*(?:xlink:href|href|src)\s*=\s*["']https?:/i.test(svg),
      false,
      `${rel} must not reference external http(s) images/scripts`
    );
    assert.equal(
      /\burl\(\s*["']?https?:/i.test(svg),
      false,
      `${rel} must not reference external http(s) CSS url()`
    );
    assert.equal(
      /(?:^|\s)(?:xlink:href|href)\s*=\s*["']https?:/i.test(svg),
      false,
      `${rel} must not contain external http(s) href/xlink:href`
    );
  }
});

test("site/index.html (and site/dist/index.html if built) contains canonical, OG, Twitter, and valid JSON-LD SEO metadata", () => {
  assert.equal(fs.existsSync(SITE_INDEX_PATH), true, "Expected site/index.html to exist");
  const html = fs.readFileSync(SITE_INDEX_PATH, "utf8");

  assert.match(html, /<link\s+rel=["']canonical["']\s+href=/i, "site/index.html must include <link rel=\"canonical\">");
  assert.match(html, /property=["']og:title["']/i, "site/index.html must include og:title");
  assert.match(html, /property=["']og:description["']/i, "site/index.html must include og:description");
  assert.match(html, /property=["']og:image["']/i, "site/index.html must include og:image");
  assert.match(html, /property=["']og:image:width["']\s+content=["']1200["']/i, "site/index.html must specify og:image:width 1200");
  assert.match(html, /property=["']og:image:height["']\s+content=["']630["']/i, "site/index.html must specify og:image:height 630");
  assert.match(html, /name=["']twitter:card["']\s+content=["']summary_large_image["']/i, "site/index.html must include twitter:card");

  const ldMatch = html.match(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(ldMatch, "site/index.html must include <script type=\"application/ld+json\">");
  const normalizedLd = ldMatch[1]
    .replace(/__VITE_SITE_URL__/g, "https://nguyenthanhthe.github.io/vibecode-anything/")
    .replace(/__VITE_BASE_PATH__/g, "/vibecode-anything/");
  const parsedLd = JSON.parse(normalizedLd) as Record<string, unknown>;
  assert.ok(typeof parsedLd["@context"] === "string" && parsedLd["@context"].includes("schema.org"), "JSON-LD @context must reference schema.org");
  assert.ok(typeof parsedLd["@type"] === "string" && parsedLd["@type"].length > 0, "JSON-LD @type must be non-empty");

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    assert.equal(/__VITE_[A-Z0-9_]+__/.test(distHtml), false, "Built site/dist/index.html must not have unreplaced __VITE_*__ placeholders");
    const distLdMatch = distHtml.match(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(distLdMatch, "Built site/dist/index.html must retain JSON-LD script");
    JSON.parse(distLdMatch[1]);
    assert.equal(fs.existsSync(path.join(SITE_DIR, "dist", "og-image.png")), true, "site/dist/og-image.png must exist");
    const builtDemoPath = path.join(SITE_DIR, "dist", "demo", "index.html");
    assert.equal(fs.existsSync(builtDemoPath), true, "site/dist/demo/index.html must exist");
    const docsDemoPath = path.join(DOCS_DIR, "demo", "index.html");
    assert.equal(
      fs.readFileSync(builtDemoPath, "utf8"),
      fs.readFileSync(docsDemoPath, "utf8"),
      "site/dist/demo/index.html must match docs/demo/index.html byte-for-byte"
    );
    for (const svgName of [
      "architecture-v05.svg",
      "v05-capabilities-card.svg",
      "record-mock-symmetry.svg",
      "managed-serve-lifecycle.svg",
      "ci-vault-export-gate.svg",
      "redteam-hardening-preview.svg",
      "report-artifacts-anatomy.svg",
      "live-compare-preview.svg",
      "goldfish-mcp-loop.svg",
      "multidomain-target-map.svg",
      "mcp-protocol-preview.svg",
      "api-mock-and-lint-strength.svg",
    ]) {
      const distSvgPath = path.join(SITE_DIR, "dist", svgName);
      assert.equal(fs.existsSync(distSvgPath), true, `site/dist/${svgName} must exist`);
      assert.equal(
        fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(path.join(ASSETS_DIR, svgName), "utf8").replace(/\r\n/g, "\n"),
        `site/dist/${svgName} must match assets/${svgName}`
      );
    }
  }

  for (const v05Svg of [
    "architecture-v05.svg",
    "v05-capabilities-card.svg",
    "ci-vault-export-gate.svg",
    "report-artifacts-anatomy.svg",
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "api-mock-and-lint-strength.svg",
    "report-preview.svg",
  ]) {
    const svg = fs.readFileSync(path.join(ASSETS_DIR, v05Svg), "utf8");
    assert.equal(svg.includes("v0.5.0"), true, `assets/${v05Svg} must reference v0.5.0`);
    assert.equal(/\bv0\.4\.0\b|\b8\s+tools\b/i.test(svg), false, `assets/${v05Svg} must not contain stale v0.4.0 or 8 tools`);
  }

  for (const auditedSvg of [
    "architecture-v04.svg",
    "architecture-v05.svg",
    "v05-capabilities-card.svg",
    "record-mock-symmetry.svg",
    "managed-serve-lifecycle.svg",
    "ci-vault-export-gate.svg",
    "redteam-hardening-preview.svg",
    "report-artifacts-anatomy.svg",
    "live-compare-preview.svg",
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "mcp-protocol-preview.svg",
    "api-mock-and-lint-strength.svg",
    "report-preview.svg",
  ]) {
    const svg = fs.readFileSync(path.join(ASSETS_DIR, auditedSvg), "utf8");
    const lowContrastMatch = svg.match(/<text\b[^>]*\bfill=["']#(?:475569|64748b)["'][^>]*>/i);
    assert.equal(
      lowContrastMatch?.[0] ?? null,
      null,
      `assets/${auditedSvg} must not use low-contrast #475569/#64748b on <text>: ${lowContrastMatch?.[0] ?? ""}`
    );
  }

  const ogSvgPath = path.join(SITE_PUBLIC_DIR, "og-image.svg");
  const ogSvg = fs.readFileSync(ogSvgPath, "utf8");
  const ogLowContrastMatch = ogSvg.match(/<text\b[^>]*\bfill=["']#(?:475569|64748b)["'][^>]*>/i);
  assert.equal(
    ogLowContrastMatch?.[0] ?? null,
    null,
    `site/public/og-image.svg must not use low-contrast #475569/#64748b on <text>: ${ogLowContrastMatch?.[0] ?? ""}`
  );
});

test("docs/index.html stays under 90,500 bytes with zero external assets, and all relative links in docs/index.html and marketing/**/*.md resolve", () => {
  assert.equal(fs.existsSync(DOCS_INDEX_PATH), true, "Expected docs/index.html to exist");
  const stat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(stat.size > 0 && stat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${stat.size}`);

  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(docsHtml), false, "docs/index.html must not load external <script src>");
  assert.equal(/<link\b[^>]*\bhref\s*=\s*["']https?:/i.test(docsHtml), false, "docs/index.html must not load external <link href=\"http...\">");
  assert.equal(/@import\s+url\(\s*["']?https?:/i.test(docsHtml), false, "docs/index.html must not use @import url(http...)");
  assert.equal(/<img\b[^>]*\bsrc\s*=\s*["']https?:/i.test(docsHtml), false, "docs/index.html must not load external images");
  assert.ok(docsHtml.includes("demo/index.html"), "docs/index.html must link to demo/index.html");

  // Resolve relative href/src attributes in docs/index.html against docs/
  for (const attrMatch of docsHtml.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
    const rawTarget = attrMatch[1];
    if (isSkippableLink(rawTarget)) continue;
    const relTarget = cleanRelativeTarget(rawTarget);
    if (!relTarget) continue;
    const resolved = path.resolve(DOCS_DIR, relTarget);
    assert.equal(
      fs.existsSync(resolved),
      true,
      `Broken relative link "${rawTarget}" in docs/index.html (resolved: ${resolved})`
    );
  }

  // Resolve relative links in marketing/**/*.md against each file's directory
  const mdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(mdFiles.length > 0, "Expected marketing/**/*.md files to exist");
  for (const mdPath of mdFiles) {
    const relFile = path.relative(ROOT, mdPath).replace(/\\/g, "/");
    const content = stripMarkdownCodeBlocks(fs.readFileSync(mdPath, "utf8"));
    const baseDir = path.dirname(mdPath);

    for (const mdLink of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const rawTarget = mdLink[1];
      if (isSkippableLink(rawTarget)) continue;
      const relTarget = cleanRelativeTarget(rawTarget);
      if (!relTarget) continue;
      const resolved = path.resolve(baseDir, relTarget);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `Broken relative markdown link "${rawTarget}" in ${relFile} (resolved: ${resolved})`
      );
    }

    for (const htmlAttr of content.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
      const rawTarget = htmlAttr[1];
      if (isSkippableLink(rawTarget)) continue;
      const relTarget = cleanRelativeTarget(rawTarget);
      if (!relTarget) continue;
      const resolved = path.resolve(baseDir, relTarget);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `Broken relative HTML link "${rawTarget}" in ${relFile} (resolved: ${resolved})`
      );
    }
  }
});

test("Zero secret tokens, concrete user home vault paths, or holdouts.json leaks exist in site/, docs/, assets/, or marketing/", () => {
  const dirsToScan = [SITE_DIR, DOCS_DIR, ASSETS_DIR, MARKETING_DIR];
  const secretPatterns: Array<{ name: string; re: RegExp }> = [
    { name: "Stripe live key", re: /sk_live_[A-Za-z0-9]+/ },
    { name: "GitHub PAT (ghp_)", re: /ghp_[A-Za-z0-9]{10,}/ },
    { name: "GitHub OAuth token (gho_)", re: /gho_[A-Za-z0-9]{10,}/ },
    { name: "AWS Access Key (AKIA)", re: /AKIA[0-9A-Z]{16}/ },
    { name: "JWT token (eyJ...)", re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/ },
    { name: "Concrete POSIX home vault path", re: /(?:\/Users|\/home)\/[A-Za-z0-9._-]+\/\.vibecode-vault/ },
    { name: "Concrete Windows home vault path", re: /[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+[\\/]\.vibecode-vault/i },
    { name: "Serialized holdouts.json payload", re: /"holdouts"\s*:\s*\[/ },
  ];

  const textExts = new Set([".ts", ".tsx", ".js", ".mjs", ".html", ".css", ".svg", ".md", ".json", ".txt", ".jsonc"]);
  for (const dir of dirsToScan) {
    for (const filePath of walkFiles(dir)) {
      assert.notEqual(
        path.basename(filePath).toLowerCase(),
        "holdouts.json",
        `Unexpected holdouts.json file found inside public/marketing tree: ${filePath}`
      );
      if (!textExts.has(path.extname(filePath).toLowerCase())) continue;
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
      for (const { name, re } of secretPatterns) {
        assert.equal(re.test(content), false, `Secret/vault pattern "${name}" matched in ${rel}`);
      }
    }
  }
});

test("Git hygiene: site/dist is untracked and .vibecode/ residue does not exist at repo root", () => {
  const trackedDist = execFileSync("git", ["ls-files", "site/dist"], { cwd: ROOT, encoding: "utf8" }).trim();
  assert.equal(trackedDist, "", `site/dist must not be tracked in git, found:\n${trackedDist}`);
  assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, ".vibecode/ residue must not exist at repo root");
});

test("site/src/ includes Cycle 2 data-testid attributes and URL hash deep-linking (#playground= and #cheat=)", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const combinedSiteSource = walkFiles(siteSrcDir, new Set([".ts", ".tsx"]))
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n");

  for (const token of [
    "quickstart-section",
    "quickstart-preset-",
    "quickstart-copy-",
    "visual-architecture-strip",
    "playground-copy-link",
    "cheat-copy-link",
    "#playground=",
    "#cheat=",
  ]) {
    assert.ok(combinedSiteSource.includes(token), `Expected "${token}" in site/src/`);
  }
});

test("Cycle 3 bundle code-splitting, WCAG AA contrast, and WAI-ARIA tablist accessibility in site/", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const heroPath = path.join(siteSrcDir, "components", "ThreeOracleHero.tsx");
  const webglCanvasPath = path.join(siteSrcDir, "components", "OracleWebGLCanvas.tsx");
  assert.equal(fs.existsSync(webglCanvasPath), true, "Expected site/src/components/OracleWebGLCanvas.tsx to exist");

  const heroSource = fs.readFileSync(heroPath, "utf8");
  assert.equal(/\bfrom\s+["']three["']/.test(heroSource), false, "ThreeOracleHero.tsx must not statically import three");
  assert.match(heroSource, /\blazy\s*\(/, "ThreeOracleHero.tsx must lazy-load OracleWebGLCanvas via React.lazy");
  assert.match(heroSource, /<\s*Suspense\b/, "ThreeOracleHero.tsx must wrap lazy canvas in <Suspense>");

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /three-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three-*.js: ${tag}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    assert.equal(fs.existsSync(distAssetsDir), true, "Expected site/dist/assets/ to exist");
    const assetFiles = fs.readdirSync(distAssetsDir);
    assert.equal(
      assetFiles.some((f) => /^three-.*\.js$/i.test(f)),
      true,
      "Expected async three-*.js chunk to still be emitted in site/dist/assets/"
    );
  }

  for (const file of walkFiles(siteSrcDir, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const lowContrastMatch = content.match(/\b(?:placeholder:)?text-slate-(?:500|600)\b/);
    assert.equal(
      lowContrastMatch?.[0] ?? null,
      null,
      `WCAG AA contrast regression "${lowContrastMatch?.[0]}" found in ${rel} (use text-slate-400 or lighter)`
    );
  }

  for (const tabComponent of [
    "EcosystemHub.tsx",
    "OraclePlayground.tsx",
    "ConfigExportWorkbench.tsx",
    "CaughtCheatingShowcase.tsx",
    "CaseStudiesShowcase.tsx",
    "ReportExplorerShowcase.tsx",
    "GoldfishMcpShowcase.tsx",
    "MultiDomainMatrixShowcase.tsx",
  ]) {
    const src = fs.readFileSync(path.join(siteSrcDir, "components", tabComponent), "utf8");
    for (const required of [
      'role="tablist"',
      "aria-controls",
      'role="tabpanel"',
      "aria-labelledby",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
    ]) {
      assert.ok(src.includes(required), `${tabComponent} must implement WAI-ARIA tablist attribute/key "${required}"`);
    }
  }
});

test("Cycle 4 ConfigExportWorkbench data-testid hooks, #workbench= deep-linking, and ci-vault-export-gate.svg wiring", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const workbenchCompPath = path.join(siteSrcDir, "components", "ConfigExportWorkbench.tsx");
  const workbenchDataPath = path.join(siteSrcDir, "data", "workbenchData.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");
  const stripPath = path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx");
  const navbarPath = path.join(siteSrcDir, "components", "Navbar.tsx");

  assert.equal(fs.existsSync(workbenchCompPath), true, "Expected site/src/components/ConfigExportWorkbench.tsx to exist");
  assert.equal(fs.existsSync(workbenchDataPath), true, "Expected site/src/data/workbenchData.ts to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.match(appSource, /\bConfigExportWorkbench\b/, "site/src/App.tsx must wire ConfigExportWorkbench");
  assert.ok(appSource.includes("#workbench="), "site/src/App.tsx must support #workbench= URL hash deep-linking");

  const stripSource = fs.readFileSync(stripPath, "utf8");
  assert.ok(
    stripSource.includes("ci-vault-export-gate.svg"),
    "VisualArchitectureStrip.tsx must render ci-vault-export-gate.svg"
  );
  assert.ok(
    stripSource.includes("record-mock-symmetry.svg"),
    "VisualArchitectureStrip.tsx must render record-mock-symmetry.svg"
  );
  assert.ok(
    stripSource.includes("managed-serve-lifecycle.svg"),
    "VisualArchitectureStrip.tsx must render managed-serve-lifecycle.svg"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(stripImgTags.length >= 5, `Expected >= 5 <img> tags in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`);
  for (const imgTag of stripImgTags) {
    assert.match(
      imgTag,
      /\bwidth=\{?\d+\}?/,
      `Every <img> in VisualArchitectureStrip.tsx must declare explicit width={...} to prevent lazy-SVG CLS: ${imgTag}`
    );
    assert.match(
      imgTag,
      /\bheight=\{?\d+\}?/,
      `Every <img> in VisualArchitectureStrip.tsx must declare explicit height={...} to prevent lazy-SVG CLS: ${imgTag}`
    );
    assert.match(
      imgTag,
      /\baspectRatio\s*:/,
      `Every <img> in VisualArchitectureStrip.tsx must declare explicit aspectRatio reservation to prevent lazy-SVG CLS: ${imgTag}`
    );
  }

  const navbarSource = fs.readFileSync(navbarPath, "utf8");
  assert.ok(navbarSource.includes('"#workbench"'), "Navbar.tsx must include a link to #workbench");
  assert.ok(
    navbarSource.includes("whitespace-nowrap"),
    "Navbar.tsx must retain whitespace-nowrap on nav links/actions"
  );
  const desktopNavMatch = navbarSource.match(/<nav\b[^>]*aria-label="Primary navigation"[\s\S]*?<\/nav>/);
  assert.ok(desktopNavMatch, "Expected Primary navigation <nav> in Navbar.tsx");
  assert.ok(
    desktopNavMatch[0].includes("whitespace-nowrap"),
    "Navbar.tsx Primary navigation links must retain whitespace-nowrap"
  );

  const workbenchSource = fs.readFileSync(workbenchCompPath, "utf8");
  assert.match(
    workbenchSource,
    /\bscroll-mt-(?:20|\d+)\b/,
    "ConfigExportWorkbench.tsx must retain scroll-mt-20 (or equivalent scroll-margin) on #workbench"
  );
  for (const hook of [
    "workbench-section",
    "workbench-tab-",
    "workbench-copy-link",
    "workbench-copy-output",
    "workbench-exporter-",
  ]) {
    assert.ok(
      workbenchSource.includes(hook),
      `ConfigExportWorkbench.tsx must expose data-testid hook "${hook}"`
    );
  }
});

test("Cycle 5 docs/index.html exposes #code-repro-proof offline proof card and stays under 90,500 bytes", () => {
  const stat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(stat.size > 0 && stat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${stat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes('id="code-repro-proof"'), 'docs/index.html must expose #code-repro-proof');
  assert.ok(
    docsHtml.includes('data-copy-target="code-repro-proof"'),
    'docs/index.html must expose data-copy-target="code-repro-proof" copy button'
  );
});

function extractJsxOpeningTags(source: string, tagName: string): string[] {
  const tags: string[] = [];
  const re = new RegExp(`<${tagName}\\b`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    let i = match.index;
    let braceDepth = 0;
    let quote: string | null = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
        } else if (ch === "{") {
          braceDepth++;
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === ">" && braceDepth === 0) {
          tags.push(source.slice(match.index, i + 1));
          break;
        }
      }
      i++;
    }
  }
  return tags;
}

test("Cycle 6 bundle split, preload budget, and deep-link ID parity in site/src/App.tsx and site/dist/", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");

  const lazyComponents = [
    "QuickstartStrip",
    "PipelineShowcase",
    "VisualArchitectureStrip",
    "CaughtCheatingShowcase",
    "CaseStudiesShowcase",
    "OraclePlayground",
    "BenchmarkArena",
    "InteractiveTerminal",
    "ConfigExportWorkbench",
    "ReportExplorerShowcase",
    "GoldfishMcpShowcase",
    "MultiDomainMatrixShowcase",
    "EcosystemHub",
    "Footer",
    "CommandPalette",
  ];
  for (const name of lazyComponents) {
    assert.match(
      appSource,
      new RegExp(`const\\s+${name}\\s*=\\s*lazy\\(`),
      `site/src/App.tsx must lazy-load ${name} via React.lazy(`
    );
    assert.match(
      appSource,
      new RegExp(`<Suspense\\b[\\s\\S]*?<${name}\\b`),
      `site/src/App.tsx must wrap ${name} in <Suspense>`
    );
  }

  const parseAppIds = (constName: string): string[] => {
    const m = appSource.match(new RegExp(`export const ${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]`));
    assert.ok(m, `Expected ${constName} in site/src/App.tsx`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
  };

  const playgroundSource = fs.readFileSync(path.join(siteSrcDir, "data", "playgroundData.ts"), "utf8");
  const scenariosBlock = playgroundSource.match(/export const DOMAIN_SCENARIOS[\s\S]*$/);
  assert.ok(scenariosBlock, "Expected DOMAIN_SCENARIOS in site/src/data/playgroundData.ts");
  const playgroundIds = [...scenariosBlock[0].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(
    parseAppIds("VALID_DOMAIN_IDS"),
    playgroundIds,
    "VALID_DOMAIN_IDS in App.tsx must match all IDs in playgroundData.ts"
  );

  const cheatSource = fs.readFileSync(path.join(siteSrcDir, "data", "caughtCheatingData.ts"), "utf8");
  const cheatBlock = cheatSource.match(/export const CAUGHT_CHEATING_CASES[\s\S]*$/);
  assert.ok(cheatBlock, "Expected CAUGHT_CHEATING_CASES in site/src/data/caughtCheatingData.ts");
  const cheatIds = [...cheatBlock[0].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(
    parseAppIds("VALID_CHEAT_IDS"),
    cheatIds,
    "VALID_CHEAT_IDS in App.tsx must match all IDs in caughtCheatingData.ts"
  );

  const workbenchSource = fs.readFileSync(path.join(siteSrcDir, "data", "workbenchData.ts"), "utf8");
  const workbenchBlock = workbenchSource.match(/export const WORKBENCH_TABS[\s\S]*?\n\];/);
  assert.ok(workbenchBlock, "Expected WORKBENCH_TABS in site/src/data/workbenchData.ts");
  const workbenchIds = [...workbenchBlock[0].matchAll(/\bid:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(
    parseAppIds("VALID_WORKBENCH_IDS"),
    workbenchIds,
    "VALID_WORKBENCH_IDS in App.tsx must match all IDs in workbenchData.ts"
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }

    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    assert.equal(fs.existsSync(distAssetsDir), true, "Expected site/dist/assets/ to exist");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 122_880,
      `Entry bundle ${entryFiles[0]} must be strictly < 122,880 bytes (120 KiB), got ${entrySize} bytes`
    );

    const asyncChunks = jsFiles.filter((f) => !/^index-.*\.js$/i.test(f));
    assert.ok(
      asyncChunks.length >= 5,
      `Expected >= 5 async .js chunks in site/dist/assets/, got ${asyncChunks.length}`
    );
    for (const prefix of ["three-", "gsap-", "OraclePlayground-", "ConfigExportWorkbench-"]) {
      assert.equal(
        asyncChunks.some((f) => f.startsWith(prefix)),
        true,
        `Expected async ${prefix}*.js chunk in site/dist/assets/`
      );
    }
  }
});

test("Cycle 6 accessibility, focus management, aria-labels, and docs/index.html contrast & size", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  assert.ok(appSource.includes('href="#main-content"'), 'site/src/App.tsx must include href="#main-content" skip link');
  assert.ok(appSource.includes('id="main-content"'), 'site/src/App.tsx must include id="main-content" landmark');

  const navbarSource = fs.readFileSync(path.join(siteSrcDir, "components", "Navbar.tsx"), "utf8");
  assert.match(navbarSource, /event\.key\s*===\s*["']Escape["']/, "Navbar.tsx must handle Escape on mobile drawer");
  assert.ok(
    navbarSource.includes('aria-controls="mobile-navigation-drawer"'),
    'Navbar.tsx must set aria-controls="mobile-navigation-drawer"'
  );

  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  assert.ok(paletteSource.includes("previousFocusRef"), "CommandPalette.tsx must store previousFocusRef");
  assert.match(
    paletteSource,
    /\.focus\(\s*\{\s*preventScroll:\s*true\s*\}\s*\)/,
    "CommandPalette.tsx must restore focus with { preventScroll: true }"
  );
  assert.match(paletteSource, /event\.key\s*===\s*["']Tab["']/, "CommandPalette.tsx must handle Tab focus trapping");
  assert.ok(paletteSource.includes("event.shiftKey"), "CommandPalette.tsx must handle Shift+Tab focus trapping");

  const compFiles = walkFiles(path.join(siteSrcDir, "components"), new Set([".tsx"]));
  for (const file of compFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const src = fs.readFileSync(file, "utf8");
    for (const buttonTag of extractJsxOpeningTags(src, "button")) {
      if (/\b(?:handleCopy\w*|copyCommand|copyText|copyLink)\b/.test(buttonTag)) {
        assert.match(
          buttonTag,
          /\baria-label\s*=/,
          `Copy button in ${rel} must declare aria-label: ${buttonTag.replace(/\s+/g, " ")}`
        );
      }
    }
  }

  const arenaSource = fs.readFileSync(path.join(siteSrcDir, "components", "BenchmarkArena.tsx"), "utf8");
  const filterButtons = extractJsxOpeningTags(arenaSource, "button").filter((tag) =>
    tag.includes("benchmark-filter-")
  );
  assert.ok(filterButtons.length > 0, "Expected benchmark-filter- buttons in BenchmarkArena.tsx");
  for (const btn of filterButtons) {
    assert.match(btn, /\baria-pressed\s*=/, `BenchmarkArena.tsx filter button must declare aria-pressed: ${btn}`);
  }

  const stat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(stat.size > 0 && stat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${stat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes('href="#main-content"'), 'docs/index.html must include href="#main-content" skip link');
  assert.ok(docsHtml.includes('id="main-content"'), 'docs/index.html must include id="main-content"');
  assert.match(docsHtml, /<body\b[^>]*\bid=["']top["']/i, 'docs/index.html must retain id="top" on <body>');

  const tokComMatches = [...docsHtml.matchAll(/\.tok-com\s*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(tokComMatches.length > 0, "Expected .tok-com style rule in docs/index.html");
  for (const rule of tokComMatches) {
    assert.equal(/#64748b/i.test(rule), false, `docs/index.html .tok-com must not use low-contrast #64748b: ${rule}`);
  }
  const inlineSvgs = [...docsHtml.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)].map((m) => m[0]);
  for (const svg of inlineSvgs) {
    assert.equal(/#64748b/i.test(svg), false, "docs/index.html inline <svg> must not use #64748b");
  }
  const docsCopyButtons = [...docsHtml.matchAll(/<button\b[^>]*\bdata-copy-target=["'][^"']+["'][^>]*>/gi)].map(
    (m) => m[0]
  );
  assert.ok(docsCopyButtons.length >= 9, `Expected >= 9 data-copy-target buttons in docs/index.html, got ${docsCopyButtons.length}`);
  for (const btn of docsCopyButtons) {
    assert.match(btn, /\baria-label\s*=/i, `docs/index.html copy button must declare aria-label: ${btn}`);
  }
});

test("Cycle 6 SVG text-bounds guard on audited long rows in assets/architecture-v05.svg and site/public/ parity", () => {
  const assetPath = path.join(ASSETS_DIR, "architecture-v05.svg");
  const publicPath = path.join(SITE_PUBLIC_DIR, "architecture-v05.svg");
  const assetNorm = fs.readFileSync(assetPath, "utf8").replace(/\r\n/g, "\n");
  const publicNorm = fs.readFileSync(publicPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(publicNorm, assetNorm, "site/public/architecture-v05.svg must match assets/architecture-v05.svg");

  const auditedLongRows = [
    "--no-default-probes · --from-tests",
    "--slice · --affected · watch --smart",
    "exit · JSON · DOM · UI-XML · logcat",
    "SSIM · Layout IoU · Android screencap",
    "stub · overfit · tamper · lint --strength",
    "3x3 heatmap · --runs 2-10 normalize",
  ];

  const textElements = [...assetNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)];
  for (const rowText of auditedLongRows) {
    const found = textElements.find((m) => m[2].includes(rowText));
    assert.ok(found, `Expected audited row "${rowText}" in assets/architecture-v05.svg`);
    const attrs = found[1];
    const fontSizeMatch = attrs.match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on <text> for "${rowText}"`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Audited long SVG row "${rowText}" must keep font-size < 8.5 to avoid right-border overflow, got ${fontSize}`
    );
  }
});

test("Cycle 6 Gate 2 regression guard: no static gsap imports in site/src/ (dynamic import gated behind !reducedMotion / enabled)", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const files = walkFiles(siteSrcDir, new Set([".ts", ".tsx"]));
  assert.ok(files.length > 0, "Expected TypeScript files under site/src/");

  const staticGsapRe = /^\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']gsap(?:\/[^"']*)?["']/m;
  const dynamicGsapRe = /\bimport\(\s*["']gsap(?:\/[^"']*)?["']\s*\)/;

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const src = fs.readFileSync(file, "utf8");
    assert.equal(
      staticGsapRe.test(src),
      false,
      `${rel} must not contain a static top-level import from "gsap" or "gsap/*"`
    );
    if (dynamicGsapRe.test(src)) {
      assert.match(
        src,
        /\b(?:if\s*\(\s*reducedMotion\b|if\s*\(\s*!enabled\b)/,
        `${rel} dynamically imports gsap and must gate it behind !reducedMotion / enabled`
      );
    }
  }

  const pipelinePath = path.join(siteSrcDir, "components", "PipelineShowcase.tsx");
  const pipelineSrc = fs.readFileSync(pipelinePath, "utf8");
  assert.match(
    pipelineSrc,
    /\bimport\(\s*["']gsap["']\s*\)/,
    "PipelineShowcase.tsx must dynamically import gsap"
  );
  assert.match(
    pipelineSrc,
    /\bimport\(\s*["']gsap\/ScrollTrigger["']\s*\)/,
    "PipelineShowcase.tsx must dynamically import gsap/ScrollTrigger"
  );
  assert.match(
    pipelineSrc,
    /\bif\s*\(\s*reducedMotion\b/,
    "PipelineShowcase.tsx must gate dynamic gsap loading behind reducedMotion"
  );
});

test("Cycle 7 CaseStudiesShowcase, #case= deep-linking, 3-up VisualArchitectureStrip, bundle split, and docs/index.html repro links", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseCompPath = path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx");
  const caseDataPath = path.join(siteSrcDir, "data", "caseStudiesData.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");
  const navbarPath = path.join(siteSrcDir, "components", "Navbar.tsx");
  const stripPath = path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx");

  assert.equal(fs.existsSync(caseCompPath), true, "Expected site/src/components/CaseStudiesShowcase.tsx to exist");
  assert.equal(fs.existsSync(caseDataPath), true, "Expected site/src/data/caseStudiesData.ts to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  const validCaseIdsMatch = appSource.match(/export const VALID_CASE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCaseIdsMatch, "Expected VALID_CASE_IDS export in site/src/App.tsx");
  const appCaseIds = [...validCaseIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  const caseDataSource = fs.readFileSync(caseDataPath, "utf8");
  const caseDataBlock = caseDataSource.match(/export const CASE_STUDIES:\s*CaseStudyItem\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(caseDataBlock, "Expected CASE_STUDIES export in site/src/data/caseStudiesData.ts");
  const dataCaseIds = [...caseDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(dataCaseIds.length, 10, `Expected 10 CASE_STUDIES entries in caseStudiesData.ts, got ${dataCaseIds.length}`);
  assert.deepEqual(appCaseIds, dataCaseIds, "VALID_CASE_IDS in App.tsx must match CASE_STUDIES IDs in caseStudiesData.ts");

  assert.ok(appSource.includes("#case="), "site/src/App.tsx must support #case= URL hash deep-linking");
  const plainHashesMatch = appSource.match(/const PLAIN_SECTION_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(plainHashesMatch, "Expected PLAIN_SECTION_HASHES in site/src/App.tsx");
  assert.ok(
    plainHashesMatch[1].includes('"case-studies"'),
    'PLAIN_SECTION_HASHES in site/src/App.tsx must include "case-studies"'
  );

  const caseCompSource = fs.readFileSync(caseCompPath, "utf8");
  for (const hook of [
    "case-studies-section",
    "case-study-tab-",
    "case-study-copy-link",
    "case-study-copy-cmd",
  ]) {
    assert.ok(
      caseCompSource.includes(hook),
      `CaseStudiesShowcase.tsx must expose data-testid hook "${hook}"`
    );
  }

  const navbarSource = fs.readFileSync(navbarPath, "utf8");
  assert.ok(navbarSource.includes('"#case-studies"'), 'Navbar.tsx must link to "#case-studies"');

  const stripSource = fs.readFileSync(stripPath, "utf8");
  assert.ok(
    stripSource.includes("redteam-hardening-preview.svg"),
    "VisualArchitectureStrip.tsx must render redteam-hardening-preview.svg"
  );
  assert.ok(
    stripSource.includes("lg:grid-cols-2"),
    "VisualArchitectureStrip.tsx must render diagrams in a 2x2 lg:grid-cols-2 grid"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(stripImgTags.length >= 6, `Expected >= 6 <img> tags in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`);
  for (const imgTag of stripImgTags) {
    assert.match(imgTag, /\bwidth=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare width: ${imgTag}`);
    assert.match(imgTag, /\bheight=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare height: ${imgTag}`);
    assert.match(imgTag, /\baspectRatio\s*:/, `Every <img> in VisualArchitectureStrip.tsx must declare aspectRatio: ${imgTag}`);
  }

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }

    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    assert.equal(fs.existsSync(distAssetsDir), true, "Expected site/dist/assets/ to exist");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 46_080,
      `Entry bundle ${entryFiles[0]} must be strictly < 46,080 bytes (45 KiB), got ${entrySize} bytes`
    );
    assert.equal(
      jsFiles.some((f) => /^CaseStudiesShowcase-.*\.js$/i.test(f)),
      true,
      "Expected async CaseStudiesShowcase-*.js chunk in site/dist/assets/"
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(docsStat.size > 0 && docsStat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${docsStat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const exPath of [
    "examples/01-cli-rebuild",
    "examples/02-web-image-rebuild",
    "examples/03-gron-cli-rebuild",
    "examples/14-caught-ai-cheating",
  ]) {
    assert.ok(docsHtml.includes(exPath), `docs/index.html must include ${exPath}`);
  }
});

test("Cycle 8 ReportExplorerShowcase, #report= deep-linking, 2x2+3-up VisualArchitectureStrip, bundle split, and docs/index.html #report-artifacts-proof", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const reportCompPath = path.join(siteSrcDir, "components", "ReportExplorerShowcase.tsx");
  const reportDataPath = path.join(siteSrcDir, "data", "reportExplorerData.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");
  const quickstartPath = path.join(siteSrcDir, "components", "QuickstartStrip.tsx");
  const stripPath = path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx");

  assert.equal(fs.existsSync(reportCompPath), true, "Expected site/src/components/ReportExplorerShowcase.tsx to exist");
  assert.equal(fs.existsSync(reportDataPath), true, "Expected site/src/data/reportExplorerData.ts to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.match(appSource, /const\s+ReportExplorerShowcase\s*=\s*lazy\(/, "App.tsx must lazy-load ReportExplorerShowcase");
  assert.match(appSource, /<Suspense\b[\s\S]*?<ReportExplorerShowcase\b/, "App.tsx must wrap ReportExplorerShowcase in <Suspense>");

  const validReportIdsMatch = appSource.match(/export const VALID_REPORT_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validReportIdsMatch, "Expected VALID_REPORT_IDS export in site/src/App.tsx");
  const appReportIds = [...validReportIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  const reportDataSource = fs.readFileSync(reportDataPath, "utf8");
  const reportDataBlock = reportDataSource.match(/export const REPORT_PREVIEWS:\s*ReportPreviewTab\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(reportDataBlock, "Expected REPORT_PREVIEWS export in site/src/data/reportExplorerData.ts");
  const dataReportIds = [...reportDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(dataReportIds.length, 4, `Expected 4 REPORT_PREVIEWS entries in reportExplorerData.ts, got ${dataReportIds.length}`);
  assert.deepEqual(appReportIds, dataReportIds, "VALID_REPORT_IDS in App.tsx must match REPORT_PREVIEWS IDs in reportExplorerData.ts");

  assert.ok(appSource.includes("#report="), "site/src/App.tsx must support #report= URL hash deep-linking");
  const plainHashesMatch = appSource.match(/const PLAIN_SECTION_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(plainHashesMatch, "Expected PLAIN_SECTION_HASHES in site/src/App.tsx");
  assert.ok(
    plainHashesMatch[1].includes('"report-explorer"'),
    'PLAIN_SECTION_HASHES in site/src/App.tsx must include "report-explorer"'
  );

  const reportCompSource = fs.readFileSync(reportCompPath, "utf8");
  for (const hook of [
    "report-explorer-section",
    "report-explorer-tab-",
    "report-explorer-copy-link",
    "report-explorer-copy-output",
    "wizard-command-output",
    "wizard-copy-cmd",
    "wizard-domain-",
    "wizard-action-",
    "wizard-flag-",
  ]) {
    assert.ok(
      reportCompSource.includes(hook),
      `ReportExplorerShowcase.tsx must expose data-testid hook "${hook}"`
    );
  }

  const quickstartSource = fs.readFileSync(quickstartPath, "utf8");
  assert.ok(
    quickstartSource.includes("quickstart-report-explorer-link"),
    'QuickstartStrip.tsx must expose data-testid="quickstart-report-explorer-link"'
  );

  const stripSource = fs.readFileSync(stripPath, "utf8");
  assert.ok(
    stripSource.includes("report-artifacts-anatomy.svg"),
    "VisualArchitectureStrip.tsx must render report-artifacts-anatomy.svg"
  );
  assert.ok(
    stripSource.includes("lg:grid-cols-2"),
    "VisualArchitectureStrip.tsx must render Live on master diagrams in a 2x2 lg:grid-cols-2 grid"
  );
  assert.ok(
    !stripSource.includes("lg:grid-cols-3"),
    "VisualArchitectureStrip.tsx must use 2x2 lg:grid-cols-2 grids without lg:grid-cols-3"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(stripImgTags.length >= 7, `Expected >= 7 <img> tags in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`);
  for (const imgTag of stripImgTags) {
    assert.match(imgTag, /\bwidth=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare width: ${imgTag}`);
    assert.match(imgTag, /\bheight=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare height: ${imgTag}`);
    assert.match(imgTag, /\baspectRatio\s*:/, `Every <img> in VisualArchitectureStrip.tsx must declare aspectRatio: ${imgTag}`);
  }

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    assert.equal(fs.existsSync(distAssetsDir), true, "Expected site/dist/assets/ to exist");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 46_080,
      `Entry bundle ${entryFiles[0]} must be strictly < 46,080 bytes (45 KiB), got ${entrySize} bytes`
    );
    assert.equal(
      jsFiles.some((f) => /^ReportExplorerShowcase-.*\.js$/i.test(f)),
      true,
      "Expected async ReportExplorerShowcase-*.js chunk in site/dist/assets/"
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(docsStat.size > 0 && docsStat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${docsStat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes('id="report-artifacts-proof"'), 'docs/index.html must expose #report-artifacts-proof');
  assert.ok(
    docsHtml.includes('data-copy-target="code-report-artifacts"'),
    'docs/index.html must expose data-copy-target="code-report-artifacts"'
  );
});

test("Cycle 9 VisualArchitectureStrip 2x2+2x2 live-compare-preview.svg and useSmoothScroll/App hash-click realignment contract", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const stripPath = path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx");
  const smoothScrollPath = path.join(siteSrcDir, "hooks", "useSmoothScroll.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");

  const stripSource = fs.readFileSync(stripPath, "utf8");
  assert.ok(
    stripSource.includes("live-compare-preview.svg"),
    "VisualArchitectureStrip.tsx must render live-compare-preview.svg"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(grid2Matches.length, 2, `Expected 2 lg:grid-cols-2 grids (2x2 Live + 2x2 Preview), got ${grid2Matches.length}`);
  assert.equal(
    /\blg:grid-cols-3\b/.test(stripSource),
    false,
    "VisualArchitectureStrip.tsx must not retain lg:grid-cols-3 after Cycle 9 2x2 Preview promotion"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(stripImgTags.length >= 8, `Expected >= 8 <img> tags in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`);
  for (const imgTag of stripImgTags) {
    assert.match(imgTag, /\bwidth=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare width: ${imgTag}`);
    assert.match(imgTag, /\bheight=\{?\d+\}?/, `Every <img> in VisualArchitectureStrip.tsx must declare height: ${imgTag}`);
    assert.match(imgTag, /\baspectRatio\s*:/, `Every <img> in VisualArchitectureStrip.tsx must declare aspectRatio: ${imgTag}`);
  }

  const smoothSource = fs.readFileSync(smoothScrollPath, "utf8");
  assert.match(
    smoothSource,
    /\bif\s*\(\s*!enabled\b/,
    "useSmoothScroll.ts must gate dynamic lenis/gsap imports behind if (!enabled"
  );
  for (const dynImport of ['import("lenis")', 'import("gsap")', 'import("gsap/ScrollTrigger")']) {
    assert.ok(smoothSource.includes(dynImport), `useSmoothScroll.ts must dynamically import ${dynImport}`);
  }
  assert.ok(
    smoothSource.includes("lenisRef.current = null"),
    "useSmoothScroll.ts must reset lenisRef.current = null on disabled/cleanup"
  );
  assert.ok(
    smoothSource.includes("window.history.replaceState"),
    "useSmoothScroll.ts must sync window.history.replaceState on hash clicks"
  );
  assert.ok(
    smoothSource.includes('href === "#main-content"') && smoothSource.includes('href === "#"'),
    "useSmoothScroll.ts must skip # and #main-content links"
  );
  assert.ok(
    smoothSource.includes("- 72"),
    "useSmoothScroll.ts must compute numeric top with - 72 offset"
  );
  assert.equal(
    /lenis[^;]*\.scrollTo\(\s*(?:dest|target)\b/.test(smoothSource),
    false,
    "useSmoothScroll.ts must not pass HTMLElement directly to lenis.scrollTo (avoids scroll-mt-20 double-offset)"
  );
  assert.ok(
    smoothSource.includes("onHashNavigate"),
    "useSmoothScroll.ts must accept and invoke onHashNavigate"
  );

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.ok(
    appSource.includes("onHashNavigate"),
    "App.tsx must wire onHashNavigate into useSmoothScroll"
  );
  assert.match(
    appSource,
    /scrollWithLenis\([\s\S]*?window\.scrollTo\(\{\s*top:\s*Math\.max\(0,\s*targetTop\s*-\s*72\),\s*behavior\s*\}\)/,
    "App.tsx must synchronize scrollWithLenis and fall through to window.scrollTo with - 72"
  );
  assert.ok(
    appSource.includes("MutationObserver") && appSource.includes("ResizeObserver"),
    "App.tsx must retain MutationObserver/ResizeObserver realignment across hydrating Suspense chunks"
  );
  assert.match(
    appSource,
    /if\s*\(\s*!effectiveReducedMotion\s*\)\s*return;[\s\S]*?window\.history\.replaceState[\s\S]*?scrollToSection\(/,
    "App.tsx must handle reduced-motion hash clicks with history.replaceState + scrollToSection"
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 46_080,
      `Entry bundle ${entryFiles[0]} must be strictly < 46,080 bytes (45 KiB), got ${entrySize} bytes`
    );

    const distSvgPath = path.join(SITE_DIR, "dist", "live-compare-preview.svg");
    assert.equal(fs.existsSync(distSvgPath), true, "site/dist/live-compare-preview.svg must exist");
    assert.equal(
      fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n"),
      fs.readFileSync(path.join(ASSETS_DIR, "live-compare-preview.svg"), "utf8").replace(/\r\n/g, "\n"),
      "site/dist/live-compare-preview.svg must match assets/live-compare-preview.svg"
    );
  }
});

test("Cycle 10 GoldfishMcpShowcase, #loop= deep-linking, goldfish-mcp-loop.svg bounds, bundle split, and docs/index.html #goldfish-mcp-proof", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const loopCompPath = path.join(siteSrcDir, "components", "GoldfishMcpShowcase.tsx");
  const loopDataPath = path.join(siteSrcDir, "data", "goldfishMcpData.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");
  const palettePath = path.join(siteSrcDir, "components", "CommandPalette.tsx");
  const ecosystemPath = path.join(siteSrcDir, "components", "EcosystemHub.tsx");
  const navbarPath = path.join(siteSrcDir, "components", "Navbar.tsx");

  assert.equal(fs.existsSync(loopCompPath), true, "Expected site/src/components/GoldfishMcpShowcase.tsx to exist");
  assert.equal(fs.existsSync(loopDataPath), true, "Expected site/src/data/goldfishMcpData.ts to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.match(appSource, /const\s+GoldfishMcpShowcase\s*=\s*lazy\(/, "App.tsx must lazy-load GoldfishMcpShowcase");
  assert.match(
    appSource,
    /<Suspense\b[\s\S]*?<GoldfishMcpShowcase\b/,
    "App.tsx must wrap GoldfishMcpShowcase in <Suspense>"
  );

  const validLoopIdsMatch = appSource.match(/export const VALID_LOOP_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validLoopIdsMatch, "Expected VALID_LOOP_IDS export in site/src/App.tsx");
  const appLoopIds = [...validLoopIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  const loopDataSource = fs.readFileSync(loopDataPath, "utf8");
  const loopDataBlock = loopDataSource.match(
    /export const GOLDFISH_LOOP_SCENARIOS:\s*GoldfishLoopScenario\[\]\s*=\s*\[([\s\S]*?)\n\];/
  );
  assert.ok(loopDataBlock, "Expected GOLDFISH_LOOP_SCENARIOS export in site/src/data/goldfishMcpData.ts");
  const dataLoopIds = [...loopDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(
    dataLoopIds.length,
    4,
    `Expected 4 GOLDFISH_LOOP_SCENARIOS entries in goldfishMcpData.ts, got ${dataLoopIds.length}`
  );
  assert.deepEqual(
    appLoopIds,
    dataLoopIds,
    "VALID_LOOP_IDS in App.tsx must match GOLDFISH_LOOP_SCENARIOS IDs in goldfishMcpData.ts"
  );

  assert.ok(appSource.includes("#loop="), "site/src/App.tsx must support #loop= URL hash deep-linking");
  const plainHashesMatch = appSource.match(/const PLAIN_SECTION_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(plainHashesMatch, "Expected PLAIN_SECTION_HASHES in site/src/App.tsx");
  assert.ok(
    plainHashesMatch[1].includes('"goldfish-loop"'),
    'PLAIN_SECTION_HASHES in site/src/App.tsx must include "goldfish-loop"'
  );
  assert.ok(
    appSource.includes("onSelectLoopMode"),
    "App.tsx must wire onSelectLoopMode into CommandPalette"
  );

  const paletteSource = fs.readFileSync(palettePath, "utf8");
  assert.ok(paletteSource.includes("onSelectLoopMode"), "CommandPalette.tsx must accept onSelectLoopMode");
  assert.ok(paletteSource.includes("#goldfish-loop"), "CommandPalette.tsx must include #goldfish-loop jump");
  for (const loopId of ["converge-cli", "halt-plateau", "halt-tamper", "mcp-stdio-trace"]) {
    assert.ok(paletteSource.includes(loopId), `CommandPalette.tsx must include loop mode "${loopId}"`);
  }

  const ecosystemSource = fs.readFileSync(ecosystemPath, "utf8");
  assert.ok(
    ecosystemSource.includes("ecosystem-goldfish-loop-link"),
    'EcosystemHub.tsx must expose data-testid="ecosystem-goldfish-loop-link"'
  );
  assert.ok(
    ecosystemSource.includes('href="#goldfish-loop"'),
    'EcosystemHub.tsx must link to href="#goldfish-loop"'
  );

  const navbarSource = fs.readFileSync(navbarPath, "utf8");
  const navLinksMatch = navbarSource.match(/const NAV_LINKS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(navLinksMatch, "Expected NAV_LINKS in Navbar.tsx");
  const navLinksCount = [...navLinksMatch[1].matchAll(/\{\s*href:/g)].length;
  assert.equal(navLinksCount, 8, `Navbar.tsx must remain at 8 NAV_LINKS (65px single-row), got ${navLinksCount}`);

  const loopCompSource = fs.readFileSync(loopCompPath, "utf8");
  assert.match(
    loopCompSource,
    /\bid=["']goldfish-loop["']/,
    'GoldfishMcpShowcase.tsx must expose id="goldfish-loop"'
  );
  assert.match(
    loopCompSource,
    /\bscroll-mt-(?:20|\d+)\b/,
    "GoldfishMcpShowcase.tsx must retain scroll-mt-20 on #goldfish-loop"
  );
  for (const hook of [
    "goldfish-loop-section",
    "goldfish-loop-tab-",
    "goldfish-loop-copy-link",
    "goldfish-loop-copy-cmd",
    "goldfish-step-",
  ]) {
    assert.ok(
      loopCompSource.includes(hook),
      `GoldfishMcpShowcase.tsx must expose data-testid hook "${hook}"`
    );
  }
  const svgImgTags = [...loopCompSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  const loopSvgImg = svgImgTags.find((tag) => tag.includes("goldfish-mcp-loop.svg"));
  assert.ok(loopSvgImg, "GoldfishMcpShowcase.tsx must embed goldfish-mcp-loop.svg");
  assert.match(loopSvgImg, /\bwidth=\{?\d+\}?/, "goldfish-mcp-loop.svg <img> must declare width");
  assert.match(loopSvgImg, /\bheight=\{?\d+\}?/, "goldfish-mcp-loop.svg <img> must declare height");
  assert.match(loopSvgImg, /\baspectRatio\s*:/, "goldfish-mcp-loop.svg <img> must declare aspectRatio");

  // SVG bounds & origin/master purity for assets/goldfish-mcp-loop.svg
  const loopSvgPath = path.join(ASSETS_DIR, "goldfish-mcp-loop.svg");
  const loopSvgNorm = fs.readFileSync(loopSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.match(loopSvgNorm, /viewBox=["']0 0 1120 460["']/, "goldfish-mcp-loop.svg must use viewBox 0 0 1120 460");
  assert.match(loopSvgNorm, /\bwidth=["']1120["']/, "goldfish-mcp-loop.svg must declare width=1120");
  assert.match(loopSvgNorm, /\bheight=["']460["']/, "goldfish-mcp-loop.svg must declare height=460");
  assert.match(loopSvgNorm, /\brole=["']img["']/, "goldfish-mcp-loop.svg must declare role=\"img\"");
  assert.match(loopSvgNorm, /<title\b/, "goldfish-mcp-loop.svg must declare <title>");
  assert.match(loopSvgNorm, /<desc\b/, "goldfish-mcp-loop.svg must declare <desc>");
  assert.equal(/\bPreview\b/i.test(loopSvgNorm), false, "goldfish-mcp-loop.svg must not claim Preview");
  assert.equal(loopSvgNorm.includes("feat/team-technical"), false, "goldfish-mcp-loop.svg must not reference feat/team-technical");

  const monoTexts = [...loopSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(monoTexts.length >= 4, `Expected >= 4 dense mono column rows in goldfish-mcp-loop.svg, got ${monoTexts.length}`);
  for (const m of monoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense mono SVG row "${m[2].trim()}" must keep font-size < 8.5 to avoid column overflow, got ${fontSize}`
    );
  }

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 46_080,
      `Entry bundle ${entryFiles[0]} must be strictly < 46,080 bytes (45 KiB), got ${entrySize} bytes`
    );
    assert.equal(
      jsFiles.some((f) => /^GoldfishMcpShowcase-.*\.js$/i.test(f)),
      true,
      "Expected async GoldfishMcpShowcase-*.js chunk in site/dist/assets/"
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(docsStat.size > 0 && docsStat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${docsStat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes('id="goldfish-mcp-proof"'), 'docs/index.html must expose #goldfish-mcp-proof');
  assert.ok(
    docsHtml.includes('data-copy-target="code-goldfish-mcp"'),
    'docs/index.html must expose data-copy-target="code-goldfish-mcp"'
  );
  assert.ok(
    docsHtml.includes("examples/04-autonomous-run-loop"),
    "docs/index.html must link to examples/04-autonomous-run-loop"
  );
});

test("Cycle 11 MultiDomainMatrixShowcase, #matrix= deep-linking, multidomain-target-map.svg bounds, bundle split, and docs/index.html #multidomain-impact-proof", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const matrixCompPath = path.join(siteSrcDir, "components", "MultiDomainMatrixShowcase.tsx");
  const matrixDataPath = path.join(siteSrcDir, "data", "multiDomainMatrixData.ts");
  const appPath = path.join(siteSrcDir, "App.tsx");
  const palettePath = path.join(siteSrcDir, "components", "CommandPalette.tsx");
  const quickstartPath = path.join(siteSrcDir, "components", "QuickstartStrip.tsx");
  const navbarPath = path.join(siteSrcDir, "components", "Navbar.tsx");

  assert.equal(fs.existsSync(matrixCompPath), true, "Expected site/src/components/MultiDomainMatrixShowcase.tsx to exist");
  assert.equal(fs.existsSync(matrixDataPath), true, "Expected site/src/data/multiDomainMatrixData.ts to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.match(
    appSource,
    /const\s+MultiDomainMatrixShowcase\s*=\s*lazy\(/,
    "App.tsx must lazy-load MultiDomainMatrixShowcase"
  );
  assert.match(
    appSource,
    /<Suspense\b[\s\S]*?<MultiDomainMatrixShowcase\b/,
    "App.tsx must wrap MultiDomainMatrixShowcase in <Suspense>"
  );

  const validMatrixIdsMatch = appSource.match(/export const VALID_MATRIX_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validMatrixIdsMatch, "Expected VALID_MATRIX_IDS export in site/src/App.tsx");
  const appMatrixIds = [...validMatrixIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  const matrixDataSource = fs.readFileSync(matrixDataPath, "utf8");
  const matrixDataBlock = matrixDataSource.match(
    /export const MULTIDOMAIN_MATRIX_SCENARIOS:\s*MultiDomainMatrixScenario\[\]\s*=\s*\[([\s\S]*?)\n\];/
  );
  assert.ok(matrixDataBlock, "Expected MULTIDOMAIN_MATRIX_SCENARIOS export in site/src/data/multiDomainMatrixData.ts");
  const dataMatrixIds = [...matrixDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(
    dataMatrixIds.length,
    5,
    `Expected 5 MULTIDOMAIN_MATRIX_SCENARIOS entries in multiDomainMatrixData.ts, got ${dataMatrixIds.length}`
  );
  assert.deepEqual(
    appMatrixIds,
    dataMatrixIds,
    "VALID_MATRIX_IDS in App.tsx must match MULTIDOMAIN_MATRIX_SCENARIOS IDs in multiDomainMatrixData.ts"
  );

  assert.ok(appSource.includes("#matrix="), "site/src/App.tsx must support #matrix= URL hash deep-linking");
  const plainHashesMatch = appSource.match(/const PLAIN_SECTION_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(plainHashesMatch, "Expected PLAIN_SECTION_HASHES in site/src/App.tsx");
  assert.ok(
    plainHashesMatch[1].includes('"multidomain-matrix"'),
    'PLAIN_SECTION_HASHES in site/src/App.tsx must include "multidomain-matrix"'
  );
  assert.ok(
    appSource.includes("onSelectMatrixMode"),
    "App.tsx must wire onSelectMatrixMode into CommandPalette"
  );

  const paletteSource = fs.readFileSync(palettePath, "utf8");
  assert.ok(paletteSource.includes("onSelectMatrixMode"), "CommandPalette.tsx must accept onSelectMatrixMode");
  assert.ok(paletteSource.includes("#multidomain-matrix"), "CommandPalette.tsx must include #multidomain-matrix jump");
  for (const matrixId of ["target-map-vars", "streams-ws", "perf-trends", "reskin-wcag", "impact-plugins"]) {
    assert.ok(paletteSource.includes(matrixId), `CommandPalette.tsx must include matrix mode "${matrixId}"`);
  }

  const quickstartSource = fs.readFileSync(quickstartPath, "utf8");
  assert.ok(
    quickstartSource.includes("quickstart-multidomain-link"),
    'QuickstartStrip.tsx must expose data-testid="quickstart-multidomain-link"'
  );
  assert.ok(
    quickstartSource.includes('href="#multidomain-matrix"'),
    'QuickstartStrip.tsx must link to href="#multidomain-matrix"'
  );

  const navbarSource = fs.readFileSync(navbarPath, "utf8");
  const navLinksMatch = navbarSource.match(/const NAV_LINKS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(navLinksMatch, "Expected NAV_LINKS in Navbar.tsx");
  const navLinksCount = [...navLinksMatch[1].matchAll(/\{\s*href:/g)].length;
  assert.equal(navLinksCount, 8, `Navbar.tsx must remain at 8 NAV_LINKS (65px single-row), got ${navLinksCount}`);

  const matrixCompSource = fs.readFileSync(matrixCompPath, "utf8");
  assert.match(
    matrixCompSource,
    /\bid=["']multidomain-matrix["']/,
    'MultiDomainMatrixShowcase.tsx must expose id="multidomain-matrix"'
  );
  assert.match(
    matrixCompSource,
    /\bscroll-mt-(?:20|\d+)\b/,
    "MultiDomainMatrixShowcase.tsx must retain scroll-mt-20 on #multidomain-matrix"
  );
  for (const hook of [
    "multidomain-matrix-section",
    "multidomain-matrix-tab-",
    "multidomain-copy-link",
    "multidomain-copy-cmd",
    "multidomain-check-",
  ]) {
    assert.ok(
      matrixCompSource.includes(hook),
      `MultiDomainMatrixShowcase.tsx must expose data-testid hook "${hook}"`
    );
  }
  assert.equal(
    /multidomain-check-\$\{idx\}/.test(matrixCompSource),
    false,
    "MultiDomainMatrixShowcase.tsx must use 1-based multidomain-check- data-testid hooks (not 0-based ${idx})"
  );

  const svgImgTags = [...matrixCompSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  const matrixSvgImg = svgImgTags.find((tag) => tag.includes("multidomain-target-map.svg"));
  assert.ok(matrixSvgImg, "MultiDomainMatrixShowcase.tsx must embed multidomain-target-map.svg");
  assert.match(matrixSvgImg, /\bwidth=\{?\d+\}?/, "multidomain-target-map.svg <img> must declare width");
  assert.match(matrixSvgImg, /\bheight=\{?\d+\}?/, "multidomain-target-map.svg <img> must declare height");
  assert.match(matrixSvgImg, /\baspectRatio\s*:/, "multidomain-target-map.svg <img> must declare aspectRatio");

  // SVG bounds & origin/master purity for assets/multidomain-target-map.svg
  const matrixSvgPath = path.join(ASSETS_DIR, "multidomain-target-map.svg");
  const matrixSvgNorm = fs.readFileSync(matrixSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.match(matrixSvgNorm, /viewBox=["']0 0 1120 460["']/, "multidomain-target-map.svg must use viewBox 0 0 1120 460");
  assert.match(matrixSvgNorm, /\bwidth=["']1120["']/, "multidomain-target-map.svg must declare width=1120");
  assert.match(matrixSvgNorm, /\bheight=["']460["']/, "multidomain-target-map.svg must declare height=460");
  assert.match(matrixSvgNorm, /\brole=["']img["']/, 'multidomain-target-map.svg must declare role="img"');
  assert.match(matrixSvgNorm, /<title\b/, "multidomain-target-map.svg must declare <title>");
  assert.match(matrixSvgNorm, /<desc\b/, "multidomain-target-map.svg must declare <desc>");
  assert.equal(/\bPreview\b/i.test(matrixSvgNorm), false, "multidomain-target-map.svg must not claim Preview");
  assert.equal(
    matrixSvgNorm.includes("feat/team-technical"),
    false,
    "multidomain-target-map.svg must not reference feat/team-technical"
  );

  const monoTexts = [...matrixSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    monoTexts.length >= 4,
    `Expected >= 4 dense mono column rows in multidomain-target-map.svg, got ${monoTexts.length}`
  );
  for (const m of monoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense mono SVG row "${m[2].trim()}" must keep font-size < 8.5 to avoid column overflow, got ${fontSize}`
    );
  }

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 46_080,
      `Entry bundle ${entryFiles[0]} must be strictly < 46,080 bytes (45 KiB), got ${entrySize} bytes`
    );
    assert.equal(
      jsFiles.some((f) => /^MultiDomainMatrixShowcase-.*\.js$/i.test(f)),
      true,
      "Expected async MultiDomainMatrixShowcase-*.js chunk in site/dist/assets/"
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(docsStat.size > 0 && docsStat.size < 90_500, `docs/index.html must be < 90,500 bytes, got ${docsStat.size}`);
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes('id="multidomain-impact-proof"'), 'docs/index.html must expose #multidomain-impact-proof');
  assert.ok(
    docsHtml.includes('data-copy-target="code-multidomain-impact"'),
    'docs/index.html must expose data-copy-target="code-multidomain-impact"'
  );
  assert.ok(
    docsHtml.includes("examples/multidomain-vars-uistates"),
    "docs/index.html must link to examples/multidomain-vars-uistates"
  );
});

test("Cycle 12 periodic audit: QuickstartStrip lazy split (< 42.5 KB entry), 13 scroll-mt-20 sections, and docs/index.html <= 86,000 bytes", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");

  assert.match(
    appSource,
    /const\s+QuickstartStrip\s*=\s*lazy\(/,
    "App.tsx must lazy-load QuickstartStrip via React.lazy("
  );
  assert.match(
    appSource,
    /<Suspense\b[\s\S]*?<QuickstartStrip\b/,
    "App.tsx must wrap QuickstartStrip in <Suspense>"
  );
  assert.equal(
    /const\s+ThreeOracleHero\s*=\s*lazy\(/.test(appSource),
    false,
    "App.tsx must keep ThreeOracleHero eagerly imported for above-the-fold LCP"
  );

  const sectionComponents = [
    "QuickstartStrip.tsx",
    "PipelineShowcase.tsx",
    "VisualArchitectureStrip.tsx",
    "CaughtCheatingShowcase.tsx",
    "CaseStudiesShowcase.tsx",
    "OraclePlayground.tsx",
    "BenchmarkArena.tsx",
    "InteractiveTerminal.tsx",
    "ConfigExportWorkbench.tsx",
    "ReportExplorerShowcase.tsx",
    "EcosystemHub.tsx",
    "GoldfishMcpShowcase.tsx",
    "MultiDomainMatrixShowcase.tsx",
  ];
  for (const file of sectionComponents) {
    const compPath = path.join(siteSrcDir, "components", file);
    const compSource = fs.readFileSync(compPath, "utf8");
    assert.match(
      compSource,
      /<section\b[\s\S]{0,400}\bscroll-mt-20\b/,
      `${file} must declare scroll-mt-20 on its <section> to prevent fixed-navbar clipping on hash navigation`
    );
  }

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const tag of preloads) {
      assert.equal(
        /(?:three|gsap)-/i.test(tag),
        false,
        `site/dist/index.html must not eagerly modulepreload three- or gsap- chunks: ${tag}`
      );
    }

    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 42_500,
      `Cycle 12 tightened entry bundle ${entryFiles[0]} must be strictly < 42,500 bytes, got ${entrySize} bytes`
    );
    assert.equal(
      jsFiles.some((f) => /^QuickstartStrip-.*\.js$/i.test(f)),
      true,
      "Expected async QuickstartStrip-*.js chunk in site/dist/assets/"
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 86_000,
    `Cycle 12 docs/index.html must be <= 86,000 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const marker of [
    'id="main-content"',
    'tabindex="-1"',
    'href="#main-content"',
    'id="top"',
    "demo/index.html",
    'id="code-repro-proof"',
    'id="report-artifacts-proof"',
    'id="goldfish-mcp-proof"',
    'id="multidomain-impact-proof"',
  ]) {
    assert.ok(docsHtml.includes(marker), `docs/index.html must preserve "${marker}"`);
  }

  const tokComMatches = [...docsHtml.matchAll(/\.tok-com\s*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(tokComMatches.length > 0, "Expected .tok-com style rule in docs/index.html");
  for (const rule of tokComMatches) {
    assert.equal(/#64748b/i.test(rule), false, `docs/index.html .tok-com must not use #64748b: ${rule}`);
  }
  const inlineSvgs = [...docsHtml.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)].map((m) => m[0]);
  for (const svg of inlineSvgs) {
    assert.equal(/#(?:475569|64748b)/i.test(svg), false, "docs/index.html inline <svg> must not use #475569 or #64748b");
  }

  const docsCopyButtons = [...docsHtml.matchAll(/<button\b[^>]*\bdata-copy-target=["'][^"']+["'][^>]*>/gi)].map(
    (m) => m[0]
  );
  assert.equal(
    docsCopyButtons.length,
    13,
    `Expected exact 13 data-copy-target buttons in docs/index.html, got ${docsCopyButtons.length}`
  );
  for (const btn of docsCopyButtons) {
    assert.match(btn, /\baria-label\s*=/i, `docs/index.html copy button must declare aria-label: ${btn}`);
  }
});

test("Cycle 13 [SHIP-T2M-C5] MCP preview wiring, mcp-protocol-preview.svg a11y/bounds, docs/index.html svg 4 overhang fix, and bundle < 42.5 KB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");

  assert.ok(
    caseCompSource.includes("{selected.badgeLabel}"),
    "CaseStudiesShowcase.tsx must render {selected.badgeLabel} dynamically"
  );
  assert.equal(
    caseCompSource.includes("Preview · feat/team-technical @ 6035893"),
    false,
    "CaseStudiesShowcase.tsx must not hardcode Preview · feat/team-technical @ 6035893"
  );

  assert.ok(appSource.includes('"preview-cycle5-mcp"'), 'App.tsx VALID_CASE_IDS must include "preview-cycle5-mcp"');

  assert.ok(paletteSource.includes("preview-cycle5-mcp"), "CommandPalette.tsx must wire preview-cycle5-mcp");
  assert.ok(paletteSource.includes("copy-compare-mcp"), "CommandPalette.tsx must wire copy-compare-mcp");
  assert.ok(paletteSource.includes("compare --domain mcp"), "CommandPalette.tsx must include compare --domain mcp");

  assert.ok(
    stripSource.includes("mcp-protocol-preview.svg"),
    "VisualArchitectureStrip.tsx must render mcp-protocol-preview.svg"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(
    grid2Matches.length,
    2,
    `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`
  );
  assert.equal(
    /\blg:grid-cols-3\b/.test(stripSource),
    false,
    "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids"
  );
  const mcpImgMatch = stripSource.match(/<img\b[^>]*mcp-protocol-preview\.svg[\s\S]*?\/>/);
  assert.ok(mcpImgMatch, "Expected <img> tag for mcp-protocol-preview.svg in VisualArchitectureStrip.tsx");
  assert.match(mcpImgMatch[0], /\bwidth=\{?\d+\}?/, "mcp-protocol-preview.svg <img> must declare width");
  assert.match(mcpImgMatch[0], /\bheight=\{?\d+\}?/, "mcp-protocol-preview.svg <img> must declare height");
  assert.match(mcpImgMatch[0], /\baspectRatio\s*:/, "mcp-protocol-preview.svg <img> must declare aspectRatio");

  const mcpSvgNorm = fs.readFileSync(path.join(ASSETS_DIR, "mcp-protocol-preview.svg"), "utf8").replace(/\r\n/g, "\n");
  assert.match(mcpSvgNorm, /\bPreview\b/i, "mcp-protocol-preview.svg must declare Preview");
  assert.ok(mcpSvgNorm.includes("feat/team-technical"), "mcp-protocol-preview.svg must cite feat/team-technical");
  assert.ok(mcpSvgNorm.includes("1c6bb6a"), "mcp-protocol-preview.svg must cite 1c6bb6a");
  assert.match(mcpSvgNorm, /viewBox=["']0 0 1120 460["']/, 'mcp-protocol-preview.svg must declare viewBox="0 0 1120 460"');
  assert.match(mcpSvgNorm, /\bwidth=["']1120["']/, 'mcp-protocol-preview.svg must declare width="1120"');
  assert.match(mcpSvgNorm, /\bheight=["']460["']/, 'mcp-protocol-preview.svg must declare height="460"');
  assert.match(mcpSvgNorm, /\brole=["']img["']/, 'mcp-protocol-preview.svg must declare role="img"');
  assert.match(mcpSvgNorm, /<title\b/, "mcp-protocol-preview.svg must declare <title>");
  assert.match(mcpSvgNorm, /<desc\b/, "mcp-protocol-preview.svg must declare <desc>");
  assert.equal(
    /#(?:475569|64748b)/i.test(mcpSvgNorm),
    false,
    "mcp-protocol-preview.svg must not use low-contrast #475569/#64748b"
  );

  const monoTexts = [...mcpSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    monoTexts.length >= 4,
    `Expected >= 4 dense mono column rows in mcp-protocol-preview.svg, got ${monoTexts.length}`
  );
  for (const m of monoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense mono SVG row "${m[2].trim()}" must keep font-size < 8.5 to avoid column overflow, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 86_000,
    `Cycle 13 docs/index.html must stay <= 86,000 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  const stubTextMatch = docsHtml.match(/<text\b([^>]*)>stub · overfit · secrets · tamper<\/text>/);
  assert.ok(stubTextMatch, 'Expected <text> for "stub · overfit · secrets · tamper" in docs/index.html');
  const stubFontSizeMatch = stubTextMatch[1].match(/\bfont-size=["']([0-9.]+)["']/);
  assert.ok(stubFontSizeMatch, 'Expected numeric font-size on "stub · overfit · secrets · tamper" <text>');
  const stubFontSize = Number(stubFontSizeMatch[1]);
  assert.ok(
    Number.isFinite(stubFontSize) && stubFontSize < 9,
    `docs/index.html svg 4 "stub · overfit · secrets · tamper" font-size must be < 9 to prevent 3.6px overhang, got ${stubFontSize}`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 42_500,
      `Cycle 13 entry bundle ${entryFiles[0]} must be strictly < 42,500 bytes, got ${entrySize} bytes`
    );
  }
});

test("Cycle 14 WORKBENCH_TABS mock-lint wiring, api-mock-and-lint-strength.svg a11y/bounds, and bundle < 42.5 KB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const workbenchDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "workbenchData.ts"), "utf8");
  const workbenchCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "ConfigExportWorkbench.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");

  const tabsBlock = workbenchDataSource.match(/export const WORKBENCH_TABS[\s\S]*?\n\];/);
  assert.ok(tabsBlock, "Expected WORKBENCH_TABS in site/src/data/workbenchData.ts");
  const tabIds = [...tabsBlock[0].matchAll(/\bid:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(tabIds.length, 7, `Expected 7 WORKBENCH_TABS entries in workbenchData.ts, got ${tabIds.length}`);
  assert.ok(tabIds.includes("mock-lint"), 'WORKBENCH_TABS must include "mock-lint"');

  const validWorkbenchMatch = appSource.match(/export const VALID_WORKBENCH_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validWorkbenchMatch, "Expected VALID_WORKBENCH_IDS export in site/src/App.tsx");
  const appWorkbenchIds = [...validWorkbenchMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    appWorkbenchIds,
    tabIds,
    "VALID_WORKBENCH_IDS in App.tsx must match 7 WORKBENCH_TABS IDs in workbenchData.ts"
  );

  for (const hook of [
    "workbench-tab-${tab.id}",
    'activeTab === "mock-lint"',
    "workbench-api-format-",
    "workbench-lint-mode-",
  ]) {
    assert.ok(
      workbenchCompSource.includes(hook),
      `ConfigExportWorkbench.tsx must expose/wire "${hook}"`
    );
  }
  assert.match(
    workbenchCompSource,
    /id=\{`workbench-tab-\$\{tab\.id\}`\}[\s\S]*?data-testid=\{`workbench-tab-\$\{tab\.id\}`\}|data-testid=\{`workbench-tab-\$\{tab\.id\}`\}[\s\S]*?id=\{`workbench-tab-\$\{tab\.id\}`\}/,
    "ConfigExportWorkbench.tsx must wire id and data-testid dynamically via workbench-tab-${tab.id}"
  );
  const svgImgMatch = workbenchCompSource.match(/<img\b[^>]*api-mock-and-lint-strength\.svg[\s\S]*?\/>/);
  assert.ok(svgImgMatch, "ConfigExportWorkbench.tsx must embed api-mock-and-lint-strength.svg <img>");
  assert.match(svgImgMatch[0], /\bwidth=\{?\d+\}?/, "api-mock-and-lint-strength.svg <img> must declare width");
  assert.match(svgImgMatch[0], /\bheight=\{?\d+\}?/, "api-mock-and-lint-strength.svg <img> must declare height");
  assert.match(svgImgMatch[0], /\baspectRatio\s*:/, "api-mock-and-lint-strength.svg <img> must declare aspectRatio");

  assert.ok(
    paletteSource.includes('onSelectWorkbenchTab("mock-lint")') || paletteSource.includes("#workbench=mock-lint"),
    'CommandPalette.tsx must wire #workbench=mock-lint / onSelectWorkbenchTab("mock-lint")'
  );
  assert.ok(paletteSource.includes("copy-mock-dry-run"), "CommandPalette.tsx must wire copy-mock-dry-run");
  assert.ok(paletteSource.includes("copy-lint-strength"), "CommandPalette.tsx must wire copy-lint-strength");

  const svgNorm = fs.readFileSync(path.join(ASSETS_DIR, "api-mock-and-lint-strength.svg"), "utf8").replace(/\r\n/g, "\n");
  assert.match(svgNorm, /viewBox=["']0 0 1120 460["']/, 'api-mock-and-lint-strength.svg must declare viewBox="0 0 1120 460"');
  assert.match(svgNorm, /\bwidth=["']1120["']/, 'api-mock-and-lint-strength.svg must declare width="1120"');
  assert.match(svgNorm, /\bheight=["']460["']/, 'api-mock-and-lint-strength.svg must declare height="460"');
  assert.match(svgNorm, /\brole=["']img["']/, 'api-mock-and-lint-strength.svg must declare role="img"');
  assert.match(svgNorm, /<title\b/, "api-mock-and-lint-strength.svg must declare <title>");
  assert.match(svgNorm, /<desc\b/, "api-mock-and-lint-strength.svg must declare <desc>");
  assert.ok(svgNorm.includes("v0.5.0"), "api-mock-and-lint-strength.svg must declare v0.5.0");
  assert.equal(/\bPreview\b/i.test(svgNorm), false, "api-mock-and-lint-strength.svg must not claim Preview");
  assert.equal(
    svgNorm.includes("feat/team-technical"),
    false,
    "api-mock-and-lint-strength.svg must not reference feat/team-technical"
  );
  assert.equal(
    /#(?:475569|64748b)/i.test(svgNorm),
    false,
    "api-mock-and-lint-strength.svg must not use low-contrast #475569/#64748b"
  );

  const monoTexts = [...svgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    monoTexts.length >= 4,
    `Expected >= 4 dense mono column rows in api-mock-and-lint-strength.svg, got ${monoTexts.length}`
  );
  for (const m of monoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense mono SVG row "${m[2].trim()}" must keep font-size < 8.5 to avoid column overflow, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 86_000,
    `Cycle 14 docs/index.html must stay <= 86,000 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 42_500,
      `Cycle 14 entry bundle ${entryFiles[0]} must be strictly < 42,500 bytes, got ${entrySize} bytes`
    );
  }
});

test("Cycle 15 periodic audit: dynamic all-SVG contrast/XSS, 4-column SVG bounds, site/index.html JSON-LD featureList, all-14 section data-testid + a11y toggles/aria-live, and < 40 KiB entry bundle", () => {
  // 1. Dynamically audit every .svg file in assets/ and site/public/ for XSS & #475569/#64748b contrast
  const assetSvgs = walkFiles(ASSETS_DIR, new Set([".svg"]));
  const publicSvgs = walkFiles(SITE_PUBLIC_DIR, new Set([".svg"]));
  assert.ok(assetSvgs.length >= 14, `Expected >= 14 SVGs in assets/, got ${assetSvgs.length}`);
  assert.ok(publicSvgs.length >= 13, `Expected >= 13 SVGs in site/public/, got ${publicSvgs.length}`);

  for (const svgPath of [...assetSvgs, ...publicSvgs]) {
    const rel = path.relative(ROOT, svgPath).replace(/\\/g, "/");
    const svg = fs.readFileSync(svgPath, "utf8");
    assert.match(svg, /<svg\b/i, `${rel} must contain <svg`);
    assert.match(svg, /<\/svg>/i, `${rel} must contain </svg>`);
    assert.equal(/<script\b/i.test(svg), false, `${rel} must not contain <script>`);
    assert.equal(/\bon(?:load|error|click|mouseover|focus)\s*=/i.test(svg), false, `${rel} must not contain inline event handlers`);
    assert.equal(/javascript:/i.test(svg), false, `${rel} must not contain javascript: URIs`);
    assert.equal(/<foreignObject\b/i.test(svg), false, `${rel} must not contain <foreignObject>`);
    assert.equal(
      /<(?:image|use|script)\b[^>]*(?:xlink:href|href|src)\s*=\s*["']https?:/i.test(svg),
      false,
      `${rel} must not reference external http(s) images/scripts`
    );
    assert.equal(/\burl\(\s*["']?https?:/i.test(svg), false, `${rel} must not reference external http(s) CSS url()`);
    assert.equal(
      /(?:^|\s)(?:xlink:href|href)\s*=\s*["']https?:/i.test(svg),
      false,
      `${rel} must not contain external http(s) href/xlink:href`
    );
    const lowContrastMatch = svg.match(/<text\b[^>]*\bfill=["']#(?:475569|64748b)["'][^>]*>/i);
    assert.equal(
      lowContrastMatch?.[0] ?? null,
      null,
      `${rel} must not use low-contrast #475569/#64748b on <text>: ${lowContrastMatch?.[0] ?? ""}`
    );
    for (const commentMatch of svg.matchAll(/<!--([\s\S]*?)-->/g)) {
      const commentBody = commentMatch[1];
      assert.equal(
        commentBody.includes("--"),
        false,
        `${rel} XML comment must not contain "--" (causes XML <parsererror>): <!--${commentBody}-->`
      );
    }
  }

  // 2. Scope dense .mono row font-size < 8.5 strictly to the 4-column 250px-box SVGs + preserve architecture-v05.svg auditedLongRows
  for (const svgName of [
    "goldfish-mcp-loop.svg",
    "multidomain-target-map.svg",
    "mcp-protocol-preview.svg",
    "api-mock-and-lint-strength.svg",
  ]) {
    const svg = fs.readFileSync(path.join(ASSETS_DIR, svgName), "utf8").replace(/\r\n/g, "\n");
    const monoTexts = [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
      const attrs = m[1];
      const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
      const y = yMatch ? Number(yMatch[1]) : 0;
      const plain = m[2].replace(/<[^>]+>/g, "").trim();
      return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
    });
    assert.ok(monoTexts.length >= 4, `Expected >= 4 dense .mono rows in assets/${svgName}, got ${monoTexts.length}`);
    for (const m of monoTexts) {
      const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
      assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row in ${svgName}: ${m[2]}`);
      const fontSize = Number(fontSizeMatch[1]);
      assert.ok(
        Number.isFinite(fontSize) && fontSize < 8.5,
        `Dense .mono row "${m[2].trim()}" in ${svgName} must keep font-size < 8.5, got ${fontSize}`
      );
    }
  }

  const archV05 = fs.readFileSync(path.join(ASSETS_DIR, "architecture-v05.svg"), "utf8").replace(/\r\n/g, "\n");
  const archTextElements = [...archV05.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)];
  for (const rowText of [
    "--no-default-probes · --from-tests",
    "--slice · --affected · watch --smart",
    "exit · JSON · DOM · UI-XML · logcat",
    "SSIM · Layout IoU · Android screencap",
    "stub · overfit · tamper · lint --strength",
    "3x3 heatmap · --runs 2-10 normalize",
  ]) {
    const found = archTextElements.find((m) => m[2].includes(rowText));
    assert.ok(found, `Expected audited row "${rowText}" in assets/architecture-v05.svg`);
    const fontSizeMatch = found[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on "${rowText}" in architecture-v05.svg`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Audited row "${rowText}" in architecture-v05.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  // 3. site/index.html JSON-LD softwareVersion 0.5.0 & non-empty featureList (>= 4)
  const siteHtml = fs.readFileSync(SITE_INDEX_PATH, "utf8");
  const ldMatch = siteHtml.match(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(ldMatch, "site/index.html must include JSON-LD script");
  const parsedLd = JSON.parse(
    ldMatch[1]
      .replace(/__VITE_SITE_URL__/g, "https://nguyenthanhthe.github.io/vibecode-anything/")
      .replace(/__VITE_BASE_PATH__/g, "/vibecode-anything/")
  ) as Record<string, unknown>;
  assert.equal(parsedLd["softwareVersion"], "0.5.0", 'JSON-LD softwareVersion must equal "0.5.0"');
  assert.ok(
    Array.isArray(parsedLd["featureList"]) && parsedLd["featureList"].length >= 4,
    "site/index.html JSON-LD must include a non-empty featureList array (>= 4 entries)"
  );

  // 4. All 14 page sections expose their data-testid
  const siteSrcDir = path.join(SITE_DIR, "src");
  const sectionTestIds: Array<[string, string]> = [
    ["ThreeOracleHero.tsx", "hero-section"],
    ["QuickstartStrip.tsx", "quickstart-section"],
    ["PipelineShowcase.tsx", "pipeline-section"],
    ["VisualArchitectureStrip.tsx", "visual-architecture-strip"],
    ["CaughtCheatingShowcase.tsx", "caught-cheating-section"],
    ["CaseStudiesShowcase.tsx", "case-studies-section"],
    ["OraclePlayground.tsx", "playground-section"],
    ["BenchmarkArena.tsx", "benchmarks-section"],
    ["InteractiveTerminal.tsx", "terminal-section"],
    ["ConfigExportWorkbench.tsx", "workbench-section"],
    ["ReportExplorerShowcase.tsx", "report-explorer-section"],
    ["EcosystemHub.tsx", "ecosystem-section"],
    ["GoldfishMcpShowcase.tsx", "goldfish-loop-section"],
    ["MultiDomainMatrixShowcase.tsx", "multidomain-matrix-section"],
  ];
  for (const [file, testId] of sectionTestIds) {
    const src = fs.readFileSync(path.join(siteSrcDir, "components", file), "utf8");
    assert.ok(
      src.includes(`data-testid="${testId}"`),
      `${file} must expose data-testid="${testId}" on its <section>`
    );
  }

  // 5. Interactive toggle aria-pressed / aria-expanded & copy-enabled aria-live="polite"
  const heroSrc = fs.readFileSync(path.join(siteSrcDir, "components", "ThreeOracleHero.tsx"), "utf8");
  assert.match(
    heroSrc,
    /<button\b[\s\S]{0,400}data-testid="hero-bug-toggle"[\s\S]{0,400}\baria-pressed=\{|\baria-pressed=\{[\s\S]{0,400}data-testid="hero-bug-toggle"/,
    'ThreeOracleHero.tsx hero-bug-toggle must declare aria-pressed'
  );

  const playgroundSrc = fs.readFileSync(path.join(siteSrcDir, "components", "OraclePlayground.tsx"), "utf8");
  for (const toggleId of ["visual-heatmap-toggle", "playground-bug-toggle", "playground-strict-toggle"]) {
    assert.match(
      playgroundSrc,
      new RegExp(`data-testid="${toggleId}"[\\s\\S]{0,400}\\baria-pressed=\\{|\\baria-pressed=\\{[\\s\\S]{0,400}data-testid="${toggleId}"`),
      `OraclePlayground.tsx ${toggleId} must declare aria-pressed`
    );
  }

  const pipelineSrc = fs.readFileSync(path.join(siteSrcDir, "components", "PipelineShowcase.tsx"), "utf8");
  assert.match(
    pipelineSrc,
    /\baria-pressed=\{isActive\}[\s\S]*?\barch-node-\$\{node\.id\}[\s\S]*?\baria-pressed=\{|\barch-node-\$\{node\.id\}[\s\S]*?\baria-pressed=\{/,
    "PipelineShowcase.tsx stage selector buttons and arch-node buttons must declare aria-pressed"
  );

  const cheatSrc = fs.readFileSync(path.join(siteSrcDir, "components", "CaughtCheatingShowcase.tsx"), "utf8");
  assert.match(
    cheatSrc,
    /\baria-expanded=\{showVaultExplainer\}/,
    "CaughtCheatingShowcase.tsx Redacted Vault Shield toggle must declare aria-expanded={showVaultExplainer}"
  );

  for (const liveFile of [
    "ThreeOracleHero.tsx",
    "QuickstartStrip.tsx",
    "CaughtCheatingShowcase.tsx",
    "CaseStudiesShowcase.tsx",
    "OraclePlayground.tsx",
    "BenchmarkArena.tsx",
    "ConfigExportWorkbench.tsx",
    "ReportExplorerShowcase.tsx",
    "EcosystemHub.tsx",
    "GoldfishMcpShowcase.tsx",
    "MultiDomainMatrixShowcase.tsx",
    "CommandPalette.tsx",
  ]) {
    const src = fs.readFileSync(path.join(siteSrcDir, "components", liveFile), "utf8");
    assert.ok(
      src.includes('aria-live="polite"'),
      `${liveFile} must declare aria-live="polite" status announcer for copy feedback`
    );
  }

  // 6. docs/index.html <= 85,500 bytes with 13 copy buttons & entry bundle < 40 KiB (40,960 bytes)
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 15 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  const docsCopyButtons = [...docsHtml.matchAll(/<button\b[^>]*\bdata-copy-target=["'][^"']+["'][^>]*>/gi)];
  assert.equal(docsCopyButtons.length, 13, `Expected exact 13 data-copy-target buttons in docs/index.html, got ${docsCopyButtons.length}`);

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 15 tightened entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 16 [SHIP-T2M-C6] red-team & config argv preview wiring, cycle6-redteam-config-preview.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");

  assert.ok(caseCompSource.includes("2a4951f"), "CaseStudiesShowcase.tsx must reference 2a4951f");
  assert.ok(caseCompSource.includes("Cycle 6"), "CaseStudiesShowcase.tsx must reference Cycle 6");
  assert.ok(caseCompSource.includes("6035893"), "CaseStudiesShowcase.tsx must reference Cycle 3 6035893");
  assert.ok(caseCompSource.includes("1c6bb6a"), "CaseStudiesShowcase.tsx must reference Cycle 5 1c6bb6a");

  const validCaseIdsMatch = appSource.match(/export const VALID_CASE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCaseIdsMatch, "Expected VALID_CASE_IDS in App.tsx");
  const appCaseIds = [...validCaseIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(appCaseIds.length, 10, `Expected 10 VALID_CASE_IDS entries in App.tsx, got ${appCaseIds.length}`);
  assert.ok(
    appCaseIds.includes("preview-cycle6-redteam"),
    'App.tsx VALID_CASE_IDS must include "preview-cycle6-redteam"'
  );

  assert.ok(paletteSource.includes("nav-case-preview-cycle6"), "CommandPalette.tsx must wire nav-case-preview-cycle6");
  assert.ok(paletteSource.includes("preview-cycle6-redteam"), "CommandPalette.tsx must wire preview-cycle6-redteam");
  assert.ok(paletteSource.includes("copy-run-config-preview"), "CommandPalette.tsx must wire copy-run-config-preview");
  assert.ok(
    paletteSource.includes("run --config .vibecode/config.json"),
    "CommandPalette.tsx must include run --config .vibecode/config.json"
  );

  assert.ok(
    stripSource.includes("cycle6-redteam-config-preview.svg"),
    "VisualArchitectureStrip.tsx must render cycle6-redteam-config-preview.svg"
  );
  assert.ok(
    stripSource.includes("[SHIP-T2M-C6]"),
    "VisualArchitectureStrip.tsx must mention [SHIP-T2M-C6]"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(
    grid2Matches.length,
    2,
    `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`
  );
  assert.equal(
    /\blg:grid-cols-3\b/.test(stripSource),
    false,
    "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(
    stripImgTags.length >= 10,
    `Expected >= 10 <img> tags (4 Live + 6 Preview) in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`
  );
  const c6ImgMatch = stripSource.match(/<img\b[^>]*cycle6-redteam-config-preview\.svg[\s\S]*?\/>/);
  assert.ok(c6ImgMatch, "Expected <img> tag for cycle6-redteam-config-preview.svg in VisualArchitectureStrip.tsx");
  assert.match(c6ImgMatch[0], /\bwidth=\{?\d+\}?/, "cycle6-redteam-config-preview.svg <img> must declare width");
  assert.match(c6ImgMatch[0], /\bheight=\{?\d+\}?/, "cycle6-redteam-config-preview.svg <img> must declare height");
  assert.match(c6ImgMatch[0], /\baspectRatio\s*:/, "cycle6-redteam-config-preview.svg <img> must declare aspectRatio");
  assert.match(c6ImgMatch[0], /\bloading=["']lazy["']/, "cycle6-redteam-config-preview.svg <img> must declare loading=\"lazy\"");

  const mcpFigureStart = stripSource.indexOf("Zero-Dep MCP Protocol Differential Engine ([SHIP-T2M-C5])");
  const c6FigureStart = stripSource.indexOf("Cycle 6 Red-Team &amp; Config Argv ([SHIP-T2M-C6])");
  assert.ok(mcpFigureStart !== -1 && c6FigureStart !== -1 && mcpFigureStart < c6FigureStart);
  const mcpFigureSlice = stripSource.slice(Math.max(0, mcpFigureStart - 200), c6FigureStart);
  assert.equal(
    mcpFigureSlice.includes("lg:col-span-2"),
    false,
    "VisualArchitectureStrip.tsx must remove lg:col-span-2 from mcp-protocol-preview.svg figure"
  );

  const assetSvgPath = path.join(ASSETS_DIR, "cycle6-redteam-config-preview.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "cycle6-redteam-config-preview.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/cycle6-redteam-config-preview.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/cycle6-redteam-config-preview.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/cycle6-redteam-config-preview.svg must be byte-identical (LF-normalized) to assets/cycle6-redteam-config-preview.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "cycle6-redteam-config-preview.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/cycle6-redteam-config-preview.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/cycle6-redteam-config-preview.svg must be byte-identical (LF-normalized) to assets/cycle6-redteam-config-preview.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'cycle6-redteam-config-preview.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'cycle6-redteam-config-preview.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'cycle6-redteam-config-preview.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'cycle6-redteam-config-preview.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "cycle6-redteam-config-preview.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "cycle6-redteam-config-preview.svg must declare <desc>");
  assert.match(assetSvgNorm, /\bPreview\b/i, "cycle6-redteam-config-preview.svg must declare Preview");
  assert.ok(assetSvgNorm.includes("feat/team-technical"), "cycle6-redteam-config-preview.svg must cite feat/team-technical");
  assert.ok(assetSvgNorm.includes("2a4951f"), "cycle6-redteam-config-preview.svg must cite 2a4951f");
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "cycle6-redteam-config-preview.svg must not use low-contrast #475569/#64748b"
  );

  const c6MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c6MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in cycle6-redteam-config-preview.svg, got ${c6MonoTexts.length}`
  );
  for (const m of c6MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in cycle6-redteam-config-preview.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 16 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 16 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 17 sdk-plugins workbench wiring, discover-lock-plugin-pipeline.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const workbenchDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "workbenchData.ts"), "utf8");
  const workbenchCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "ConfigExportWorkbench.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");

  const tabsBlock = workbenchDataSource.match(/export const WORKBENCH_TABS[\s\S]*?\n\];/);
  assert.ok(tabsBlock, "Expected WORKBENCH_TABS in site/src/data/workbenchData.ts");
  const tabIds = [...tabsBlock[0].matchAll(/\bid:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(tabIds.length, 7, `Expected 7 WORKBENCH_TABS entries in workbenchData.ts, got ${tabIds.length}`);
  assert.ok(tabIds.includes("sdk-plugins"), 'WORKBENCH_TABS must include "sdk-plugins"');

  const validWorkbenchMatch = appSource.match(/export const VALID_WORKBENCH_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validWorkbenchMatch, "Expected VALID_WORKBENCH_IDS export in site/src/App.tsx");
  const appWorkbenchIds = [...validWorkbenchMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    appWorkbenchIds,
    tabIds,
    "VALID_WORKBENCH_IDS in App.tsx must match 7 WORKBENCH_TABS IDs in workbenchData.ts"
  );
  assert.ok(appWorkbenchIds.includes("sdk-plugins"), 'App.tsx VALID_WORKBENCH_IDS must include "sdk-plugins"');

  for (const hook of [
    "workbench-sdk-scenario-",
    'activeTab === "sdk-plugins"',
    "Copy SDK & CLI",
    "discover-lock-plugin-pipeline.svg",
  ]) {
    assert.ok(
      workbenchCompSource.includes(hook),
      `ConfigExportWorkbench.tsx must expose/wire "${hook}"`
    );
  }
  assert.match(
    workbenchCompSource,
    /activeTab === "sdk-plugins"[\s\S]{0,160}Copy \$\{selectedSdkScenario\.label\} CLI and SDK output/,
    'ConfigExportWorkbench.tsx copy output aria-label must explicitly handle activeTab === "sdk-plugins"'
  );
  const svgImgMatch = workbenchCompSource.match(/<img\b[^>]*discover-lock-plugin-pipeline\.svg[\s\S]*?\/>/);
  assert.ok(svgImgMatch, "ConfigExportWorkbench.tsx must embed discover-lock-plugin-pipeline.svg <img>");
  assert.match(svgImgMatch[0], /\bwidth=\{?1120\}?/, "discover-lock-plugin-pipeline.svg <img> must declare width={1120}");
  assert.match(svgImgMatch[0], /\bheight=\{?460\}?/, "discover-lock-plugin-pipeline.svg <img> must declare height={460}");
  assert.match(svgImgMatch[0], /\baspectRatio\s*:/, "discover-lock-plugin-pipeline.svg <img> must declare aspectRatio");
  assert.match(svgImgMatch[0], /\bloading=["']lazy["']/, 'discover-lock-plugin-pipeline.svg <img> must declare loading="lazy"');

  assert.ok(paletteSource.includes("nav-workbench-sdk-plugins"), "CommandPalette.tsx must wire nav-workbench-sdk-plugins");
  assert.ok(paletteSource.includes("copy-lock-check"), "CommandPalette.tsx must wire copy-lock-check");
  assert.ok(paletteSource.includes("copy-verify-plugin"), "CommandPalette.tsx must wire copy-verify-plugin");

  const assetSvgPath = path.join(ASSETS_DIR, "discover-lock-plugin-pipeline.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "discover-lock-plugin-pipeline.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/discover-lock-plugin-pipeline.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/discover-lock-plugin-pipeline.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/discover-lock-plugin-pipeline.svg must be byte-identical (LF-normalized) to assets/discover-lock-plugin-pipeline.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "discover-lock-plugin-pipeline.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/discover-lock-plugin-pipeline.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/discover-lock-plugin-pipeline.svg must be byte-identical (LF-normalized) to assets/discover-lock-plugin-pipeline.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'discover-lock-plugin-pipeline.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'discover-lock-plugin-pipeline.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'discover-lock-plugin-pipeline.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'discover-lock-plugin-pipeline.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "discover-lock-plugin-pipeline.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "discover-lock-plugin-pipeline.svg must declare <desc>");
  assert.ok(assetSvgNorm.includes("v0.5.0"), "discover-lock-plugin-pipeline.svg must declare v0.5.0");
  assert.equal(/\bPreview\b/i.test(assetSvgNorm), false, "discover-lock-plugin-pipeline.svg must not claim Preview");
  assert.equal(
    assetSvgNorm.includes("feat/team-technical"),
    false,
    "discover-lock-plugin-pipeline.svg must not reference feat/team-technical"
  );
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "discover-lock-plugin-pipeline.svg must not use low-contrast #475569/#64748b"
  );

  const c17MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c17MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in discover-lock-plugin-pipeline.svg, got ${c17MonoTexts.length}`
  );
  for (const m of c17MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in discover-lock-plugin-pipeline.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 17 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    const entryFiles = jsFiles.filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 17 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 18 periodic audit: form-control a11y, non-blocking clipboard & timer cleanup across 12 components, all-16 SVG/dist parity, and < 40 KiB bundle", () => {
  const componentsDir = path.join(SITE_DIR, "src", "components");
  const componentFiles = walkFiles(componentsDir, new Set([".tsx"]));
  assert.ok(componentFiles.length >= 12, `Expected >= 12 TSX components, got ${componentFiles.length}`);

  // 1. Accessible form controls across all site/src/components/*.tsx + CommandPalette a11y
  let formControlCount = 0;
  for (const abs of componentFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    const controls = [
      ...extractJsxOpeningTags(src, "input"),
      ...extractJsxOpeningTags(src, "select"),
      ...extractJsxOpeningTags(src, "textarea"),
    ];
    for (const tag of controls) {
      formControlCount++;
      const hasAriaLabel = /\baria-label(?:ledby)?\s*=/.test(tag);
      const idMatch = tag.match(/\bid=["']([^"']+)["']/);
      const hasMatchingLabel =
        idMatch !== null && new RegExp(`<label\\b[^>]*\\bhtmlFor=["']${idMatch[1]}["']`).test(src);
      assert.ok(
        hasAriaLabel || hasMatchingLabel,
        `${rel} form control must declare aria-label/aria-labelledby or matching <label htmlFor>: ${tag}`
      );
    }
  }
  assert.ok(formControlCount >= 3, `Expected >= 3 form controls audited across components, got ${formControlCount}`);

  const paletteSrc = fs.readFileSync(path.join(componentsDir, "CommandPalette.tsx"), "utf8");
  assert.match(
    paletteSrc,
    /<input\b[\s\S]*?data-testid="command-palette-input"[\s\S]*?aria-label="Filter commands"/,
    'CommandPalette.tsx command-palette-input must declare aria-label="Filter commands"'
  );
  assert.match(
    paletteSrc,
    /aria-current=\{active\s*\?\s*["']true["']\s*:\s*undefined\}/,
    'CommandPalette.tsx item buttons must declare aria-current={active ? "true" : undefined}'
  );

  // 2. Non-blocking clipboard + clearTimeout + useEffect unmount cleanup across all 12 copy-enabled components
  for (const abs of componentFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    assert.equal(
      /\bawait\s+navigator\.clipboard\b/.test(src),
      false,
      `${rel} must never await navigator.clipboard (blocking copy UI/aria-live feedback)`
    );
  }

  const copyComponents: Array<{ file: string; timerRefs: string[] }> = [
    { file: "BenchmarkArena.tsx", timerRefs: ["copyTimerRef"] },
    { file: "CaseStudiesShowcase.tsx", timerRefs: ["copyTimerRef"] },
    { file: "CaughtCheatingShowcase.tsx", timerRefs: ["cmdTimerRef", "linkTimerRef"] },
    { file: "CommandPalette.tsx", timerRefs: ["copyTimerRef"] },
    { file: "ConfigExportWorkbench.tsx", timerRefs: ["keyTimerRef", "linkTimerRef"] },
    { file: "EcosystemHub.tsx", timerRefs: ["copyTimerRef"] },
    { file: "GoldfishMcpShowcase.tsx", timerRefs: ["copyTimerRef"] },
    { file: "MultiDomainMatrixShowcase.tsx", timerRefs: ["copyTimerRef"] },
    { file: "OraclePlayground.tsx", timerRefs: ["copyTimerRef"] },
    { file: "QuickstartStrip.tsx", timerRefs: ["copyTimerRef"] },
    { file: "ReportExplorerShowcase.tsx", timerRefs: ["copyTimerRef"] },
    { file: "ThreeOracleHero.tsx", timerRefs: ["copyTimerRef"] },
  ];
  assert.equal(copyComponents.length, 12, "Expected exact 12 copy-enabled components");
  for (const { file, timerRefs } of copyComponents) {
    const src = fs.readFileSync(path.join(componentsDir, file), "utf8");
    assert.ok(src.includes("navigator.clipboard"), `${file} must wire navigator.clipboard`);
    assert.ok(src.includes("clearTimeout"), `${file} must cancel stale timers via clearTimeout`);
    assert.ok(src.includes("useEffect("), `${file} must clean up pending copy timers on unmount via useEffect`);
    for (const refName of timerRefs) {
      assert.ok(src.includes(refName), `${file} must store copy timer in ${refName}`);
      assert.match(
        src,
        new RegExp(`clearTimeout\\(\\s*${refName}\\.current\\s*\\)`),
        `${file} must call clearTimeout(${refName}.current)`
      );
    }
  }
  const playgroundSrc = fs.readFileSync(path.join(componentsDir, "OraclePlayground.tsx"), "utf8");
  assert.ok(
    playgroundSrc.includes("copyTimerRef") && playgroundSrc.includes("timersRef"),
    "OraclePlayground.tsx must keep copyTimerRef separate from simulation timersRef"
  );

  // 3. Dynamic all-SVG parity, XML comment safety, contrast & site/dist/ mirror check
  const assetSvgs = walkFiles(ASSETS_DIR, new Set([".svg"])).sort();
  const publicSvgs = walkFiles(SITE_PUBLIC_DIR, new Set([".svg"])).sort();
  assert.equal(assetSvgs.length, 22, `Expected 22 SVGs in assets/, got ${assetSvgs.length}`);
  assert.equal(publicSvgs.length, 22, `Expected 22 SVGs in site/public/, got ${publicSvgs.length}`);

  let mirroredCount = 0;
  for (const assetPath of assetSvgs) {
    const name = path.basename(assetPath);
    const pubPath = path.join(SITE_PUBLIC_DIR, name);
    if (fs.existsSync(pubPath)) {
      mirroredCount++;
      assert.equal(
        fs.readFileSync(pubPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(assetPath, "utf8").replace(/\r\n/g, "\n"),
        `site/public/${name} must match assets/${name} byte-for-byte (LF-normalized)`
      );
    }
  }
  assert.equal(mirroredCount, 20, `Expected 20 mirrored SVGs between assets/ and site/public/, got ${mirroredCount}`);

  const distBuilt = fs.existsSync(SITE_DIST_INDEX_PATH);
  for (const svgPath of [...assetSvgs, ...publicSvgs]) {
    const rel = path.relative(ROOT, svgPath).replace(/\\/g, "/");
    const svg = fs.readFileSync(svgPath, "utf8");
    for (const commentMatch of svg.matchAll(/<!--([\s\S]*?)-->/g)) {
      assert.equal(
        commentMatch[1].includes("--"),
        false,
        `${rel} XML comment must not contain "--": <!--${commentMatch[1]}-->`
      );
    }
    const lowContrastText = svg.match(/<text\b[^>]*\bfill=["']#(?:475569|64748b)["'][^>]*>/i);
    assert.equal(
      lowContrastText?.[0] ?? null,
      null,
      `${rel} must not use low-contrast #475569/#64748b on <text>: ${lowContrastText?.[0] ?? ""}`
    );
  }
  if (distBuilt) {
    for (const pubPath of publicSvgs) {
      const name = path.basename(pubPath);
      const distSvgPath = path.join(SITE_DIR, "dist", name);
      assert.equal(fs.existsSync(distSvgPath), true, `Expected site/dist/${name} when built`);
      assert.equal(
        fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(pubPath, "utf8").replace(/\r\n/g, "\n"),
        `site/dist/${name} must match site/public/${name} byte-for-byte (LF-normalized)`
      );
    }
  }

  // 4. Frozen docs/index.html <= 85,500 B & entry JS < 40,960 B (40 KiB) with 0 heavy modulepreloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 18 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  if (distBuilt) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 18 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 18 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 19 watch-import workbench wiring, test-import-watch-smart.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const workbenchDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "workbenchData.ts"), "utf8");
  const workbenchCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "ConfigExportWorkbench.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const terminalSource = fs.readFileSync(path.join(siteSrcDir, "components", "InteractiveTerminal.tsx"), "utf8");

  const tabsBlock = workbenchDataSource.match(/export const WORKBENCH_TABS[\s\S]*?\n\];/);
  assert.ok(tabsBlock, "Expected WORKBENCH_TABS in site/src/data/workbenchData.ts");
  const tabIds = [...tabsBlock[0].matchAll(/\bid:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(tabIds.length, 7, `Expected 7 WORKBENCH_TABS entries in workbenchData.ts, got ${tabIds.length}`);
  assert.ok(tabIds.includes("watch-import"), 'WORKBENCH_TABS must include "watch-import"');

  const validWorkbenchMatch = appSource.match(/export const VALID_WORKBENCH_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validWorkbenchMatch, "Expected VALID_WORKBENCH_IDS export in site/src/App.tsx");
  const appWorkbenchIds = [...validWorkbenchMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    appWorkbenchIds,
    tabIds,
    "VALID_WORKBENCH_IDS in App.tsx must match 7 WORKBENCH_TABS IDs in workbenchData.ts"
  );
  assert.ok(appWorkbenchIds.includes("watch-import"), 'App.tsx VALID_WORKBENCH_IDS must include "watch-import"');

  for (const hook of [
    "workbench-watch-scenario-",
    'activeTab === "watch-import"',
    "Copy Import & Watch",
    "test-import-watch-smart.svg",
  ]) {
    assert.ok(
      workbenchCompSource.includes(hook),
      `ConfigExportWorkbench.tsx must expose/wire "${hook}"`
    );
  }
  assert.match(
    workbenchCompSource,
    /activeTab === "watch-import"[\s\S]{0,160}Copy \$\{selectedWatchScenario\.label\} CLI and SDK output/,
    'ConfigExportWorkbench.tsx copy output aria-label must explicitly handle activeTab === "watch-import"'
  );
  const svgImgMatch = workbenchCompSource.match(/<img\b[^>]*test-import-watch-smart\.svg[\s\S]*?\/>/);
  assert.ok(svgImgMatch, "ConfigExportWorkbench.tsx must embed test-import-watch-smart.svg <img>");
  assert.match(svgImgMatch[0], /\bwidth=\{?1120\}?/, "test-import-watch-smart.svg <img> must declare width={1120}");
  assert.match(svgImgMatch[0], /\bheight=\{?460\}?/, "test-import-watch-smart.svg <img> must declare height={460}");
  assert.match(svgImgMatch[0], /\baspectRatio\s*:/, "test-import-watch-smart.svg <img> must declare aspectRatio");
  assert.match(svgImgMatch[0], /\bloading=["']lazy["']/, 'test-import-watch-smart.svg <img> must declare loading="lazy"');

  assert.ok(paletteSource.includes("nav-workbench-watch-import"), "CommandPalette.tsx must wire nav-workbench-watch-import");
  assert.ok(paletteSource.includes("copy-from-tests"), "CommandPalette.tsx must wire copy-from-tests");
  assert.ok(paletteSource.includes("copy-watch-smart"), "CommandPalette.tsx must wire copy-watch-smart");

  assert.ok(terminalSource.includes("vibecode watch"), "InteractiveTerminal.tsx must handle vibecode watch");
  assert.ok(terminalSource.includes("--from-tests"), "InteractiveTerminal.tsx must handle --from-tests");

  const assetSvgPath = path.join(ASSETS_DIR, "test-import-watch-smart.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "test-import-watch-smart.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/test-import-watch-smart.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/test-import-watch-smart.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/test-import-watch-smart.svg must be byte-identical (LF-normalized) to assets/test-import-watch-smart.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "test-import-watch-smart.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/test-import-watch-smart.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/test-import-watch-smart.svg must be byte-identical (LF-normalized) to assets/test-import-watch-smart.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'test-import-watch-smart.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'test-import-watch-smart.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'test-import-watch-smart.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'test-import-watch-smart.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "test-import-watch-smart.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "test-import-watch-smart.svg must declare <desc>");
  assert.ok(assetSvgNorm.includes("v0.5.0"), "test-import-watch-smart.svg must declare v0.5.0");
  assert.equal(/\bPreview\b/i.test(assetSvgNorm), false, "test-import-watch-smart.svg must not claim Preview");
  assert.equal(
    assetSvgNorm.includes("feat/team-technical"),
    false,
    "test-import-watch-smart.svg must not reference feat/team-technical"
  );
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "test-import-watch-smart.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `test-import-watch-smart.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }

  const c19MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c19MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in test-import-watch-smart.svg, got ${c19MonoTexts.length}`
  );
  for (const m of c19MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in test-import-watch-smart.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 19 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 19 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 19 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 20 codegen-stack workbench wiring, codegen-stack-pipeline.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const workbenchDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "workbenchData.ts"), "utf8");
  const workbenchCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "ConfigExportWorkbench.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const terminalSource = fs.readFileSync(path.join(siteSrcDir, "components", "InteractiveTerminal.tsx"), "utf8");

  const tabsBlock = workbenchDataSource.match(/export const WORKBENCH_TABS[\s\S]*?\n\];/);
  assert.ok(tabsBlock, "Expected WORKBENCH_TABS in site/src/data/workbenchData.ts");
  const tabIds = [...tabsBlock[0].matchAll(/\bid:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(tabIds.length, 7, `Expected 7 WORKBENCH_TABS entries in workbenchData.ts, got ${tabIds.length}`);
  assert.ok(tabIds.includes("codegen-stack"), 'WORKBENCH_TABS must include "codegen-stack"');

  const validWorkbenchMatch = appSource.match(/export const VALID_WORKBENCH_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validWorkbenchMatch, "Expected VALID_WORKBENCH_IDS export in site/src/App.tsx");
  const appWorkbenchIds = [...validWorkbenchMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    appWorkbenchIds,
    tabIds,
    "VALID_WORKBENCH_IDS in App.tsx must match 7 WORKBENCH_TABS IDs in workbenchData.ts"
  );
  assert.ok(appWorkbenchIds.includes("codegen-stack"), 'App.tsx VALID_WORKBENCH_IDS must include "codegen-stack"');

  for (const hook of [
    "workbench-codegen-scenario-",
    'activeTab === "codegen-stack"',
    "Copy Codegen & Load",
    "codegen-stack-pipeline.svg",
  ]) {
    assert.ok(
      workbenchCompSource.includes(hook),
      `ConfigExportWorkbench.tsx must expose/wire "${hook}"`
    );
  }
  assert.match(
    workbenchCompSource,
    /activeTab === "codegen-stack"[\s\S]{0,160}Copy \$\{selectedCodegenScenario\.label\} CLI and SDK output/,
    'ConfigExportWorkbench.tsx copy output aria-label must explicitly handle activeTab === "codegen-stack"'
  );
  const svgImgMatch = workbenchCompSource.match(/<img\b[^>]*codegen-stack-pipeline\.svg[\s\S]*?\/>/);
  assert.ok(svgImgMatch, "ConfigExportWorkbench.tsx must embed codegen-stack-pipeline.svg <img>");
  assert.match(svgImgMatch[0], /\bwidth=\{?1120\}?/, "codegen-stack-pipeline.svg <img> must declare width={1120}");
  assert.match(svgImgMatch[0], /\bheight=\{?460\}?/, "codegen-stack-pipeline.svg <img> must declare height={460}");
  assert.match(svgImgMatch[0], /\baspectRatio\s*:/, "codegen-stack-pipeline.svg <img> must declare aspectRatio");
  assert.match(svgImgMatch[0], /\bloading=["']lazy["']/, 'codegen-stack-pipeline.svg <img> must declare loading="lazy"');

  for (const paletteId of [
    "nav-workbench-codegen-stack",
    "copy-export-client",
    "copy-export-schema",
    "copy-export-load",
    "copy-export-docs",
    "copy-export-server",
  ]) {
    assert.ok(paletteSource.includes(paletteId), `CommandPalette.tsx must wire ${paletteId}`);
  }

  for (const termCmd of [
    "export-client",
    "export-schema",
    "export-server",
    "export-load",
    "export-docs",
  ]) {
    assert.ok(terminalSource.includes(termCmd), `InteractiveTerminal.tsx must handle ${termCmd}`);
  }

  const assetSvgPath = path.join(ASSETS_DIR, "codegen-stack-pipeline.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "codegen-stack-pipeline.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/codegen-stack-pipeline.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/codegen-stack-pipeline.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/codegen-stack-pipeline.svg must be byte-identical (LF-normalized) to assets/codegen-stack-pipeline.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "codegen-stack-pipeline.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/codegen-stack-pipeline.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/codegen-stack-pipeline.svg must be byte-identical (LF-normalized) to assets/codegen-stack-pipeline.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'codegen-stack-pipeline.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'codegen-stack-pipeline.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'codegen-stack-pipeline.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'codegen-stack-pipeline.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "codegen-stack-pipeline.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "codegen-stack-pipeline.svg must declare <desc>");
  assert.ok(assetSvgNorm.includes("v0.5.0"), "codegen-stack-pipeline.svg must declare v0.5.0");
  assert.equal(/\bPreview\b/i.test(assetSvgNorm), false, "codegen-stack-pipeline.svg must not claim Preview");
  assert.equal(
    assetSvgNorm.includes("feat/team-technical"),
    false,
    "codegen-stack-pipeline.svg must not reference feat/team-technical"
  );
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "codegen-stack-pipeline.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `codegen-stack-pipeline.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }

  const c20MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c20MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in codegen-stack-pipeline.svg, got ${c20MonoTexts.length}`
  );
  for (const m of c20MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in codegen-stack-pipeline.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 20 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 20 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 20 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 21 periodic audit: button type=, target=_blank rel=noopener noreferrer, inline svg a11y, CaughtCheating tablist, JSON-LD featureList, all-18 SVG parity, and < 40 KiB bundle", () => {
  const componentsDir = path.join(SITE_DIR, "src", "components");
  const componentFiles = walkFiles(componentsDir, new Set([".tsx"]));
  assert.ok(componentFiles.length >= 12, `Expected >= 12 TSX components, got ${componentFiles.length}`);

  // 1. Every <button> declares type=, every <a target="_blank"> declares rel="noopener noreferrer", every inline <svg> declares aria-hidden or role
  let buttonCount = 0;
  let blankLinkCount = 0;
  let inlineSvgCount = 0;
  for (const abs of componentFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");

    for (const btnTag of extractJsxOpeningTags(src, "button")) {
      buttonCount++;
      assert.match(
        btnTag,
        /\btype\s*=/,
        `${rel} <button> must declare explicit type= attribute: ${btnTag}`
      );
    }

    for (const anchorTag of extractJsxOpeningTags(src, "a")) {
      if (!/\btarget=["']_blank["']/.test(anchorTag)) continue;
      blankLinkCount++;
      const relMatch = anchorTag.match(/\brel=["']([^"']*)["']/);
      assert.ok(
        relMatch && /\bnoopener\b/.test(relMatch[1]) && /\bnoreferrer\b/.test(relMatch[1]),
        `${rel} <a target="_blank"> must declare rel with both noopener and noreferrer: ${anchorTag}`
      );
    }

    for (const svgTag of extractJsxOpeningTags(src, "svg")) {
      inlineSvgCount++;
      assert.match(
        svgTag,
        /\b(?:aria-hidden|role)\s*=/,
        `${rel} inline <svg> must declare aria-hidden or role: ${svgTag}`
      );
    }
  }
  assert.ok(buttonCount >= 10, `Expected >= 10 <button> tags audited across components, got ${buttonCount}`);
  assert.ok(blankLinkCount >= 3, `Expected >= 3 <a target="_blank"> links audited across components, got ${blankLinkCount}`);
  assert.ok(inlineSvgCount >= 7, `Expected >= 7 inline <svg> elements audited across components, got ${inlineSvgCount}`);

  // Explicit OraclePlayground.tsx decorative mockup + ParityGauge assertions
  const playgroundSrc = fs.readFileSync(path.join(componentsDir, "OraclePlayground.tsx"), "utf8");
  const playgroundMockupSvgs = extractJsxOpeningTags(playgroundSrc, "svg").filter((tag) =>
    tag.includes('viewBox="0 0 640 260"')
  );
  assert.equal(playgroundMockupSvgs.length, 6, `Expected 6 640x260 mockup <svg> elements in OraclePlayground.tsx, got ${playgroundMockupSvgs.length}`);
  for (const tag of playgroundMockupSvgs) {
    assert.match(tag, /\baria-hidden=["']true["']/, `OraclePlayground.tsx decorative 640x260 <svg> must declare aria-hidden="true": ${tag}`);
  }
  const gaugeSvg = extractJsxOpeningTags(playgroundSrc, "svg").find((tag) =>
    tag.includes('viewBox="0 0 110 110"')
  );
  assert.ok(gaugeSvg, 'Expected ParityGauge <svg viewBox="0 0 110 110"> in OraclePlayground.tsx');
  assert.match(gaugeSvg, /\brole=["']img["']/, `OraclePlayground.tsx ParityGauge <svg> must declare role="img": ${gaugeSvg}`);

  // Explicit CaughtCheatingShowcase.tsx tablist & hook preservation assertions
  const cheatSrc = fs.readFileSync(path.join(componentsDir, "CaughtCheatingShowcase.tsx"), "utf8");
  for (const requiredHook of [
    "cheat-case-${item.id}",
    "aria-expanded={showVaultExplainer}",
    'role="tablist"',
    'role="tab"',
    'role="tabpanel"',
    'id="cheat-panel"',
    "tabIndex={0}",
    "aria-selected={active}",
    'aria-controls="cheat-panel"',
    "aria-labelledby={`cheat-tab-${selected.id}`}",
  ]) {
    assert.ok(
      cheatSrc.includes(requiredHook),
      `CaughtCheatingShowcase.tsx must include "${requiredHook}"`
    );
  }

  // 2. site/index.html JSON-LD SoftwareApplication featureList & softwareVersion === "0.5.0"
  const siteHtml = fs.readFileSync(SITE_INDEX_PATH, "utf8");
  const ldMatch = siteHtml.match(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(ldMatch, "site/index.html must include <script type=\"application/ld+json\">");
  const parsedLd = JSON.parse(
    ldMatch[1]
      .replace(/__VITE_SITE_URL__/g, "https://nguyenthanhthe.github.io/vibecode-anything/")
      .replace(/__VITE_BASE_PATH__/g, "/vibecode-anything/")
  ) as Record<string, unknown>;
  assert.equal(parsedLd["softwareVersion"], "0.5.0", 'site/index.html JSON-LD softwareVersion must be "0.5.0"');
  const featureList = parsedLd["featureList"];
  assert.ok(
    Array.isArray(featureList) && featureList.length >= 4,
    "site/index.html JSON-LD must include a non-empty featureList array (>= 4 entries)"
  );
  const exporterFeature = String(featureList[2] ?? "");
  assert.ok(
    exporterFeature.includes("llms.txt") && exporterFeature.includes("servers"),
    `site/index.html JSON-LD featureList[2] must mention llms.txt and servers, got "${exporterFeature}"`
  );

  // 3. Dynamic all-SVG parity (including site/public/og-image.svg + mirrored SVGs), contrast, XML comments & XSS safety
  const assetSvgs = walkFiles(ASSETS_DIR, new Set([".svg"])).sort();
  const publicSvgs = walkFiles(SITE_PUBLIC_DIR, new Set([".svg"])).sort();
  assert.equal(assetSvgs.length, 22, `Expected 22 SVGs in assets/, got ${assetSvgs.length}`);
  assert.equal(publicSvgs.length, 22, `Expected 22 SVGs in site/public/, got ${publicSvgs.length}`);
  assert.equal(
    fs.existsSync(path.join(SITE_PUBLIC_DIR, "og-image.svg")),
    true,
    "Expected site/public/og-image.svg to exist"
  );

  let mirroredCount = 0;
  for (const assetPath of assetSvgs) {
    const name = path.basename(assetPath);
    const pubPath = path.join(SITE_PUBLIC_DIR, name);
    if (fs.existsSync(pubPath)) {
      mirroredCount++;
      assert.equal(
        fs.readFileSync(pubPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(assetPath, "utf8").replace(/\r\n/g, "\n"),
        `site/public/${name} must match assets/${name} byte-for-byte (LF-normalized)`
      );
    }
  }
  assert.equal(mirroredCount, 20, `Expected 20 mirrored SVGs between assets/ and site/public/, got ${mirroredCount}`);

  const distBuilt = fs.existsSync(SITE_DIST_INDEX_PATH);
  for (const svgPath of [...assetSvgs, ...publicSvgs]) {
    const rel = path.relative(ROOT, svgPath).replace(/\\/g, "/");
    const svg = fs.readFileSync(svgPath, "utf8");
    assert.match(svg, /<svg\b/i, `${rel} must contain <svg`);
    assert.match(svg, /<\/svg>/i, `${rel} must contain </svg>`);
    assert.equal(/<script\b/i.test(svg), false, `${rel} must not contain <script>`);
    assert.equal(/\bon(?:load|error|click|mouseover|focus)\s*=/i.test(svg), false, `${rel} must not contain inline event handlers`);
    assert.equal(/javascript:/i.test(svg), false, `${rel} must not contain javascript: URIs`);
    assert.equal(/<foreignObject\b/i.test(svg), false, `${rel} must not contain <foreignObject>`);
    assert.equal(
      /(?:xlink:href|href|src)\s*=\s*["']https?:/i.test(svg),
      false,
      `${rel} must not reference external http(s) URLs`
    );
    for (const commentMatch of svg.matchAll(/<!--([\s\S]*?)-->/g)) {
      assert.equal(
        commentMatch[1].includes("--"),
        false,
        `${rel} XML comment must not contain "--": <!--${commentMatch[1]}-->`
      );
    }
    const lowContrastText = svg.match(/<text\b[^>]*\bfill=["']#(?:475569|64748b)["'][^>]*>/i);
    assert.equal(
      lowContrastText?.[0] ?? null,
      null,
      `${rel} must not use low-contrast #475569/#64748b on <text>: ${lowContrastText?.[0] ?? ""}`
    );
  }
  if (distBuilt) {
    for (const pubPath of publicSvgs) {
      const name = path.basename(pubPath);
      const distSvgPath = path.join(SITE_DIR, "dist", name);
      assert.equal(fs.existsSync(distSvgPath), true, `Expected site/dist/${name} when built`);
      assert.equal(
        fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(pubPath, "utf8").replace(/\r\n/g, "\n"),
        `site/dist/${name} must match site/public/${name} byte-for-byte (LF-normalized)`
      );
    }
  }

  // 4. Frozen docs/index.html <= 85,500 B & entry JS < 40,960 B (40 KiB) with 0 heavy preloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 21 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  if (distBuilt) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 21 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 21 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 22 [SHIP-T2M-C7] preview-cycle7-stream wiring, stream-ws-differential-preview.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "caseStudiesData.ts"), "utf8");
  const caseCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");

  const validCaseIdsMatch = appSource.match(/export const VALID_CASE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCaseIdsMatch, "Expected VALID_CASE_IDS in App.tsx");
  const appCaseIds = [...validCaseIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(appCaseIds.length, 10, `Expected 10 VALID_CASE_IDS entries in App.tsx, got ${appCaseIds.length}`);
  assert.ok(appCaseIds.includes("preview-cycle7-stream"), 'App.tsx VALID_CASE_IDS must include "preview-cycle7-stream"');

  const caseDataBlock = caseDataSource.match(/export const CASE_STUDIES:\s*CaseStudyItem\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(caseDataBlock, "Expected CASE_STUDIES export in site/src/data/caseStudiesData.ts");
  const dataCaseIds = [...caseDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(dataCaseIds.length, 10, `Expected 10 CASE_STUDIES entries in caseStudiesData.ts, got ${dataCaseIds.length}`);
  assert.deepEqual(appCaseIds, dataCaseIds, "VALID_CASE_IDS in App.tsx must match CASE_STUDIES IDs in caseStudiesData.ts");

  assert.ok(caseCompSource.includes("3f9767f"), "CaseStudiesShowcase.tsx must reference 3f9767f");
  assert.ok(caseCompSource.includes("Cycle 7"), "CaseStudiesShowcase.tsx must reference Cycle 7");

  for (const paletteToken of [
    "nav-case-preview-cycle7",
    "preview-cycle7-stream",
    "copy-compare-stream-preview",
    "copy-mock-strict-query-preview",
    "compare --domain stream",
    "mock --port 0 --strict-query",
  ]) {
    assert.ok(paletteSource.includes(paletteToken), `CommandPalette.tsx must wire "${paletteToken}"`);
  }

  assert.ok(
    stripSource.includes("stream-ws-differential-preview.svg"),
    "VisualArchitectureStrip.tsx must render stream-ws-differential-preview.svg"
  );
  assert.ok(
    stripSource.includes("[SHIP-T2M-C7]"),
    "VisualArchitectureStrip.tsx must mention [SHIP-T2M-C7]"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(
    grid2Matches.length,
    2,
    `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`
  );
  assert.equal(
    /\blg:grid-cols-3\b/.test(stripSource),
    false,
    "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids"
  );
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(
    stripImgTags.length >= 11,
    `Expected >= 11 <img> tags (4 Live + 7 Preview) in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`
  );
  const c7ImgMatch = stripSource.match(/<img\b[^>]*stream-ws-differential-preview\.svg[\s\S]*?\/>/);
  assert.ok(c7ImgMatch, "Expected <img> tag for stream-ws-differential-preview.svg in VisualArchitectureStrip.tsx");
  assert.match(c7ImgMatch[0], /\bwidth=\{?1120\}?/, "stream-ws-differential-preview.svg <img> must declare width={1120}");
  assert.match(c7ImgMatch[0], /\bheight=\{?460\}?/, "stream-ws-differential-preview.svg <img> must declare height={460}");
  assert.match(c7ImgMatch[0], /\baspectRatio\s*:/, "stream-ws-differential-preview.svg <img> must declare aspectRatio");
  assert.match(c7ImgMatch[0], /\bloading=["']lazy["']/, 'stream-ws-differential-preview.svg <img> must declare loading="lazy"');

  const mcpFigureStart = stripSource.indexOf("Zero-Dep MCP Protocol Differential Engine ([SHIP-T2M-C5])");
  const c6FigureStart = stripSource.indexOf("Cycle 6 Red-Team &amp; Config Argv ([SHIP-T2M-C6])");
  assert.ok(mcpFigureStart !== -1 && c6FigureStart !== -1 && mcpFigureStart < c6FigureStart);
  const mcpFigureSlice = stripSource.slice(Math.max(0, mcpFigureStart - 200), c6FigureStart);
  assert.equal(
    mcpFigureSlice.includes("lg:col-span-2"),
    false,
    "VisualArchitectureStrip.tsx must keep mcp-protocol-preview.svg figure without lg:col-span-2"
  );

  const assetSvgPath = path.join(ASSETS_DIR, "stream-ws-differential-preview.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "stream-ws-differential-preview.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/stream-ws-differential-preview.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/stream-ws-differential-preview.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/stream-ws-differential-preview.svg must be byte-identical (LF-normalized) to assets/stream-ws-differential-preview.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "stream-ws-differential-preview.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/stream-ws-differential-preview.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/stream-ws-differential-preview.svg must be byte-identical (LF-normalized) to assets/stream-ws-differential-preview.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'stream-ws-differential-preview.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'stream-ws-differential-preview.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'stream-ws-differential-preview.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'stream-ws-differential-preview.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "stream-ws-differential-preview.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "stream-ws-differential-preview.svg must declare <desc>");
  assert.match(assetSvgNorm, /\bPreview\b/i, "stream-ws-differential-preview.svg must declare Preview");
  assert.ok(assetSvgNorm.includes("feat/team-technical"), "stream-ws-differential-preview.svg must reference feat/team-technical");
  assert.ok(assetSvgNorm.includes("3f9767f"), "stream-ws-differential-preview.svg must reference 3f9767f");
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "stream-ws-differential-preview.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `stream-ws-differential-preview.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }

  const c22MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c22MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in stream-ws-differential-preview.svg, got ${c22MonoTexts.length}`
  );
  for (const m of c22MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in stream-ws-differential-preview.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 22 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 22 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 22 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 23 [MKT-C23] ex-reskin-wcag wiring, OraclePlayground 3x3 spatial heatmap & WCAG pill, reskin-wcag-spatial-proof.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "caseStudiesData.ts"), "utf8");
  const caseCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx"), "utf8");
  const playgroundSource = fs.readFileSync(path.join(siteSrcDir, "components", "OraclePlayground.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");

  // 1. VALID_CASE_IDS (10) === CASE_STUDIES IDs (10), including "ex-reskin-wcag"
  const validCaseIdsMatch = appSource.match(/export const VALID_CASE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCaseIdsMatch, "Expected VALID_CASE_IDS in App.tsx");
  const appCaseIds = [...validCaseIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(appCaseIds.length, 10, `Expected 10 VALID_CASE_IDS entries in App.tsx, got ${appCaseIds.length}`);
  assert.ok(appCaseIds.includes("ex-reskin-wcag"), 'App.tsx VALID_CASE_IDS must include "ex-reskin-wcag"');

  const caseDataBlock = caseDataSource.match(/export const CASE_STUDIES:\s*CaseStudyItem\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(caseDataBlock, "Expected CASE_STUDIES export in site/src/data/caseStudiesData.ts");
  const dataCaseIds = [...caseDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(dataCaseIds.length, 10, `Expected 10 CASE_STUDIES entries in caseStudiesData.ts, got ${dataCaseIds.length}`);
  assert.deepEqual(appCaseIds, dataCaseIds, "VALID_CASE_IDS in App.tsx must match CASE_STUDIES IDs in caseStudiesData.ts");

  assert.match(caseCompSource, /\bfive\s+live\b/i, "CaseStudiesShowcase.tsx must reference five live origin/master examples");
  assert.ok(
    caseCompSource.includes("CASE_STUDIES.map") && caseCompSource.includes("case-study-tab-"),
    "CaseStudiesShowcase.tsx must render CASE_STUDIES tabs including ex-reskin-wcag"
  );

  // 2. OraclePlayground.tsx 3x3 spatial heatmap, WCAG pill, diagnose callout, and preserved SVG invariants
  for (const playgroundToken of [
    "visual-spatial-grid",
    "visual-spatial-cell-",
    "visual-wcag-pill",
    "visual-diagnose-callout",
    "COLOR_CONTRAST_FAIL",
    "LAYOUT_SHIFT",
    "top-left",
    "top-center",
    "top-right",
    "middle-left",
    "middle-center",
    "middle-right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
  ]) {
    assert.ok(playgroundSource.includes(playgroundToken), `OraclePlayground.tsx must expose "${playgroundToken}"`);
  }
  const stage640Svgs = [...playgroundSource.matchAll(/<svg\b[^>]*viewBox=["']0 0 640 260["'][^>]*>/g)].map((m) => m[0]);
  assert.equal(stage640Svgs.length, 6, `Expected 6 640x260 mockup SVGs in OraclePlayground.tsx, got ${stage640Svgs.length}`);
  for (const svgTag of stage640Svgs) {
    assert.match(svgTag, /\baria-hidden=["']true["']/, `640x260 mockup SVG must declare aria-hidden="true": ${svgTag}`);
  }
  const gaugeSvgs = [...playgroundSource.matchAll(/<svg\b[^>]*viewBox=["']0 0 110 110["'][^>]*>/g)].map((m) => m[0]);
  assert.equal(gaugeSvgs.length, 1, `Expected 1 110x110 ParityGauge SVG in OraclePlayground.tsx, got ${gaugeSvgs.length}`);
  assert.match(gaugeSvgs[0], /\brole=["']img["']/, `110x110 ParityGauge SVG must declare role="img": ${gaugeSvgs[0]}`);

  // 3. CommandPalette.tsx wiring
  for (const paletteToken of [
    "nav-case-ex-reskin-wcag",
    "ex-reskin-wcag",
    "copy-reskin-wcag-verify",
    "copy-diagnose-brief-reskin",
  ]) {
    assert.ok(paletteSource.includes(paletteToken), `CommandPalette.tsx must wire "${paletteToken}"`);
  }

  // 4. VisualArchitectureStrip.tsx renders reskin-wcag-spatial-proof.svg + 12 <img> tags + 2 lg:grid-cols-2 + 0 lg:grid-cols-3
  assert.ok(
    stripSource.includes("reskin-wcag-spatial-proof.svg"),
    "VisualArchitectureStrip.tsx must render reskin-wcag-spatial-proof.svg"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(grid2Matches.length, 2, `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`);
  assert.equal(/\blg:grid-cols-3\b/.test(stripSource), false, "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids");
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.equal(
    stripImgTags.length,
    14,
    `Expected exact 14 <img> tags (6 Live + 8 Preview) in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`
  );
  const c23ImgMatch = stripSource.match(/<img\b[^>]*reskin-wcag-spatial-proof\.svg[\s\S]*?\/>/);
  assert.ok(c23ImgMatch, "Expected <img> tag for reskin-wcag-spatial-proof.svg in VisualArchitectureStrip.tsx");
  assert.match(c23ImgMatch[0], /\bwidth=\{?1120\}?/, "reskin-wcag-spatial-proof.svg <img> must declare width={1120}");
  assert.match(c23ImgMatch[0], /\bheight=\{?460\}?/, "reskin-wcag-spatial-proof.svg <img> must declare height={460}");
  assert.match(c23ImgMatch[0], /\baspectRatio\s*:/, "reskin-wcag-spatial-proof.svg <img> must declare aspectRatio");
  assert.match(c23ImgMatch[0], /\bloading=["']lazy["']/, 'reskin-wcag-spatial-proof.svg <img> must declare loading="lazy"');

  // 5. reskin-wcag-spatial-proof.svg parity, metadata, zero Preview/low-contrast/XML--, and dense .mono font-size < 8.5
  const assetSvgPath = path.join(ASSETS_DIR, "reskin-wcag-spatial-proof.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "reskin-wcag-spatial-proof.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/reskin-wcag-spatial-proof.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/reskin-wcag-spatial-proof.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/reskin-wcag-spatial-proof.svg must be byte-identical (LF-normalized) to assets/reskin-wcag-spatial-proof.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "reskin-wcag-spatial-proof.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/reskin-wcag-spatial-proof.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/reskin-wcag-spatial-proof.svg must be byte-identical (LF-normalized) to assets/reskin-wcag-spatial-proof.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'reskin-wcag-spatial-proof.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'reskin-wcag-spatial-proof.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'reskin-wcag-spatial-proof.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'reskin-wcag-spatial-proof.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "reskin-wcag-spatial-proof.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "reskin-wcag-spatial-proof.svg must declare <desc>");
  assert.ok(assetSvgNorm.includes("v0.5.0"), "reskin-wcag-spatial-proof.svg must reference v0.5.0");
  assert.equal(/\bPreview\b/i.test(assetSvgNorm), false, "reskin-wcag-spatial-proof.svg must not contain Preview");
  assert.equal(assetSvgNorm.includes("feat/team-technical"), false, "reskin-wcag-spatial-proof.svg must not contain feat/team-technical");
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "reskin-wcag-spatial-proof.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `reskin-wcag-spatial-proof.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }

  const c23MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c23MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in reskin-wcag-spatial-proof.svg, got ${c23MonoTexts.length}`
  );
  for (const m of c23MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in reskin-wcag-spatial-proof.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  // 6. docs/index.html <= 85,500 B & entry JS < 40,960 B with 0 heavy modulepreloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 23 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 23 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 23 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 24 periodic audit: all 8 tablists static aria-controls + tabIndex={0}, WebGLErrorBoundary ARIA role separation, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const componentsDir = path.join(SITE_DIR, "src", "components");

  // 1. All 9 tabbed showcase components use static aria-controls matching role="tabpanel" id + tabIndex={0}
  const tabbedComponents: Array<{ file: string; panelId: string }> = [
    { file: "CaughtCheatingShowcase.tsx", panelId: "cheat-panel" },
    { file: "CaseStudiesShowcase.tsx", panelId: "case-panel" },
    { file: "ReportExplorerShowcase.tsx", panelId: "report-panel" },
    { file: "OraclePlayground.tsx", panelId: "playground-panel" },
    { file: "ConfigExportWorkbench.tsx", panelId: "workbench-panel" },
    { file: "EcosystemHub.tsx", panelId: "ecosystem-panel" },
    { file: "GoldfishMcpShowcase.tsx", panelId: "goldfish-loop-panel" },
    { file: "MultiDomainMatrixShowcase.tsx", panelId: "multidomain-matrix-panel" },
    { file: "ComparisonMatrixShowcase.tsx", panelId: "comparison-panel" },
  ];

  for (const { file, panelId } of tabbedComponents) {
    const src = fs.readFileSync(path.join(componentsDir, file), "utf8");
    assert.ok(src.includes('role="tablist"'), `${file} must declare role="tablist"`);
    assert.ok(src.includes('role="tab"'), `${file} must declare role="tab"`);
    assert.ok(src.includes('role="tabpanel"'), `${file} must declare role="tabpanel"`);
    assert.equal(
      /\baria-controls=\{/.test(src),
      false,
      `${file} must not use dynamic template aria-controls={...}`
    );

    const tabButtons = extractJsxOpeningTags(src, "button").filter((tag) =>
      /\brole=["']tab["']/.test(tag)
    );
    assert.ok(tabButtons.length >= 1, `${file} must contain >= 1 role="tab" button`);
    for (const btnTag of tabButtons) {
      assert.match(
        btnTag,
        new RegExp(`\\baria-controls=["']${panelId}["']`),
        `${file} role="tab" button must declare static aria-controls="${panelId}": ${btnTag}`
      );
    }

    const tabPanels = extractJsxOpeningTags(src, "div").filter((tag) =>
      /\brole=["']tabpanel["']/.test(tag)
    );
    assert.equal(tabPanels.length, 1, `${file} must contain exactly 1 role="tabpanel" div, got ${tabPanels.length}`);
    assert.match(
      tabPanels[0],
      new RegExp(`\\bid=["']${panelId}["']`),
      `${file} role="tabpanel" must declare static id="${panelId}": ${tabPanels[0]}`
    );
    assert.match(
      tabPanels[0],
      /\btabIndex=\{0\}/,
      `${file} role="tabpanel" must declare tabIndex={0}: ${tabPanels[0]}`
    );
  }

  // 2. WebGLErrorBoundary.tsx ARIA role separation (no role="img" + aria-hidden="true" on same <svg>)
  const boundarySrc = fs.readFileSync(path.join(componentsDir, "WebGLErrorBoundary.tsx"), "utf8");
  const boundarySvgs = extractJsxOpeningTags(boundarySrc, "svg");
  assert.ok(boundarySvgs.length >= 1, "Expected >= 1 <svg> in WebGLErrorBoundary.tsx");
  for (const svgTag of boundarySvgs) {
    assert.equal(
      /\brole=["']img["']/.test(svgTag) && /\baria-hidden=["']true["']/.test(svgTag),
      false,
      `WebGLErrorBoundary.tsx <svg> must not combine role="img" with aria-hidden="true": ${svgTag}`
    );
  }
  const fallbackSvg = boundarySvgs.find((tag) => tag.includes('viewBox="0 0 1200 760"'));
  assert.ok(fallbackSvg, 'Expected <svg viewBox="0 0 1200 760"> in WebGLErrorBoundary.tsx');
  assert.match(fallbackSvg, /\baria-hidden=["']true["']/, "Fallback <svg> must declare aria-hidden=\"true\"");
  assert.equal(/\brole=["']img["']/.test(fallbackSvg), false, "Fallback <svg> must not declare role=\"img\"");

  const fallbackDiv = extractJsxOpeningTags(boundarySrc, "div").find((tag) =>
    tag.includes('data-testid="hero-svg-fallback"')
  );
  assert.ok(fallbackDiv, 'Expected <div data-testid="hero-svg-fallback"> in WebGLErrorBoundary.tsx');
  assert.match(fallbackDiv, /\brole=["']img["']/, 'hero-svg-fallback <div> must declare role="img"');
  assert.match(fallbackDiv, /\baria-label\s*=/, "hero-svg-fallback <div> must declare aria-label");

  // 3. docs/index.html <= 85,500 B & entry JS < 40,960 B with 0 heavy modulepreloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 24 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 24 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 24 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 25 [SHIP-T2M-C8] preview-cycle8-webhook-poll wiring, async-webhook-poll-preview.svg a11y/bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const caseDataSource = fs.readFileSync(path.join(siteSrcDir, "data", "caseStudiesData.ts"), "utf8");
  const caseCompSource = fs.readFileSync(path.join(siteSrcDir, "components", "CaseStudiesShowcase.tsx"), "utf8");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");

  // 1. VALID_CASE_IDS (10) === CASE_STUDIES IDs (10), including "preview-cycle8-webhook-poll"
  const validCaseIdsMatch = appSource.match(/export const VALID_CASE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCaseIdsMatch, "Expected VALID_CASE_IDS in App.tsx");
  const appCaseIds = [...validCaseIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(appCaseIds.length, 10, `Expected 10 VALID_CASE_IDS entries in App.tsx, got ${appCaseIds.length}`);
  assert.ok(
    appCaseIds.includes("preview-cycle8-webhook-poll"),
    'App.tsx VALID_CASE_IDS must include "preview-cycle8-webhook-poll"'
  );

  const caseDataBlock = caseDataSource.match(/export const CASE_STUDIES:\s*CaseStudyItem\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(caseDataBlock, "Expected CASE_STUDIES export in site/src/data/caseStudiesData.ts");
  const dataCaseIds = [...caseDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(dataCaseIds.length, 10, `Expected 10 CASE_STUDIES entries in caseStudiesData.ts, got ${dataCaseIds.length}`);
  assert.deepEqual(appCaseIds, dataCaseIds, "VALID_CASE_IDS in App.tsx must match CASE_STUDIES IDs in caseStudiesData.ts");

  assert.match(
    caseCompSource,
    /five[\s\S]{0,80}Preview/i,
    "CaseStudiesShowcase.tsx must reference five Preview walkthroughs"
  );
  assert.ok(caseCompSource.includes("Cycle 8"), "CaseStudiesShowcase.tsx must reference Cycle 8");
  assert.ok(caseCompSource.includes("0b830f7"), "CaseStudiesShowcase.tsx must reference 0b830f7");
  assert.ok(caseCompSource.includes("1324/1325"), "CaseStudiesShowcase.tsx must reference 1324/1325");
  assert.ok(
    caseCompSource.includes('id="case-panel"') && caseCompSource.includes("tabIndex={0}"),
    "CaseStudiesShowcase.tsx must keep static id=\"case-panel\" and tabIndex={0}"
  );

  // 2. CommandPalette.tsx wiring
  for (const paletteToken of [
    "nav-case-preview-cycle8",
    "preview-cycle8-webhook-poll",
    "copy-ingest-flow-preview",
    "copy-diff-with-preview",
    "copy-verify-fsdiff-preview",
  ]) {
    assert.ok(paletteSource.includes(paletteToken), `CommandPalette.tsx must wire "${paletteToken}"`);
  }

  // 3. VisualArchitectureStrip.tsx renders async-webhook-poll-preview.svg + 13 <img> tags + 2 lg:grid-cols-2 + 0 lg:grid-cols-3 + removes lg:col-span-2 from stream-ws-differential-preview.svg
  assert.ok(
    stripSource.includes("async-webhook-poll-preview.svg"),
    "VisualArchitectureStrip.tsx must render async-webhook-poll-preview.svg"
  );
  assert.ok(
    stripSource.includes("[SHIP-T2M-C8]"),
    "VisualArchitectureStrip.tsx must mention [SHIP-T2M-C8]"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(grid2Matches.length, 2, `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`);
  assert.equal(/\blg:grid-cols-3\b/.test(stripSource), false, "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids");
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.equal(
    stripImgTags.length,
    14,
    `Expected exact 14 <img> tags (6 Live + 8 Preview) in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`
  );
  const c25ImgMatch = stripSource.match(/<img\b[^>]*async-webhook-poll-preview\.svg[\s\S]*?\/>/);
  assert.ok(c25ImgMatch, "Expected <img> tag for async-webhook-poll-preview.svg in VisualArchitectureStrip.tsx");
  assert.match(c25ImgMatch[0], /\bwidth=\{?1120\}?/, "async-webhook-poll-preview.svg <img> must declare width={1120}");
  assert.match(c25ImgMatch[0], /\bheight=\{?460\}?/, "async-webhook-poll-preview.svg <img> must declare height={460}");
  assert.match(c25ImgMatch[0], /\baspectRatio\s*:/, "async-webhook-poll-preview.svg <img> must declare aspectRatio");
  assert.match(c25ImgMatch[0], /\bloading=["']lazy["']/, 'async-webhook-poll-preview.svg <img> must declare loading="lazy"');

  const mcpFigureStart = stripSource.indexOf("Zero-Dep MCP Protocol Differential Engine ([SHIP-T2M-C5])");
  const c6FigureStart = stripSource.indexOf("Cycle 6 Red-Team &amp; Config Argv ([SHIP-T2M-C6])");
  assert.ok(mcpFigureStart !== -1 && c6FigureStart !== -1 && mcpFigureStart < c6FigureStart);
  const mcpFigureSlice = stripSource.slice(Math.max(0, mcpFigureStart - 200), c6FigureStart);
  assert.equal(
    mcpFigureSlice.includes("lg:col-span-2"),
    false,
    "VisualArchitectureStrip.tsx must keep mcp-protocol-preview.svg figure without lg:col-span-2"
  );

  const c7FigureStart = stripSource.indexOf("Zero-Dep Streaming &amp; WebSocket Differential Engine ([SHIP-T2M-C7])");
  const c8FigureStart = stripSource.indexOf("Async Job Polling, Webhook Callback &amp; HMAC Engine ([SHIP-T2M-C8])");
  assert.ok(c7FigureStart !== -1 && c8FigureStart !== -1 && c7FigureStart < c8FigureStart);
  const c7FigureSlice = stripSource.slice(Math.max(0, c7FigureStart - 200), c8FigureStart);
  assert.equal(
    c7FigureSlice.includes("lg:col-span-2"),
    false,
    "VisualArchitectureStrip.tsx must remove lg:col-span-2 from stream-ws-differential-preview.svg figure"
  );

  // 4. async-webhook-poll-preview.svg parity, metadata, contrast, XML--, and dense .mono font-size < 8.5
  const assetSvgPath = path.join(ASSETS_DIR, "async-webhook-poll-preview.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "async-webhook-poll-preview.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/async-webhook-poll-preview.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/async-webhook-poll-preview.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/async-webhook-poll-preview.svg must be byte-identical (LF-normalized) to assets/async-webhook-poll-preview.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "async-webhook-poll-preview.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/async-webhook-poll-preview.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/async-webhook-poll-preview.svg must be byte-identical (LF-normalized) to assets/async-webhook-poll-preview.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'async-webhook-poll-preview.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'async-webhook-poll-preview.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'async-webhook-poll-preview.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'async-webhook-poll-preview.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "async-webhook-poll-preview.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "async-webhook-poll-preview.svg must declare <desc>");
  assert.match(assetSvgNorm, /\bPreview\b/i, "async-webhook-poll-preview.svg must declare Preview");
  assert.ok(assetSvgNorm.includes("feat/team-technical"), "async-webhook-poll-preview.svg must reference feat/team-technical");
  assert.ok(assetSvgNorm.includes("0b830f7"), "async-webhook-poll-preview.svg must reference 0b830f7");
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "async-webhook-poll-preview.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `async-webhook-poll-preview.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }

  const c25MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c25MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in async-webhook-poll-preview.svg, got ${c25MonoTexts.length}`
  );
  for (const m of c25MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in async-webhook-poll-preview.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  // 5. docs/index.html <= 85,500 B & entry JS < 40,960 B with 0 heavy modulepreloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 25 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 25 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 25 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});

test("Cycle 26 [MKT-C26] ComparisonMatrixShowcase #comparisons/#compare= wiring, WAI-ARIA, comparison-and-vault-tradeoffs.svg bounds/parity, docs/index.html <= 85.5 KB, and entry JS < 40 KiB", () => {
  const siteSrcDir = path.join(SITE_DIR, "src");
  const compDataPath = path.join(siteSrcDir, "data", "comparisonsData.ts");
  const compCompPath = path.join(siteSrcDir, "components", "ComparisonMatrixShowcase.tsx");
  const appSource = fs.readFileSync(path.join(siteSrcDir, "App.tsx"), "utf8");
  const paletteSource = fs.readFileSync(path.join(siteSrcDir, "components", "CommandPalette.tsx"), "utf8");
  const quickstartSource = fs.readFileSync(path.join(siteSrcDir, "components", "QuickstartStrip.tsx"), "utf8");
  const stripSource = fs.readFileSync(path.join(siteSrcDir, "components", "VisualArchitectureStrip.tsx"), "utf8");

  assert.equal(fs.existsSync(compDataPath), true, "Expected site/src/data/comparisonsData.ts to exist");
  assert.equal(fs.existsSync(compCompPath), true, "Expected site/src/components/ComparisonMatrixShowcase.tsx to exist");

  const compDataSource = fs.readFileSync(compDataPath, "utf8");
  const compCompSource = fs.readFileSync(compCompPath, "utf8");

  // 1. App.tsx VALID_COMPARE_IDS (6) === COMPARISON_ITEMS IDs (6), PLAIN_SECTION_HASHES, #compare= deep-linking, and lazy ComparisonMatrixShowcase
  const validCompareIdsMatch = appSource.match(/export const VALID_COMPARE_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validCompareIdsMatch, "Expected VALID_COMPARE_IDS export in site/src/App.tsx");
  const appCompareIds = [...validCompareIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(appCompareIds.length, 6, `Expected 6 VALID_COMPARE_IDS entries in App.tsx, got ${appCompareIds.length}`);

  const compDataBlock = compDataSource.match(
    /export const COMPARISON_ITEMS(?::\s*(?:readonly\s+)?ComparisonItem\[\])?\s*=\s*\[([\s\S]*?)\n\];/
  );
  assert.ok(compDataBlock, "Expected COMPARISON_ITEMS export in site/src/data/comparisonsData.ts");
  const dataCompareIds = [...compDataBlock[1].matchAll(/\n  \{\r?\n    id:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  assert.equal(
    dataCompareIds.length,
    6,
    `Expected 6 COMPARISON_ITEMS entries in comparisonsData.ts, got ${dataCompareIds.length}`
  );
  assert.deepEqual(
    appCompareIds,
    dataCompareIds,
    "VALID_COMPARE_IDS in App.tsx must match COMPARISON_ITEMS IDs in comparisonsData.ts"
  );

  const plainHashesMatch = appSource.match(/const PLAIN_SECTION_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(plainHashesMatch, "Expected PLAIN_SECTION_HASHES in site/src/App.tsx");
  assert.ok(
    plainHashesMatch[1].includes('"comparisons"'),
    'PLAIN_SECTION_HASHES in site/src/App.tsx must include "comparisons"'
  );
  assert.ok(appSource.includes("#compare="), "site/src/App.tsx must support #compare= URL hash deep-linking");
  assert.match(
    appSource,
    /const\s+ComparisonMatrixShowcase\s*=\s*lazy\(/,
    "site/src/App.tsx must lazy-load ComparisonMatrixShowcase via React.lazy("
  );
  assert.match(
    appSource,
    /<Suspense\b[\s\S]*?<ComparisonMatrixShowcase\b/,
    "site/src/App.tsx must wrap ComparisonMatrixShowcase in <Suspense>"
  );
  assert.ok(appSource.includes("onSelectCompare"), "site/src/App.tsx must wire onSelectCompare into CommandPalette");

  // 2. ComparisonMatrixShowcase.tsx WAI-ARIA tablist, controls, hooks, explicit button types, SVG aria-hidden, and contrast
  assert.match(
    compCompSource,
    /\bid=["']comparisons["']/,
    'ComparisonMatrixShowcase.tsx must expose id="comparisons"'
  );
  assert.ok(
    compCompSource.includes('data-testid="comparisons-section"'),
    'ComparisonMatrixShowcase.tsx must expose data-testid="comparisons-section"'
  );
  assert.ok(
    compCompSource.includes('role="tablist"'),
    'ComparisonMatrixShowcase.tsx must declare role="tablist"'
  );
  assert.ok(
    compCompSource.includes("COMPARISON_ITEMS.map"),
    "ComparisonMatrixShowcase.tsx must render all 6 COMPARISON_ITEMS tabs via COMPARISON_ITEMS.map"
  );
  assert.equal(
    /\baria-controls=\{/.test(compCompSource),
    false,
    "ComparisonMatrixShowcase.tsx must use static aria-controls=\"comparison-panel\" (not dynamic template)"
  );

  const compTabButtons = extractJsxOpeningTags(compCompSource, "button").filter((tag) =>
    /\brole=["']tab["']/.test(tag)
  );
  assert.ok(compTabButtons.length >= 1, 'ComparisonMatrixShowcase.tsx must declare role="tab" button');
  for (const btnTag of compTabButtons) {
    assert.match(
      btnTag,
      /\baria-controls=["']comparison-panel["']/,
      `ComparisonMatrixShowcase.tsx role="tab" button must declare static aria-controls="comparison-panel": ${btnTag}`
    );
  }

  const compTabPanels = extractJsxOpeningTags(compCompSource, "div").filter((tag) =>
    /\brole=["']tabpanel["']/.test(tag)
  );
  assert.equal(
    compTabPanels.length,
    1,
    `ComparisonMatrixShowcase.tsx must contain exactly 1 role="tabpanel" div, got ${compTabPanels.length}`
  );
  assert.match(
    compTabPanels[0],
    /\bid=["']comparison-panel["']/,
    'ComparisonMatrixShowcase.tsx role="tabpanel" must declare id="comparison-panel"'
  );
  assert.match(
    compTabPanels[0],
    /\btabIndex=\{0\}/,
    'ComparisonMatrixShowcase.tsx role="tabpanel" must declare tabIndex={0}'
  );

  for (const keyToken of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
    assert.ok(
      compCompSource.includes(keyToken),
      `ComparisonMatrixShowcase.tsx must handle ${keyToken} keyboard navigation`
    );
  }
  for (const hook of ["comparisons-copy-link", "comparisons-copy-cmd", "comparison-tab-"]) {
    assert.ok(
      compCompSource.includes(hook),
      `ComparisonMatrixShowcase.tsx must expose hook "${hook}"`
    );
  }
  for (const btnTag of extractJsxOpeningTags(compCompSource, "button")) {
    assert.match(
      btnTag,
      /\btype=["']button["']/,
      `ComparisonMatrixShowcase.tsx <button> must declare explicit type="button": ${btnTag}`
    );
  }
  for (const svgTag of extractJsxOpeningTags(compCompSource, "svg")) {
    assert.ok(
      /\baria-hidden=["']true["']/.test(svgTag) || /\brole=["']img["']/.test(svgTag),
      `ComparisonMatrixShowcase.tsx inline <svg> must declare aria-hidden="true" or role="img": ${svgTag}`
    );
  }
  assert.equal(
    /\btext-slate-(?:500|600)\b/.test(compCompSource),
    false,
    "ComparisonMatrixShowcase.tsx must not use low-contrast text-slate-500 or text-slate-600"
  );

  // 3. CommandPalette.tsx and QuickstartStrip.tsx wiring
  assert.ok(paletteSource.includes("onSelectCompare"), "CommandPalette.tsx must accept onSelectCompare");
  assert.ok(paletteSource.includes("nav-comparisons"), 'CommandPalette.tsx must wire "nav-comparisons"');
  for (const compareId of appCompareIds) {
    assert.ok(
      paletteSource.includes(`compare-${compareId}`),
      `CommandPalette.tsx must wire "compare-${compareId}"`
    );
  }
  assert.ok(
    quickstartSource.includes('data-testid="quickstart-comparisons-link"'),
    'QuickstartStrip.tsx must expose data-testid="quickstart-comparisons-link"'
  );
  assert.ok(
    quickstartSource.includes('href="#comparisons"'),
    'QuickstartStrip.tsx must link to href="#comparisons"'
  );

  // 4. VisualArchitectureStrip.tsx renders comparison-and-vault-tradeoffs.svg + 14 <img> tags (6 Live + 8 Preview) + balanced Live grid
  assert.ok(
    stripSource.includes("comparison-and-vault-tradeoffs.svg"),
    "VisualArchitectureStrip.tsx must render comparison-and-vault-tradeoffs.svg"
  );
  const grid2Matches = stripSource.match(/\blg:grid-cols-2\b/g) ?? [];
  assert.equal(
    grid2Matches.length,
    2,
    `Expected exact 2 lg:grid-cols-2 grids in VisualArchitectureStrip.tsx, got ${grid2Matches.length}`
  );
  assert.equal(/\blg:grid-cols-3\b/.test(stripSource), false, "VisualArchitectureStrip.tsx must keep 0 lg:grid-cols-3 grids");
  const stripImgTags = [...stripSource.matchAll(/<img\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.equal(
    stripImgTags.length,
    14,
    `Expected exact 14 <img> tags (6 Live + 8 Preview) in VisualArchitectureStrip.tsx, got ${stripImgTags.length}`
  );
  const c26ImgMatch = stripSource.match(/<img\b[^>]*comparison-and-vault-tradeoffs\.svg[\s\S]*?\/>/);
  assert.ok(c26ImgMatch, "Expected <img> tag for comparison-and-vault-tradeoffs.svg in VisualArchitectureStrip.tsx");
  assert.match(c26ImgMatch[0], /\bwidth=\{?1120\}?/, "comparison-and-vault-tradeoffs.svg <img> must declare width={1120}");
  assert.match(c26ImgMatch[0], /\bheight=\{?460\}?/, "comparison-and-vault-tradeoffs.svg <img> must declare height={460}");
  assert.match(c26ImgMatch[0], /\baspectRatio\s*:/, "comparison-and-vault-tradeoffs.svg <img> must declare aspectRatio");
  assert.match(c26ImgMatch[0], /\bloading=["']lazy["']/, 'comparison-and-vault-tradeoffs.svg <img> must declare loading="lazy"');

  const reskinFigureStart = stripSource.indexOf("Visual Reskin, WCAG 2.1 AA/AAA, Responsive &amp; 3x3 Spatial Triage");
  const c26FigureStart = stripSource.indexOf("comparison-and-vault-tradeoffs.svg");
  assert.ok(reskinFigureStart !== -1 && c26FigureStart !== -1 && reskinFigureStart < c26FigureStart);
  const reskinFigureSlice = stripSource.slice(Math.max(0, reskinFigureStart - 220), c26FigureStart);
  assert.equal(
    reskinFigureSlice.includes("lg:col-span-2"),
    false,
    "VisualArchitectureStrip.tsx must remove lg:col-span-2 from reskin-wcag-spatial-proof.svg figure"
  );

  // 5. comparison-and-vault-tradeoffs.svg parity, dimensions, a11y, origin/master purity, contrast, XML--, XSS, and dense .mono font-size < 8.5
  const assetSvgPath = path.join(ASSETS_DIR, "comparison-and-vault-tradeoffs.svg");
  const publicSvgPath = path.join(SITE_PUBLIC_DIR, "comparison-and-vault-tradeoffs.svg");
  assert.equal(fs.existsSync(assetSvgPath), true, "Expected assets/comparison-and-vault-tradeoffs.svg to exist");
  assert.equal(fs.existsSync(publicSvgPath), true, "Expected site/public/comparison-and-vault-tradeoffs.svg to exist");
  const assetSvgNorm = fs.readFileSync(assetSvgPath, "utf8").replace(/\r\n/g, "\n");
  const publicSvgNorm = fs.readFileSync(publicSvgPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(
    publicSvgNorm,
    assetSvgNorm,
    "site/public/comparison-and-vault-tradeoffs.svg must be byte-identical (LF-normalized) to assets/comparison-and-vault-tradeoffs.svg"
  );
  const distSvgPath = path.join(SITE_DIR, "dist", "comparison-and-vault-tradeoffs.svg");
  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    assert.equal(fs.existsSync(distSvgPath), true, "Expected site/dist/comparison-and-vault-tradeoffs.svg when built");
    const distSvgNorm = fs.readFileSync(distSvgPath, "utf8").replace(/\r\n/g, "\n");
    assert.equal(
      distSvgNorm,
      assetSvgNorm,
      "site/dist/comparison-and-vault-tradeoffs.svg must be byte-identical (LF-normalized) to assets/comparison-and-vault-tradeoffs.svg"
    );
  }

  assert.match(assetSvgNorm, /viewBox=["']0 0 1120 460["']/, 'comparison-and-vault-tradeoffs.svg must declare viewBox="0 0 1120 460"');
  assert.match(assetSvgNorm, /\bwidth=["']1120["']/, 'comparison-and-vault-tradeoffs.svg must declare width="1120"');
  assert.match(assetSvgNorm, /\bheight=["']460["']/, 'comparison-and-vault-tradeoffs.svg must declare height="460"');
  assert.match(assetSvgNorm, /\brole=["']img["']/, 'comparison-and-vault-tradeoffs.svg must declare role="img"');
  assert.match(assetSvgNorm, /<title\b/, "comparison-and-vault-tradeoffs.svg must declare <title>");
  assert.match(assetSvgNorm, /<desc\b/, "comparison-and-vault-tradeoffs.svg must declare <desc>");
  assert.ok(assetSvgNorm.includes("v0.5.0"), "comparison-and-vault-tradeoffs.svg must reference v0.5.0");
  assert.ok(assetSvgNorm.includes("origin/master"), "comparison-and-vault-tradeoffs.svg must reference origin/master");
  assert.equal(/\bPreview\b/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain Preview");
  assert.equal(assetSvgNorm.includes("feat/team-technical"), false, "comparison-and-vault-tradeoffs.svg must not contain feat/team-technical");
  assert.equal(
    /#(?:475569|64748b)/i.test(assetSvgNorm),
    false,
    "comparison-and-vault-tradeoffs.svg must not use low-contrast #475569/#64748b"
  );
  for (const commentMatch of assetSvgNorm.matchAll(/<!--([\s\S]*?)-->/g)) {
    assert.equal(
      commentMatch[1].includes("--"),
      false,
      `comparison-and-vault-tradeoffs.svg XML comment must not contain "--": <!--${commentMatch[1]}-->`
    );
  }
  assert.equal(/<script\b/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain <script>");
  assert.equal(/\bon(?:load|error|click|mouseover|focus)\s*=/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain inline event handlers");
  assert.equal(/javascript:/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain javascript: URIs");
  assert.equal(/<foreignObject\b/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain <foreignObject>");
  assert.equal(/(?:xlink:href|href|src)\s*=\s*["']https?:/i.test(assetSvgNorm), false, "comparison-and-vault-tradeoffs.svg must not contain external http(s) URLs");

  const c26MonoTexts = [...assetSvgNorm.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].filter((m) => {
    const attrs = m[1];
    const yMatch = attrs.match(/\by=["']([0-9.]+)["']/);
    const y = yMatch ? Number(yMatch[1]) : 0;
    const plain = m[2].replace(/<[^>]+>/g, "").trim();
    return /\bclass=["'][^"']*\bmono\b[^"']*["']/.test(attrs) && y >= 130 && y <= 390 && plain.length >= 28;
  });
  assert.ok(
    c26MonoTexts.length >= 4,
    `Expected >= 4 dense .mono rows in comparison-and-vault-tradeoffs.svg, got ${c26MonoTexts.length}`
  );
  for (const m of c26MonoTexts) {
    const fontSizeMatch = m[1].match(/\bfont-size=["']([0-9.]+)["']/);
    assert.ok(fontSizeMatch, `Expected numeric font-size on dense SVG row: ${m[2]}`);
    const fontSize = Number(fontSizeMatch[1]);
    assert.ok(
      Number.isFinite(fontSize) && fontSize < 8.5,
      `Dense .mono SVG row "${m[2].trim()}" in comparison-and-vault-tradeoffs.svg must keep font-size < 8.5, got ${fontSize}`
    );
  }

  // 6. docs/index.html <= 85,500 B & entry JS < 40,960 B with 0 heavy modulepreloads
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 26 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );

  if (fs.existsSync(SITE_DIST_INDEX_PATH)) {
    const distHtml = fs.readFileSync(SITE_DIST_INDEX_PATH, "utf8");
    const preloads = [...distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)].map((m) => m[0]);
    for (const link of preloads) {
      assert.equal(
        /(?:three|gsap|lenis)/i.test(link),
        false,
        `Cycle 26 site/dist/index.html must not preload heavy chunk: ${link}`
      );
    }
    const distAssetsDir = path.join(SITE_DIR, "dist", "assets");
    const entryFiles = fs
      .readdirSync(distAssetsDir)
      .filter((f) => /^index-.*\.js$/i.test(f));
    assert.equal(entryFiles.length, 1, `Expected 1 entry index-*.js file, got ${entryFiles.join(", ")}`);
    const entrySize = fs.statSync(path.join(distAssetsDir, entryFiles[0])).size;
    assert.ok(
      entrySize < 40_960,
      `Cycle 26 entry bundle ${entryFiles[0]} must be strictly < 40,960 bytes (40 KiB), got ${entrySize} bytes`
    );
  }
});
