import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../dist/core/yaml.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const INDEX_HTML_PATH = path.join(REPO_ROOT, "docs", "index.html");
const PAGES_YML_PATH = path.join(REPO_ROOT, ".github", "workflows", "pages.yml");

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `Expected object for ${label}`);
  return value as Record<string, unknown>;
}

test("docs/index.html is self-contained, compact, links demo/index.html, and includes accurate metrics and zero external assets", () => {
  assert.equal(fs.existsSync(INDEX_HTML_PATH), true, "expected docs/index.html to exist");

  const stat = fs.statSync(INDEX_HTML_PATH);
  assert.ok(stat.size > 0, "docs/index.html must not be empty");
  assert.ok(stat.size < 120 * 1024, `docs/index.html must be < 120 KB, got ${stat.size} bytes`);
  assert.ok(stat.size < 90 * 1024, `docs/index.html must stay under 90 KiB (92,160 bytes) target, got ${stat.size} bytes`);

  const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");

  // Valid HTML5 doctype
  assert.match(html, /^<!doctype html>/i, "docs/index.html must start with <!doctype html>");

  // Zero external scripts, stylesheets, CSS @import URLs, or external images
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(html), false, "docs/index.html must not load external <script src=...>");
  assert.equal(
    /<link\b[^>]*\bhref\s*=\s*["']https?:/i.test(html),
    false,
    "docs/index.html must not load external <link href=\"http...\">"
  );
  assert.equal(
    /@import\s+url\(\s*["']?https?:/i.test(html),
    false,
    "docs/index.html must not use @import url(http...)"
  );
  assert.equal(
    /<img\b[^>]*\bsrc\s*=\s*["']https?:/i.test(html),
    false,
    "docs/index.html must not load external images"
  );

  // Required links, commands, and benchmark metrics
  assert.ok(html.includes("demo/index.html"), "docs/index.html must link to demo/index.html");
  assert.ok(html.includes("128 / 128"), "docs/index.html must include 128 / 128 benchmark accuracy");
  assert.ok(html.includes("100%"), "docs/index.html must include 100% accuracy");
  assert.ok(html.includes("0 / 128"), "docs/index.html must include 0 / 128 baseline comparison");
  assert.ok(html.includes("18 tasks"), "docs/index.html must reference 18 benchmark tasks");
  assert.equal(html.includes("120 / 120"), false, "docs/index.html must not contain stale 120 / 120 benchmark counts");
  assert.equal(html.includes("0 / 120"), false, "docs/index.html must not contain stale 0 / 120 benchmark counts");
  assert.equal(html.includes("17 tasks"), false, "docs/index.html must not contain stale 17 tasks copy");
  assert.equal(html.includes("112 / 112"), false, "docs/index.html must not contain stale 112 / 112 benchmark counts");
  assert.equal(html.includes("0 / 112"), false, "docs/index.html must not contain stale 0 / 112 benchmark counts");
  assert.equal(html.includes("16 tasks"), false, "docs/index.html must not contain stale 16 tasks copy");
  assert.equal(html.includes("15 tasks"), false, "docs/index.html must not contain stale 15 tasks copy");
  assert.equal(html.includes("14 tasks"), false, "docs/index.html must not contain stale 14 tasks copy");
  assert.equal(html.includes("13 tasks"), false, "docs/index.html must not contain stale 13 tasks copy");
  assert.equal(html.includes("12 tasks"), false, "docs/index.html must not contain stale 12 tasks copy");
  assert.equal(html.includes("104 / 104"), false, "docs/index.html must not contain stale 104 / 104 benchmark counts");
  assert.equal(html.includes("0 / 104"), false, "docs/index.html must not contain stale 0 / 104 benchmark counts");
  assert.equal(html.includes("96 / 96"), false, "docs/index.html must not contain stale 96 / 96 benchmark counts");
  assert.equal(html.includes("0 / 96"), false, "docs/index.html must not contain stale 0 / 96 benchmark counts");
  assert.equal(html.includes("88 / 88"), false, "docs/index.html must not contain stale 88 / 88 benchmark counts");
  assert.equal(html.includes("0 / 88"), false, "docs/index.html must not contain stale 0 / 88 benchmark counts");
  assert.equal(html.includes("80 / 80"), false, "docs/index.html must not contain stale 80 / 80 benchmark counts");
  assert.equal(html.includes("0 / 80"), false, "docs/index.html must not contain stale 0 / 80 benchmark counts");
  assert.equal(html.includes("72 / 72"), false, "docs/index.html must not contain stale 72 / 72 benchmark counts");
  assert.equal(html.includes("0 / 72"), false, "docs/index.html must not contain stale 0 / 72 benchmark counts");
  assert.equal(html.includes("64 / 64"), false, "docs/index.html must not contain stale 64 / 64 benchmark counts");
  assert.equal(html.includes("0 / 64"), false, "docs/index.html must not contain stale 0 / 64 benchmark counts");
  assert.equal(html.includes("45 / 45"), false, "docs/index.html must not contain stale 45 / 45 benchmark counts");
  assert.ok(html.includes("vibecode-anything setup"), "docs/index.html must include vibecode-anything setup command");
  assert.ok(html.includes("v0.4.0"), "docs/index.html must display v0.4.0");
  assert.ok(html.includes("export-tests"), "docs/index.html must showcase export-tests workflow");
  assert.ok(html.includes("export-openapi"), "docs/index.html must showcase export-openapi workflow");
  assert.ok(html.includes("export-graphql"), "docs/index.html must showcase export-graphql workflow");
  assert.ok(html.includes("sdl"), "docs/index.html must showcase export-graphql sdl format");
  assert.ok(html.includes("introspection"), "docs/index.html must showcase export-graphql introspection format");
  assert.ok(html.includes("export-mcp"), "docs/index.html must showcase export-mcp workflow");
  assert.ok(html.includes("node-mjs"), "docs/index.html must showcase export-mcp node-mjs format");
  assert.ok(html.includes("export-mcp (node-mjs, ts)"), "docs/index.html must showcase export-mcp ts format");
  assert.ok(html.includes("examples/15-graphql-mcp-export/"), "docs/index.html must showcase Example 15 walkthrough");
  assert.ok(html.includes("export-schema"), "docs/index.html must showcase export-schema workflow");
  assert.ok(html.includes("export-schema (zod, json-schema, typescript)"), "docs/index.html must showcase export-schema formats");
  assert.ok(html.includes("export-load"), "docs/index.html must showcase export-load workflow");
  assert.ok(html.includes("export-load (k6, artillery, node-bench)"), "docs/index.html must showcase export-load formats");
  assert.ok(html.includes("examples/16-schema-load-export/"), "docs/index.html must showcase Example 16 walkthrough");
  assert.ok(html.includes("export-docs"), "docs/index.html must showcase export-docs workflow");
  assert.ok(html.includes("export-docs (markdown, html, llms-txt)"), "docs/index.html must showcase export-docs formats");
  assert.ok(html.includes("llms-txt"), "docs/index.html must showcase export-docs llms-txt format");
  assert.ok(html.includes("asyncapi"), "docs/index.html must showcase asyncapi ingestor workflow");
  assert.ok(html.includes("examples/17-docs-asyncapi-export/"), "docs/index.html must showcase Example 17 walkthrough");
  assert.ok(html.includes("export-ci"), "docs/index.html must showcase export-ci workflow");
  assert.ok(
    html.includes("export-ci (github-actions, gitlab-ci, makefile)"),
    "docs/index.html must showcase export-ci formats"
  );
  assert.ok(html.includes("github-actions"), "docs/index.html must showcase export-ci github-actions format");
  assert.ok(html.includes("gitlab-ci"), "docs/index.html must showcase export-ci gitlab-ci format");
  assert.ok(html.includes("makefile"), "docs/index.html must showcase export-ci makefile format");
  assert.ok(html.includes("--domain</span> proto"), "docs/index.html must showcase proto ingestor workflow");
  assert.ok(html.includes("examples/18-proto-ci-export/"), "docs/index.html must showcase Example 18 walkthrough");
  assert.ok(html.includes("export-http"), "docs/index.html must showcase export-http workflow");
  assert.ok(html.includes("http-file"), "docs/index.html must showcase export-http http-file format");
  assert.ok(html.includes("export-client"), "docs/index.html must showcase export-client workflow");
  assert.ok(html.includes("ts-fetch"), "docs/index.html must showcase export-client ts-fetch format");
  assert.ok(html.includes("export-har"), "docs/index.html must showcase export-har workflow");
  assert.ok(html.includes("mock"), "docs/index.html must showcase mock server workflow");
  assert.ok(html.includes("--port"), "docs/index.html must showcase mock --port flag");
  assert.ok(html.includes("--dry-run"), "docs/index.html must showcase mock --dry-run flag");
  assert.ok(html.includes("Playwright"), "docs/index.html must showcase Playwright workflow");
  assert.ok(html.includes("discover"), "docs/index.html must showcase discover workflow");
  assert.ok(html.includes("lock"), "docs/index.html must showcase lock workflow");
  assert.ok(html.includes("lint"), "docs/index.html must showcase lint workflow");
  assert.ok(html.includes("merge"), "docs/index.html must showcase merge workflow");
  assert.ok(html.includes("--baseline"), "docs/index.html must showcase diff --baseline workflow");
  assert.ok(html.includes("Insomnia v4"), "docs/index.html must highlight Insomnia v4 support");
  assert.ok(html.includes("Bruno .bru"), "docs/index.html must highlight Bruno .bru support");
  assert.ok(
    html.includes("https://github.com/nguyenthanhthe/vibecode-anything"),
    "docs/index.html must link to the GitHub repository"
  );

  // Interactive domain switcher tabs
  for (const label of ["CLI", "Web / HAR", "OpenAPI YAML", "Image / Video", "GitHub Action", "TypeScript SDK"]) {
    assert.ok(html.includes(label), `docs/index.html must include domain tab "${label}"`);
  }

  // All 9 benchmark categories and exact 128-mutant distribution
  const expectedCategoryCounts: Array<[string, number]> = [
    ["cli", 15],
    ["web", 12],
    ["image", 5],
    ["video", 5],
    ["api", 58],
    ["repo", 5],
    ["anticheat", 19],
    ["holdout", 6],
    ["sandbox", 3]
  ];
  for (const [category, count] of expectedCategoryCounts) {
    assert.ok(
      html.includes(`<span class="bench-cat-name">${category}</span>`),
      `docs/index.html must include benchmark category "${category}"`
    );
    assert.ok(
      html.includes(`${count} / ${count} (100.0%)`),
      `docs/index.html must include ${count} / ${count} (100.0%) for category "${category}"`
    );
    assert.ok(
      html.includes(`0 / ${count} (0.0%)`),
      `docs/index.html must include 0 / ${count} (0.0%) baseline for category "${category}"`
    );
  }

  // 7 AI client pills
  for (const client of ["Claude Code", "Cursor", "Antigravity", "Codex", "OpenCode", "Windsurf", "Cline"]) {
    assert.ok(html.includes(client), `docs/index.html must include AI client pill "${client}"`);
  }

  // 5 CI / proof format pills
  for (const format of ["SARIF 2.1.0", "JUnit XML", "SVG Badge", "PR Markdown", ".vibecode/report.html"]) {
    assert.ok(html.includes(format), `docs/index.html must include CI format pill "${format}"`);
  }

  // Every highlighted CLI flag in docs/index.html must match real VALUE_FLAGS / BOOL_FLAGS in src/cli.ts
  const cliSource = fs.readFileSync(path.join(REPO_ROOT, "src", "cli.ts"), "utf8");
  const valueFlagsMatch = cliSource.match(/const VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\)/);
  const boolFlagsMatch = cliSource.match(/const BOOL_FLAGS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(valueFlagsMatch && boolFlagsMatch, "expected VALUE_FLAGS and BOOL_FLAGS in src/cli.ts");
  const validFlags = new Set(
    [...(valueFlagsMatch[1] + boolFlagsMatch[1]).matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1])
  );
  const usedFlags = [...html.matchAll(/<span class="tok-flag">--([a-z0-9-]+)<\/span>/g)].map((m) => m[1]);
  assert.ok(usedFlags.length >= 15, `expected >= 15 CLI flag tokens in docs/index.html, got ${usedFlags.length}`);
  for (const flag of usedFlags) {
    assert.ok(validFlags.has(flag), `CLI flag "--${flag}" in docs/index.html is not declared in src/cli.ts`);
  }
});

test(".github/workflows/pages.yml parses cleanly via parseYaml, triggers ONLY on workflow_dispatch, and publishes docs", () => {
  assert.equal(fs.existsSync(PAGES_YML_PATH), true, "expected .github/workflows/pages.yml to exist");

  const raw = fs.readFileSync(PAGES_YML_PATH, "utf8");
  const doc = asRecord(parseYaml(raw), "pages.yml root");

  // Trigger MUST ONLY be workflow_dispatch (never push)
  const onConfig = asRecord(doc.on, "pages.yml on");
  const triggers = Object.keys(onConfig);
  assert.deepEqual(triggers, ["workflow_dispatch"], "pages.yml must trigger ONLY on workflow_dispatch");
  assert.equal(Object.prototype.hasOwnProperty.call(onConfig, "push"), false, "pages.yml must NOT trigger on push");

  // Permissions
  const permissions = asRecord(doc.permissions, "pages.yml permissions");
  assert.equal(permissions.contents, "read");
  assert.equal(permissions.pages, "write");
  assert.equal(permissions["id-token"], "write");

  // Concurrency
  const concurrency = asRecord(doc.concurrency, "pages.yml concurrency");
  assert.equal(concurrency.group, "pages");
  assert.equal(concurrency["cancel-in-progress"], false);

  // Deploy job
  const jobs = asRecord(doc.jobs, "pages.yml jobs");
  const deploy = asRecord(jobs.deploy, "pages.yml jobs.deploy");
  assert.equal(deploy["runs-on"], "ubuntu-latest");

  const environment = asRecord(deploy.environment, "jobs.deploy.environment");
  assert.equal(environment.name, "github-pages");
  assert.equal(environment.url, "${{ steps.deployment.outputs.page_url }}");

  assert.ok(Array.isArray(deploy.steps), "jobs.deploy.steps must be an array");
  const steps = deploy.steps.map((step, i) => asRecord(step, `jobs.deploy.steps[${i}]`));
  assert.equal(steps.length, 4);

  assert.equal(steps[0].uses, "actions/checkout@v4");
  assert.equal(steps[1].uses, "actions/configure-pages@v5");
  assert.equal(steps[2].uses, "actions/upload-pages-artifact@v3");
  const uploadWith = asRecord(steps[2].with, "upload-pages-artifact with");
  assert.equal(uploadWith.path, "docs");

  assert.equal(steps[3].id, "deployment");
  assert.equal(steps[3].uses, "actions/deploy-pages@v4");
});
