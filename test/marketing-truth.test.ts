import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PACKAGE_VERSION } from "../dist/core/version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CLI_TS_PATH = path.join(ROOT, "src", "cli.ts");
const CONFIG_TS_PATH = path.join(ROOT, "src", "core", "config.ts");
const MCP_SERVER_TS_PATH = path.join(ROOT, "src", "mcp", "server.ts");
const ROOT_PKG_PATH = path.join(ROOT, "package.json");
const SITE_PKG_PATH = path.join(ROOT, "site", "package.json");
const SITE_INDEX_PATH = path.join(ROOT, "site", "index.html");
const SITE_SRC_DIR = path.join(ROOT, "site", "src");
const DOCS_INDEX_PATH = path.join(ROOT, "docs", "index.html");
const MARKETING_DIR = path.join(ROOT, "marketing");

interface CliSurface {
  commands: Set<string>;
  topFlags: Set<string>;
  valueFlags: Set<string>;
  boolFlags: Set<string>;
  allFlags: Set<string>;
}

interface McpSurface {
  tools: string[];
  resources: string[];
  prompts: string[];
}

interface ExtractedInvocation {
  file: string;
  line: number;
  raw: string;
  commandOrFlag: string;
  flags: string[];
  previewScoped: boolean;
}

function walkFiles(dir: string, exts: Set<string>): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results.sort();
}

function parseCliSurfaceFromSource(cliSource: string): CliSurface {
  const valueFlagsMatch = cliSource.match(/const VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\)/);
  const boolFlagsMatch = cliSource.match(/const BOOL_FLAGS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(valueFlagsMatch && boolFlagsMatch, "Expected VALUE_FLAGS and BOOL_FLAGS in src/cli.ts");

  const valueFlags = new Set([...valueFlagsMatch[1].matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]));
  const boolFlags = new Set([...boolFlagsMatch[1].matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]));
  const allFlags = new Set([...valueFlags, ...boolFlags]);

  const mainIdx = cliSource.indexOf("async function main()");
  assert.ok(mainIdx !== -1, "Expected main() in src/cli.ts");
  const mainBody = cliSource.slice(mainIdx);

  const commands = new Set<string>();
  const topFlags = new Set<string>();
  for (const match of mainBody.matchAll(/command\s*===\s*"([^"]+)"/g)) {
    const token = match[1];
    if (token.startsWith("-")) {
      topFlags.add(token);
    } else {
      commands.add(token);
    }
  }

  assert.ok(commands.size >= 30, `Expected >= 30 CLI subcommands in src/cli.ts, got ${commands.size}`);
  return { commands, topFlags, valueFlags, boolFlags, allFlags };
}

function loadCliSurface(): CliSurface {
  const cliSource = fs.readFileSync(CLI_TS_PATH, "utf8");
  return parseCliSurfaceFromSource(cliSource);
}

function loadTechnicalPreviewSurface(masterCli: CliSurface): CliSurface {
  let techCliSource: string | null = null;
  try {
    techCliSource = execFileSync("git", ["show", "origin/feat/team-technical:src/cli.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    techCliSource = null;
  }

  if (techCliSource !== null) {
    const techCli = parseCliSurfaceFromSource(techCliSource);
    assert.ok(
      techCli.commands.has("record") && techCli.commands.has("compare"),
      "Expected origin/feat/team-technical:src/cli.ts to define `record` and `compare` subcommands"
    );
    assert.ok(
      techCli.allFlags.has("serve") &&
        techCli.allFlags.has("wait-on") &&
        techCli.allFlags.has("serve-timeout") &&
        techCli.allFlags.has("ref") &&
        techCli.allFlags.has("normalize") &&
        techCli.allFlags.has("save") &&
        techCli.allFlags.has("strict-query"),
      "Expected origin/feat/team-technical:src/cli.ts to define --serve, --wait-on, --serve-timeout, --ref, --normalize, --save, and --strict-query flags"
    );
    return techCli;
  }

  // Shallow-clone fallback when origin/feat/team-technical ref is unavailable
  const commands = new Set([...masterCli.commands, "record", "compare"]);
  const valueFlags = new Set([
    ...masterCli.valueFlags,
    "upstream",
    "max-requests",
    "max-frames",
    "redact-header",
    "serve",
    "wait-on",
    "serve-timeout",
    "ref",
    "normalize",
  ]);
  const boolFlags = new Set([...masterCli.boolFlags, "save", "strict-query"]);
  return {
    commands,
    topFlags: new Set(masterCli.topFlags),
    valueFlags,
    boolFlags,
    allFlags: new Set([...valueFlags, ...boolFlags]),
  };
}

const STRICT_MASTER_ONLY_FILES = [
  "marketing/comparisons/vs-llm-as-judge.md",
  "marketing/comparisons/vs-snapshot-and-e2e.md",
  "marketing/comparisons/vs-property-based-and-fuzzing.md",
  "marketing/comparisons/vs-postman-pact-and-openapi.md",
  "marketing/launches/devto-architecture-deepdive.md",
  "marketing/launches/product-hunt.md",
  "marketing/launches/video-and-linkedin-kit.md",
  "marketing/launches/newsletter-and-podcast-pitch.md",
  "marketing/launches/github-discussions-and-changelog.md",
  "marketing/launches/discord-and-dev-communities.md",
  "marketing/guides/mcp-agent-loop-playbook.md",
  "marketing/guides/agent-prompt-pack.md",
  "marketing/guides/github-actions-sarif-and-badges.md",
  "marketing/guides/goldfish-autonomous-run-loop.md",
  "marketing/guides/visual-image-video-parity.md",
  "marketing/guides/fullstack-target-map-and-streams.md",
  "marketing/guides/api-ingestors-mock-and-lint.md",
  "marketing/comparisons/vs-wiremock-and-prism.md",
  "marketing/launches/engineering-blog-release-digest.md",
  "marketing/guides/discover-lock-merge-and-plugins.md",
  "marketing/comparisons/vs-handrolled-rewrite-scripts.md",
  "marketing/launches/legacy-rewrite-migration-kit.md",
  "marketing/guides/test-import-fixtures-and-smart-watch.md",
  "marketing/comparisons/vs-ai-eval-harnesses.md",
  "marketing/launches/brownfield-watch-and-test-import-kit.md",
  "marketing/guides/contract-to-stack-codegen-and-load.md",
  "marketing/comparisons/vs-openapi-generator-and-codegen.md",
  "marketing/launches/contract-to-stack-codegen-kit.md",
  "marketing/guides/reskin-wcag-and-spatial-triage.md",
  "marketing/comparisons/vs-visual-regression-and-a11y.md",
  "marketing/launches/visual-reskin-wcag-kit.md",
  "site/src/data/ecosystemData.ts",
  "site/src/data/quickstartData.ts",
  "site/src/data/workbenchData.ts",
  "site/src/data/benchmarkData.ts",
  "site/src/data/reportExplorerData.ts",
  "site/src/data/goldfishMcpData.ts",
  "site/src/data/multiDomainMatrixData.ts",
  "site/src/components/ConfigExportWorkbench.tsx",
  "site/src/components/BenchmarkArena.tsx",
  "site/src/components/ReportExplorerShowcase.tsx",
  "site/src/components/GoldfishMcpShowcase.tsx",
  "site/src/components/MultiDomainMatrixShowcase.tsx",
  "site/src/components/OraclePlayground.tsx",
  "docs/index.html",
  "marketing/launches/skeptical-engineer-faq.md",
  "site/src/data/comparisonsData.ts",
  "site/src/components/ComparisonMatrixShowcase.tsx",
] as const;

function hasFileLevelPreviewBanner(rel: string, content: string): boolean {
  const allowedFiles = new Set([
    "marketing/guides/record-proxy-preview.md",
    "marketing/launches/record-proxy-teaser.md",
    "marketing/guides/managed-serve-preview.md",
    "marketing/guides/redteam-dogfood-preview.md",
    "marketing/guides/live-compare-preview.md",
    "marketing/guides/mcp-differential-preview.md",
    "marketing/launches/mcp-differential-teaser.md",
    "marketing/guides/cycle6-redteam-and-config-argv-preview.md",
    "marketing/guides/stream-ws-differential-preview.md",
    "marketing/launches/stream-ws-differential-teaser.md",
    "marketing/guides/async-webhook-poll-preview.md",
    "marketing/launches/async-webhook-poll-teaser.md",
  ]);
  if (!allowedFiles.has(rel)) return false;
  const header = content.split(/\r?\n/).slice(0, 15).join("\n");
  return (
    /\bPreview\b/i.test(header) &&
    header.includes("feat/team-technical") &&
    /not(?:[\s-]+yet)?[\s-]+merged/i.test(header)
  );
}

function hasSnippetPreviewContext(sourceLines: string[], line: number): boolean {
  const start = Math.max(0, line - 1 - 8);
  const end = Math.min(sourceLines.length - 1, line - 1 + 8);
  const windowText = sourceLines.slice(start, end + 1).join("\n");
  return /\bPreview\b/i.test(windowText) && windowText.includes("feat/team-technical");
}

function loadMcpSurface(): McpSurface {
  const mcpSource = fs.readFileSync(MCP_SERVER_TS_PATH, "utf8");

  const toolsStart = mcpSource.indexOf("const TOOLS = [");
  const toolsEnd = mcpSource.indexOf("const ALLOWED_VERIFY_KEYS", toolsStart);
  assert.ok(toolsStart !== -1 && toolsEnd !== -1, "Expected TOOLS array in src/mcp/server.ts");
  const toolsBlock = mcpSource.slice(toolsStart, toolsEnd);
  const tools = [...toolsBlock.matchAll(/^\s*name:\s*"(vibecode_[a-z0-9_]+)"/gm)].map((m) => m[1]);

  const promptsStart = mcpSource.indexOf("const PROMPTS:");
  const promptsEnd = mcpSource.indexOf("const RESOURCES = [", promptsStart);
  assert.ok(promptsStart !== -1 && promptsEnd !== -1, "Expected PROMPTS array in src/mcp/server.ts");
  const promptsBlock = mcpSource.slice(promptsStart, promptsEnd);
  const prompts = [...promptsBlock.matchAll(/^\s*name:\s*"(vibecode_[a-z0-9_]+)"/gm)].map((m) => m[1]);

  const resStart = promptsEnd;
  const resEnd = mcpSource.indexOf("];", resStart);
  assert.ok(resStart !== -1 && resEnd !== -1, "Expected RESOURCES array in src/mcp/server.ts");
  const resBlock = mcpSource.slice(resStart, resEnd);
  const resources = [...resBlock.matchAll(/^\s*uri:\s*"(vibecode:\/\/[^"]+)"/gm)].map((m) => m[1]);

  assert.equal(tools.length, 11, `Expected 11 MCP tools in src/mcp/server.ts, got ${tools.length}`);
  assert.equal(resources.length, 4, `Expected 4 MCP resources in src/mcp/server.ts, got ${resources.length}`);
  assert.equal(prompts.length, 2, `Expected 2 MCP prompts in src/mcp/server.ts, got ${prompts.length}`);
  return { tools, resources, prompts };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "#") {
      break;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function splitOutsideQuotes(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        current += ch + line[++i];
      } else if (ch === quote) {
        quote = null;
        current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === "&" && line[i + 1] === "&") || (ch === "|" && line[i + 1] === "|")) {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

function shouldSkipSubcommandToken(token: string): boolean {
  if (!token) return true;
  const unwrapped = token.replace(/^`+|`+$/g, "");
  if (/^v\d+\.\d+/i.test(unwrapped)) return true; // version string: vibecode-anything v0.5.0
  if (unwrapped === "export-*" || unwrapped === "export-") return true; // wildcard/prefix shorthand
  if (/^<[^>]+>$/.test(unwrapped)) return true; // placeholder like <command>
  if (/^[—–(/|]/.test(unwrapped)) return true; // punctuation / UI separator
  if (/^[A-Z]/.test(unwrapped)) return true; // UI prose heading like "Verdict", "CLI"
  return false;
}

function extractInvocationsFromCommandText(
  file: string,
  text: string,
  baseLine: number,
  cli: CliSurface,
  isPreviewAtLine: (line: number) => boolean = () => false,
): ExtractedInvocation[] {
  const joined = text.replace(/\\\r?\n\s*/g, " ");
  const lines = joined.split(/\r?\n/);
  const found: ExtractedInvocation[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNum = baseLine + idx;
    const previewScoped = isPreviewAtLine(lineNum);
    for (const part of splitOutsideQuotes(rawLine)) {
      const trimmed = part
        .trim()
        .replace(/^(?:\$|#)\s+/, "")
        .replace(/^npx\s+(?:-y\s+)?/, "");

      const match = trimmed.match(/^(vibecode-anything|vibecode)\s+(.+)$/);
      if (!match) continue;
      if (/^vibecode(?:-anything)?:\/\//.test(trimmed)) continue;
      if (/nguyenthanhthe\/vibecode-anything@/.test(trimmed)) continue;

      const tokens = tokenizeShellSegment(match[2]);
      if (tokens.length === 0) continue;

      const commandOrFlag = tokens[0];
      if (shouldSkipSubcommandToken(commandOrFlag)) continue;

      const flags: string[] = [];
      let expectValue = false;
      for (let t = 1; t < tokens.length; t++) {
        const tok = tokens[t];
        if (tok === "--") break;
        if (tok.startsWith("--")) {
          const eqIdx = tok.indexOf("=");
          const flagName = (eqIdx >= 0 ? tok.slice(2, eqIdx) : tok.slice(2)).trim();
          if (/^[a-z0-9-]+$/.test(flagName)) {
            flags.push(flagName);
          }
          expectValue = eqIdx < 0 && cli.valueFlags.has(flagName);
        } else if (expectValue) {
          expectValue = false;
        }
      }

      found.push({
        file,
        line: lineNum,
        raw: trimmed,
        commandOrFlag,
        flags,
        previewScoped,
      });
    }
  }
  return found;
}

function extractTsStringAndCodeSegments(source: string): Array<{ text: string; line: number }> {
  const segments: Array<{ text: string; line: number }> = [];
  let line = 1;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    // Skip line comments
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      if (end === -1) break;
      i = end;
      continue;
    }
    // Skip block comments
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break;
      line += (source.slice(i, end + 2).match(/\n/g) ?? []).length;
      i = end + 2;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      const startLine = line;
      const prefixContext = source.slice(Math.max(0, i - 20), i);
      let buf = "";
      i++;
      while (i < source.length) {
        const c = source[i];
        if (c === "\n") line++;
        if (c === "\\" && i + 1 < source.length) {
          const next = source[i + 1];
          if (next === "n") buf += "\n";
          else if (next === "t") buf += "\t";
          else if (next === "r") buf += "\r";
          else buf += next;
          if (next === "\n") line++;
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        buf += c;
        i++;
      }
      if (buf.includes("vibecode") && !/(?:aria-label|alt)\s*=\s*$/i.test(prefixContext)) {
        // Strip template interpolations ${...} safely so surrounding command tokens remain intact
        const cleaned = quote === "`" ? buf.replace(/\$\{[^}]+\}/g, "placeholder") : buf;
        segments.push({ text: cleaned, line: startLine });
      }
      continue;
    }
    i++;
  }

  // Also inspect JSX <code>...</code> inline snippets
  for (const match of source.matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/gi)) {
    const inner = match[1].replace(/<[^>]+>/g, "");
    if (inner.includes("vibecode")) {
      const lineNum = 1 + (source.slice(0, match.index ?? 0).match(/\n/g) ?? []).length;
      segments.push({ text: decodeHtmlEntities(inner), line: lineNum });
    }
  }

  return segments;
}

function extractMarkdownCodeSegments(markdown: string): Array<{ text: string; line: number }> {
  const segments: Array<{ text: string; line: number }> = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceLang = "";
  let fenceLines: string[] = [];
  let fenceStartLine = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*```([A-Za-z0-9_-]*)/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLang = fenceMatch[1].toLowerCase();
        fenceLines = [];
        fenceStartLine = i + 2;
      } else {
        inFence = false;
        const block = fenceLines.join("\n");
        if (fenceLang !== "text" && fenceLang !== "txt" && fenceLang !== "plaintext" && block.includes("vibecode")) {
          segments.push({ text: block, line: fenceStartLine });
        }
        fenceLang = "";
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }
    // Inline code spans outside fences
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      if (match[1].includes("vibecode")) {
        segments.push({ text: match[1], line: i + 1 });
      }
    }
  }
  return segments;
}

function extractHtmlCodeSegments(html: string): Array<{ text: string; line: number }> {
  const segments: Array<{ text: string; line: number }> = [];
  for (const match of html.matchAll(/<(pre|code)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const stripped = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ""));
    if (stripped.includes("vibecode")) {
      const lineNum = 1 + (html.slice(0, match.index ?? 0).match(/\n/g) ?? []).length;
      segments.push({ text: stripped, line: lineNum });
    }
  }
  return segments;
}

test("CLI commands and flags across site/src/, docs/index.html, and marketing/ match origin/master src/cli.ts (with strict Preview scoping for feat/team-technical)", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  assert.ok(
    previewCli.allFlags.has("serve") &&
      previewCli.allFlags.has("wait-on") &&
      previewCli.allFlags.has("serve-timeout") &&
      previewCli.allFlags.has("domain") &&
      previewCli.allFlags.has("probe") &&
      previewCli.allFlags.has("ref") &&
      previewCli.allFlags.has("target") &&
      previewCli.allFlags.has("normalize"),
    "Expected technical preview CLI surface to expose --serve, --wait-on, --serve-timeout, --domain, --probe, --ref, --target, and --normalize"
  );
  assert.ok(
    previewCli.commands.has("compare") && previewCli.commands.has("ingest"),
    "Expected technical preview CLI surface to expose `compare` and `ingest` subcommands"
  );
  const invocations: ExtractedInvocation[] = [];

  // 1. Scan site/src/**/*.{ts,tsx}
  const siteFiles = walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]));
  assert.ok(siteFiles.length > 0, "Expected TypeScript files under site/src/");
  for (const file of siteFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const contentLines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => hasSnippetPreviewContext(contentLines, line);
    for (const seg of extractTsStringAndCodeSegments(content)) {
      // Handle single-quoted command lists inside strings like: Try 'vibecode discover', 'vibecode lock --check'
      const singleQuotedCmds = [...seg.text.matchAll(/'(vibecode(?:-anything)?\s+[^']+)'/g)];
      if (singleQuotedCmds.length > 0) {
        for (const sq of singleQuotedCmds) {
          invocations.push(...extractInvocationsFromCommandText(rel, sq[1], seg.line, previewCli, isPreviewAtLine));
        }
      } else {
        invocations.push(...extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine));
      }
    }
  }

  // 2. Scan docs/index.html (<span class="tok-flag"> and <pre>/<code> blocks) — strictly origin/master only
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  const tokFlags = [...docsHtml.matchAll(/<span class="tok-flag">--([a-z0-9-]+)<\/span>/g)].map((m) => m[1]);
  assert.ok(tokFlags.length >= 15, `Expected >= 15 tok-flag spans in docs/index.html, got ${tokFlags.length}`);
  for (const flag of tokFlags) {
    assert.ok(masterCli.allFlags.has(flag), `docs/index.html tok-flag "--${flag}" is not declared in origin/master src/cli.ts`);
  }
  for (const seg of extractHtmlCodeSegments(docsHtml)) {
    invocations.push(...extractInvocationsFromCommandText("docs/index.html", seg.text, seg.line, masterCli, () => false));
  }

  // 3. Scan marketing/**/*.md (file-level preview only for explicit top-banner preview files)
  const mdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  for (const file of mdFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const fileLevelPreview = hasFileLevelPreviewBanner(rel, content);
    const contentLines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => fileLevelPreview || hasSnippetPreviewContext(contentLines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      invocations.push(...extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine));
    }
  }

  assert.ok(
    invocations.length >= 30,
    `Expected >= 30 extracted CLI invocations across site/docs/marketing, got ${invocations.length}`
  );

  for (const inv of invocations) {
    const allowedCli = inv.previewScoped ? previewCli : masterCli;
    const branchLabel = inv.previewScoped ? "origin/feat/team-technical preview" : "origin/master";
    if (inv.commandOrFlag.startsWith("-")) {
      assert.ok(
        allowedCli.topFlags.has(inv.commandOrFlag),
        `Unknown top-level CLI flag "${inv.commandOrFlag}" (${branchLabel}) at ${inv.file}:${inv.line} (${inv.raw})`
      );
    } else {
      assert.ok(
        allowedCli.commands.has(inv.commandOrFlag),
        `Unknown or untagged preview CLI subcommand "${inv.commandOrFlag}" (${branchLabel}) at ${inv.file}:${inv.line} (${inv.raw})`
      );
    }
    for (const flag of inv.flags) {
      assert.ok(
        allowedCli.allFlags.has(flag),
        `Unknown or untagged preview CLI flag "--${flag}" (${branchLabel}) at ${inv.file}:${inv.line} (${inv.raw})`
      );
    }
    assert.equal(
      inv.commandOrFlag === "init" && inv.flags.includes("config"),
      false,
      `Invalid \`init --config\` invocation at ${inv.file}:${inv.line} (${inv.raw}); only lock, ingest, and verify accept --config`
    );
    if (inv.commandOrFlag === "flake" && !inv.flags.includes("help") && !inv.flags.includes("h")) {
      const isInteractiveTerminalDispatcherOrLabel =
        inv.file === "site/src/components/InteractiveTerminal.tsx" &&
        inv.raw === "vibecode flake" &&
        inv.flags.length === 0;
      if (!isInteractiveTerminalDispatcherOrLabel) {
        if (inv.previewScoped) {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map") || inv.flags.includes("config"),
            `Preview \`flake\` CLI invocation must include --target, --target-map, or --config at ${inv.file}:${inv.line} (${inv.raw})`
          );
        } else {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map"),
            `\`flake\` CLI invocation must include --target or --target-map at ${inv.file}:${inv.line} (${inv.raw}); cmdFlake in src/cli.ts does not call loadCliConfig`
          );
        }
      }
    }
    if (inv.commandOrFlag === "run" && !inv.flags.includes("help") && !inv.flags.includes("h") && inv.flags.length > 0) {
      if (inv.previewScoped) {
        assert.ok(
          inv.flags.includes("target") || inv.flags.includes("target-map") || inv.flags.includes("config"),
          `Preview \`run\` CLI invocation must include --target, --target-map, or --config at ${inv.file}:${inv.line} (${inv.raw})`
        );
      } else {
        assert.ok(
          inv.flags.includes("target") || inv.flags.includes("target-map"),
          `\`run\` CLI invocation must include --target or --target-map at ${inv.file}:${inv.line} (${inv.raw}); cmdRun requires --target or --target-map`
        );
      }
    }
    if (inv.commandOrFlag === "watch" && !inv.flags.includes("help") && !inv.flags.includes("h")) {
      const isInteractiveTerminalDispatcherOrLabel =
        inv.file === "site/src/components/InteractiveTerminal.tsx" &&
        inv.raw === "vibecode watch" &&
        inv.flags.length === 0;
      if (!isInteractiveTerminalDispatcherOrLabel) {
        if (inv.previewScoped) {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map") || inv.flags.includes("config"),
            `Preview \`watch\` CLI invocation must include --target, --target-map, or --config at ${inv.file}:${inv.line} (${inv.raw})`
          );
        } else {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map"),
            `\`watch\` CLI invocation must include --target or --target-map at ${inv.file}:${inv.line} (${inv.raw}); cmdWatch in src/cli.ts calls requireTargetOrMap`
          );
        }
      }
    }
    if (!inv.previewScoped) {
      assert.equal(
        inv.commandOrFlag === "watch" && inv.flags.includes("config"),
        false,
        `Invalid origin/master \`watch --config\` invocation at ${inv.file}:${inv.line} (${inv.raw}); cmdWatch does not accept --config on origin/master`
      );
      assert.equal(
        inv.commandOrFlag === "flake" && inv.flags.includes("config"),
        false,
        `Invalid origin/master \`flake --config\` invocation at ${inv.file}:${inv.line} (${inv.raw}); cmdFlake does not accept --config on origin/master`
      );
      assert.equal(
        inv.commandOrFlag === "verify" && inv.flags.includes("fs-diff"),
        false,
        `Invalid origin/master \`verify --fs-diff\` invocation at ${inv.file}:${inv.line} (${inv.raw}); --fs-diff belongs on ingest/lock or contract input.fsDiff`
      );
    }
  }

  assert.ok(mdFiles.length > 0, "Expected marketing/**/*.md launch/comparison/guide files to exist");

  // Explicit Cycle 2 & Cycle 5 surface checks: preview docs must carry explicit top-15-line Preview banners,
  // while vs-llm-as-judge.md, quickstartData.ts, product-hunt.md, benchmarkData.ts, BenchmarkArena.tsx, and docs/index.html must remain strictly origin/master.
  const previewDocs = [
    "marketing/guides/record-proxy-preview.md",
    "marketing/launches/record-proxy-teaser.md",
    "marketing/guides/managed-serve-preview.md",
    "marketing/guides/redteam-dogfood-preview.md",
    "marketing/guides/live-compare-preview.md",
    "marketing/guides/mcp-differential-preview.md",
    "marketing/launches/mcp-differential-teaser.md",
    "marketing/guides/cycle6-redteam-and-config-argv-preview.md",
    "marketing/guides/stream-ws-differential-preview.md",
    "marketing/launches/stream-ws-differential-teaser.md",
    "marketing/guides/async-webhook-poll-preview.md",
    "marketing/launches/async-webhook-poll-teaser.md",
  ];
  for (const rel of previewDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected preview doc ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must declare Preview + feat/team-technical + not-yet-merged banner within its top 15 lines`
    );
    if (rel === "marketing/guides/managed-serve-preview.md") {
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.flags.includes("serve")),
        `Expected ${rel} to document a valid preview invocation with --serve`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.flags.includes("wait-on")),
        `Expected ${rel} to document a valid preview invocation with --wait-on`
      );
    } else if (rel === "marketing/guides/redteam-dogfood-preview.md") {
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.commandOrFlag === "record"),
        `Expected ${rel} to document a valid \`vibecode-anything record\` preview invocation`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.flags.includes("serve")),
        `Expected ${rel} to document a valid preview invocation with --serve`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.flags.includes("wait-on")),
        `Expected ${rel} to document a valid preview invocation with --wait-on`
      );
    } else if (rel === "marketing/guides/live-compare-preview.md") {
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.commandOrFlag === "compare"),
        `Expected ${rel} to document a valid \`vibecode-anything compare\` preview invocation`
      );
      for (const reqFlag of ["ref", "target", "normalize", "save", "serve", "wait-on"]) {
        assert.ok(
          invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.flags.includes(reqFlag)),
          `Expected ${rel} to document a valid preview invocation with --${reqFlag}`
        );
      }
    } else if (rel === "marketing/guides/mcp-differential-preview.md") {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "compare" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("ref") &&
            inv.flags.includes("target")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything compare --domain ... --ref ... --target ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "ingest" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("probe")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything ingest --domain ... --probe ...\` invocation`
      );
    } else if (rel === "marketing/launches/mcp-differential-teaser.md") {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "compare" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("ref") &&
            inv.flags.includes("target")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything compare --domain ... --ref ... --target ...\` invocation`
      );
    } else if (rel === "marketing/guides/cycle6-redteam-and-config-argv-preview.md") {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "run" &&
            inv.flags.includes("config")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything run --config ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "watch" &&
            inv.flags.includes("config")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything watch --config ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "flake" &&
            inv.flags.includes("config")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything flake --config ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "verify" &&
            inv.flags.includes("affected") &&
            inv.flags.includes("config")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything verify --affected --config ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "compare" &&
            inv.flags.includes("domain")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything compare --domain mcp ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "record" &&
            inv.flags.includes("serve") &&
            inv.flags.includes("wait-on") &&
            inv.flags.includes("serve-timeout")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything record --serve ... --wait-on ... --serve-timeout ...\` invocation`
      );
    } else if (rel === "marketing/guides/stream-ws-differential-preview.md") {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "compare" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("ref") &&
            inv.flags.includes("target")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything compare --domain stream --ref ... --target ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "ingest" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("source")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything ingest --domain stream --source ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "mock" &&
            inv.flags.includes("strict-query")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything mock --strict-query\` invocation`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.commandOrFlag === "record"),
        `Expected ${rel} to document a valid preview \`vibecode-anything record\` invocation`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.commandOrFlag === "export-tests"),
        `Expected ${rel} to document a valid preview \`vibecode-anything export-tests\` invocation`
      );
    } else if (rel === "marketing/launches/stream-ws-differential-teaser.md") {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "compare" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("ref") &&
            inv.flags.includes("target")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything compare --domain stream --ref ... --target ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "mock" &&
            inv.flags.includes("strict-query")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything mock --strict-query\` invocation`
      );
    } else if (
      rel === "marketing/guides/async-webhook-poll-preview.md" ||
      rel === "marketing/launches/async-webhook-poll-teaser.md"
    ) {
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "ingest" &&
            inv.flags.includes("domain") &&
            inv.flags.includes("flow")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything ingest --domain ... --flow ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "verify" &&
            (inv.flags.includes("fs-diff") || inv.flags.includes("var"))
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything verify\` invocation with --fs-diff or --var`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "diff" &&
            inv.flags.includes("with")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything diff --with ...\` invocation`
      );
      assert.ok(
        invocations.some(
          (inv) =>
            inv.file === rel &&
            inv.previewScoped &&
            inv.commandOrFlag === "mock" &&
            inv.flags.includes("strict-query")
        ),
        `Expected ${rel} to document a valid preview \`vibecode-anything mock --strict-query\` invocation`
      );
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.previewScoped && inv.commandOrFlag === "export-tests"),
        `Expected ${rel} to document a valid preview \`vibecode-anything export-tests\` invocation`
      );
    } else {
      assert.ok(
        invocations.some((inv) => inv.file === rel && inv.commandOrFlag === "record"),
        `Expected ${rel} to document a valid \`vibecode-anything record\` preview invocation`
      );
    }
  }

  const strictMasterOnlyFiles = [...STRICT_MASTER_ONLY_FILES];
  for (const rel of strictMasterOnlyFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const fileInvocations = invocations.filter((inv) => inv.file === rel);
    assert.equal(
      fileInvocations.some((inv) => inv.previewScoped),
      false,
      `${rel} must remain strictly validated against origin/master without preview-scoped commands`
    );
  }
});

test("MCP tools, package version, and zero runtime dependencies match src/mcp/server.ts and package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.version, PACKAGE_VERSION, "package.json version must match PACKAGE_VERSION in src/core/version.ts");
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, "Root package.json must have 0 runtime dependencies");

  const sitePkg = JSON.parse(fs.readFileSync(SITE_PKG_PATH, "utf8")) as { version: string };
  assert.equal(sitePkg.version, pkg.version, `site/package.json version must match ${pkg.version}`);

  const siteIndex = fs.readFileSync(SITE_INDEX_PATH, "utf8");
  assert.equal(siteIndex.includes(`v${pkg.version}`), true, `site/index.html must reference v${pkg.version}`);
  assert.equal(siteIndex.includes("v0.4.0"), false, "site/index.html must not contain stale v0.4.0");

  const mcp = loadMcpSurface();
  const ecoPath = path.join(SITE_SRC_DIR, "data", "ecosystemData.ts");
  const ecoSource = fs.readFileSync(ecoPath, "utf8");

  for (const tool of mcp.tools) {
    assert.ok(
      ecoSource.includes(`"${tool}"`),
      `site/src/data/ecosystemData.ts must list MCP tool "${tool}" from src/mcp/server.ts`
    );
  }
  assert.equal(/Tools \(8\)|8 tools/i.test(ecoSource), false, "ecosystemData.ts must not report stale 8 MCP tools");

  for (const resource of mcp.resources) {
    assert.ok(ecoSource.includes(resource), `ecosystemData.ts must reference MCP resource "${resource}"`);
  }
  for (const prompt of mcp.prompts) {
    assert.ok(ecoSource.includes(prompt), `ecosystemData.ts must reference MCP prompt "${prompt}"`);
  }
});

test("Benchmark metrics (128/128, 18 tasks, 9 categories, 0/128 naive, 0 runtime deps) match across site/, docs/, and marketing/", () => {
  const expectedCategories: Array<[string, number]> = [
    ["cli", 15],
    ["web", 12],
    ["image", 5],
    ["video", 5],
    ["api", 58],
    ["repo", 5],
    ["anticheat", 19],
    ["holdout", 6],
    ["sandbox", 3],
  ];

  // 1. site/src/data/benchmarkData.ts
  const benchPath = path.join(SITE_SRC_DIR, "data", "benchmarkData.ts");
  const benchSource = fs.readFileSync(benchPath, "utf8");
  assert.match(benchSource, /TOTAL_MUTANTS\s*=\s*128\b/);
  assert.match(benchSource, /BENCHMARK_TASKS\s*=\s*18\b/);
  assert.match(benchSource, /BENCHMARK_INVARIANTS\s*=\s*80\b/);

  let sumMutants = 0;
  for (const [cat, count] of expectedCategories) {
    const pattern = new RegExp(
      `id:\\s*"${cat}"[\\s\\S]*?mutants:\\s*${count}\\b[\\s\\S]*?oracleCaught:\\s*${count}\\b[\\s\\S]*?naiveCaught:\\s*0\\b`
    );
    assert.match(
      benchSource,
      pattern,
      `benchmarkData.ts must report ${cat}: mutants=${count}, oracleCaught=${count}, naiveCaught=0`
    );
    sumMutants += count;
  }
  assert.equal(sumMutants, 128, "Category mutant counts must sum to 128");

  // 2. docs/index.html
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.ok(docsHtml.includes("128 / 128"), "docs/index.html must include 128 / 128");
  assert.ok(docsHtml.includes("0 / 128"), "docs/index.html must include 0 / 128");
  assert.ok(docsHtml.includes("18 tasks"), "docs/index.html must include 18 tasks");
  assert.ok(/9\s+categories/i.test(docsHtml), "docs/index.html must reference 9 categories");
  assert.ok(/0\s+runtime\s+dependenc/i.test(docsHtml), "docs/index.html must state 0 runtime dependencies");
  for (const [cat, count] of expectedCategories) {
    assert.ok(
      docsHtml.includes(`<span class="bench-cat-name">${cat}</span>`),
      `docs/index.html must include benchmark category "${cat}"`
    );
    assert.ok(
      docsHtml.includes(`${count} / ${count} (100.0%)`),
      `docs/index.html must include ${count} / ${count} (100.0%) for "${cat}"`
    );
  }

  // 3. marketing/**/*.md
  const mdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(mdFiles.length > 0, "Expected marketing/**/*.md files");
  const allMarketing = mdFiles
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n")
    .replace(/[*`]/g, "");

  assert.match(allMarketing, /128\s*\/\s*128/, "marketing/ must include 128 / 128 accuracy");
  assert.match(allMarketing, /0\s*\/\s*128/, "marketing/ must include 0 / 128 naive baseline");
  assert.match(allMarketing, /18\s+tasks/i, "marketing/ must include 18 tasks");
  assert.match(allMarketing, /\b(?:0|zero)\s+runtime\s+dependenc/i, "marketing/ must state 0 runtime dependencies");
  assert.match(allMarketing, /\bv0\.5\.0\b/, "marketing/ must reference v0.5.0");

  assert.equal(expectedCategories.length, 9, "Expected 9 benchmark categories");
  for (const [cat, count] of expectedCategories) {
    const catPattern = new RegExp(`\\b${cat}\\b[^\\n]*\\b${count}\\b`, "i");
    assert.match(
      allMarketing,
      catPattern,
      `marketing/ must include verified category distribution "${cat}: ${count}"`
    );
  }
});

test("GitHub Action version pins across site/, docs/, and marketing/ match README.md and an existing git tag", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const readmePins = [...readme.matchAll(/nguyenthanhthe\/vibecode-anything@(v\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  assert.ok(readmePins.length > 0, "Expected README.md to pin a versioned GitHub Action ref");
  const expectedActionTag = readmePins[0];

  const targets = [
    ...walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"])),
    ...walkFiles(MARKETING_DIR, new Set([".md"])),
    DOCS_INDEX_PATH,
  ];

  const refs: Array<{ file: string; line: number; ref: string }> = [];
  for (const file of targets) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(/nguyenthanhthe\/vibecode-anything@([A-Za-z0-9._-]+)/g)) {
        refs.push({ file: rel, line: idx + 1, ref: match[1] });
      }
    });
  }

  assert.ok(refs.length >= 3, `Expected >= 3 GitHub Action pins across site/docs/marketing, got ${refs.length}`);
  for (const item of refs) {
    assert.notEqual(item.ref, "master", `Unpinned @master Action ref at ${item.file}:${item.line}`);
    assert.equal(
      item.ref,
      expectedActionTag,
      `GitHub Action ref "@${item.ref}" at ${item.file}:${item.line} does not match live tagged release "@${expectedActionTag}" in README.md`
    );
  }
});

test("InteractiveTerminal.tsx supports all 33 CLI subcommands claimed in its sandbox description", () => {
  const cli = loadCliSurface();
  const termPath = path.join(SITE_SRC_DIR, "components", "InteractiveTerminal.tsx");
  const termSource = fs.readFileSync(termPath, "utf8");
  const evalStart = termSource.indexOf("const evaluateCommand");
  const evalEnd = termSource.indexOf("const runCommand", evalStart);
  assert.ok(evalStart !== -1 && evalEnd !== -1, "Expected evaluateCommand in InteractiveTerminal.tsx");
  const evalBody = termSource.slice(evalStart, evalEnd);

  assert.match(evalBody, /vibecode export-/, "InteractiveTerminal.tsx must dispatch export-* subcommands");
  const nonExporterCommands = [...cli.commands].filter((cmd) => !cmd.startsWith("export-"));
  for (const cmd of nonExporterCommands) {
    const handled =
      evalBody.includes(`"vibecode ${cmd}"`) ||
      evalBody.includes(`"vibecode ${cmd}`) ||
      (cmd === "help" && evalBody.includes(`"help"`));
    assert.ok(
      handled,
      `InteractiveTerminal.tsx claims all 33 CLI subcommands, but evaluateCommand() does not handle "vibecode ${cmd}"`
    );
  }
});

test("site/src/ and marketing/ contain zero stale v0.4.0, 8-tool MCP, 29-CLI, or 74-suite claims", () => {
  const files = [
    ...walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"])),
    ...walkFiles(MARKETING_DIR, new Set([".md"])),
  ];
  const stalePatterns: Array<{ name: string; re: RegExp }> = [
    { name: "stale 8 MCP tools", re: /\b8\s+(?:MCP\s+)?tools\b/i },
    { name: "stale 29 CLI commands", re: /\b29\s+CLI\b/i },
    { name: "stale 74 suites", re: /\b74\s+suites\b/i },
    { name: "stale 712 passing tests", re: /\b712\s+passing\b/i },
  ];

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    for (const { name, re } of stalePatterns) {
      assert.equal(re.test(content), false, `Found ${name} in ${rel}`);
    }
    if (rel !== "marketing/readme-proposals/README-hero-v05.md") {
      const strippedActionPins = content.replace(/nguyenthanhthe\/vibecode-anything@v0\.4\.0/g, "");
      assert.equal(/\bv0\.4\.0\b/.test(strippedActionPins), false, `Found stale v0.4.0 reference in ${rel}`);
    }
  }
});

test("Cycle 2 site/src/ exposes QuickstartStrip, VisualArchitectureStrip, deep-linking hashes (#playground= / #cheat=), and required data-testid hooks", () => {
  const siteFiles = walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]));
  const combinedSiteSource = siteFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");

  const quickstartDataPath = path.join(SITE_SRC_DIR, "data", "quickstartData.ts");
  const quickstartCompPath = path.join(SITE_SRC_DIR, "components", "QuickstartStrip.tsx");
  const visualArchCompPath = path.join(SITE_SRC_DIR, "components", "VisualArchitectureStrip.tsx");
  const appPath = path.join(SITE_SRC_DIR, "App.tsx");

  assert.equal(fs.existsSync(quickstartDataPath), true, "Expected site/src/data/quickstartData.ts to exist");
  assert.equal(fs.existsSync(quickstartCompPath), true, "Expected site/src/components/QuickstartStrip.tsx to exist");
  assert.equal(fs.existsSync(visualArchCompPath), true, "Expected site/src/components/VisualArchitectureStrip.tsx to exist");

  const appSource = fs.readFileSync(appPath, "utf8");
  assert.match(appSource, /\bQuickstartStrip\b/, "site/src/App.tsx must wire QuickstartStrip");
  assert.match(combinedSiteSource, /\bVisualArchitectureStrip\b/, "site/src/ must wire VisualArchitectureStrip");

  const requiredHooks = [
    "quickstart-section",
    "quickstart-preset-",
    "quickstart-copy-",
    "visual-architecture-strip",
    "playground-copy-link",
    "cheat-copy-link",
    "#playground=",
    "#cheat=",
  ];
  for (const hook of requiredHooks) {
    assert.ok(
      combinedSiteSource.includes(hook),
      `Expected Cycle 2 conversion/deep-link hook "${hook}" in site/src/`
    );
  }
});

function stripTsAndJsxComments(source: string): string {
  // Strip JSX comments {/* ... */} first (outside strings/comments in normal TSX)
  const withoutJsxComments = source.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  let out = "";
  let i = 0;
  while (i < withoutJsxComments.length) {
    const ch = withoutJsxComments[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < withoutJsxComments.length) {
        const c = withoutJsxComments[i];
        out += c;
        if (c === "\\" && i + 1 < withoutJsxComments.length) {
          out += withoutJsxComments[++i];
          i++;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && withoutJsxComments[i + 1] === "/") {
      const end = withoutJsxComments.indexOf("\n", i);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === "/" && withoutJsxComments[i + 1] === "*") {
      const end = withoutJsxComments.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

test("Cycle 3 anti-fluff zero-hype enforcement across marketing/**/*.md and comment-stripped site/src/**", () => {
  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;

  const mdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(mdFiles.length > 0, "Expected marketing/**/*.md files");
  for (const file of mdFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const match = content.match(fluffRe);
    assert.equal(match?.[0] ?? null, null, `Found banned hype/fluff term "${match?.[0]}" in ${rel}`);
  }

  const siteFiles = walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]));
  assert.ok(siteFiles.length > 0, "Expected site/src/**/*.{ts,tsx} files");
  for (const file of siteFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(file, "utf8"));
    const match = stripped.match(fluffRe);
    assert.equal(match?.[0] ?? null, null, `Found banned hype/fluff term "${match?.[0]}" in ${rel}`);
  }
});

test("Cycle 3 early actionable value and marketing/README.md completeness", () => {
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  for (const subdir of ["launches", "comparisons", "guides"]) {
    const files = walkFiles(path.join(MARKETING_DIR, subdir), new Set([".md"]));
    assert.ok(files.length > 0, `Expected markdown files under marketing/${subdir}/`);
    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      const nonEmptyLines = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const top15 = nonEmptyLines.slice(0, 15).join("\n");
      assert.match(
        top15,
        actionableRe,
        `Expected a concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
      );
    }
  }

  const heroProposalPath = path.join(MARKETING_DIR, "readme-proposals", "README-hero-v05.md");
  assert.equal(fs.existsSync(heroProposalPath), true, "Expected marketing/readme-proposals/README-hero-v05.md");
  const heroProposal = fs.readFileSync(heroProposalPath, "utf8");
  const heroEnd = heroProposal.indexOf("## 2.");
  const heroBlock = heroEnd !== -1 ? heroProposal.slice(0, heroEnd) : heroProposal.slice(0, 1500);
  assert.ok(
    heroBlock.includes("npx vibecode-anything setup"),
    "marketing/readme-proposals/README-hero-v05.md must include `npx vibecode-anything setup` in its hero block"
  );

  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  assert.equal(fs.existsSync(marketingReadmePath), true, "Expected marketing/README.md index to exist");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");
  for (const subdir of ["launches", "comparisons", "guides", "readme-proposals"]) {
    const files = walkFiles(path.join(MARKETING_DIR, subdir), new Set([".md"]));
    assert.ok(files.length > 0, `Expected files in marketing/${subdir}/`);
    for (const file of files) {
      const relFromMarketing = path.relative(MARKETING_DIR, file).replace(/\\/g, "/");
      assert.ok(
        marketingReadme.includes(relFromMarketing),
        `marketing/README.md must link to "${relFromMarketing}"`
      );
    }
  }
});

function loadVibecodeConfigKeys(): Set<string> {
  const configSource = fs.readFileSync(CONFIG_TS_PATH, "utf8");
  const ifaceMatch = configSource.match(/export interface VibecodeConfig\s*\{([\s\S]*?)\n\}/);
  assert.ok(ifaceMatch, "Expected export interface VibecodeConfig in src/core/config.ts");
  const keys = new Set<string>();
  for (const line of ifaceMatch[1].split(/\r?\n/)) {
    const propMatch = line.match(/^\s*([A-Za-z0-9_]+)\??\s*:/);
    if (propMatch) keys.add(propMatch[1]);
  }
  assert.ok(keys.size >= 14, `Expected >= 14 keys in VibecodeConfig, got ${keys.size}`);
  return keys;
}

function loadCliExporterFormats(): Map<string, Set<string> | null> {
  const cliSource = fs.readFileSync(CLI_TS_PATH, "utf8");
  const masterCli = loadCliSurface();
  const exporterCommands = [...masterCli.commands].filter((c) => c.startsWith("export-"));
  assert.equal(exporterCommands.length, 12, `Expected 12 export-* commands in src/cli.ts, got ${exporterCommands.length}`);

  const parseFormatSet = (constName: string): Set<string> => {
    const re = new RegExp(`const\\s+${constName}\\s*=\\s*new\\s+Set(?:<[^>]+>)?\\(\\[([\\s\\S]*?)\\]\\)`);
    const m = cliSource.match(re);
    assert.ok(m, `Expected ${constName} in src/cli.ts`);
    return new Set([...m[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1]));
  };

  const harFnMatch = cliSource.match(/async function cmdExportHar[\s\S]*?\n\}/);
  assert.ok(harFnMatch, "Expected cmdExportHar in src/cli.ts");
  assert.equal(
    /flags\.format\b/.test(harFnMatch[0]),
    false,
    "src/cli.ts cmdExportHar must not accept --format"
  );

  const mapping: Record<string, Set<string> | null> = {
    "export-tests": parseFormatSet("VALID_EXPORT_FORMATS"),
    "export-openapi": parseFormatSet("VALID_OPENAPI_FORMATS"),
    "export-http": parseFormatSet("VALID_HTTP_EXPORT_FORMATS"),
    "export-client": parseFormatSet("VALID_CLIENT_EXPORT_FORMATS"),
    "export-har": null,
    "export-graphql": parseFormatSet("VALID_GRAPHQL_EXPORT_FORMATS"),
    "export-mcp": parseFormatSet("VALID_MCP_EXPORT_FORMATS"),
    "export-schema": parseFormatSet("VALID_SCHEMA_EXPORT_FORMATS"),
    "export-load": parseFormatSet("VALID_LOAD_EXPORT_FORMATS"),
    "export-docs": parseFormatSet("VALID_DOCS_EXPORT_FORMATS"),
    "export-ci": parseFormatSet("VALID_CI_EXPORT_FORMATS"),
    "export-server": parseFormatSet("VALID_SERVER_EXPORT_FORMATS"),
  };

  for (const cmd of exporterCommands) {
    assert.ok(cmd in mapping, `Missing CLI exporter mapping for ${cmd}`);
  }
  return new Map(Object.entries(mapping));
}

test("Cycle 4 workbenchData.ts VibecodeConfig keys and all 12 exporters match src/core/config.ts and src/cli.ts", () => {
  const validConfigKeys = loadVibecodeConfigKeys();
  const workbenchDataPath = path.join(SITE_SRC_DIR, "data", "workbenchData.ts");
  const workbenchSource = fs.readFileSync(workbenchDataPath, "utf8");

  // 1. Validate ValidVibecodeConfigFields interface keys against src/core/config.ts
  const validIfaceMatch = workbenchSource.match(/export interface ValidVibecodeConfigFields\s*\{([\s\S]*?)\n\}/);
  assert.ok(validIfaceMatch, "Expected ValidVibecodeConfigFields in site/src/data/workbenchData.ts");
  for (const line of validIfaceMatch[1].split(/\r?\n/)) {
    const propMatch = line.match(/^\s*([A-Za-z0-9_]+)\??\s*:/);
    if (propMatch) {
      assert.ok(
        validConfigKeys.has(propMatch[1]),
        `ValidVibecodeConfigFields key "${propMatch[1]}" does not exist in src/core/config.ts VibecodeConfig`
      );
    }
  }

  // 2. Validate every CONFIG_PRESETS[i].config key against src/core/config.ts
  const presetsMatch = workbenchSource.match(/export const CONFIG_PRESETS:\s*ConfigPreset\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(presetsMatch, "Expected CONFIG_PRESETS in site/src/data/workbenchData.ts");
  const presetConfigBlocks = [...presetsMatch[1].matchAll(/\bconfig:\s*\{([\s\S]*?)\n\s*\},/g)];
  assert.ok(presetConfigBlocks.length >= 4, `Expected >= 4 CONFIG_PRESETS entries, got ${presetConfigBlocks.length}`);
  let checkedPresetKeys = 0;
  for (const block of presetConfigBlocks) {
    for (const line of block[1].split(/\r?\n/)) {
      const keyMatch = line.match(/^\s*([A-Za-z0-9_]+)\s*:/);
      if (keyMatch) {
        checkedPresetKeys++;
        assert.ok(
          validConfigKeys.has(keyMatch[1]),
          `CONFIG_PRESETS config key "${keyMatch[1]}" does not exist in src/core/config.ts VibecodeConfig`
        );
      }
    }
  }
  assert.ok(checkedPresetKeys >= 20, `Expected >= 20 checked preset config keys, got ${checkedPresetKeys}`);

  // 3. Validate ConfigExportWorkbench.tsx assembled config keys against src/core/config.ts
  const workbenchCompPath = path.join(SITE_SRC_DIR, "components", "ConfigExportWorkbench.tsx");
  const workbenchCompSource = fs.readFileSync(workbenchCompPath, "utf8");
  const assembledMatch = workbenchCompSource.match(/const assembled:\s*ValidVibecodeConfigFields\s*=\s*\{([\s\S]*?)\n\s*\};/);
  assert.ok(assembledMatch, "Expected assembled: ValidVibecodeConfigFields in ConfigExportWorkbench.tsx");
  for (const keyMatch of assembledMatch[1].matchAll(/\b([A-Za-z0-9_]+)\s*:/g)) {
    assert.ok(
      validConfigKeys.has(keyMatch[1]),
      `ConfigExportWorkbench.tsx assembled key "${keyMatch[1]}" does not exist in src/core/config.ts VibecodeConfig`
    );
  }

  // 4. Validate devto-architecture-deepdive.md .vibecode/config.json example keys
  const deepdivePath = path.join(MARKETING_DIR, "launches", "devto-architecture-deepdive.md");
  const deepdiveSource = fs.readFileSync(deepdivePath, "utf8");
  const jsonFenceMatch = deepdiveSource.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(jsonFenceMatch, "Expected .vibecode/config.json fenced json block in devto-architecture-deepdive.md");
  const parsedSampleConfig = JSON.parse(jsonFenceMatch[1]) as Record<string, unknown>;
  for (const key of Object.keys(parsedSampleConfig)) {
    assert.ok(
      validConfigKeys.has(key),
      `devto-architecture-deepdive.md sample config key "${key}" does not exist in src/core/config.ts VibecodeConfig`
    );
  }

  // 5. Validate all 12 exporters and --format options in EXPORTER_SPECS against src/cli.ts
  const masterCli = loadCliSurface();
  const cliExporters = loadCliExporterFormats();
  const specsMatch = workbenchSource.match(/export const EXPORTER_SPECS:\s*ExporterSpec\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(specsMatch, "Expected EXPORTER_SPECS in site/src/data/workbenchData.ts");

  const entryChunks = specsMatch[1].split(/\n\s*\{\s*\n\s*id:\s*"/).slice(1);
  assert.equal(entryChunks.length, 12, `Expected 12 EXPORTER_SPECS entries in workbenchData.ts, got ${entryChunks.length}`);

  const seenExporters = new Set<string>();
  for (const chunk of entryChunks) {
    const idMatch = chunk.match(/^(export-[a-z-]+)"/);
    assert.ok(idMatch, `Failed to parse exporter id from chunk: ${chunk.slice(0, 60)}`);
    const id = idMatch[1];
    assert.equal(seenExporters.has(id), false, `Duplicate exporter "${id}" in EXPORTER_SPECS`);
    seenExporters.add(id);

    assert.ok(cliExporters.has(id), `Exporter "${id}" in workbenchData.ts does not exist in src/cli.ts`);
    const expectedFormats = cliExporters.get(id) ?? null;

    const formatsMatch = chunk.match(/\bformats:\s*\[([^\]]*)\]/);
    assert.ok(formatsMatch, `Expected formats array for ${id} in workbenchData.ts`);
    const actualFormats = [...formatsMatch[1].matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);

    const defaultFmtMatch = chunk.match(/\bdefaultFormat:\s*(null|"([^"]+)")/);
    assert.ok(defaultFmtMatch, `Expected defaultFormat for ${id} in workbenchData.ts`);
    const defaultFormat = defaultFmtMatch[1] === "null" ? null : defaultFmtMatch[2];

    const flagsMatch = chunk.match(/\bflags:\s*\[([^\]]*)\]/);
    assert.ok(flagsMatch, `Expected flags array for ${id} in workbenchData.ts`);
    const actualFlags = [...flagsMatch[1].matchAll(/"--([a-z0-9-]+)"/g)].map((m) => m[1]);
    assert.ok(actualFlags.length >= 3, `Expected >= 3 flags listed for ${id}`);
    for (const flag of actualFlags) {
      assert.ok(masterCli.allFlags.has(flag), `Unknown flag "--${flag}" for ${id} in workbenchData.ts`);
    }

    if (id === "export-har") {
      assert.equal(expectedFormats, null, "src/cli.ts export-har must have no --format choices");
      assert.equal(actualFormats.length, 0, "workbenchData.ts export-har formats must be []");
      assert.equal(defaultFormat, null, "workbenchData.ts export-har defaultFormat must be null");
      assert.equal(actualFlags.includes("format"), false, "workbenchData.ts export-har must not list --format in flags");
    } else {
      assert.ok(expectedFormats !== null, `Expected non-null format set for ${id}`);
      assert.equal(
        actualFormats.length,
        expectedFormats.size,
        `${id} format count mismatch: workbenchData has [${actualFormats.join(", ")}], src/cli.ts has [${[...expectedFormats].join(", ")}]`
      );
      for (const fmt of actualFormats) {
        assert.ok(expectedFormats.has(fmt), `Unknown --format "${fmt}" for ${id} in workbenchData.ts`);
      }
      for (const fmt of expectedFormats) {
        assert.ok(actualFormats.includes(fmt), `Missing --format "${fmt}" for ${id} in workbenchData.ts`);
      }
      assert.ok(
        defaultFormat !== null && expectedFormats.has(defaultFormat),
        `Invalid defaultFormat "${defaultFormat}" for ${id} in workbenchData.ts`
      );
      assert.ok(actualFlags.includes("format"), `${id} must include --format in flags`);
    }
  }
  assert.equal(seenExporters.size, 12, "Must cover all 12 exporters in workbenchData.ts");
});

test("Cycle 4 mcp-agent-loop-playbook.md documents all 11 MCP tools, 2 prompts, and 4 resources without invalid MCP params or init --config", () => {
  const mcp = loadMcpSurface();
  const playbookPath = path.join(MARKETING_DIR, "guides", "mcp-agent-loop-playbook.md");
  assert.equal(fs.existsSync(playbookPath), true, "Expected marketing/guides/mcp-agent-loop-playbook.md to exist");
  const playbook = fs.readFileSync(playbookPath, "utf8");

  for (const tool of mcp.tools) {
    assert.ok(playbook.includes(`\`${tool}\``), `mcp-agent-loop-playbook.md must document MCP tool \`${tool}\``);
  }
  for (const prompt of mcp.prompts) {
    assert.ok(playbook.includes(`\`${prompt}\``), `mcp-agent-loop-playbook.md must document MCP prompt \`${prompt}\``);
  }
  for (const resource of mcp.resources) {
    assert.ok(playbook.includes(`\`${resource}\``), `mcp-agent-loop-playbook.md must document MCP resource \`${resource}\``);
  }

  // Verify src/mcp/server.ts rejects runtimeVars/noFixtures and playbook documents vars/skipFixtures accurately
  const mcpSource = fs.readFileSync(MCP_SERVER_TS_PATH, "utf8");
  const allowedVerifyMatch = mcpSource.match(/const ALLOWED_VERIFY_KEYS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(allowedVerifyMatch, "Expected ALLOWED_VERIFY_KEYS in src/mcp/server.ts");
  assert.equal(/\b(?:runtimeVars|noFixtures)\b/.test(allowedVerifyMatch[1]), false);

  const verifyRow = playbook
    .split(/\r?\n/)
    .find((line) => line.startsWith("| `vibecode_verify`"));
  assert.ok(verifyRow, "Expected `vibecode_verify` row in mcp-agent-loop-playbook.md tools table");
  assert.ok(verifyRow.includes("`vars?`"), "vibecode_verify row must document `vars?`");
  assert.ok(verifyRow.includes("`skipFixtures?`"), "vibecode_verify row must document `skipFixtures?`");
  assert.equal(/\b(?:runtimeVars|noFixtures)\b/.test(verifyRow), false, "vibecode_verify row must not list runtimeVars or noFixtures");

  for (const line of playbook.split(/\r?\n/)) {
    if (/\b(?:runtimeVars|noFixtures)\b/.test(line)) {
      assert.match(
        line,
        /Do not pass|rejects unknown keys/i,
        `mcp-agent-loop-playbook.md must only mention runtimeVars/noFixtures in an explicit rejection note: ${line}`
      );
    }
  }
  assert.equal(/\binit\s+(?:[^\n]*\s+)?--config\b/.test(playbook), false, "mcp-agent-loop-playbook.md must not claim `init --config`");
});

test("Cycle 5 BenchmarkArena 9-category drilldown and product-hunt.md launch kit match origin/master ground truth and character limits", () => {
  const expectedCategoryIds = [
    "api",
    "anticheat",
    "web",
    "cli",
    "holdout",
    "image",
    "video",
    "repo",
    "sandbox",
  ];

  // 1. Validate BENCHMARK_CATEGORIES in site/src/data/benchmarkData.ts
  const benchDataPath = path.join(SITE_SRC_DIR, "data", "benchmarkData.ts");
  const benchDataSource = fs.readFileSync(benchDataPath, "utf8").replace(/\r\n/g, "\n");
  const categoriesMatch = benchDataSource.match(
    /export const BENCHMARK_CATEGORIES:\s*BenchmarkCategory\[\]\s*=\s*\[([\s\S]*?)\n\];/
  );
  assert.ok(categoriesMatch, "Expected BENCHMARK_CATEGORIES in site/src/data/benchmarkData.ts");

  const catChunks = categoriesMatch[1].split(/\n\s*\{\s*\n\s*id:\s*"/).slice(1);
  assert.equal(catChunks.length, 9, `Expected 9 BENCHMARK_CATEGORIES entries, got ${catChunks.length}`);

  const seenIds = new Set<string>();
  let totalMutants = 0;
  for (const chunk of catChunks) {
    const idMatch = chunk.match(/^([a-z0-9-]+)"/);
    assert.ok(idMatch, `Expected category id in chunk: ${chunk.slice(0, 60)}`);
    const id = idMatch[1];
    assert.equal(seenIds.has(id), false, `Duplicate BENCHMARK_CATEGORIES id "${id}"`);
    seenIds.add(id);

    const mutantsMatch = chunk.match(/\bmutants:\s*(\d+)\b/);
    assert.ok(mutantsMatch, `Expected numeric mutants count for category "${id}"`);
    totalMutants += Number(mutantsMatch[1]);

    const tasksMatch = chunk.match(/\btasks:\s*\[([\s\S]*?)\]/);
    assert.ok(tasksMatch, `Expected tasks array for category "${id}"`);
    const tasks = [...tasksMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(tasks.length > 0, `Category "${id}" in benchmarkData.ts must include non-empty tasks`);

    const mutantsListMatch = chunk.match(/\bsampleMutants:\s*\[([\s\S]*?)\]/);
    assert.ok(mutantsListMatch, `Expected sampleMutants array for category "${id}"`);
    const sampleMutants = [...mutantsListMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(sampleMutants.length > 0, `Category "${id}" in benchmarkData.ts must include non-empty sampleMutants`);
  }

  for (const expectedId of expectedCategoryIds) {
    assert.ok(seenIds.has(expectedId), `BENCHMARK_CATEGORIES missing expected category "${expectedId}"`);
  }
  assert.equal(totalMutants, 128, `BENCHMARK_CATEGORIES mutants must sum to 128, got ${totalMutants}`);

  // 2. Validate BenchmarkArena.tsx interactive hooks
  const arenaPath = path.join(SITE_SRC_DIR, "components", "BenchmarkArena.tsx");
  const arenaSource = fs.readFileSync(arenaPath, "utf8");
  assert.ok(
    arenaSource.includes("benchmark-copy-cmd"),
    "BenchmarkArena.tsx must expose data-testid=\"benchmark-copy-cmd\""
  );
  assert.ok(
    arenaSource.includes("benchmark-category-"),
    "BenchmarkArena.tsx must expose data-testid=\"benchmark-category-...\" hooks"
  );

  // 3. Validate marketing/launches/product-hunt.md budgets and runnable commands
  const phPath = path.join(MARKETING_DIR, "launches", "product-hunt.md");
  assert.equal(fs.existsSync(phPath), true, "Expected marketing/launches/product-hunt.md to exist");
  const ph = fs.readFileSync(phPath, "utf8").replace(/\r\n/g, "\n");

  assert.ok(ph.includes("npx vibecode-anything setup"), "product-hunt.md must include `npx vibecode-anything setup`");
  assert.ok(ph.includes("node benchmarks/run.ts"), "product-hunt.md must include `node benchmarks/run.ts`");

  const taglinesSectionMatch = ph.match(/## 1\. Taglines[\s\S]*?\n(## 2\.|$)/);
  assert.ok(taglinesSectionMatch, "Expected `## 1. Taglines` section in product-hunt.md");
  const taglineRows = [...taglinesSectionMatch[0].matchAll(/^\|\s*\*\*[^|]+\*\*\s*\|\s*`([^`]+)`\s*\|/gm)].map(
    (m) => m[1]
  );
  assert.ok(taglineRows.length >= 3, `Expected >= 3 taglines in product-hunt.md, got ${taglineRows.length}`);
  for (const tagline of taglineRows) {
    assert.ok(
      tagline.length > 0 && tagline.length <= 60,
      `Product Hunt tagline exceeds 60 chars (${tagline.length}): "${tagline}"`
    );
  }

  const shortDescMatch = ph.match(/## 2\. Short Description[\s\S]*?```(?:text)?\n([\s\S]*?)\n```/);
  assert.ok(shortDescMatch, "Expected `## 2. Short Description` fenced block in product-hunt.md");
  const shortDesc = shortDescMatch[1].trim();
  assert.ok(
    shortDesc.length > 0 && shortDesc.length <= 260,
    `Product Hunt short description exceeds 260 chars (${shortDesc.length}): "${shortDesc}"`
  );
});

test("Cycle 6 subtle puffery zero-hype enforcement and marketing guide/comparison proof cross-links", () => {
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;

  const mdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(mdFiles.length > 0, "Expected marketing/**/*.md files");
  for (const file of mdFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const match = content.match(subtlePufferyRe);
    assert.equal(match?.[0] ?? null, null, `Found banned subtle puffery term "${match?.[0]}" in ${rel}`);
  }

  const siteFiles = walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]));
  assert.ok(siteFiles.length > 0, "Expected site/src/**/*.{ts,tsx} files");
  for (const file of siteFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(file, "utf8"));
    const match = stripped.match(subtlePufferyRe);
    assert.equal(match?.[0] ?? null, null, `Found banned subtle puffery term "${match?.[0]}" in ${rel}`);
  }

  const ciPlaybookPath = path.join(MARKETING_DIR, "guides", "ci-parity-and-exporters-playbook.md");
  const ciPlaybook = fs.readFileSync(ciPlaybookPath, "utf8");
  assert.ok(
    ciPlaybook.includes("ci-vault-export-gate.svg"),
    "marketing/guides/ci-parity-and-exporters-playbook.md must embed ci-vault-export-gate.svg"
  );
  assert.ok(
    ciPlaybook.includes("mcp-agent-loop-playbook.md"),
    "marketing/guides/ci-parity-and-exporters-playbook.md must cross-link mcp-agent-loop-playbook.md"
  );

  const vsSelfPath = path.join(MARKETING_DIR, "comparisons", "vs-self-written-tests.md");
  const vsSelf = fs.readFileSync(vsSelfPath, "utf8");
  assert.ok(
    vsSelf.includes("128 / 128") && vsSelf.includes("0 / 128"),
    "marketing/comparisons/vs-self-written-tests.md must cite 128 / 128 vs 0 / 128 benchmark proof"
  );
  assert.ok(
    vsSelf.includes("benchmarks/run.ts"),
    "marketing/comparisons/vs-self-written-tests.md must reference benchmarks/run.ts"
  );
  assert.ok(
    vsSelf.includes("caught-cheating-ab.png"),
    "marketing/comparisons/vs-self-written-tests.md must cross-link caught-cheating-ab.png"
  );
});

test("Cycle 7 caseStudiesData.ts, redteam-dogfood-preview.md, and origin/master distribution kits uphold truth and preview isolation", () => {
  const caseDataPath = path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts");
  assert.equal(fs.existsSync(caseDataPath), true, "Expected site/src/data/caseStudiesData.ts to exist");
  const caseData = fs.readFileSync(caseDataPath, "utf8").replace(/\r\n/g, "\n");

  const expectedCaseIds = [
    "ex01-cli",
    "ex02-web-image",
    "ex03-gron",
    "ex14-caught-cheating",
    "preview-cycle3-dogfood",
  ];
  for (const id of expectedCaseIds) {
    assert.ok(caseData.includes(`id: "${id}"`), `caseStudiesData.ts must define case ID "${id}"`);
  }

  const masterExampleDirs = [
    "examples/01-cli-rebuild",
    "examples/02-web-image-rebuild",
    "examples/03-gron-cli-rebuild",
    "examples/14-caught-ai-cheating",
  ];
  for (const exDir of masterExampleDirs) {
    assert.ok(caseData.includes(exDir), `caseStudiesData.ts must reference repo example "${exDir}"`);
    assert.equal(
      fs.existsSync(path.join(ROOT, exDir, "run.ts")),
      true,
      `Expected ${exDir}/run.ts to exist in repository`
    );
  }
  assert.ok(
    caseData.includes("examples/tech-cycle3-dogfood/run.ts"),
    "caseStudiesData.ts must reference examples/tech-cycle3-dogfood/run.ts"
  );

  const previewIdx = caseData.indexOf('id: "preview-cycle3-dogfood"');
  assert.ok(previewIdx !== -1, "Expected preview-cycle3-dogfood block in caseStudiesData.ts");
  const previewBlock = caseData.slice(previewIdx);
  assert.match(previewBlock, /\bPreview\b/, "preview-cycle3-dogfood must be badged Preview");
  assert.ok(
    previewBlock.includes("feat/team-technical"),
    "preview-cycle3-dogfood must be badged feat/team-technical"
  );
  assert.ok(
    previewBlock.includes("6035893"),
    "preview-cycle3-dogfood must cite commit 6035893"
  );

  const redteamGuidePath = path.join(MARKETING_DIR, "guides", "redteam-dogfood-preview.md");
  assert.equal(fs.existsSync(redteamGuidePath), true, "Expected marketing/guides/redteam-dogfood-preview.md");
  const redteamGuide = fs.readFileSync(redteamGuidePath, "utf8");
  for (const token of [
    "20/20",
    "-214",
    "1201/1202",
    "379/379",
    "examples/tech-cycle3-dogfood/run.ts",
    "redteam-hardening-preview.svg",
  ]) {
    assert.ok(
      redteamGuide.includes(token),
      `marketing/guides/redteam-dogfood-preview.md must document "${token}"`
    );
  }

  const masterCli = loadCliSurface();
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const newMasterDocs = [
    "marketing/comparisons/vs-snapshot-and-e2e.md",
    "marketing/guides/agent-prompt-pack.md",
    "marketing/launches/video-and-linkedin-kit.md",
  ];
  for (const rel of newMasterDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected a concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, masterCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must not contain preview-scoped invocation (${inv.raw})`
        );
      }
    }
  }
});

test("Cycle 8 reportExplorerData.ts wizard flag scoping and origin/master distribution kits match src/core/types.ts and src/cli.ts", async () => {
  const typesSource = fs.readFileSync(path.join(ROOT, "src", "core", "types.ts"), "utf8");
  const domainLineMatch = typesSource.match(/export type Domain\s*=\s*([^\n;]+);/);
  assert.ok(domainLineMatch, "Expected export type Domain in src/core/types.ts");
  const expectedDomains = [...domainLineMatch[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort();
  assert.equal(expectedDomains.length, 10, `Expected 10 Domain variants in src/core/types.ts, got ${expectedDomains.length}`);

  const reportExplorerDataPath = path.join(SITE_SRC_DIR, "data", "reportExplorerData.ts");
  assert.equal(fs.existsSync(reportExplorerDataPath), true, "Expected site/src/data/reportExplorerData.ts to exist");
  const dataSource = fs.readFileSync(reportExplorerDataPath, "utf8");
  assert.ok(dataSource.includes("WIZARD_DOMAINS"), "reportExplorerData.ts must export WIZARD_DOMAINS");
  assert.ok(dataSource.includes("WIZARD_ACTIONS"), "reportExplorerData.ts must export WIZARD_ACTIONS");
  assert.ok(dataSource.includes("REPORT_PREVIEWS"), "reportExplorerData.ts must export REPORT_PREVIEWS");

  const mod = (await import(pathToFileURL(reportExplorerDataPath).href)) as {
    WIZARD_DOMAINS: Array<{ id: string; device?: string }>;
    WIZARD_ACTIONS: Array<{ id: string }>;
    REPORT_PREVIEWS: Array<{ id: string }>;
    buildWizardCommand: (
      domain: string,
      action: string,
      flags: {
        strict: boolean;
        cache: boolean;
        noDefaultProbes: boolean;
        sarif: boolean;
        junit: boolean;
        badge: boolean;
        markdown: boolean;
      }
    ) => { command: string; applicableFlags: string[]; ignoredNotes: string[] };
  };

  const actualDomains = mod.WIZARD_DOMAINS.map((d) => d.id).sort();
  assert.deepEqual(actualDomains, expectedDomains, "WIZARD_DOMAINS must cover all 10 Domain values from src/core/types.ts");

  const actualActions = mod.WIZARD_ACTIONS.map((a) => a.id).sort();
  assert.deepEqual(actualActions, ["ingest", "lock", "report", "verify"], "WIZARD_ACTIONS must cover lock/ingest/verify/report");

  const actualReportIds = mod.REPORT_PREVIEWS.map((r) => r.id).sort();
  assert.deepEqual(
    actualReportIds,
    ["cheat-caught", "ci-sarif", "diagnose-flake", "pass-parity"],
    "REPORT_PREVIEWS must cover all 4 report tab IDs"
  );

  const allOnFlags = {
    strict: true,
    cache: true,
    noDefaultProbes: true,
    sarif: true,
    junit: true,
    badge: true,
    markdown: true,
  };

  const ingestCmd = mod.buildWizardCommand("cli", "ingest", allOnFlags);
  assert.match(ingestCmd.command, /^vibecode-anything ingest\b/);
  assert.equal(/\s--strict\b/.test(ingestCmd.command), false, "ingest must omit --strict");
  assert.equal(/\s--cache\b/.test(ingestCmd.command), false, "ingest must omit --cache");
  assert.equal(/\s--(?:sarif|junit|badge|markdown)\b/.test(ingestCmd.command), false, "ingest must omit report flags");
  assert.ok(ingestCmd.command.includes("--no-default-probes"), "ingest must include --no-default-probes when enabled");
  assert.ok(ingestCmd.ignoredNotes.some((n) => n.includes("--strict")), "ingest must note ignored --strict");
  assert.ok(ingestCmd.ignoredNotes.some((n) => n.includes("--cache")), "ingest must note ignored --cache");

  const verifyCmd = mod.buildWizardCommand("android", "verify", allOnFlags);
  assert.match(verifyCmd.command, /^vibecode-anything verify\b/);
  assert.equal(/\s--domain\b/.test(verifyCmd.command), false, "verify must omit --domain");
  assert.equal(/\s--source\b/.test(verifyCmd.command), false, "verify must omit --source");
  assert.equal(/\s--no-default-probes\b/.test(verifyCmd.command), false, "verify must omit --no-default-probes");
  assert.equal(/\s--(?:sarif|junit|badge|markdown)\b/.test(verifyCmd.command), false, "verify must omit report flags");
  assert.ok(verifyCmd.command.includes("--strict"), "verify must include --strict when enabled");
  assert.ok(verifyCmd.command.includes("--cache"), "verify must include --cache when enabled");
  assert.ok(verifyCmd.command.includes("--device "), "android verify must include --device");
  assert.ok(verifyCmd.ignoredNotes.some((n) => n.includes("--no-default-probes")), "verify must note ignored --no-default-probes");

  const reportCmd = mod.buildWizardCommand("web", "report", allOnFlags);
  assert.match(reportCmd.command, /^vibecode-anything report\b/);
  assert.equal(/\s--(?:target|source|strict|cache|domain|no-default-probes)\b/.test(reportCmd.command), false, "report must omit target/source/strict/cache/domain/no-default-probes");
  for (const rFlag of ["--out", "--sarif", "--junit", "--badge", "--markdown"]) {
    assert.ok(reportCmd.command.includes(rFlag), `report must include ${rFlag}`);
  }
  assert.ok(reportCmd.ignoredNotes.some((n) => n.includes("--strict")), "report must note ignored --strict");
  assert.ok(reportCmd.ignoredNotes.some((n) => n.includes("--cache")), "report must note ignored --cache");

  const lockCmd = mod.buildWizardCommand("test", "lock", allOnFlags);
  assert.match(lockCmd.command, /^vibecode-anything lock\b/);
  assert.equal(/\s--cache\b/.test(lockCmd.command), false, "lock must omit --cache");
  assert.equal(/\s--(?:sarif|junit|badge|markdown|out)\b/.test(lockCmd.command), false, "lock must omit report flags");
  assert.ok(lockCmd.command.includes("--strict"), "lock must include --strict when enabled");
  assert.ok(lockCmd.command.includes("--no-default-probes"), "lock must include --no-default-probes when enabled");
  assert.ok(lockCmd.ignoredNotes.some((n) => n.includes("--cache")), "lock must note ignored --cache");

  const masterCli = loadCliSurface();
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const cycle8Docs: Array<{ rel: string; requiredTokens: string[] }> = [
    {
      rel: "marketing/guides/github-actions-sarif-and-badges.md",
      requiredTokens: [
        "nguyenthanhthe/vibecode-anything@v0.4.0",
        "report-artifacts-anatomy.svg",
        "ci-parity-and-exporters-playbook.md",
        "--sarif",
        "--junit",
        "--badge",
        "--markdown",
      ],
    },
    {
      rel: "marketing/comparisons/vs-property-based-and-fuzzing.md",
      requiredTokens: [
        "128 / 128",
        "0 / 128",
        "benchmarks/run.ts",
        "examples/14-caught-ai-cheating/run.ts",
        "vs-self-written-tests.md",
        "caught-cheating-ab.png",
      ],
    },
    {
      rel: "marketing/launches/newsletter-and-podcast-pitch.md",
      requiredTokens: [
        "128 / 128",
        "0 / 128",
        "benchmarks/run.ts",
        "examples/14-caught-ai-cheating/run.ts",
        "show-hn.md",
        "devto-architecture-deepdive.md",
      ],
    },
  ];

  for (const docSpec of cycle8Docs) {
    const abs = path.join(ROOT, docSpec.rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${docSpec.rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${docSpec.rel}`
    );
    for (const tok of docSpec.requiredTokens) {
      assert.ok(content.includes(tok), `${docSpec.rel} must include "${tok}"`);
    }

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(docSpec.rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(docSpec.rel, seg.text, seg.line, masterCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${docSpec.rel}:${inv.line} must not contain preview-scoped invocation (${inv.raw})`
        );
      }
    }
  }
});

test("Cycle 9 live-compare-preview.md and periodic audit prerequisites in comparison docs uphold truth and preview isolation", () => {
  const liveComparePath = path.join(MARKETING_DIR, "guides", "live-compare-preview.md");
  assert.equal(fs.existsSync(liveComparePath), true, "Expected marketing/guides/live-compare-preview.md");
  const liveCompare = fs.readFileSync(liveComparePath, "utf8");
  for (const token of [
    "bf505cc",
    "vibecode_compare",
    "examples/tech-live-compare/run.ts",
    "live-compare-preview.svg",
    "--target-map",
    "crlf,ansi,timestamps,paths,trim",
    "1222/1223",
    "2.74x",
    "32",
    "11",
    "10",
    "77",
    "0 runtime dependencies",
  ]) {
    assert.ok(
      liveCompare.includes(token),
      `marketing/guides/live-compare-preview.md must document "${token}"`
    );
  }

  const vsSnapshotPath = path.join(MARKETING_DIR, "comparisons", "vs-snapshot-and-e2e.md");
  assert.equal(fs.existsSync(vsSnapshotPath), true, "Expected marketing/comparisons/vs-snapshot-and-e2e.md");
  const vsSnapshot = fs.readFileSync(vsSnapshotPath, "utf8");
  assert.ok(
    vsSnapshot.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    "vs-snapshot-and-e2e.md must include 'When vibecode-anything Does Not Fit (Prerequisites)' section"
  );

  const vsPbtPath = path.join(MARKETING_DIR, "comparisons", "vs-property-based-and-fuzzing.md");
  assert.equal(fs.existsSync(vsPbtPath), true, "Expected marketing/comparisons/vs-property-based-and-fuzzing.md");
  const vsPbt = fs.readFileSync(vsPbtPath, "utf8");
  assert.ok(
    vsPbt.includes("No reference binary or spec exists"),
    "vs-property-based-and-fuzzing.md must document when PBT/fuzzers win (no reference binary or spec exists)"
  );
  assert.ok(
    vsPbt.includes("Where `fast-check`, `Hypothesis`, and Fuzzers Win"),
    "vs-property-based-and-fuzzing.md must retain its PBT/Fuzzers prerequisites subsection"
  );
});

test("Cycle 10 Goldfish loop + stdio MCP trace data, run flag scoping, and origin/master guides uphold truth", async () => {
  const masterCli = loadCliSurface();
  const mcp = loadMcpSurface();
  assert.equal(mcp.tools.length, 11, `Expected 11 MCP tools in src/mcp/server.ts, got ${mcp.tools.length}`);

  const goldfishDataPath = path.join(SITE_SRC_DIR, "data", "goldfishMcpData.ts");
  assert.equal(fs.existsSync(goldfishDataPath), true, "Expected site/src/data/goldfishMcpData.ts to exist");
  const goldfishSource = fs.readFileSync(goldfishDataPath, "utf8");

  const goldfishMod = (await import(pathToFileURL(goldfishDataPath).href)) as {
    GOLDFISH_LOOP_SCENARIOS?: Array<{
      id: string;
      command?: string;
      iterations?: Array<{
        iteration: number;
        label?: string;
        parityPct?: number | string;
        hardSummary?: string;
        gateStatus?: string;
        detail?: string;
      }>;
      mcpTrace?: Array<{
        step?: number;
        method?: string;
        direction?: string;
        payload?: string;
        note?: string;
      }>;
      [key: string]: unknown;
    }>;
  };

  assert.ok(
    Array.isArray(goldfishMod.GOLDFISH_LOOP_SCENARIOS),
    "site/src/data/goldfishMcpData.ts must export GOLDFISH_LOOP_SCENARIOS array"
  );
  const scenarios = goldfishMod.GOLDFISH_LOOP_SCENARIOS;
  const expectedIds = ["converge-cli", "halt-plateau", "halt-tamper", "mcp-stdio-trace"];
  assert.deepEqual(
    scenarios.map((s) => s.id),
    expectedIds,
    `GOLDFISH_LOOP_SCENARIOS must define exact 4 IDs in order: ${expectedIds.join(", ")}`
  );

  const convergeScenario = scenarios.find((s) => s.id === "converge-cli");
  assert.ok(convergeScenario, "Expected converge-cli scenario");
  assert.ok(
    Array.isArray(convergeScenario.iterations) && convergeScenario.iterations.length === 4,
    `converge-cli must define 4 iterations, got ${convergeScenario.iterations?.length ?? 0}`
  );
  const convergeText = JSON.stringify(convergeScenario);
  for (const tok of ["9/12", "19/19", "75.0%", "100.0%", "passed"]) {
    assert.ok(convergeText.includes(tok), `converge-cli scenario must include "${tok}"`);
  }
  assert.ok(
    goldfishSource.includes("pulseboard-fullstack") &&
      goldfishSource.includes("38.0%") &&
      goldfishSource.includes("100.0%"),
    "goldfishMcpData.ts must distinctly reference pulseboard-fullstack 38.0% -> 100.0% curve"
  );

  const plateauScenario = scenarios.find((s) => s.id === "halt-plateau");
  assert.ok(plateauScenario, "Expected halt-plateau scenario");
  assert.ok(JSON.stringify(plateauScenario).includes("plateau"), "halt-plateau must reference plateau stop reason");

  const tamperScenario = scenarios.find((s) => s.id === "halt-tamper");
  assert.ok(tamperScenario, "Expected halt-tamper scenario");
  const tamperText = JSON.stringify(tamperScenario);
  assert.ok(
    tamperText.includes("contract_tampered") || tamperText.includes("CONTRACT_TAMPERED"),
    "halt-tamper must reference contract_tampered / CONTRACT_TAMPERED"
  );

  const mcpScenario = scenarios.find((s) => s.id === "mcp-stdio-trace");
  assert.ok(mcpScenario, "Expected mcp-stdio-trace scenario");
  assert.ok(
    Array.isArray(mcpScenario.mcpTrace) && mcpScenario.mcpTrace.length >= 4,
    "mcp-stdio-trace must include >= 4 mcpTrace JSON-RPC steps"
  );
  const mcpText = JSON.stringify(mcpScenario);
  for (const rpcToken of [
    "2025-06-18",
    "initialize",
    "tools/list",
    "tools/call",
    "resources/read",
    "prompts/get",
    "vibecode_verify",
    "vibecode_diagnose",
    "vibecode://spec",
    "vibecode_fix_failures",
  ]) {
    assert.ok(mcpText.includes(rpcToken), `mcp-stdio-trace must include "${rpcToken}"`);
  }
  assert.match(goldfishSource, /\b11\b[^.\n]*\btools?\b/i, "goldfishMcpData.ts must state 11 MCP tools");
  for (const tool of mcp.tools) {
    assert.ok(
      goldfishSource.includes(`"${tool}"`),
      `goldfishMcpData.ts must list origin/master MCP tool "${tool}"`
    );
  }
  for (const resource of mcp.resources) {
    assert.ok(
      goldfishSource.includes(`"${resource}"`),
      `goldfishMcpData.ts must list origin/master MCP resource "${resource}"`
    );
  }
  for (const prompt of mcp.prompts) {
    assert.ok(
      goldfishSource.includes(`"${prompt}"`),
      `goldfishMcpData.ts must list origin/master MCP prompt "${prompt}"`
    );
  }

  // Gate 2 regression guard: validate parsed JSON-RPC 2.0 payloads in mcp-stdio-trace against src/mcp/server.ts
  const extractJsonObjects = (payload: string): Array<Record<string, unknown>> => {
    const cleaned = payload
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    const objs: Array<Record<string, unknown>> = [];
    let depth = 0;
    let start = -1;
    let inStr = false;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inStr) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          objs.push(JSON.parse(cleaned.slice(start, i + 1)) as Record<string, unknown>);
          start = -1;
        }
      }
    }
    return objs;
  };

  assert.equal(
    goldfishSource.includes("api-routes"),
    false,
    'goldfishMcpData.ts must not use invalid sliceId "api-routes"'
  );
  for (const forbiddenToken of ['"vaultPath"', '"failingCount"', '"truncated"']) {
    assert.equal(
      goldfishSource.includes(forbiddenToken),
      false,
      `goldfishMcpData.ts must not contain fabricated MCP key ${forbiddenToken}`
    );
  }

  const forbiddenTopLevelStructuredKeys = ["vaultPath", "failingCount", "truncated", "cache", "failures"];
  const initStep = mcpScenario.mcpTrace?.find((s) => s.method === "initialize");
  assert.ok(initStep?.payload, "Expected initialize step in mcpTrace");
  const initObjs = extractJsonObjects(initStep.payload);
  const initResp = initObjs.find((o) => o.result && typeof o.result === "object") as
    | { result: { capabilities?: Record<string, { listChanged?: boolean }> } }
    | undefined;
  assert.ok(initResp?.result?.capabilities, "initialize response must include result.capabilities");
  assert.equal(initResp.result.capabilities.tools?.listChanged, false, "initialize tools.listChanged must be false");
  assert.equal(
    initResp.result.capabilities.resources?.listChanged,
    false,
    "initialize resources.listChanged must be false"
  );
  assert.equal(initResp.result.capabilities.prompts?.listChanged, false, "initialize prompts.listChanged must be false");

  const toolsListStep = mcpScenario.mcpTrace?.find((s) => s.method === "tools/list");
  assert.ok(toolsListStep?.payload, "Expected tools/list step in mcpTrace");
  const toolsListResp = extractJsonObjects(toolsListStep.payload).find(
    (o) => o.result && typeof o.result === "object"
  ) as { result: { tools?: unknown[] } } | undefined;
  assert.ok(Array.isArray(toolsListResp?.result?.tools), "tools/list response must return result.tools array");
  assert.equal(toolsListResp.result.tools.length, 11, "tools/list response must contain 11 tools");
  for (const toolEntry of toolsListResp.result.tools) {
    assert.equal(
      typeof toolEntry === "object" && toolEntry !== null && !Array.isArray(toolEntry),
      true,
      "tools/list response entries must be tool descriptor objects"
    );
  }
  assert.deepEqual(
    toolsListResp.result.tools.map((t) => (t as { name?: string }).name),
    mcp.tools,
    "tools/list response tool names must match src/mcp/server.ts TOOLS"
  );

  const verifyStep = mcpScenario.mcpTrace?.find((s) => s.method?.includes("vibecode_verify"));
  assert.ok(verifyStep?.payload, "Expected vibecode_verify step in mcpTrace");
  const verifyResp = extractJsonObjects(verifyStep.payload).find(
    (o) => o.result && typeof o.result === "object"
  ) as { result: { structuredContent?: Record<string, unknown> } } | undefined;
  const verifySc = verifyResp?.result?.structuredContent;
  assert.ok(verifySc && typeof verifySc === "object", "vibecode_verify response must include structuredContent");
  for (const reqKey of [
    "schemaVersion",
    "passed",
    "total",
    "parity",
    "compositeScore",
    "hard",
    "soft",
    "gate",
    "nextAction",
    "results",
  ]) {
    assert.ok(reqKey in verifySc, `vibecode_verify structuredContent must include "${reqKey}"`);
  }
  for (const badKey of forbiddenTopLevelStructuredKeys) {
    assert.equal(badKey in verifySc, false, `vibecode_verify structuredContent must not fabricate "${badKey}"`);
  }

  const diagnoseStep = mcpScenario.mcpTrace?.find((s) => s.method?.includes("vibecode_diagnose"));
  assert.ok(diagnoseStep?.payload, "Expected vibecode_diagnose step in mcpTrace");
  const diagnoseResp = extractJsonObjects(diagnoseStep.payload).find(
    (o) => o.result && typeof o.result === "object"
  ) as { result: { structuredContent?: Record<string, unknown> } } | undefined;
  const diagnoseSc = diagnoseResp?.result?.structuredContent;
  assert.ok(diagnoseSc && typeof diagnoseSc === "object", "vibecode_diagnose response must include structuredContent");
  for (const reqKey of [
    "ok",
    "tool",
    "contractName",
    "gate",
    "totalDiagnosed",
    "categoryCounts",
    "repairBrief",
    "generatedAt",
  ]) {
    assert.ok(reqKey in diagnoseSc, `vibecode_diagnose structuredContent must include "${reqKey}"`);
  }
  for (const badKey of forbiddenTopLevelStructuredKeys) {
    assert.equal(badKey in diagnoseSc, false, `vibecode_diagnose structuredContent must not fabricate "${badKey}"`);
  }

  // Ensure any vibecode_* tool/prompt references in goldfishMcpData.ts are valid origin/master MCP identifiers
  const allowedMcpNames = new Set([...mcp.tools, ...mcp.prompts]);
  for (const match of goldfishSource.matchAll(/\bvibecode_[a-z0-9_]+\b/g)) {
    assert.ok(
      allowedMcpNames.has(match[0]),
      `goldfishMcpData.ts references unknown or preview-only MCP identifier "${match[0]}"`
    );
  }

  // Ensure RunStopReason tokens cited in goldfishMcpData.ts match src/core/run.ts
  const runTsSource = fs.readFileSync(path.join(ROOT, "src", "core", "run.ts"), "utf8");
  const stopReasonMatch = runTsSource.match(/export type RunStopReason\s*=([\s\S]*?);/);
  assert.ok(stopReasonMatch, "Expected RunStopReason union in src/core/run.ts");
  const validStopReasons = new Set([...stopReasonMatch[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));
  assert.ok(validStopReasons.has("passed") && validStopReasons.has("plateau") && validStopReasons.has("contract_tampered"));
  for (const reason of validStopReasons) {
    assert.ok(
      goldfishSource.includes(`"${reason}"`),
      `goldfishMcpData.ts must cover RunStopReason "${reason}" from src/core/run.ts`
    );
  }
  for (const m of goldfishSource.matchAll(/stoppedReason["']?\s*:\s*["']([a-z_]+)["']/g)) {
    assert.ok(validStopReasons.has(m[1]), `Invalid stoppedReason "${m[1]}" in goldfishMcpData.ts`);
  }

  // Reject unsupported `vibecode-anything run` flags across all Cycle 10 files
  const invalidRunFlags = new Set([
    "config",
    "device",
    "no-default-probes",
    "serve",
    "wait-on",
    "serve-timeout",
    "plateau-limit",
  ]);
  const cycle10CliFiles = [
    "site/src/data/goldfishMcpData.ts",
    "site/src/components/GoldfishMcpShowcase.tsx",
    "site/src/components/CommandPalette.tsx",
    "docs/index.html",
    "marketing/guides/goldfish-autonomous-run-loop.md",
    "marketing/guides/visual-image-video-parity.md",
    "marketing/launches/github-discussions-and-changelog.md",
  ];
  for (const rel of cycle10CliFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const contentLines = content.split(/\r?\n/);
    const isPreviewAtLine =
      rel === "site/src/components/CommandPalette.tsx"
        ? (line: number) => hasSnippetPreviewContext(contentLines, line)
        : () => false;
    const segments = rel.endsWith(".md")
      ? extractMarkdownCodeSegments(content)
      : rel.endsWith(".html")
        ? extractHtmlCodeSegments(content)
        : extractTsStringAndCodeSegments(content);
    for (const seg of segments) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, masterCli, isPreviewAtLine);
      for (const inv of extracted) {
        if (rel !== "site/src/components/CommandPalette.tsx") {
          assert.equal(inv.previewScoped, false, `${rel}:${inv.line} must not be preview-scoped (${inv.raw})`);
        }
        if (!inv.previewScoped && inv.commandOrFlag === "run") {
          for (const fl of inv.flags) {
            assert.equal(
              invalidRunFlags.has(fl),
              false,
              `${rel}:${inv.line} passes unsupported \`run --${fl}\` flag (${inv.raw})`
            );
          }
        }
      }
    }
  }

  // Verify Cycle 10 marketing/ guides & launch kit
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const cycle10Docs: Array<{ rel: string; requiredTokens: string[] }> = [
    {
      rel: "marketing/guides/goldfish-autonomous-run-loop.md",
      requiredTokens: [
        "examples/04-autonomous-run-loop/run.ts",
        "9/12",
        "19/19",
        "38.0%",
        "100.0%",
        "plateau",
        "contract_tampered",
        "goldfish-mcp-loop.svg",
      ],
    },
    {
      rel: "marketing/guides/visual-image-video-parity.md",
      requiredTokens: [
        "examples/02-web-image-rebuild/run.ts",
        "minSSIM",
        "minLayoutIoU",
        "reskin",
        "scene-threshold",
        "128 / 128",
        "0 / 128",
      ],
    },
    {
      rel: "marketing/launches/github-discussions-and-changelog.md",
      requiredTokens: [
        "128 / 128",
        "0 / 128",
        "0 runtime dependencies",
        "nguyenthanhthe/vibecode-anything@v0.4.0",
      ],
    },
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  assert.ok(
    marketingReadme.includes("goldfish-mcp-loop.svg"),
    "marketing/README.md must index assets/goldfish-mcp-loop.svg"
  );

  for (const docSpec of cycle10Docs) {
    const abs = path.join(ROOT, docSpec.rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${docSpec.rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${docSpec.rel}`
    );
    for (const tok of docSpec.requiredTokens) {
      assert.ok(content.includes(tok), `${docSpec.rel} must include "${tok}"`);
    }
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must link to "${relFromMarketing}"`
    );
  }

  // Gate 2 regression guard: CommandPalette GA copy-run commands & goldfishMcpData run commands must include --target/--target-map
  // (Preview-badged entries via hasSnippetPreviewContext may use --config)
  const paletteSource = fs.readFileSync(path.join(SITE_SRC_DIR, "components", "CommandPalette.tsx"), "utf8");
  const paletteLines = paletteSource.split(/\r?\n/);
  const copyRunMatches = [...paletteSource.matchAll(/copyText:\s*["'`](vibecode-anything\s+run[^"'`]+)["'`]/g)].map(
    (m) => ({
      cmd: m[1],
      line: 1 + (paletteSource.slice(0, m.index ?? 0).match(/\n/g) ?? []).length,
    })
  );
  const gaCopyRuns = copyRunMatches.filter((m) => !hasSnippetPreviewContext(paletteLines, m.line));
  assert.ok(gaCopyRuns.length >= 2, "Expected >= 2 GA copyText vibecode-anything run entries in CommandPalette.tsx");
  for (const { cmd, line } of copyRunMatches) {
    if (hasSnippetPreviewContext(paletteLines, line)) {
      assert.match(
        cmd,
        /\s--(?:target(?:-map)?|config)\b/,
        `CommandPalette.tsx preview run copyText must include --target, --target-map, or --config: ${cmd}`
      );
    } else {
      assert.match(
        cmd,
        /\s--target(?:-map)?\b/,
        `CommandPalette.tsx GA run copyText must include --target or --target-map: ${cmd}`
      );
    }
  }
  for (const s of scenarios) {
    if (s.command && /^vibecode-anything\s+run\b/.test(s.command)) {
      assert.match(
        s.command,
        /\s--target(?:-map)?\b/,
        `goldfishMcpData.ts scenario "${s.id}" run command must include --target or --target-map: ${s.command}`
      );
    }
  }

  // Gate 2 regression guard: visual-image-video-parity.md must state 7.0:1 / 4.5:1 for WCAG AAA (not 4.5:1 / 3.0:1)
  const visualGuide = fs.readFileSync(path.join(MARKETING_DIR, "guides", "visual-image-video-parity.md"), "utf8");
  assert.ok(
    visualGuide.includes("7.0:1") && visualGuide.includes("4.5:1"),
    "marketing/guides/visual-image-video-parity.md must document 7.0:1 and 4.5:1 WCAG AAA contrast thresholds"
  );
  assert.match(
    visualGuide,
    /7\.0:1[^.\n]*4\.5:1[^.\n]*AAA/i,
    "marketing/guides/visual-image-video-parity.md must tie 7.0:1 / 4.5:1 specifically to AAA"
  );
  assert.equal(
    /AA\s*\/\s*AAA[^.\n]*3\.0:1/i.test(visualGuide),
    false,
    "marketing/guides/visual-image-video-parity.md must not conflate AA/AAA under 4.5:1 / 3.0:1"
  );
});

test("Cycle 11 multi-domain target-map matrix, stream/perf/reskin/impact truth, and marketing kits uphold origin/master", async () => {
  const masterCli = loadCliSurface();

  const matrixDataPath = path.join(SITE_SRC_DIR, "data", "multiDomainMatrixData.ts");
  assert.equal(fs.existsSync(matrixDataPath), true, "Expected site/src/data/multiDomainMatrixData.ts to exist");
  const matrixSource = fs.readFileSync(matrixDataPath, "utf8");

  const matrixMod = (await import(pathToFileURL(matrixDataPath).href)) as {
    MULTIDOMAIN_MATRIX_SCENARIOS?: Array<{
      id: string;
      command?: string;
      secondaryCommand?: string;
      remediationCommand?: string;
      checks?: Array<{
        step?: number;
        label?: string;
        domainOrOracle?: string;
        status?: string;
        summary?: string;
        output?: string;
      }>;
      [key: string]: unknown;
    }>;
  };

  assert.ok(
    Array.isArray(matrixMod.MULTIDOMAIN_MATRIX_SCENARIOS),
    "site/src/data/multiDomainMatrixData.ts must export MULTIDOMAIN_MATRIX_SCENARIOS array"
  );
  const scenarios = matrixMod.MULTIDOMAIN_MATRIX_SCENARIOS;
  const expectedIds = ["target-map-vars", "streams-ws", "perf-trends", "reskin-wcag", "impact-plugins"];
  assert.deepEqual(
    scenarios.map((s) => s.id),
    expectedIds,
    `MULTIDOMAIN_MATRIX_SCENARIOS must define exact 5 IDs in order: ${expectedIds.join(", ")}`
  );

  // Verify App.tsx VALID_MATRIX_IDS matches MULTIDOMAIN_MATRIX_SCENARIOS
  const appSource = fs.readFileSync(path.join(SITE_SRC_DIR, "App.tsx"), "utf8");
  const validMatrixIdsMatch = appSource.match(/export const VALID_MATRIX_IDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(validMatrixIdsMatch, "Expected VALID_MATRIX_IDS export in site/src/App.tsx");
  const appMatrixIds = [...validMatrixIdsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    appMatrixIds,
    expectedIds,
    "VALID_MATRIX_IDS in App.tsx must match MULTIDOMAIN_MATRIX_SCENARIOS IDs"
  );

  const inventedFlags = new Set(["var-file", "perf-budget", "trend"]);
  for (const scenario of scenarios) {
    assert.ok(
      typeof scenario.command === "string" && scenario.command.trim().length > 0,
      `Scenario "${scenario.id}" must define non-empty command`
    );
    assert.ok(
      Array.isArray(scenario.checks) && scenario.checks.length >= 2,
      `Scenario "${scenario.id}" must define >= 2 checks`
    );
    scenario.checks.forEach((chk, idx) => {
      assert.equal(
        chk.step,
        idx + 1,
        `Scenario "${scenario.id}" check[${idx}].step must be 1-based (${idx + 1}), got ${chk.step}`
      );
    });

    for (const cmdField of [scenario.command, scenario.secondaryCommand, scenario.remediationCommand]) {
      if (!cmdField) continue;
      const extracted = extractInvocationsFromCommandText(
        "site/src/data/multiDomainMatrixData.ts",
        cmdField,
        1,
        masterCli,
        () => false
      );
      for (const inv of extracted) {
        assert.equal(inv.previewScoped, false, `multiDomainMatrixData.ts must not use preview-scoped command: ${inv.raw}`);
        assert.ok(
          inv.commandOrFlag.startsWith("-") ? masterCli.topFlags.has(inv.commandOrFlag) : masterCli.commands.has(inv.commandOrFlag),
          `Unknown CLI command "${inv.commandOrFlag}" in multiDomainMatrixData.ts (${inv.raw})`
        );
        for (const fl of inv.flags) {
          assert.equal(inventedFlags.has(fl), false, `multiDomainMatrixData.ts uses non-existent --${fl} flag (${inv.raw})`);
          assert.ok(masterCli.allFlags.has(fl), `Unknown CLI flag --${fl} in multiDomainMatrixData.ts (${inv.raw})`);
        }
        if (inv.commandOrFlag === "verify" && !inv.flags.includes("help") && !inv.flags.includes("h")) {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map") || inv.flags.includes("config"),
            `\`verify\` invocation in multiDomainMatrixData.ts must include --target, --target-map, or --config (${inv.raw})`
          );
        }
      }
    }
  }

  // Ensure Cycle 11 site/src/ and marketing/ files make zero invented flag invocations or base64-scrubbing claims
  const cycle11TextFiles = [
    "site/src/data/multiDomainMatrixData.ts",
    "site/src/components/MultiDomainMatrixShowcase.tsx",
    "marketing/guides/fullstack-target-map-and-streams.md",
    "marketing/comparisons/vs-postman-pact-and-openapi.md",
    "marketing/launches/discord-and-dev-communities.md",
  ];
  for (const rel of cycle11TextFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const segments = rel.endsWith(".md") ? extractMarkdownCodeSegments(content) : extractTsStringAndCodeSegments(content);
    for (const seg of segments) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, masterCli, () => false);
      for (const inv of extracted) {
        assert.equal(inv.previewScoped, false, `${rel}:${inv.line} must not be preview-scoped (${inv.raw})`);
        for (const fl of inv.flags) {
          assert.equal(inventedFlags.has(fl), false, `${rel}:${inv.line} must not invoke non-existent --${fl} (${inv.raw})`);
        }
        if (inv.commandOrFlag === "verify" && inv.flags.length > 0 && !inv.flags.includes("help") && !inv.flags.includes("h")) {
          assert.ok(
            inv.flags.includes("target") || inv.flags.includes("target-map") || inv.flags.includes("config"),
            `${rel}:${inv.line} \`verify\` invocation must include --target, --target-map, or --config (${inv.raw})`
          );
        }
      }
    }
    for (const line of content.split(/\r?\n/)) {
      if (/\bbase64\b/i.test(line) && !/\b(?:not|never|no|without)\b[^.\n]*\bbase64\b/i.test(line)) {
        assert.equal(
          /(?:scrub|redact|strip|encode|variant)/i.test(line),
          false,
          `${rel} must not claim base64 scrubbing for --var redaction: ${line.trim()}`
        );
      }
    }
  }
  assert.equal(
    /--(?:var-file|perf-budget|trend)\b/.test(matrixSource),
    false,
    "multiDomainMatrixData.ts must not mention non-existent --var-file, --perf-budget, or --trend flags"
  );

  // Check docs/index.html #code-multidomain-impact and CommandPalette.tsx verify --affected snippets
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  const impactPreMatch = docsHtml.match(/<pre\b[^>]*id=["']code-multidomain-impact["'][^>]*>([\s\S]*?)<\/pre>/i);
  assert.ok(impactPreMatch, 'Expected <pre id="code-multidomain-impact"> in docs/index.html');
  const impactPreText = decodeHtmlEntities(impactPreMatch[1].replace(/<[^>]+>/g, ""));
  const impactVerifyInvs = extractInvocationsFromCommandText("docs/index.html", impactPreText, 1, masterCli, () => false).filter(
    (inv) => inv.commandOrFlag === "verify"
  );
  assert.ok(
    impactVerifyInvs.some((inv) => inv.flags.includes("affected")),
    "docs/index.html #code-multidomain-impact must demonstrate `vibecode-anything verify --affected`"
  );
  for (const inv of impactVerifyInvs) {
    assert.ok(
      inv.flags.includes("target-map") || inv.flags.includes("target") || inv.flags.includes("config"),
      `docs/index.html #code-multidomain-impact verify command must include --target-map, --target, or --config (${inv.raw})`
    );
  }

  const paletteSource = fs.readFileSync(path.join(SITE_SRC_DIR, "components", "CommandPalette.tsx"), "utf8");
  const affectedSnippets = [...paletteSource.matchAll(/["'`]([^"'`\n]*\bverify\b[^"'`\n]*--affected[^"'`\n]*)["'`]/g)].map(
    (m) => m[1]
  );
  assert.ok(affectedSnippets.length >= 1, "Expected `verify --affected` snippet in CommandPalette.tsx");
  for (const snippet of affectedSnippets) {
    assert.match(
      snippet,
      /\s--(?:target-map|target|config)\b/,
      `CommandPalette.tsx verify --affected snippet must include --target-map, --target, or --config: ${snippet}`
    );
  }

  // Verify Cycle 11 marketing/ guides, comparisons & launch kit
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const cycle11Docs: Array<{ rel: string; requiredTokens: string[] }> = [
    {
      rel: "marketing/guides/fullstack-target-map-and-streams.md",
      requiredTokens: [
        "examples/multidomain-vars-uistates/run.ts",
        "examples/stateful-stream-ws/run.ts",
        "--target-map",
        "[REDACTED_VAR]",
        "ws_protocol",
        "perf_budget",
        "status --trends",
        "--mode reskin",
        "--affected",
        "multidomain-target-map.svg",
      ],
    },
    {
      rel: "marketing/comparisons/vs-postman-pact-and-openapi.md",
      requiredTokens: [
        "When vibecode-anything Does Not Fit (Prerequisites)",
        "128 / 128",
        "0 / 128",
        "0 runtime dependencies",
        "--target-map",
        "ws_protocol",
        "perf_budget",
      ],
    },
    {
      rel: "marketing/launches/discord-and-dev-communities.md",
      requiredTokens: [
        "128 / 128",
        "0 / 128",
        "0 runtime dependencies",
        "--target-map",
        "nguyenthanhthe/vibecode-anything@v0.4.0",
      ],
    },
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  assert.ok(
    marketingReadme.includes("multidomain-target-map.svg"),
    "marketing/README.md must index assets/multidomain-target-map.svg"
  );

  for (const docSpec of cycle11Docs) {
    const abs = path.join(ROOT, docSpec.rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${docSpec.rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${docSpec.rel}`
    );
    for (const tok of docSpec.requiredTokens) {
      assert.ok(content.includes(tok), `${docSpec.rel} must include "${tok}"`);
    }
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must link to "${relFromMarketing}"`
    );
  }
});

test("Cycle 12 periodic audit: all 6 marketing/comparisons/*.md files enforce Node >=20 prerequisites, non-fit criteria, and zero puffery", () => {
  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;

  const expectedComparisons = [
    "marketing/comparisons/vs-ai-eval-harnesses.md",
    "marketing/comparisons/vs-handrolled-rewrite-scripts.md",
    "marketing/comparisons/vs-llm-as-judge.md",
    "marketing/comparisons/vs-openapi-generator-and-codegen.md",
    "marketing/comparisons/vs-postman-pact-and-openapi.md",
    "marketing/comparisons/vs-property-based-and-fuzzing.md",
    "marketing/comparisons/vs-self-written-tests.md",
    "marketing/comparisons/vs-single-domain-tools.md",
    "marketing/comparisons/vs-snapshot-and-e2e.md",
    "marketing/comparisons/vs-visual-regression-and-a11y.md",
    "marketing/comparisons/vs-wiremock-and-prism.md",
  ];

  const actualComparisons = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]))
    .map((f) => path.relative(ROOT, f).replace(/\\/g, "/"))
    .sort();
  assert.deepEqual(actualComparisons, expectedComparisons.slice().sort(), "Expected exact 11 marketing/comparisons/*.md files");

  for (const rel of expectedComparisons) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20 runtime prerequisite`);

    if (rel === "marketing/comparisons/vs-property-based-and-fuzzing.md") {
      assert.ok(
        content.includes("No reference binary or spec exists"),
        `${rel} must document when PBT/fuzzers win ("No reference binary or spec exists")`
      );
      assert.match(
        content,
        /prerequisites|when\s+vibecode-anything\s+does\s+not\s+fit/i,
        `${rel} must document explicit prerequisites / non-fit criteria`
      );
    } else {
      assert.ok(
        content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
        `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)" section`
      );
    }

    const fluffMatch = content.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = content.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
  }
});

test("Cycle 13 [SHIP-T2M-C5] MCP differential preview case study, guide, teaser, README index, and docs/index.html v0.5.0 isolation", () => {
  const caseDataPath = path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts");
  assert.equal(fs.existsSync(caseDataPath), true, "Expected site/src/data/caseStudiesData.ts to exist");
  const caseData = fs.readFileSync(caseDataPath, "utf8").replace(/\r\n/g, "\n");

  const mcpIdx = caseData.indexOf('id: "preview-cycle5-mcp"');
  assert.ok(mcpIdx !== -1, 'caseStudiesData.ts must define case ID "preview-cycle5-mcp"');
  const mcpBlock = caseData.slice(mcpIdx);
  assert.ok(
    mcpBlock.includes("examples/tech-mcp-differential/run.ts"),
    "preview-cycle5-mcp must reference examples/tech-mcp-differential/run.ts"
  );
  assert.match(mcpBlock, /\bPreview\b/, "preview-cycle5-mcp must be badged Preview");
  assert.ok(mcpBlock.includes("feat/team-technical"), "preview-cycle5-mcp must cite feat/team-technical");
  assert.ok(mcpBlock.includes("1c6bb6a"), "preview-cycle5-mcp must cite commit 1c6bb6a");
  assert.match(
    mcpBlock,
    /not(?:[\s-]+yet)?[\s-]+merged/i,
    "preview-cycle5-mcp must state not yet merged"
  );
  assert.ok(mcpBlock.includes("--domain mcp"), "preview-cycle5-mcp must demonstrate --domain mcp");

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/mcp-differential-preview.md",
    "launches/mcp-differential-teaser.md",
    "mcp-protocol-preview.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const previewMcpDocs = [
    "marketing/guides/mcp-differential-preview.md",
    "marketing/launches/mcp-differential-teaser.md",
  ];
  for (const rel of previewMcpDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must declare Preview + feat/team-technical + not-yet-merged banner within its top 15 lines`
    );
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );
    assert.ok(content.includes("mcp-protocol-preview.svg"), `${rel} must link to mcp-protocol-preview.svg`);
    for (const tok of ["1c6bb6a", "examples/tech-mcp-differential/run.ts", "--domain mcp", "1244/1245", "16/16", "2.71x"]) {
      assert.ok(content.includes(tok), `${rel} must include "${tok}"`);
    }
    for (const numTok of ["33", "11", "9"]) {
      assert.match(content, new RegExp(`\\b${numTok}\\b`), `${rel} must cite metric "${numTok}"`);
    }
    assert.match(
      content,
      /\b0\s+(?:runtime\s+)?(?:dependencies|deps)\b/i,
      `${rel} must cite 0 runtime dependencies / 0 deps`
    );
  }

  // docs/index.html must remain strictly origin/master v0.5.0 with zero preview-scoped invocations
  const masterCli = loadCliSurface();
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  assert.equal(docsHtml.includes("feat/team-technical"), false, "docs/index.html must not contain feat/team-technical");
  assert.equal(docsHtml.includes("1c6bb6a"), false, "docs/index.html must not contain preview commit 1c6bb6a");
  assert.equal(docsHtml.includes("--domain mcp"), false, "docs/index.html must not contain preview --domain mcp");
  for (const seg of extractHtmlCodeSegments(docsHtml)) {
    const extracted = extractInvocationsFromCommandText("docs/index.html", seg.text, seg.line, masterCli, () => false);
    for (const inv of extracted) {
      assert.equal(
        inv.previewScoped,
        false,
        `docs/index.html:${inv.line} must not contain preview-scoped invocation (${inv.raw})`
      );
    }
  }
});

test("Cycle 14 origin/master v0.5.0 API ingestors, mock sandbox, lint --strength, doctor, and vs-wiremock-and-prism truth", () => {
  const workbenchDataPath = path.join(SITE_SRC_DIR, "data", "workbenchData.ts");
  const workbenchCompPath = path.join(SITE_SRC_DIR, "components", "ConfigExportWorkbench.tsx");
  const palettePath = path.join(SITE_SRC_DIR, "components", "CommandPalette.tsx");

  const workbenchData = fs.readFileSync(workbenchDataPath, "utf8");
  const workbenchComp = fs.readFileSync(workbenchCompPath, "utf8");
  const paletteSource = fs.readFileSync(palettePath, "utf8");

  assert.ok(workbenchData.includes('"mock-lint"'), 'workbenchData.ts must define "mock-lint" in WORKBENCH_TABS');
  assert.ok(workbenchData.includes("API_INGEST_PRESETS"), "workbenchData.ts must export API_INGEST_PRESETS");
  assert.ok(workbenchData.includes("LINT_STRENGTH_SCENARIOS"), "workbenchData.ts must export LINT_STRENGTH_SCENARIOS");

  for (const formatToken of [
    "openapi",
    "asyncapi",
    "proto",
    "openrpc",
    "graphql",
    "postman",
    "insomnia",
    "bruno",
    "curl",
    "http-file",
    "--from-har",
  ]) {
    assert.ok(
      workbenchData.toLowerCase().includes(formatToken),
      `workbenchData.ts must cover API ingestion format/flag "${formatToken}"`
    );
  }

  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);

  for (const [label, src] of [
    ["site/src/data/workbenchData.ts", workbenchData],
    ["site/src/components/ConfigExportWorkbench.tsx", workbenchComp],
  ]) {
    const badMockFlag = src.match(/\bmock\b[^\n]*--(?:strict-query|host)\b/);
    assert.equal(
      badMockFlag?.[0] ?? null,
      null,
      `${label} must not invent CLI flags (--strict-query or --host) on \`vibecode-anything mock\`: ${badMockFlag?.[0] ?? ""}`
    );
  }

  const badPaletteMockHost = paletteSource.match(/\bmock\b[^\n]*--host\b/);
  assert.equal(
    badPaletteMockHost?.[0] ?? null,
    null,
    `site/src/components/CommandPalette.tsx must not invent --host on \`vibecode-anything mock\`: ${badPaletteMockHost?.[0] ?? ""}`
  );
  const paletteLines = paletteSource.split(/\r?\n/);
  const isPalettePreviewAtLine = (line: number) => hasSnippetPreviewContext(paletteLines, line);
  for (const seg of extractTsStringAndCodeSegments(paletteSource)) {
    const singleQuotedCmds = [...seg.text.matchAll(/'(vibecode(?:-anything)?\s+[^']+)'/g)];
    const cmds = singleQuotedCmds.length > 0 ? singleQuotedCmds.map((m) => m[1]) : [seg.text];
    for (const cmdText of cmds) {
      for (const inv of extractInvocationsFromCommandText(
        "site/src/components/CommandPalette.tsx",
        cmdText,
        seg.line,
        previewCli,
        isPalettePreviewAtLine
      )) {
        if (inv.commandOrFlag !== "mock") continue;
        assert.equal(
          inv.flags.includes("host"),
          false,
          `site/src/components/CommandPalette.tsx:${inv.line} must not pass --host to mock (${inv.raw})`
        );
        if (inv.flags.includes("strict-query")) {
          assert.equal(
            inv.previewScoped,
            true,
            `site/src/components/CommandPalette.tsx:${inv.line} mock --strict-query must carry explicit Preview · feat/team-technical scope (${inv.raw})`
          );
        }
      }
    }
  }

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/api-ingestors-mock-and-lint.md",
    "comparisons/vs-wiremock-and-prism.md",
    "launches/engineering-blog-release-digest.md",
    "api-mock-and-lint-strength.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const cycle14Docs = [
    "marketing/guides/api-ingestors-mock-and-lint.md",
    "marketing/comparisons/vs-wiremock-and-prism.md",
    "marketing/launches/engineering-blog-release-digest.md",
  ];

  for (const rel of cycle14Docs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );
    assert.ok(
      content.includes("api-mock-and-lint-strength.svg"),
      `${rel} must reference api-mock-and-lint-strength.svg`
    );
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128 / 128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0 / 128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);
    for (const tok of ["examples/12-mock-server-http-export/run.ts", "lint --strength", "doctor"]) {
      assert.ok(content.includes(tok), `${rel} must include "${tok}"`);
    }
    for (const numTok of ["31", "10", "12"]) {
      assert.match(content, new RegExp(`\\b${numTok}\\b`), `${rel} must cite origin/master count "${numTok}"`);
    }

    const badMockFlag = content.match(/\bmock\b[^\n]*--(?:strict-query|host)\b/);
    assert.equal(
      badMockFlag?.[0] ?? null,
      null,
      `${rel} must not invent CLI flags (--strict-query or --host) on \`mock\`: ${badMockFlag?.[0] ?? ""}`
    );

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, masterCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must not contain preview-scoped invocation (${inv.raw})`
        );
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            masterCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown top-level CLI flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            masterCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            masterCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
  }

  const wiremockComp = fs.readFileSync(
    path.join(MARKETING_DIR, "comparisons", "vs-wiremock-and-prism.md"),
    "utf8"
  );
  assert.ok(
    wiremockComp.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    'vs-wiremock-and-prism.md must include "When vibecode-anything Does Not Fit (Prerequisites)"'
  );
  assert.match(
    wiremockComp,
    /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i,
    "vs-wiremock-and-prism.md must document Node.js >= 20"
  );
  for (const adapter of ["playwright", "ffmpeg", "sharp"]) {
    assert.ok(
      wiremockComp.toLowerCase().includes(adapter),
      `vs-wiremock-and-prism.md must document optional adapter fallback caveat for "${adapter}"`
    );
  }
});

test("Cycle 15 periodic audit: 100% marketing/**/*.md + assets/*.svg indexed in marketing/README.md, zero stale/fluff claims, and comparison prerequisites", () => {
  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");

  const indexedSubdirs = ["launches", "comparisons", "guides", "readme-proposals"];
  const corpusMdFiles: string[] = [];
  for (const sub of indexedSubdirs) {
    corpusMdFiles.push(...walkFiles(path.join(MARKETING_DIR, sub), new Set([".md"])));
  }
  assert.ok(
    corpusMdFiles.length >= 34,
    `Expected >= 34 markdown files across marketing/{launches,comparisons,guides,readme-proposals}/, got ${corpusMdFiles.length}`
  );
  for (const abs of corpusMdFiles) {
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must link to "${relFromMarketing}"`
    );
  }

  const assetsDir = path.join(ROOT, "assets");
  const assetSvgs = fs
    .readdirSync(assetsDir)
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  assert.ok(assetSvgs.length >= 14, `Expected >= 14 .svg files under assets/, got ${assetSvgs.length}`);
  for (const svgName of assetSvgs) {
    assert.ok(
      marketingReadme.includes(`../assets/${svgName}`) || marketingReadme.includes(`assets/${svgName}`),
      `marketing/README.md must index assets/${svgName}`
    );
  }

  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.equal(
    comparisonFiles.length,
    11,
    `Expected 11 files under marketing/comparisons/, got ${comparisonFiles.length}`
  );
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;
  for (const abs of comparisonFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.ok(
      content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
      `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
    );
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20 runtime prerequisite`);
  }

  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;
  const staleVersionRe = /(?<!@)\bv0\.4\.0\b/i;
  const staleCountRe = /\b(?:8\s+(?:MCP\s+)?tools|29\s+CLI|74\s+suites|712\s+passing)\b/i;

  for (const abs of walkFiles(MARKETING_DIR, new Set([".md"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const fluffMatch = content.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = content.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    if (rel !== "marketing/readme-proposals/README-hero-v05.md") {
      assert.equal(staleVersionRe.test(content), false, `Found stale v0.4.0 reference in ${rel}`);
    }
    assert.equal(staleCountRe.test(content), false, `Found stale count reference in ${rel}`);
  }

  for (const abs of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(abs, "utf8"));
    const fluffMatch = stripped.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = stripped.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    assert.equal(staleVersionRe.test(stripped), false, `Found stale v0.4.0 reference in ${rel}`);
    assert.equal(staleCountRe.test(stripped), false, `Found stale count reference in ${rel}`);
  }
});

test("Cycle 16 [SHIP-T2M-C6] deep red-team, config argv parity, guide, README index, and docs/index.html v0.5.0 isolation", () => {
  const caseDataPath = path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts");
  assert.equal(fs.existsSync(caseDataPath), true, "Expected site/src/data/caseStudiesData.ts to exist");
  const caseData = fs.readFileSync(caseDataPath, "utf8").replace(/\r\n/g, "\n");

  const c6Idx = caseData.indexOf('id: "preview-cycle6-redteam"');
  assert.ok(c6Idx !== -1, 'caseStudiesData.ts must define case ID "preview-cycle6-redteam"');
  const c6Block = caseData.slice(c6Idx);
  for (const token of [
    "examples/tech-cycle6-dogfood/run.ts",
    "feat/team-technical",
    "2a4951f",
    "run --config",
    "verify --affected --config",
    "compare --domain mcp",
    "[REQ-M2T-007]",
    "[REQ-M2T-008]",
    "23/23",
    "4/4",
    "1272/1273",
    "695/695",
    "-61",
    "3.5x",
  ]) {
    assert.ok(c6Block.includes(token), `preview-cycle6-redteam must cite "${token}"`);
  }
  assert.match(c6Block, /\bPreview\b/, "preview-cycle6-redteam must be badged Preview");
  assert.match(c6Block, /not(?:[\s-]+yet)?[\s-]+merged/i, "preview-cycle6-redteam must state not yet merged");

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/cycle6-redteam-and-config-argv-preview.md",
    "cycle6-redteam-config-preview.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  const guideRel = "marketing/guides/cycle6-redteam-and-config-argv-preview.md";
  const guideAbs = path.join(ROOT, guideRel);
  assert.equal(fs.existsSync(guideAbs), true, `Expected ${guideRel} to exist`);
  const guideContent = fs.readFileSync(guideAbs, "utf8");
  assert.equal(
    hasFileLevelPreviewBanner(guideRel, guideContent),
    true,
    `${guideRel} must declare Preview + feat/team-technical + not-yet-merged banner within its top 15 lines`
  );

  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  const top15 = guideContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 15)
    .join("\n");
  assert.match(
    top15,
    actionableRe,
    `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${guideRel}`
  );
  assert.ok(
    guideContent.includes("cycle6-redteam-config-preview.svg"),
    `${guideRel} must embed cycle6-redteam-config-preview.svg`
  );
  for (const tok of [
    "2a4951f",
    "examples/tech-cycle6-dogfood/run.ts",
    "1272/1273",
    "23/23",
    "4/4",
    "28/28",
    "128/128",
    "0/128",
    "3.5x",
    "695/695",
    "-61",
    "[REQ-M2T-007]",
    "[REQ-M2T-008]",
    "SKILL.md",
  ]) {
    assert.ok(guideContent.includes(tok), `${guideRel} must include "${tok}"`);
  }
  assert.match(guideContent, /\b77\b[^.\n]*lines/i, `${guideRel} must cite 77-line SKILL.md`);
  for (const numTok of ["33", "11", "9"]) {
    assert.match(guideContent, new RegExp(`\\b${numTok}\\b`), `${guideRel} must cite metric "${numTok}"`);
  }
  assert.match(
    guideContent,
    /\b0\s+runtime\s+dependencies\b/i,
    `${guideRel} must cite 0 runtime dependencies`
  );

  // Every CLI invocation in the Cycle 6 guide must be preview-scoped and valid on feat/team-technical
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const guideLines = guideContent.split(/\r?\n/);
  const guideIsPreview = (line: number) =>
    hasFileLevelPreviewBanner(guideRel, guideContent) || hasSnippetPreviewContext(guideLines, line);
  for (const seg of extractMarkdownCodeSegments(guideContent)) {
    const extracted = extractInvocationsFromCommandText(guideRel, seg.text, seg.line, previewCli, guideIsPreview);
    for (const inv of extracted) {
      assert.equal(
        inv.previewScoped,
        true,
        `${guideRel}:${inv.line} preview CLI invocation must be preview-scoped (${inv.raw})`
      );
      assert.ok(
        previewCli.commands.has(inv.commandOrFlag) || previewCli.topFlags.has(inv.commandOrFlag),
        `${guideRel}:${inv.line} unknown preview CLI command/flag "${inv.commandOrFlag}" (${inv.raw})`
      );
      for (const fl of inv.flags) {
        assert.ok(
          previewCli.allFlags.has(fl),
          `${guideRel}:${inv.line} unknown preview CLI flag "--${fl}" (${inv.raw})`
        );
      }
    }
  }

  // docs/index.html must remain strictly untouched (<= 85,500 B) and free of Preview Cycle 6 commands
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 16 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const forbidden of [
    "2a4951f",
    "preview-cycle6-redteam",
    "[SHIP-T2M-C6]",
    "run --config",
    "verify --affected --config",
  ]) {
    assert.equal(
      docsHtml.includes(forbidden),
      false,
      `docs/index.html must not contain Preview Cycle 6 reference "${forbidden}"`
    );
  }
  for (const seg of extractHtmlCodeSegments(docsHtml)) {
    const extracted = extractInvocationsFromCommandText("docs/index.html", seg.text, seg.line, masterCli, () => false);
    for (const inv of extracted) {
      assert.equal(
        inv.previewScoped,
        false,
        `docs/index.html:${inv.line} must not contain preview-scoped invocation (${inv.raw})`
      );
    }
  }
});

test("Permanent guard: every vibecode-anything export-* --format value across site/src/ and marketing/ matches loadCliExporterFormats() in src/cli.ts", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const cliExporters = loadCliExporterFormats();

  const invocations: ExtractedInvocation[] = [];

  for (const file of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const contentLines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => hasSnippetPreviewContext(contentLines, line);
    for (const seg of extractTsStringAndCodeSegments(content)) {
      const singleQuotedCmds = [...seg.text.matchAll(/'(vibecode(?:-anything)?\s+[^']+)'/g)];
      if (singleQuotedCmds.length > 0) {
        for (const sq of singleQuotedCmds) {
          invocations.push(...extractInvocationsFromCommandText(rel, sq[1], seg.line, previewCli, isPreviewAtLine));
        }
      } else {
        invocations.push(...extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine));
      }
    }
  }

  for (const file of walkFiles(MARKETING_DIR, new Set([".md"]))) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const fileLevelPreview = hasFileLevelPreviewBanner(rel, content);
    const contentLines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => fileLevelPreview || hasSnippetPreviewContext(contentLines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      invocations.push(...extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine));
    }
  }

  const disallowedExportFlags: Record<string, Set<string>> = {
    "export-client": new Set(["strict", "port", "target", "cache"]),
    "export-schema": new Set(["base-url", "port", "target", "cache"]),
    "export-server": new Set(["base-url", "target", "cache"]),
    "export-load": new Set(["port", "target", "cache"]),
    "export-docs": new Set(["port", "target", "cache"]),
    "export-mcp": new Set(["strict", "port", "target", "cache"]),
    "export-har": new Set(["format", "strict", "port", "target"]),
    "export-graphql": new Set(["strict", "base-url", "port", "target", "cache"]),
    "export-ci": new Set(["base-url", "port"]),
  };

  let checkedFormatCount = 0;
  for (const inv of invocations) {
    if (!inv.commandOrFlag.startsWith("export-")) continue;
    assert.ok(
      cliExporters.has(inv.commandOrFlag),
      `${inv.file}:${inv.line} references unknown exporter "${inv.commandOrFlag}" (${inv.raw})`
    );
    const disallowed = disallowedExportFlags[inv.commandOrFlag];
    if (disallowed) {
      for (const fl of inv.flags) {
        assert.equal(
          disallowed.has(fl),
          false,
          `${inv.file}:${inv.line} \`${inv.commandOrFlag}\` must not pass unsupported flag \`--${fl}\` (${inv.raw})`
        );
      }
    }
    const allowedFormats = cliExporters.get(inv.commandOrFlag) ?? null;

    const tokens = tokenizeShellSegment(inv.raw);
    for (let t = 2; t < tokens.length; t++) {
      const tok = tokens[t];
      if (tok === "--") break;
      let fmtVal: string | undefined;
      if (tok === "--format") {
        fmtVal = tokens[t + 1];
        assert.ok(
          fmtVal && !fmtVal.startsWith("-"),
          `${inv.file}:${inv.line} \`${inv.commandOrFlag} --format\` is missing a format value (${inv.raw})`
        );
        t++;
      } else if (tok.startsWith("--format=")) {
        fmtVal = tok.slice("--format=".length);
        assert.ok(
          fmtVal.length > 0,
          `${inv.file}:${inv.line} \`${inv.commandOrFlag} --format=\` is missing a format value (${inv.raw})`
        );
      }
      if (fmtVal === undefined) continue;

      assert.ok(
        allowedFormats !== null,
        `${inv.file}:${inv.line} \`${inv.commandOrFlag}\` does not accept --format in src/cli.ts (${inv.raw})`
      );
      if (inv.file === "site/src/data/workbenchData.ts" && fmtVal === "placeholder") {
        continue;
      }
      assert.ok(
        allowedFormats.has(fmtVal),
        `${inv.file}:${inv.line} invalid \`${inv.commandOrFlag} --format ${fmtVal}\`; valid values in src/cli.ts: [${[...allowedFormats].join(", ")}] (${inv.raw})`
      );
      checkedFormatCount++;
    }
  }

  assert.ok(
    checkedFormatCount >= 10,
    `Expected >= 10 concrete \`export-* --format <val>\` invocations checked across site/src/ and marketing/, got ${checkedFormatCount}`
  );
});

test("Permanent guard: Cycle 20 exporter SDK signatures (write*(contract, outPath, options?) and exportHarArchive without format)", () => {
  const writeExportFns = [
    "writeClientCode",
    "writeContractSchemas",
    "writeServerScaffold",
    "writeLoadSuite",
    "writeContractDocs",
    "writeMcpServer",
    "writeHarArchive",
    "writeGraphqlSchema",
    "writeCiPipeline",
  ];
  const writeCallRe = new RegExp(`\\b(${writeExportFns.join("|")})\\s*\\(`, "g");

  const skipQuoted = (src: string, idx: number): number => {
    const q = src[idx];
    let i = idx + 1;
    while (i < src.length) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === q) return i + 1;
      if ((q === '"' || q === "'") && src[i] === "\n") return i;
      i++;
    }
    return i;
  };

  const findSecondArgObjects = (
    src: string,
    callPattern: RegExp
  ): Array<{ fnName: string; line: number; topLevelKeys: string[] }> => {
    const out: Array<{ fnName: string; line: number; topLevelKeys: string[] }> = [];
    callPattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callPattern.exec(src)) !== null) {
      const fnName = m[1] || "exportHarArchive";
      let i = m.index + m[0].length;
      let paren = 1;
      let brace = 0;
      let bracket = 0;
      let objStart = -1;
      while (i < src.length && paren > 0) {
        const ch = src[i];
        if (ch === '"' || ch === "'" || ch === "`") {
          i = skipQuoted(src, i);
          continue;
        }
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        else if (ch === "{") brace++;
        else if (ch === "}") brace--;
        else if (ch === "," && paren === 1 && brace === 0 && bracket === 0) {
          let j = i + 1;
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === "{") objStart = j;
          break;
        }
        i++;
      }
      if (objStart === -1) continue;
      let k = objStart + 1;
      let innerBrace = 1;
      let innerParen = 0;
      let innerBracket = 0;
      let topLevelText = "";
      while (k < src.length && innerBrace > 0) {
        const ch = src[k];
        if (ch === '"' || ch === "'" || ch === "`") {
          k = skipQuoted(src, k);
          continue;
        }
        if (ch === "{") innerBrace++;
        else if (ch === "}") {
          innerBrace--;
          if (innerBrace === 0) break;
        } else if (ch === "(") innerParen++;
        else if (ch === ")") innerParen--;
        else if (ch === "[") innerBracket++;
        else if (ch === "]") innerBracket--;
        else if (innerBrace === 1 && innerParen === 0 && innerBracket === 0) {
          topLevelText += ch;
        }
        k++;
      }
      const line = src.slice(0, objStart).split(/\r?\n/).length;
      const topLevelKeys = topLevelText
        .split(",")
        .map((part) => part.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim())
        .filter((part) => part.length > 0)
        .map((part) => {
          const keyMatch = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|$)/);
          return keyMatch ? keyMatch[1] : "";
        })
        .filter((kName) => kName.length > 0);
      out.push({ fnName, line, topLevelKeys });
    }
    return out;
  };

  const exportHarRe = /\b(exportHarArchive)\s*\(/g;
  for (const abs of [
    ...walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"])),
    ...walkFiles(MARKETING_DIR, new Set([".md"])),
  ]) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    for (const badWrite of findSecondArgObjects(content, writeCallRe)) {
      assert.fail(
        `${rel}:${badWrite.line} must not pass options {...} as 2nd arg to ${badWrite.fnName}; signature is ${badWrite.fnName}(contract, outPath, options?)`
      );
    }
    for (const harCall of findSecondArgObjects(content, exportHarRe)) {
      assert.equal(
        harCall.topLevelKeys.includes("format"),
        false,
        `${rel}:${harCall.line} must not pass \`format\` option to exportHarArchive(contract, options)`
      );
    }
  }
});

test("Cycle 17 origin/master v0.5.0 discover/lock/merge/plugin SDK workbench, docs, comparison prerequisites, and writeHtmlReport signature guard", () => {
  const masterCli = loadCliSurface();
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle17Docs = [
    "marketing/guides/discover-lock-merge-and-plugins.md",
    "marketing/comparisons/vs-handrolled-rewrite-scripts.md",
    "marketing/launches/legacy-rewrite-migration-kit.md",
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/discover-lock-merge-and-plugins.md",
    "comparisons/vs-handrolled-rewrite-scripts.md",
    "launches/legacy-rewrite-migration-kit.md",
    "discover-lock-plugin-pipeline.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  for (const rel of cycle17Docs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );
    assert.ok(
      content.includes("discover-lock-plugin-pipeline.svg"),
      `${rel} must embed discover-lock-plugin-pipeline.svg`
    );
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128 / 128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0 / 128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);
    for (const numTok of ["31", "10", "12"]) {
      assert.match(content, new RegExp(`\\b${numTok}\\b`), `${rel} must cite origin/master count "${numTok}"`);
    }
    for (const exTok of [
      "examples/10-discover-refactor-lock/run.ts",
      "examples/plugins-parallel-gauntlet/run.ts",
    ]) {
      assert.ok(content.includes(exTok), `${rel} must reference ${exTok}`);
    }
    assert.equal(
      /\bcontract-diff\b/.test(content),
      false,
      `${rel} must not claim non-existent contract-diff CLI subcommand`
    );

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, masterCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must remain strictly origin/master without preview-scoped invocation (${inv.raw})`
        );
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            masterCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown top-level CLI flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            masterCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            masterCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
  }

  const handrolledComp = fs.readFileSync(
    path.join(MARKETING_DIR, "comparisons", "vs-handrolled-rewrite-scripts.md"),
    "utf8"
  );
  assert.ok(
    handrolledComp.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    'vs-handrolled-rewrite-scripts.md must include "When vibecode-anything Does Not Fit (Prerequisites)"'
  );
  assert.match(
    handrolledComp,
    /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i,
    "vs-handrolled-rewrite-scripts.md must document Node.js >= 20"
  );
  for (const adapter of ["playwright", "ffmpeg", "sharp"]) {
    assert.ok(
      handrolledComp.toLowerCase().includes(adapter),
      `vs-handrolled-rewrite-scripts.md must document optional adapter caveat for "${adapter}"`
    );
  }

  // Validate workbenchData.ts "sdk-plugins" tab & SDK_PLUGIN_SCENARIOS strictly on origin/master
  const workbenchPath = path.join(SITE_SRC_DIR, "data", "workbenchData.ts");
  const workbenchSource = fs.readFileSync(workbenchPath, "utf8");
  assert.ok(workbenchSource.includes('"sdk-plugins"'), 'workbenchData.ts must define "sdk-plugins" in WORKBENCH_TABS');
  assert.ok(workbenchSource.includes("SDK_PLUGIN_SCENARIOS"), "workbenchData.ts must export SDK_PLUGIN_SCENARIOS");
  for (const scenarioId of ["discover-lock", "merge-diff", "plugin-sdk"]) {
    assert.ok(
      workbenchSource.includes(`id: "${scenarioId}"`),
      `workbenchData.ts SDK_PLUGIN_SCENARIOS must include "${scenarioId}"`
    );
  }
  assert.equal(
    /\bcontract-diff\b/.test(workbenchSource),
    false,
    "workbenchData.ts must not claim non-existent contract-diff CLI subcommand"
  );
  assert.match(
    workbenchSource,
    /renderContractDiffMarkdown\(\s*diff\s*\)/,
    "workbenchData.ts must call renderContractDiffMarkdown(diff) with 1 argument"
  );
  assert.match(
    workbenchSource,
    /verifyContract\(\s*contract\s*,\s*\{[\s\S]*?pluginRegistry\s*:\s*registry/,
    "workbenchData.ts must pass pluginRegistry: registry inside verifyContract(contract, ctx)"
  );
  assert.match(
    workbenchSource,
    /writeHtmlReport\(\s*process\.cwd\(\)\s*,/,
    "workbenchData.ts must call writeHtmlReport(process.cwd(), ...)"
  );
  assert.ok(
    workbenchSource.includes("merge --with ./insomnia/.vibecode/contract.json --prefix insomnia --dry-run (JSON)"),
    "workbenchData.ts merge-diff scenario must use exact cliOutputTitle for merge --with ... --dry-run"
  );

  // Permanent SDK signature & property guards across site/src/ and marketing/
  const singleArgHtmlReportRe = /\bwriteHtmlReport\s*\(\s*\{/;
  const badLockProjectRe = /\blockProject\s*\(\s*(?!\{)/;
  const badSuggestedLockRe = /\bsuggestedLock\b/;
  const badIngestForceRe = /\bingest\s*\(\s*\{[^}]*\bforce\s*:/;
  const extractVerifyContractObjectArgs = (src: string): Array<{ line: number; topLevelKeys: string[] }> => {
    const out: Array<{ line: number; topLevelKeys: string[] }> = [];
    const callRe = /\bverifyContract\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(src)) !== null) {
      let i = m.index + m[0].length;
      let paren = 1;
      let brace = 0;
      let bracket = 0;
      let objStart = -1;
      while (i < src.length && paren > 0) {
        const ch = src[i];
        if (ch === '"' || ch === "'" || ch === "`") {
          const q = ch;
          i++;
          while (i < src.length) {
            if (src[i] === "\\") {
              i += 2;
              continue;
            }
            if (src[i] === q) {
              i++;
              break;
            }
            if ((q === '"' || q === "'") && src[i] === "\n") break;
            i++;
          }
          continue;
        }
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        else if (ch === "{") brace++;
        else if (ch === "}") brace--;
        else if (ch === "," && paren === 1 && brace === 0 && bracket === 0) {
          let j = i + 1;
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === "{") objStart = j;
          break;
        }
        i++;
      }
      if (objStart === -1) continue;
      let k = objStart + 1;
      let innerBrace = 1;
      let innerParen = 0;
      let innerBracket = 0;
      let topLevelText = "";
      while (k < src.length && innerBrace > 0) {
        const ch = src[k];
        if (ch === '"' || ch === "'" || ch === "`") {
          const q = ch;
          k++;
          while (k < src.length) {
            if (src[k] === "\\") {
              k += 2;
              continue;
            }
            if (src[k] === q) {
              k++;
              break;
            }
            if ((q === '"' || q === "'") && src[k] === "\n") break;
            k++;
          }
          continue;
        }
        if (ch === "{") innerBrace++;
        else if (ch === "}") {
          innerBrace--;
          if (innerBrace === 0) break;
        } else if (ch === "(") innerParen++;
        else if (ch === ")") innerParen--;
        else if (ch === "[") innerBracket++;
        else if (ch === "]") innerBracket--;
        else if (innerBrace === 1 && innerParen === 0 && innerBracket === 0) {
          topLevelText += ch;
        }
        k++;
      }
      const line = src.slice(0, objStart).split(/\r?\n/).length;
      const topLevelKeys = topLevelText
        .split(",")
        .map((part) => part.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim())
        .filter((part) => part.length > 0)
        .map((part) => {
          const keyMatch = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|$)/);
          return keyMatch ? keyMatch[1] : "";
        })
        .filter((kName) => kName.length > 0);
      out.push({ line, topLevelKeys });
    }
    return out;
  };
  for (const abs of [
    ...walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"])),
    ...walkFiles(MARKETING_DIR, new Set([".md"])),
  ]) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      singleArgHtmlReportRe.test(content),
      false,
      `${rel} must not call writeHtmlReport({...}); signature is writeHtmlReport(workspaceDir, options)`
    );
    assert.equal(
      badLockProjectRe.test(content),
      false,
      `${rel} must not call lockProject(...) without an options object { ... }`
    );
    assert.equal(
      badSuggestedLockRe.test(content),
      false,
      `${rel} must not reference non-existent ProjectDiscoveryReport.suggestedLock`
    );
    assert.equal(
      badIngestForceRe.test(content),
      false,
      `${rel} must not pass force: in ingest({...}); IngestOptions uses forceManifest`
    );
    for (const ctxCall of extractVerifyContractObjectArgs(content)) {
      assert.ok(
        ctxCall.topLevelKeys.includes("target"),
        `${rel}:${ctxCall.line} verifyContract(contract, { ... }) must include required OracleContext.target`
      );
    }
  }

  const ecosystemSource = fs.readFileSync(path.join(SITE_SRC_DIR, "data", "ecosystemData.ts"), "utf8");
  assert.match(
    ecosystemSource,
    /writeHtmlReport\(\s*process\.cwd\(\)\s*,\s*\{\s*contract\s*,\s*report\s*\}\s*\)/,
    "ecosystemData.ts must call writeHtmlReport(process.cwd(), { contract, report })"
  );
});

test("Cycle 18 periodic audit: 100% >=38 corpus .md + >=16 assets/*.svg indexed with 0 broken links, 8/8 comparison prerequisites, and zero fluff/stale claims", () => {
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");

  const indexedSubdirs = ["launches", "comparisons", "guides", "readme-proposals"];
  const corpusMdFiles: string[] = [];
  for (const sub of indexedSubdirs) {
    corpusMdFiles.push(...walkFiles(path.join(MARKETING_DIR, sub), new Set([".md"])));
  }
  assert.ok(
    corpusMdFiles.length >= 41,
    `Expected >= 41 corpus markdown files across marketing/{launches,comparisons,guides,readme-proposals}/, got ${corpusMdFiles.length}`
  );
  for (const abs of corpusMdFiles) {
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must index "${relFromMarketing}"`
    );
  }

  const allMarketingMdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(
    allMarketingMdFiles.length >= 42,
    `Expected >= 42 total marketing/**/*.md files (corpus + README.md), got ${allMarketingMdFiles.length}`
  );

  const assetsDir = path.join(ROOT, "assets");
  const assetSvgs = fs
    .readdirSync(assetsDir)
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  assert.ok(assetSvgs.length >= 17, `Expected >= 17 .svg files under assets/, got ${assetSvgs.length}`);
  for (const svgName of assetSvgs) {
    assert.ok(
      marketingReadme.includes(`../assets/${svgName}`) || marketingReadme.includes(`assets/${svgName}`),
      `marketing/README.md must index assets/${svgName}`
    );
  }

  // Resolve every relative [...](...) markdown link in marketing/README.md on disk
  let resolvedRelativeLinks = 0;
  for (const match of marketingReadme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(MARKETING_DIR, cleanPath);
    assert.equal(
      fs.existsSync(resolved),
      true,
      `Broken relative link in marketing/README.md: "${rawTarget}" -> ${resolved}`
    );
    resolvedRelativeLinks++;
  }
  assert.ok(
    resolvedRelativeLinks >= 58,
    `Expected >= 58 resolved relative links in marketing/README.md, got ${resolvedRelativeLinks}`
  );

  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.equal(
    comparisonFiles.length,
    11,
    `Expected 11 files under marketing/comparisons/, got ${comparisonFiles.length}`
  );
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;
  for (const abs of comparisonFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.ok(
      content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
      `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
    );
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20 runtime prerequisite`);
  }

  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;
  const staleVersionRe = /(?<!@)\bv0\.4\.0\b/i;
  const staleCountRe = /\b(?:8\s+(?:MCP\s+)?tools|29\s+CLI|74\s+suites|712\s+passing)\b/i;

  for (const abs of allMarketingMdFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const fluffMatch = content.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = content.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    if (rel !== "marketing/readme-proposals/README-hero-v05.md") {
      assert.equal(staleVersionRe.test(content), false, `Found stale v0.4.0 reference in ${rel}`);
    }
    assert.equal(staleCountRe.test(content), false, `Found stale count reference in ${rel}`);
  }

  for (const abs of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(abs, "utf8"));
    const fluffMatch = stripped.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = stripped.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    assert.equal(staleVersionRe.test(stripped), false, `Found stale v0.4.0 reference in ${rel}`);
    assert.equal(staleCountRe.test(stripped), false, `Found stale count reference in ${rel}`);
  }
});

test("Cycle 19 origin/master v0.5.0 --from-tests, fixtures, --fs-diff, --affected/watch --smart, diagnose/flake truth guards", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle19Docs = [
    "marketing/guides/test-import-fixtures-and-smart-watch.md",
    "marketing/comparisons/vs-ai-eval-harnesses.md",
    "marketing/launches/brownfield-watch-and-test-import-kit.md",
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/test-import-fixtures-and-smart-watch.md",
    "comparisons/vs-ai-eval-harnesses.md",
    "launches/brownfield-watch-and-test-import-kit.md",
    "test-import-watch-smart.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  for (const rel of cycle19Docs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );
    assert.ok(
      content.includes("test-import-watch-smart.svg"),
      `${rel} must embed test-import-watch-smart.svg`
    );
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128 / 128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0 / 128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);
    assert.ok(content.includes("v0.5.0"), `${rel} must cite v0.5.0`);

    for (const previewToken of [
      "feat/team-technical",
      "--serve",
      "--wait-on",
      "--domain mcp",
      "vibecode-anything compare",
      "vibecode-anything record",
    ]) {
      assert.equal(
        content.includes(previewToken),
        false,
        `${rel} must remain strictly origin/master without Preview marker "${previewToken}"`
      );
    }

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must remain strictly origin/master without preview-scoped invocation (${inv.raw})`
        );
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            masterCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown top-level CLI flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            masterCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            masterCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
  }

  const aiEvalComp = fs.readFileSync(
    path.join(MARKETING_DIR, "comparisons", "vs-ai-eval-harnesses.md"),
    "utf8"
  );
  assert.ok(
    aiEvalComp.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    'vs-ai-eval-harnesses.md must include "When vibecode-anything Does Not Fit (Prerequisites)"'
  );
  assert.match(
    aiEvalComp,
    /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i,
    "vs-ai-eval-harnesses.md must document Node.js >= 20"
  );
  for (const adapter of ["playwright", "ffmpeg", "sharp", "adb"]) {
    assert.ok(
      aiEvalComp.toLowerCase().includes(adapter),
      `vs-ai-eval-harnesses.md must document optional adapter caveat for "${adapter}"`
    );
  }

  // Guard against non-existent origin/master flags across site/src/ and marketing/ (outside Preview-scoped snippets)
  for (const abs of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => hasSnippetPreviewContext(lines, line);
    for (const seg of extractTsStringAndCodeSegments(content)) {
      for (const inv of extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine)) {
        if (inv.previewScoped) continue;
        assert.equal(
          inv.commandOrFlag === "watch" && inv.flags.includes("config"),
          false,
          `${rel}:${inv.line} must not use watch --config outside Preview-scoped snippets`
        );
        assert.equal(
          inv.commandOrFlag === "flake" && inv.flags.includes("config"),
          false,
          `${rel}:${inv.line} must not use flake --config outside Preview-scoped snippets`
        );
        assert.equal(
          inv.commandOrFlag === "verify" && inv.flags.includes("fs-diff"),
          false,
          `${rel}:${inv.line} must not use verify --fs-diff outside Preview-scoped snippets`
        );
      }
    }
  }
  for (const abs of walkFiles(MARKETING_DIR, new Set([".md"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const fileLevelPreview = hasFileLevelPreviewBanner(rel, content);
    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) => fileLevelPreview || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      for (const inv of extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine)) {
        if (inv.previewScoped) continue;
        assert.equal(
          inv.commandOrFlag === "watch" && inv.flags.includes("config"),
          false,
          `${rel}:${inv.line} must not use watch --config outside Preview-scoped snippets`
        );
        assert.equal(
          inv.commandOrFlag === "flake" && inv.flags.includes("config"),
          false,
          `${rel}:${inv.line} must not use flake --config outside Preview-scoped snippets`
        );
        assert.equal(
          inv.commandOrFlag === "verify" && inv.flags.includes("fs-diff"),
          false,
          `${rel}:${inv.line} must not use verify --fs-diff outside Preview-scoped snippets`
        );
      }
    }
  }

  // Validate workbenchData.ts "watch-import" tab & WATCH_IMPORT_SCENARIOS
  const workbenchSource = fs.readFileSync(path.join(SITE_SRC_DIR, "data", "workbenchData.ts"), "utf8");
  assert.ok(workbenchSource.includes('"watch-import"'), 'workbenchData.ts must define "watch-import" in WORKBENCH_TABS');
  assert.ok(workbenchSource.includes("WATCH_IMPORT_SCENARIOS"), "workbenchData.ts must export WATCH_IMPORT_SCENARIOS");
  for (const token of [
    "--from-tests",
    "--fs-diff",
    "--no-fixtures",
    "--allow-fixture-commands",
    "--affected",
    "watch --smart",
    "diagnose --brief",
    "flake --runs",
    "examples/test-import-and-fixtures/run.ts",
    "examples/impact-smart-watch-strength/run.ts",
    "examples/diagnose-and-flake/run.ts",
  ]) {
    assert.ok(
      workbenchSource.includes(token),
      `workbenchData.ts WATCH_IMPORT_SCENARIOS must cover "${token}"`
    );
  }
});

test("Cycle 20 origin/master v0.5.0 contract-to-stack codegen, validators, load, llms.txt docs & CI truth guards", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle20Docs = [
    "marketing/guides/contract-to-stack-codegen-and-load.md",
    "marketing/comparisons/vs-openapi-generator-and-codegen.md",
    "marketing/launches/contract-to-stack-codegen-kit.md",
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/contract-to-stack-codegen-and-load.md",
    "comparisons/vs-openapi-generator-and-codegen.md",
    "launches/contract-to-stack-codegen-kit.md",
    "codegen-stack-pipeline.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  const allMarketingMdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.ok(
    allMarketingMdFiles.length >= 47,
    `Expected >= 47 total marketing/**/*.md files in Cycle 20+, got ${allMarketingMdFiles.length}`
  );
  const assetSvgs = fs
    .readdirSync(path.join(ROOT, "assets"))
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  assert.ok(
    assetSvgs.length >= 19,
    `Expected >= 19 .svg files under assets/ in Cycle 20+, got ${assetSvgs.length}`
  );
  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.ok(
    comparisonFiles.length >= 10,
    `Expected >= 10 files under marketing/comparisons/ in Cycle 20+, got ${comparisonFiles.length}`
  );

  for (const rel of cycle20Docs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `Expected concrete runnable command or repo verification path in first 15 non-empty lines of ${rel}`
    );
    assert.ok(
      content.includes("codegen-stack-pipeline.svg"),
      `${rel} must embed codegen-stack-pipeline.svg`
    );
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128 / 128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0 / 128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);
    assert.ok(content.includes("v0.5.0"), `${rel} must cite v0.5.0`);

    for (const previewToken of [
      "feat/team-technical",
      "--serve",
      "--wait-on",
      "--serve-timeout",
      "--ref",
      "--normalize",
      "--save",
      "--domain mcp",
      "vibecode-anything compare",
      "vibecode-anything record",
    ]) {
      assert.equal(
        content.includes(previewToken),
        false,
        `${rel} must remain strictly origin/master without Preview marker "${previewToken}"`
      );
    }

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      const extracted = extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine);
      for (const inv of extracted) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must remain strictly origin/master without preview-scoped invocation (${inv.raw})`
        );
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            masterCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown top-level CLI flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            masterCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            masterCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
  }

  const openapiComp = fs.readFileSync(
    path.join(MARKETING_DIR, "comparisons", "vs-openapi-generator-and-codegen.md"),
    "utf8"
  );
  assert.ok(
    openapiComp.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    'vs-openapi-generator-and-codegen.md must include "When vibecode-anything Does Not Fit (Prerequisites)"'
  );
  assert.match(
    openapiComp,
    /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i,
    "vs-openapi-generator-and-codegen.md must document Node.js >= 20"
  );
  for (const adapter of ["playwright", "ffmpeg", "sharp", "adb"]) {
    assert.ok(
      openapiComp.toLowerCase().includes(adapter),
      `vs-openapi-generator-and-codegen.md must document optional adapter caveat for "${adapter}"`
    );
  }

  // Validate workbenchData.ts "codegen-stack" tab & CODEGEN_STACK_SCENARIOS strictly on origin/master
  const workbenchSource = fs.readFileSync(path.join(SITE_SRC_DIR, "data", "workbenchData.ts"), "utf8");
  assert.ok(workbenchSource.includes('"codegen-stack"'), 'workbenchData.ts must define "codegen-stack" in WORKBENCH_TABS');
  assert.ok(workbenchSource.includes("CODEGEN_STACK_SCENARIOS"), "workbenchData.ts must export CODEGEN_STACK_SCENARIOS");
  for (const scenarioId of ["clients-har-mcp", "schemas-servers", "docs-load-ci"]) {
    assert.ok(
      workbenchSource.includes(`id: "${scenarioId}"`),
      `workbenchData.ts CODEGEN_STACK_SCENARIOS must include "${scenarioId}"`
    );
  }
  for (const token of [
    "export-client",
    "export-har",
    "export-graphql",
    "export-mcp",
    "export-schema",
    "export-server",
    "export-load",
    "export-docs",
    "export-ci",
    "examples/13-client-codegen-har-replay/run.ts",
    "examples/15-graphql-mcp-export/run.ts",
    "examples/16-schema-load-export/run.ts",
    "examples/17-docs-asyncapi-export/run.ts",
    "examples/18-proto-ci-export/run.ts",
  ]) {
    assert.ok(
      workbenchSource.includes(token),
      `workbenchData.ts CODEGEN_STACK_SCENARIOS must cover "${token}"`
    );
  }
});

test("Cycle 21 periodic audit: 100% 45 .md + 18 SVGs indexed, 0 broken relative links across all 45 .md, 10/10 comparison prereqs, 0 fluff/stale tokens, and Preview banner integrity", () => {
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");

  // 1. 100% marketing/README.md indexing: 52 corpus .md + 53 total .md + 22 assets/*.svg
  const indexedSubdirs = ["launches", "comparisons", "guides", "readme-proposals"];
  const corpusMdFiles: string[] = [];
  for (const sub of indexedSubdirs) {
    corpusMdFiles.push(...walkFiles(path.join(MARKETING_DIR, sub), new Set([".md"])));
  }
  assert.equal(
    corpusMdFiles.length,
    52,
    `Expected exact 52 corpus markdown files across marketing/{launches,comparisons,guides,readme-proposals}/, got ${corpusMdFiles.length}`
  );
  for (const abs of corpusMdFiles) {
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must index "${relFromMarketing}"`
    );
  }

  const allMarketingMdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.equal(
    allMarketingMdFiles.length,
    53,
    `Expected exact 53 total marketing/**/*.md files (52 corpus + README.md), got ${allMarketingMdFiles.length}`
  );

  const assetSvgs = fs
    .readdirSync(path.join(ROOT, "assets"))
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  assert.equal(assetSvgs.length, 22, `Expected exact 22 .svg files under assets/, got ${assetSvgs.length}`);
  for (const svgName of assetSvgs) {
    assert.ok(
      marketingReadme.includes(`../assets/${svgName}`) || marketingReadme.includes(`assets/${svgName}`),
      `marketing/README.md must index assets/${svgName}`
    );
  }

  // 2. Zero broken relative links across ALL 52 marketing/**/*.md files (>= 72 resolved links in marketing/README.md)
  let readmeResolvedLinks = 0;
  for (const abs of allMarketingMdFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const proseWithoutFences = content.replace(/```[\s\S]*?```/g, "");
    for (const match of proseWithoutFences.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
      if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
      const cleanPath = rawTarget.split("#")[0].split("?")[0];
      if (!cleanPath) continue;
      const resolved = path.resolve(path.dirname(abs), cleanPath);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `Broken relative link in ${rel}: "${rawTarget}" -> ${resolved}`
      );
      if (abs === marketingReadmePath) {
        readmeResolvedLinks++;
      }
    }
  }
  assert.ok(
    readmeResolvedLinks >= 72,
    `Expected >= 72 resolved relative links in marketing/README.md, got ${readmeResolvedLinks}`
  );

  // 3. 11/11 comparisons enforce "When vibecode-anything Does Not Fit (Prerequisites)", Node.js >= 20, and runnable top-15 command
  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.equal(comparisonFiles.length, 11, `Expected 11 files under marketing/comparisons/, got ${comparisonFiles.length}`);
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  for (const abs of comparisonFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.ok(
      content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
      `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
    );
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20 runtime prerequisite`);
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `${rel} must include a runnable command or repo verification path in first 15 non-empty lines`
    );
  }

  // 4. Zero fluff/puffery terms, zero un-scoped v0.4.0, and zero stale counts across all 45 marketing/**/*.md and comment-stripped site/src/**/*.{ts,tsx}
  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;
  const staleVersionRe = /(?<!@)\bv0\.4\.0\b/i;
  const staleCountRe = /\b(?:8\s+(?:MCP\s+)?tools|29\s+CLI|74\s+suites|712\s+passing)\b/i;

  for (const abs of allMarketingMdFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const fluffMatch = content.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = content.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    if (rel !== "marketing/readme-proposals/README-hero-v05.md") {
      assert.equal(staleVersionRe.test(content), false, `Found stale v0.4.0 reference in ${rel}`);
    }
    assert.equal(staleCountRe.test(content), false, `Found stale count reference in ${rel}`);
  }

  for (const abs of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(abs, "utf8"));
    const fluffMatch = stripped.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = stripped.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    assert.equal(staleVersionRe.test(stripped), false, `Found stale v0.4.0 reference in ${rel}`);
    assert.equal(staleCountRe.test(stripped), false, `Found stale count reference in ${rel}`);
  }

  // 5. Zero un-scoped Preview tokens in strictMasterOnlyFiles & top-15-line Preview banner integrity on Preview-badged .md files
  const previewOnlyTokens = [
    "feat/team-technical",
    "vibecode-anything record",
    "vibecode-anything compare",
    "--serve",
    "--wait-on",
    "--domain mcp",
  ];
  for (const rel of STRICT_MASTER_ONLY_FILES) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const token of previewOnlyTokens) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} must remain strictly origin/master without Preview token "${token}"`
      );
    }
  }

  const previewBadgedMdFiles = [
    "marketing/guides/record-proxy-preview.md",
    "marketing/launches/record-proxy-teaser.md",
    "marketing/guides/managed-serve-preview.md",
    "marketing/guides/redteam-dogfood-preview.md",
    "marketing/guides/live-compare-preview.md",
    "marketing/guides/mcp-differential-preview.md",
    "marketing/launches/mcp-differential-teaser.md",
    "marketing/guides/cycle6-redteam-and-config-argv-preview.md",
    "marketing/guides/stream-ws-differential-preview.md",
    "marketing/launches/stream-ws-differential-teaser.md",
    "marketing/guides/async-webhook-poll-preview.md",
    "marketing/launches/async-webhook-poll-teaser.md",
  ];
  for (const rel of previewBadgedMdFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected Preview-badged file ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must carry an explicit top-15-line Preview banner referencing feat/team-technical (not yet merged)`
    );
  }
});

test("Cycle 22 [SHIP-T2M-C7] stream/WS differential preview, mock --strict-query, case study, README index, and docs/index.html v0.5.0 isolation", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle22PreviewDocs = [
    "marketing/guides/stream-ws-differential-preview.md",
    "marketing/launches/stream-ws-differential-teaser.md",
  ];

  const marketingReadme = fs.readFileSync(path.join(MARKETING_DIR, "README.md"), "utf8");
  for (const indexToken of [
    "guides/stream-ws-differential-preview.md",
    "launches/stream-ws-differential-teaser.md",
    "stream-ws-differential-preview.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  for (const rel of cycle22PreviewDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must carry explicit top-15-line Preview banner referencing feat/team-technical (not yet merged)`
    );
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(top15, actionableRe, `${rel} must include runnable command in top 15 non-empty lines`);
    assert.ok(
      top15.includes("examples/tech-stream-differential/run.ts") ||
        top15.includes("compare --domain stream"),
      `${rel} top 15 lines must include examples/tech-stream-differential/run.ts or compare --domain stream`
    );
    assert.ok(
      content.includes("stream-ws-differential-preview.svg"),
      `${rel} must embed stream-ws-differential-preview.svg`
    );
    for (const metricToken of ["3f9767f", "1303/1304", "20/20", "2.78x"]) {
      assert.ok(content.includes(metricToken), `${rel} must cite "${metricToken}"`);
    }
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128/128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0/128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    let previewCmdCount = 0;
    for (const seg of extractMarkdownCodeSegments(content)) {
      for (const inv of extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine)) {
        assert.equal(
          inv.previewScoped,
          true,
          `${rel}:${inv.line} preview invocation must be preview-scoped (${inv.raw})`
        );
        previewCmdCount++;
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            previewCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown preview top-level flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            previewCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown preview CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            previewCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown preview CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
    assert.ok(previewCmdCount >= 2, `Expected >= 2 preview CLI invocations in ${rel}, got ${previewCmdCount}`);
  }

  // Validate caseStudiesData.ts "preview-cycle7-stream" entry & preview scoping
  const caseDataPath = path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts");
  const caseDataSource = fs.readFileSync(caseDataPath, "utf8");
  const c7Start = caseDataSource.indexOf('id: "preview-cycle7-stream"');
  assert.ok(c7Start !== -1, 'caseStudiesData.ts must define "preview-cycle7-stream"');
  const c7Slice = caseDataSource.slice(c7Start);
  for (const requiredToken of [
    'branchScope: "preview"',
    "3f9767f",
    "feat/team-technical",
    "not yet merged",
    "examples/tech-stream-differential/run.ts",
    "compare --domain stream",
    "mock --port 0 --strict-query",
    "1303/1304",
    "20/20",
    "2.78x",
    "128/128",
    "0/128",
  ]) {
    assert.ok(
      c7Slice.includes(requiredToken),
      `caseStudiesData.ts preview-cycle7-stream must include "${requiredToken}"`
    );
  }
  const caseDataLines = caseDataSource.split(/\r?\n/);
  const c7StartLine = caseDataSource.slice(0, c7Start).split(/\r?\n/).length;
  const isCasePreviewAtLine = (line: number) => hasSnippetPreviewContext(caseDataLines, line);
  for (const seg of extractTsStringAndCodeSegments(c7Slice)) {
    for (const inv of extractInvocationsFromCommandText(
      "site/src/data/caseStudiesData.ts",
      seg.text,
      c7StartLine + seg.line - 1,
      previewCli,
      isCasePreviewAtLine
    )) {
      assert.equal(
        inv.previewScoped,
        true,
        `caseStudiesData.ts:${inv.line} preview-cycle7-stream CLI invocation must carry Preview scope (${inv.raw})`
      );
      if (!inv.commandOrFlag.startsWith("-")) {
        assert.ok(
          previewCli.commands.has(inv.commandOrFlag),
          `caseStudiesData.ts:${inv.line} unknown preview CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
        );
      }
      for (const fl of inv.flags) {
        assert.ok(
          previewCli.allFlags.has(fl),
          `caseStudiesData.ts:${inv.line} unknown preview CLI flag "--${fl}" (${inv.raw})`
        );
      }
    }
  }

  // docs/index.html remains strictly origin/master isolated (no Cycle 7 Preview leaks)
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const forbidden of [
    "3f9767f",
    "--domain stream",
    "--strict-query",
    "stream-ws-differential-preview",
    "feat/team-technical",
  ]) {
    assert.equal(
      docsHtml.includes(forbidden),
      false,
      `docs/index.html must remain strictly origin/master without Preview token "${forbidden}"`
    );
  }
});

test("Cycle 23 [MKT-C23] origin/master v0.5.0 --mode reskin, WCAG 2.1 AA/AAA, responsive breakpoints, 3x3 spatial triage, tsc --strict SDK snippet & README parity", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle23Docs = [
    "marketing/guides/reskin-wcag-and-spatial-triage.md",
    "marketing/comparisons/vs-visual-regression-and-a11y.md",
    "marketing/launches/visual-reskin-wcag-kit.md",
  ];

  // 1. marketing/README.md indexes all 4 new Cycle 23 assets with 0 broken links
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");
  for (const indexToken of [
    "guides/reskin-wcag-and-spatial-triage.md",
    "comparisons/vs-visual-regression-and-a11y.md",
    "launches/visual-reskin-wcag-kit.md",
    "reskin-wcag-spatial-proof.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }

  for (const match of marketingReadme.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(MARKETING_DIR, cleanPath);
    assert.equal(fs.existsSync(resolved), true, `Broken relative link in marketing/README.md: "${rawTarget}"`);
  }

  // 2. All 3 Cycle 23 markdown docs stay strictly origin/master v0.5.0
  for (const rel of cycle23Docs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(top15, actionableRe, `${rel} must include runnable command in top 15 non-empty lines`);
    assert.ok(
      top15.includes("examples/reskin-wcag-responsive/run.ts"),
      `${rel} top 15 non-empty lines must cite examples/reskin-wcag-responsive/run.ts`
    );
    assert.ok(
      content.includes("reskin-wcag-spatial-proof.svg"),
      `${rel} must embed reskin-wcag-spatial-proof.svg`
    );
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128 / 128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0 / 128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);
    assert.ok(content.includes("v0.5.0"), `${rel} must cite v0.5.0`);
    assert.ok(content.includes("--mode reskin"), `${rel} must reference --mode reskin`);
    assert.ok(content.includes("COLOR_CONTRAST_FAIL"), `${rel} must reference COLOR_CONTRAST_FAIL`);
    for (const vp of ["390x844", "768x1024", "1440x900"]) {
      assert.ok(content.includes(vp), `${rel} must reference viewport ${vp}`);
    }

    for (const previewToken of [
      "feat/team-technical",
      "--serve",
      "--wait-on",
      "--serve-timeout",
      "--ref",
      "--normalize",
      "--save",
      "--domain mcp",
      "--domain stream",
      "--strict-query",
      "vibecode-anything compare",
      "vibecode-anything record",
    ]) {
      assert.equal(
        content.includes(previewToken),
        false,
        `${rel} must remain strictly origin/master without Preview token "${previewToken}"`
      );
    }

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    for (const seg of extractMarkdownCodeSegments(content)) {
      for (const inv of extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine)) {
        assert.equal(
          inv.previewScoped,
          false,
          `${rel}:${inv.line} must remain strictly origin/master without preview-scoped invocation (${inv.raw})`
        );
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            masterCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown top-level CLI flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            masterCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            masterCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
  }

  // 3. Real tsc --strict compile check on the TypeScript SDK snippet in marketing/guides/reskin-wcag-and-spatial-triage.md
  const guideContent = fs.readFileSync(
    path.join(MARKETING_DIR, "guides", "reskin-wcag-and-spatial-triage.md"),
    "utf8"
  );
  // Permanent regression guard: theme luminance polarity ("dark" when luminance < 0.35 else "light")
  assert.match(
    guideContent,
    /`theme`\s*\(`"dark"`\s+when\s+`luminance\s*<\s*0\.35`\s+else\s+`"light"`\)/,
    'marketing/guides/reskin-wcag-and-spatial-triage.md must document theme as "dark" when luminance < 0.35 else "light"'
  );
  assert.equal(
    /`theme`\s*\(`"light"`\s+when\s+`luminance\s*<\s*0\.35`/.test(guideContent),
    false,
    'marketing/guides/reskin-wcag-and-spatial-triage.md must not invert theme polarity ("light" when luminance < 0.35)'
  );
  const tsFenceMatch = guideContent.match(/```ts\r?\n([\s\S]*?)```/);
  assert.ok(tsFenceMatch, "marketing/guides/reskin-wcag-and-spatial-triage.md must include a ```ts SDK snippet");
  const tsSnippet = tsFenceMatch[1];
  for (const sdkSym of ["auditWcagContrast", "computeSpatialQuadrantHeatmap", "diagnoseReport"]) {
    assert.ok(tsSnippet.includes(sdkSym), `Cycle 23 TS SDK snippet must import/use "${sdkSym}"`);
  }
  const distIndexDts = path.join(ROOT, "dist", "index.d.ts");
  assert.equal(fs.existsSync(distIndexDts), true, "Expected built dist/index.d.ts for tsc --strict SDK snippet check");
  const tscBin = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
  assert.equal(fs.existsSync(tscBin), true, "Expected node_modules/typescript/bin/tsc to exist");

  const tmpTscDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c23-tsc-"));
  try {
    const snippetPath = path.join(tmpTscDir, "snippet.mts");
    const tsconfigPath = path.join(tmpTscDir, "tsconfig.json");
    fs.writeFileSync(snippetPath, tsSnippet, "utf8");
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ["node"],
            paths: {
              "vibecode-anything": [distIndexDts.replace(/\\/g, "/")],
            },
            typeRoots: [path.join(ROOT, "node_modules", "@types").replace(/\\/g, "/")],
          },
          files: [snippetPath.replace(/\\/g, "/")],
        },
        null,
        2
      ),
      "utf8"
    );
    execFileSync(process.execPath, [tscBin, "-p", tsconfigPath], {
      cwd: tmpTscDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    fs.rmSync(tmpTscDir, { recursive: true, force: true });
  }

  // 4. 11/11 marketing/comparisons/*.md prerequisite guard + vs-visual-regression-and-a11y.md adapter caveats
  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.equal(comparisonFiles.length, 11, `Expected 11 marketing/comparisons/*.md files, got ${comparisonFiles.length}`);
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;
  for (const abs of comparisonFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.ok(
      content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
      `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
    );
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20`);
  }
  const visualComp = fs.readFileSync(
    path.join(MARKETING_DIR, "comparisons", "vs-visual-regression-and-a11y.md"),
    "utf8"
  );
  for (const adapter of ["playwright", "ffmpeg", "sharp", "adb", "axe-core"]) {
    assert.ok(
      visualComp.toLowerCase().includes(adapter),
      `vs-visual-regression-and-a11y.md must document caveat for "${adapter}"`
    );
  }

  // 5. caseStudiesData.ts "ex-reskin-wcag" master scope, CLI validity & exact offline metrics
  const caseDataSource = fs.readFileSync(path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts"), "utf8");
  const c23Start = caseDataSource.indexOf('id: "ex-reskin-wcag"');
  const nextCaseIdx = caseDataSource.indexOf('id: "preview-cycle3-dogfood"');
  assert.ok(c23Start !== -1 && nextCaseIdx !== -1 && c23Start < nextCaseIdx, 'caseStudiesData.ts must define "ex-reskin-wcag"');
  const c23Slice = caseDataSource.slice(c23Start, nextCaseIdx);
  for (const requiredToken of [
    'branchScope: "master"',
    "examples/reskin-wcag-responsive/run.ts",
    "ssim=0.225",
    "regionIoU=1.00",
    "wcagAA=7.83:1",
    "1.41:1",
    "COLOR_CONTRAST_FAIL",
    "390x844",
    "768x1024",
    "1440x900",
    "visualSkipped=3",
    "behavioralPassed=2/2",
    "128/128",
    "0/128",
  ]) {
    assert.ok(
      c23Slice.includes(requiredToken),
      `caseStudiesData.ts ex-reskin-wcag must include "${requiredToken}"`
    );
  }
  const caseDataLines = caseDataSource.split(/\r?\n/);
  const c23StartLine = caseDataSource.slice(0, c23Start).split(/\r?\n/).length;
  const isCasePreviewAtLine = (line: number) => hasSnippetPreviewContext(caseDataLines, line);
  for (const seg of extractTsStringAndCodeSegments(c23Slice)) {
    for (const inv of extractInvocationsFromCommandText(
      "site/src/data/caseStudiesData.ts",
      seg.text,
      c23StartLine + seg.line - 1,
      previewCli,
      isCasePreviewAtLine
    )) {
      assert.equal(
        inv.previewScoped,
        false,
        `caseStudiesData.ts:${inv.line} ex-reskin-wcag CLI invocation must be origin/master (${inv.raw})`
      );
      if (inv.commandOrFlag.startsWith("-")) {
        assert.ok(
          masterCli.topFlags.has(inv.commandOrFlag),
          `caseStudiesData.ts:${inv.line} unknown origin/master top-level flag "${inv.commandOrFlag}"`
        );
      } else {
        assert.ok(
          masterCli.commands.has(inv.commandOrFlag),
          `caseStudiesData.ts:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}"`
        );
      }
      for (const fl of inv.flags) {
        assert.ok(
          masterCli.allFlags.has(fl),
          `caseStudiesData.ts:${inv.line} unknown origin/master CLI flag "--${fl}"`
        );
      }
    }
  }

  // 6. docs/index.html untouched (<= 85,500 B) and free of Preview tokens
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const forbidden of [
    "3f9767f",
    "--domain stream",
    "--strict-query",
    "stream-ws-differential-preview",
    "feat/team-technical",
  ]) {
    assert.equal(
      docsHtml.includes(forbidden),
      false,
      `docs/index.html must remain strictly origin/master without Preview token "${forbidden}"`
    );
  }
});

test("Cycle 24 periodic audit: 50 marketing/**/*.md, 20/20 SVGs (18 mirrored), 100% README index, 0 broken links across 50 .md + docs/index.html, 11/11 comparison prereqs, 0 fluff/stale claims, and STRICT_MASTER_ONLY_FILES purity", () => {
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");

  // 1. 52 corpus .md + 1 README.md = 53 total .md, 100% indexed in marketing/README.md
  const indexedSubdirs = ["launches", "comparisons", "guides", "readme-proposals"];
  const corpusMdFiles: string[] = [];
  for (const sub of indexedSubdirs) {
    corpusMdFiles.push(...walkFiles(path.join(MARKETING_DIR, sub), new Set([".md"])));
  }
  assert.equal(
    corpusMdFiles.length,
    52,
    `Expected exact 52 corpus markdown files across marketing/{launches,comparisons,guides,readme-proposals}/, got ${corpusMdFiles.length}`
  );
  for (const abs of corpusMdFiles) {
    const relFromMarketing = path.relative(MARKETING_DIR, abs).replace(/\\/g, "/");
    assert.ok(
      marketingReadme.includes(relFromMarketing),
      `marketing/README.md must index "${relFromMarketing}"`
    );
  }

  const allMarketingMdFiles = walkFiles(MARKETING_DIR, new Set([".md"]));
  assert.equal(
    allMarketingMdFiles.length,
    53,
    `Expected exact 53 total marketing/**/*.md files (52 corpus + README.md), got ${allMarketingMdFiles.length}`
  );

  // 2. 22 assets/*.svg + 22 site/public/*.svg (20 byte-identical mirrored), 100% indexed in marketing/README.md
  const assetSvgs = fs
    .readdirSync(path.join(ROOT, "assets"))
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  const publicSvgs = fs
    .readdirSync(path.join(ROOT, "site", "public"))
    .filter((f) => f.toLowerCase().endsWith(".svg"))
    .sort();
  assert.equal(assetSvgs.length, 22, `Expected exact 22 .svg files under assets/, got ${assetSvgs.length}`);
  assert.equal(publicSvgs.length, 22, `Expected exact 22 .svg files under site/public/, got ${publicSvgs.length}`);
  let mirroredCount = 0;
  for (const svgName of assetSvgs) {
    assert.ok(
      marketingReadme.includes(`../assets/${svgName}`) || marketingReadme.includes(`assets/${svgName}`),
      `marketing/README.md must index assets/${svgName}`
    );
    const pubPath = path.join(ROOT, "site", "public", svgName);
    if (fs.existsSync(pubPath)) {
      mirroredCount++;
      assert.equal(
        fs.readFileSync(pubPath, "utf8").replace(/\r\n/g, "\n"),
        fs.readFileSync(path.join(ROOT, "assets", svgName), "utf8").replace(/\r\n/g, "\n"),
        `site/public/${svgName} must match assets/${svgName} byte-for-byte (LF-normalized)`
      );
    }
  }
  assert.equal(mirroredCount, 20, `Expected 20 mirrored SVGs between assets/ and site/public/, got ${mirroredCount}`);

  // 3. 0 broken relative links across all 52 marketing/**/*.md (>= 72 in README) and docs/index.html
  let readmeResolvedLinks = 0;
  for (const abs of allMarketingMdFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const proseWithoutFences = content.replace(/```[\s\S]*?```/g, "");
    for (const match of proseWithoutFences.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
      if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
      const cleanPath = rawTarget.split("#")[0].split("?")[0];
      if (!cleanPath) continue;
      const resolved = path.resolve(path.dirname(abs), cleanPath);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `Broken relative link in ${rel}: "${rawTarget}" -> ${resolved}`
      );
      if (abs === marketingReadmePath) {
        readmeResolvedLinks++;
      }
    }
  }
  assert.ok(
    readmeResolvedLinks >= 72,
    `Expected >= 72 resolved relative links in marketing/README.md, got ${readmeResolvedLinks}`
  );

  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const match of docsHtml.matchAll(/\b(?:href|src)=["']([^"']+)["']/gi)) {
    const rawTarget = match[1].trim();
    if (!rawTarget || rawTarget.startsWith("#") || /^(?:https?:|mailto:|data:|javascript:|tel:)/i.test(rawTarget)) {
      continue;
    }
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(path.dirname(DOCS_INDEX_PATH), cleanPath);
    assert.equal(fs.existsSync(resolved), true, `Broken relative link in docs/index.html: "${rawTarget}" -> ${resolved}`);
  }

  // 4. 11/11 marketing/comparisons/*.md enforce prerequisites, Node >= 20, and top-15 runnable command
  const comparisonFiles = walkFiles(path.join(MARKETING_DIR, "comparisons"), new Set([".md"]));
  assert.equal(comparisonFiles.length, 11, `Expected 11 files under marketing/comparisons/, got ${comparisonFiles.length}`);
  const nodeReqRe = /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i;
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;
  for (const abs of comparisonFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    assert.ok(
      content.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
      `${rel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
    );
    assert.match(content, nodeReqRe, `${rel} must document Node.js >= 20 runtime prerequisite`);
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(
      top15,
      actionableRe,
      `${rel} must include a runnable command or repo verification path in first 15 non-empty lines`
    );
  }

  // 5. Zero banned fluff/puffery, zero un-scoped v0.4.0, zero stale counts across marketing/ and site/src/
  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;
  const staleVersionRe = /(?<!@)\bv0\.4\.0\b/i;
  const staleCountRe = /\b(?:8\s+(?:MCP\s+)?tools|29\s+CLI|74\s+suites|712\s+passing)\b/i;

  for (const abs of allMarketingMdFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const content = fs.readFileSync(abs, "utf8");
    const fluffMatch = content.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = content.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    if (rel !== "marketing/readme-proposals/README-hero-v05.md") {
      assert.equal(staleVersionRe.test(content), false, `Found stale v0.4.0 reference in ${rel}`);
    }
    assert.equal(staleCountRe.test(content), false, `Found stale count reference in ${rel}`);
  }

  for (const abs of walkFiles(SITE_SRC_DIR, new Set([".ts", ".tsx"]))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const stripped = stripTsAndJsxComments(fs.readFileSync(abs, "utf8"));
    const fluffMatch = stripped.match(fluffRe);
    assert.equal(fluffMatch?.[0] ?? null, null, `Found banned fluff term "${fluffMatch?.[0]}" in ${rel}`);
    const pufferyMatch = stripped.match(subtlePufferyRe);
    assert.equal(pufferyMatch?.[0] ?? null, null, `Found banned puffery term "${pufferyMatch?.[0]}" in ${rel}`);
    assert.equal(staleVersionRe.test(stripped), false, `Found stale v0.4.0 reference in ${rel}`);
    assert.equal(staleCountRe.test(stripped), false, `Found stale count reference in ${rel}`);
  }

  // 6. STRICT_MASTER_ONLY_FILES purity & Preview banner integrity on all 12 Preview-badged .md files
  const previewOnlyTokens = [
    "feat/team-technical",
    "vibecode-anything record",
    "vibecode-anything compare",
    "--serve",
    "--wait-on",
    "--domain mcp",
    "--domain stream",
    "--strict-query",
    "0b830f7",
    "step.poll",
    "step.callback",
    "diff --with",
    "async-webhook-poll-preview",
  ];
  for (const rel of STRICT_MASTER_ONLY_FILES) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const token of previewOnlyTokens) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} must remain strictly origin/master without Preview token "${token}"`
      );
    }
  }

  const previewBadgedMdFiles = [
    "marketing/guides/record-proxy-preview.md",
    "marketing/launches/record-proxy-teaser.md",
    "marketing/guides/managed-serve-preview.md",
    "marketing/guides/redteam-dogfood-preview.md",
    "marketing/guides/live-compare-preview.md",
    "marketing/guides/mcp-differential-preview.md",
    "marketing/launches/mcp-differential-teaser.md",
    "marketing/guides/cycle6-redteam-and-config-argv-preview.md",
    "marketing/guides/stream-ws-differential-preview.md",
    "marketing/launches/stream-ws-differential-teaser.md",
    "marketing/guides/async-webhook-poll-preview.md",
    "marketing/launches/async-webhook-poll-teaser.md",
  ];
  for (const rel of previewBadgedMdFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected Preview-badged file ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must carry an explicit top-15-line Preview banner referencing feat/team-technical (not yet merged)`
    );
  }
});

test("Cycle 25 [SHIP-T2M-C8] async job polling, loopback webhooks, HMAC, ingest --flow, diff --with, verify --fs-diff, case study, README index, and docs/index.html v0.5.0 isolation", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const cycle25PreviewDocs = [
    "marketing/guides/async-webhook-poll-preview.md",
    "marketing/launches/async-webhook-poll-teaser.md",
  ];

  // 1. marketing/README.md indexes all 3 Cycle 25 Preview assets with 0 broken links
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");
  for (const indexToken of [
    "guides/async-webhook-poll-preview.md",
    "launches/async-webhook-poll-teaser.md",
    "async-webhook-poll-preview.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }
  for (const match of marketingReadme.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(MARKETING_DIR, cleanPath);
    assert.equal(fs.existsSync(resolved), true, `Broken relative link in marketing/README.md: "${rawTarget}"`);
  }

  // 2. Both Cycle 25 Preview .md docs carry top-15-line Preview banner, runnable command, SVG, exact metrics & previewCli parity
  for (const rel of cycle25PreviewDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(
      hasFileLevelPreviewBanner(rel, content),
      true,
      `${rel} must carry explicit top-15-line Preview banner referencing feat/team-technical (not yet merged)`
    );
    const top15 = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 15)
      .join("\n");
    assert.match(top15, actionableRe, `${rel} must include runnable command in top 15 non-empty lines`);
    assert.ok(
      top15.includes("examples/tech-async-webhook-poll/run.ts") ||
        top15.includes("ingest --domain api --flow"),
      `${rel} top 15 lines must include examples/tech-async-webhook-poll/run.ts or ingest --domain api --flow`
    );
    assert.ok(
      content.includes("async-webhook-poll-preview.svg"),
      `${rel} must embed async-webhook-poll-preview.svg`
    );
    for (const metricToken of ["0b830f7", "1324/1325", "15/15", "1.91x", "9/9"]) {
      assert.ok(content.includes(metricToken), `${rel} must cite "${metricToken}"`);
    }
    assert.match(content, /128\s*\/\s*128/, `${rel} must cite 128/128 benchmark parity`);
    assert.match(content, /\b0\s*\/\s*128\b/, `${rel} must cite 0/128 naive baseline`);
    assert.match(content, /\b0\s+runtime\s+dependencies\b/i, `${rel} must cite 0 runtime dependencies`);

    const lines = content.split(/\r?\n/);
    const isPreviewAtLine = (line: number) =>
      hasFileLevelPreviewBanner(rel, content) || hasSnippetPreviewContext(lines, line);
    let previewCmdCount = 0;
    for (const seg of extractMarkdownCodeSegments(content)) {
      for (const inv of extractInvocationsFromCommandText(rel, seg.text, seg.line, previewCli, isPreviewAtLine)) {
        assert.equal(
          inv.previewScoped,
          true,
          `${rel}:${inv.line} preview invocation must be preview-scoped (${inv.raw})`
        );
        previewCmdCount++;
        if (inv.commandOrFlag.startsWith("-")) {
          assert.ok(
            previewCli.topFlags.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown preview top-level flag "${inv.commandOrFlag}" (${inv.raw})`
          );
        } else {
          assert.ok(
            previewCli.commands.has(inv.commandOrFlag),
            `${rel}:${inv.line} unknown preview CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
          );
        }
        for (const fl of inv.flags) {
          assert.ok(
            previewCli.allFlags.has(fl),
            `${rel}:${inv.line} unknown preview CLI flag "--${fl}" (${inv.raw})`
          );
        }
      }
    }
    assert.ok(previewCmdCount >= 3, `Expected >= 3 preview CLI invocations in ${rel}, got ${previewCmdCount}`);
  }

  // 3. caseStudiesData.ts "preview-cycle8-webhook-poll" entry & preview scoping
  const caseDataPath = path.join(SITE_SRC_DIR, "data", "caseStudiesData.ts");
  const caseDataSource = fs.readFileSync(caseDataPath, "utf8");
  const c8Start = caseDataSource.indexOf('id: "preview-cycle8-webhook-poll"');
  assert.ok(c8Start !== -1, 'caseStudiesData.ts must define "preview-cycle8-webhook-poll"');
  const c8Slice = caseDataSource.slice(c8Start);
  for (const requiredToken of [
    'branchScope: "preview"',
    "0b830f7",
    "feat/team-technical",
    "not yet merged",
    "examples/tech-async-webhook-poll/run.ts",
    "step.poll",
    "step.callback",
    "step.hmacSign",
    "ingest --domain api --flow",
    "diff --with",
    "--fs-diff",
    "1324/1325",
    "15/15",
    "1.91x",
    "9/9",
    "128/128",
    "0/128",
  ]) {
    assert.ok(
      c8Slice.includes(requiredToken),
      `caseStudiesData.ts preview-cycle8-webhook-poll must include "${requiredToken}"`
    );
  }
  const caseDataLines = caseDataSource.split(/\r?\n/);
  const c8StartLine = caseDataSource.slice(0, c8Start).split(/\r?\n/).length;
  const isCasePreviewAtLine = (line: number) => hasSnippetPreviewContext(caseDataLines, line);
  for (const seg of extractTsStringAndCodeSegments(c8Slice)) {
    for (const inv of extractInvocationsFromCommandText(
      "site/src/data/caseStudiesData.ts",
      seg.text,
      c8StartLine + seg.line - 1,
      previewCli,
      isCasePreviewAtLine
    )) {
      assert.equal(
        inv.previewScoped,
        true,
        `caseStudiesData.ts:${inv.line} preview-cycle8-webhook-poll CLI invocation must carry Preview scope (${inv.raw})`
      );
      if (inv.commandOrFlag.startsWith("-")) {
        assert.ok(
          previewCli.topFlags.has(inv.commandOrFlag),
          `caseStudiesData.ts:${inv.line} unknown preview top-level flag "${inv.commandOrFlag}" (${inv.raw})`
        );
      } else {
        assert.ok(
          previewCli.commands.has(inv.commandOrFlag),
          `caseStudiesData.ts:${inv.line} unknown preview CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
        );
      }
      for (const fl of inv.flags) {
        assert.ok(
          previewCli.allFlags.has(fl),
          `caseStudiesData.ts:${inv.line} unknown preview CLI flag "--${fl}" (${inv.raw})`
        );
      }
    }
  }

  // 4. docs/index.html untouched (<= 85,500 B) and free of Cycle 8 Preview tokens
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 25 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const forbidden of [
    "0b830f7",
    "step.poll",
    "step.callback",
    "diff --with",
    "async-webhook-poll-preview",
    "1324/1325",
    "feat/team-technical",
  ]) {
    assert.equal(
      docsHtml.includes(forbidden),
      false,
      `docs/index.html must remain strictly origin/master without Preview token "${forbidden}"`
    );
  }
});

test("Cycle 26 [MKT-C26] origin/master v0.5.0 skeptical-engineer FAQ, comparisonsData.ts 6-tab CLI/truth parity, README index, and frozen docs pages", () => {
  const masterCli = loadCliSurface();
  const previewCli = loadTechnicalPreviewSurface(masterCli);
  const actionableRe = /(?:vibecode-anything\s+|npx\s+vibecode-anything|\bnode\s+|examples\/|benchmarks\/)/;

  const forbiddenPreviewTokens = [
    "feat/team-technical",
    "vibecode-anything record",
    "vibecode-anything compare",
    "--serve",
    "--wait-on",
    "--serve-timeout",
    "--domain mcp",
    "--domain stream",
    "--strict-query",
    "--ref",
    "--normalize",
    "--save",
    "step.poll",
    "step.callback",
    "diff --with",
    "0b830f7",
    "3f9767f",
    "2a4951f",
    "1c6bb6a",
    "bf505cc",
    "6035893",
    "7b87d2d",
    "a9b6364",
  ];
  const fluffRe =
    /\b(?:game-changer|revolutionary|unlocks?|supercharges?|seamless(?:ly)?|blazing(?:ly)?|next-gen|empowers?|effortless(?:ly)?|cutting-edge|paradigm|silver\s+bullet|best-in-class|enterprise-grade)\b/i;
  const subtlePufferyRe =
    /\b(?:magic(?:al(?:ly)?)?|zero-config|killer|ultimate|insane|mind-blowing|unrivaled|unmatched|world-class|state-of-the-art|bulletproof|foolproof|frictionless|10x|100x)\b/i;

  // 1. marketing/README.md indexes launches/skeptical-engineer-faq.md & ../assets/comparison-and-vault-tradeoffs.svg with 0 broken relative links
  const marketingReadmePath = path.join(MARKETING_DIR, "README.md");
  const marketingReadme = fs.readFileSync(marketingReadmePath, "utf8");
  for (const indexToken of [
    "launches/skeptical-engineer-faq.md",
    "../assets/comparison-and-vault-tradeoffs.svg",
  ]) {
    assert.ok(marketingReadme.includes(indexToken), `marketing/README.md must index "${indexToken}"`);
  }
  for (const match of marketingReadme.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(MARKETING_DIR, cleanPath);
    assert.equal(fs.existsSync(resolved), true, `Broken relative link in marketing/README.md: "${rawTarget}" -> ${resolved}`);
  }

  // 2. marketing/launches/skeptical-engineer-faq.md: top-15 runnable cmd, SVG embed, >=10 Q&As, prerequisites, Node >=20, parity, 0 Preview/fluff
  const faqRel = "marketing/launches/skeptical-engineer-faq.md";
  const faqAbs = path.join(ROOT, faqRel);
  assert.equal(fs.existsSync(faqAbs), true, `Expected ${faqRel} to exist`);
  const faqContent = fs.readFileSync(faqAbs, "utf8");

  const faqTop15 = faqContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 15)
    .join("\n");
  assert.match(faqTop15, actionableRe, `${faqRel} must include a runnable command in its top 15 non-empty lines`);
  assert.ok(
    faqTop15.includes("examples/14-caught-ai-cheating/run.ts") ||
      faqTop15.includes("benchmarks/run.ts") ||
      faqTop15.includes("vibecode-anything setup"),
    `${faqRel} top 15 non-empty lines must include a concrete verification command`
  );
  assert.ok(
    faqContent.includes("comparison-and-vault-tradeoffs.svg"),
    `${faqRel} must embed comparison-and-vault-tradeoffs.svg`
  );

  const qaHeadings = [...faqContent.matchAll(/^#{2,3}\s+(?:Q\d+[:.]|\d+\.)\s+\S+/gm)];
  assert.ok(qaHeadings.length >= 10, `Expected >= 10 Q&A headings in ${faqRel}, got ${qaHeadings.length}`);
  assert.ok(
    faqContent.includes("When vibecode-anything Does Not Fit (Prerequisites)"),
    `${faqRel} must include "When vibecode-anything Does Not Fit (Prerequisites)"`
  );
  assert.match(
    faqContent,
    /Node(?:\.js)?\s*`?>=\s*20(?:\.0\.0)?/i,
    `${faqRel} must document Node.js >= 20 prerequisite`
  );
  assert.match(faqContent, /128\s*\/\s*128/, `${faqRel} must cite 128/128 benchmark parity`);
  assert.match(faqContent, /\b0\s*\/\s*128\b/, `${faqRel} must cite 0/128 naive baseline`);
  assert.match(faqContent, /\b0\s+runtime\s+dependencies\b/i, `${faqRel} must cite 0 runtime dependencies`);

  for (const token of forbiddenPreviewTokens) {
    assert.equal(
      faqContent.includes(token),
      false,
      `${faqRel} must remain strictly origin/master without Preview token "${token}"`
    );
  }
  const faqFluff = faqContent.match(fluffRe);
  assert.equal(faqFluff?.[0] ?? null, null, `Found banned fluff term "${faqFluff?.[0]}" in ${faqRel}`);
  const faqPuffery = faqContent.match(subtlePufferyRe);
  assert.equal(faqPuffery?.[0] ?? null, null, `Found banned puffery term "${faqPuffery?.[0]}" in ${faqRel}`);

  for (const match of faqContent.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']\s*$/, "");
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanPath = rawTarget.split("#")[0].split("?")[0];
    if (!cleanPath) continue;
    const resolved = path.resolve(path.dirname(faqAbs), cleanPath);
    assert.equal(fs.existsSync(resolved), true, `Broken relative link in ${faqRel}: "${rawTarget}" -> ${resolved}`);
  }

  let faqCmdCount = 0;
  for (const seg of extractMarkdownCodeSegments(faqContent)) {
    for (const inv of extractInvocationsFromCommandText(faqRel, seg.text, seg.line, previewCli, () => false)) {
      faqCmdCount++;
      assert.equal(inv.previewScoped, false, `${faqRel}:${inv.line} must not be preview-scoped (${inv.raw})`);
      if (inv.commandOrFlag.startsWith("-")) {
        assert.ok(
          masterCli.topFlags.has(inv.commandOrFlag),
          `${faqRel}:${inv.line} unknown origin/master top-level flag "${inv.commandOrFlag}" (${inv.raw})`
        );
      } else {
        assert.ok(
          masterCli.commands.has(inv.commandOrFlag),
          `${faqRel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
        );
      }
      for (const fl of inv.flags) {
        assert.ok(
          masterCli.allFlags.has(fl),
          `${faqRel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
        );
      }
      assert.equal(
        (inv.commandOrFlag === "watch" || inv.commandOrFlag === "flake") && inv.flags.includes("config"),
        false,
        `${faqRel}:${inv.line} must not pass --config to ${inv.commandOrFlag} on origin/master`
      );
      assert.equal(
        inv.commandOrFlag === "verify" && inv.flags.includes("fs-diff"),
        false,
        `${faqRel}:${inv.line} must not pass --fs-diff to verify on origin/master`
      );
    }
  }
  assert.ok(faqCmdCount >= 3, `Expected >= 3 master CLI invocations in ${faqRel}, got ${faqCmdCount}`);

  // 3. site/src/data/comparisonsData.ts: 6 ComparisonId entries, axes >=4, missedBugs >=3, honestCaveats >=3, valid docPath, masterCli parity, 0 Preview/fluff
  const compDataRel = "site/src/data/comparisonsData.ts";
  const compDataAbs = path.join(ROOT, compDataRel);
  assert.equal(fs.existsSync(compDataAbs), true, `Expected ${compDataRel} to exist`);
  const compDataSource = fs.readFileSync(compDataAbs, "utf8");
  const compDataStripped = stripTsAndJsxComments(compDataSource);

  for (const token of forbiddenPreviewTokens) {
    assert.equal(
      compDataSource.includes(token),
      false,
      `${compDataRel} must remain strictly origin/master without Preview token "${token}"`
    );
  }
  const compFluff = compDataStripped.match(fluffRe);
  assert.equal(compFluff?.[0] ?? null, null, `Found banned fluff term "${compFluff?.[0]}" in ${compDataRel}`);
  const compPuffery = compDataStripped.match(subtlePufferyRe);
  assert.equal(compPuffery?.[0] ?? null, null, `Found banned puffery term "${compPuffery?.[0]}" in ${compDataRel}`);

  const expectedCompareIds = [
    "self-tests",
    "llm-judge",
    "e2e-snapshot",
    "api-mocks",
    "codegen",
    "scripts-fuzz",
  ] as const;

  const compArrayStart = compDataSource.indexOf("export const COMPARISON_ITEMS");
  assert.ok(compArrayStart !== -1, `${compDataRel} must export COMPARISON_ITEMS`);
  const compArraySource = compDataSource.slice(compArrayStart);

  for (let idx = 0; idx < expectedCompareIds.length; idx++) {
    const id = expectedCompareIds[idx];
    const startToken = `id: "${id}"`;
    const itemStart = compArraySource.indexOf(startToken);
    assert.ok(itemStart !== -1, `${compDataRel} COMPARISON_ITEMS must define "${id}"`);
    const nextId = expectedCompareIds[idx + 1];
    const itemEnd = nextId ? compArraySource.indexOf(`id: "${nextId}"`, itemStart + startToken.length) : compArraySource.length;
    assert.ok(itemEnd > itemStart, `${compDataRel} COMPARISON_ITEMS must preserve canonical order for "${id}"`);
    const itemSlice = compArraySource.slice(itemStart, itemEnd);

    const docPathMatch = itemSlice.match(/docPath:\s*"([^"]+)"/);
    assert.ok(docPathMatch, `${compDataRel} "${id}" must define docPath`);
    assert.ok(
      docPathMatch[1].startsWith("marketing/comparisons/") && docPathMatch[1].endsWith(".md"),
      `${compDataRel} "${id}" docPath must live under marketing/comparisons/*.md, got "${docPathMatch[1]}"`
    );
    assert.equal(
      fs.existsSync(path.join(ROOT, docPathMatch[1])),
      true,
      `${compDataRel} "${id}" docPath does not exist: ${docPathMatch[1]}`
    );

    const axesMatch = itemSlice.match(/axes:\s*\[([\s\S]*?)\],\s*\r?\n\s*missedBugs:/);
    assert.ok(axesMatch, `${compDataRel} "${id}" must define axes array`);
    const axisCount = [...axesMatch[1].matchAll(/\baxis:\s*"/g)].length;
    assert.ok(axisCount >= 4, `${compDataRel} "${id}" must define >= 4 axes rows, got ${axisCount}`);

    const missedMatch = itemSlice.match(/missedBugs:\s*\[([\s\S]*?)\],\s*\r?\n\s*honestCaveats:/);
    assert.ok(missedMatch, `${compDataRel} "${id}" must define missedBugs array`);
    const missedItems = [...missedMatch[1].matchAll(/"([^"\n]+)"/g)];
    assert.ok(missedItems.length >= 3, `${compDataRel} "${id}" must define >= 3 missedBugs, got ${missedItems.length}`);

    const caveatsMatch = itemSlice.match(/honestCaveats:\s*\[([\s\S]*?)\]/);
    assert.ok(caveatsMatch, `${compDataRel} "${id}" must define honestCaveats array`);
    const caveatItems = [...caveatsMatch[1].matchAll(/"([^"\n]+)"/g)];
    assert.ok(caveatItems.length >= 3, `${compDataRel} "${id}" must define >= 3 honestCaveats, got ${caveatItems.length}`);
  }

  let compCmdCount = 0;
  for (const seg of extractTsStringAndCodeSegments(compDataSource)) {
    for (const inv of extractInvocationsFromCommandText(compDataRel, seg.text, seg.line, previewCli, () => false)) {
      compCmdCount++;
      assert.equal(inv.previewScoped, false, `${compDataRel}:${inv.line} must not be preview-scoped (${inv.raw})`);
      if (inv.commandOrFlag.startsWith("-")) {
        assert.ok(
          masterCli.topFlags.has(inv.commandOrFlag),
          `${compDataRel}:${inv.line} unknown origin/master top-level flag "${inv.commandOrFlag}" (${inv.raw})`
        );
      } else {
        assert.ok(
          masterCli.commands.has(inv.commandOrFlag),
          `${compDataRel}:${inv.line} unknown origin/master CLI subcommand "${inv.commandOrFlag}" (${inv.raw})`
        );
      }
      for (const fl of inv.flags) {
        assert.ok(
          masterCli.allFlags.has(fl),
          `${compDataRel}:${inv.line} unknown origin/master CLI flag "--${fl}" (${inv.raw})`
        );
      }
      assert.equal(
        (inv.commandOrFlag === "watch" || inv.commandOrFlag === "flake") && inv.flags.includes("config"),
        false,
        `${compDataRel}:${inv.line} must not pass --config to ${inv.commandOrFlag} on origin/master`
      );
      assert.equal(
        inv.commandOrFlag === "verify" && inv.flags.includes("fs-diff"),
        false,
        `${compDataRel}:${inv.line} must not pass --fs-diff to verify on origin/master`
      );
    }
  }
  assert.ok(compCmdCount >= 6, `Expected >= 6 master CLI invocations in ${compDataRel}, got ${compCmdCount}`);

  // 4. docs/index.html (<= 85,500 B) and docs/demo/index.html remain untouched and free of Preview tokens
  const docsStat = fs.statSync(DOCS_INDEX_PATH);
  assert.ok(
    docsStat.size > 0 && docsStat.size <= 85_500,
    `Cycle 26 docs/index.html must remain <= 85,500 bytes, got ${docsStat.size} bytes`
  );
  const docsHtml = fs.readFileSync(DOCS_INDEX_PATH, "utf8");
  for (const forbidden of ["feat/team-technical", "0b830f7", "step.poll", "diff --with", "comparison-and-vault-tradeoffs"]) {
    assert.equal(
      docsHtml.includes(forbidden),
      false,
      `docs/index.html must remain untouched without "${forbidden}"`
    );
  }
  const docsDemoPath = path.join(ROOT, "docs", "demo", "index.html");
  assert.equal(fs.existsSync(docsDemoPath), true, "Expected docs/demo/index.html to exist");
  const distDemoPath = path.join(ROOT, "site", "dist", "demo", "index.html");
  if (fs.existsSync(distDemoPath)) {
    assert.equal(
      fs.readFileSync(docsDemoPath, "utf8").replace(/\r\n/g, "\n"),
      fs.readFileSync(distDemoPath, "utf8").replace(/\r\n/g, "\n"),
      "docs/demo/index.html must remain byte-identical (LF-normalized) to site/dist/demo/index.html"
    );
  }
});
