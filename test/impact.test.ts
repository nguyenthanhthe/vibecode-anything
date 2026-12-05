import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_IMPACT_FILES_INPUT,
  MAX_IMPACT_FILE_BYTES,
  MAX_IMPACT_GRAPH_FILES,
  analyzeImpact,
  buildLocalImportGraph,
  collectTransitiveImporters,
  extractLocalImportSpecifiers,
  formatPrettyImpact,
  getGitChangedFiles,
  isImportGraphTruncated,
  type ImpactAnalysisReport
} from "../dist/core/impact.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { ContractSlice, ContractV02, Invariant } from "../dist/core/types.js";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function tmpDir(prefix = "vibecode-impact-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function inv(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: [],
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeContract(invariants: Invariant[], slices?: ContractSlice[]): ContractV02 {
  const base = makeDefaultContract({ name: "impact", domain: "api", source: "https://api.example.test" });
  return { ...base, invariants, ...(slices ? { slices } : {}) };
}

function graphOf(edges: Record<string, string[]>): Map<string, Set<string>> {
  const g = new Map<string, Set<string>>();
  for (const [k, v] of Object.entries(edges)) g.set(k, new Set(v));
  return g;
}

const usersInv = inv({ id: "api-users-list", input: { method: "GET", path: "/users" } });
const ordersInv = inv({ id: "api-orders-list", input: { method: "GET", path: "/orders" } });
const cliInv = inv({
  id: "cli-build",
  domain: "cli",
  type: "command",
  description: "build script prints ok",
  input: { args: ["scripts/build.mjs", "--out=out/report.json"] }
});
const webInv = inv({
  id: "web-home",
  domain: "web",
  type: "web_route",
  description: "home renders",
  input: { path: "/" }
});
const svgInv = inv({ id: "svg-logo", domain: "image", type: "plugin_svg_a11y", description: "logo a11y", input: {} });
const stateInv = inv({ id: "state-db", domain: "repo", type: "plugin_state_file", description: "state", input: {} });

function fullContract(slices?: ContractSlice[]): ContractV02 {
  return makeContract([usersInv, ordersInv, cliInv, webInv, svgInv, stateInv], slices);
}

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initRepo(): string {
  const dir = tmpDir("vibecode-impact-git-");
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "impact@example.test"]);
  git(dir, ["config", "user.name", "Impact Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

test("impact constants are exported with the documented bounds", () => {
  assert.equal(MAX_IMPACT_GRAPH_FILES, 1500);
  assert.equal(MAX_IMPACT_FILE_BYTES, 256 * 1024);
  assert.equal(MAX_IMPACT_FILES_INPUT, 500);
});

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

test("getGitChangedFiles returns staged, unstaged, untracked and baseRef...HEAD files", { skip: !hasGit() }, () => {
  const dir = initRepo();
  writeFiles(dir, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "README.md": "# x\n" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]).trim();

  writeFiles(dir, { "lib/committed.ts": "export {};\n" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "second"]);

  writeFiles(dir, { "src/a.ts": "export const a = 2;\n" }); // unstaged
  writeFiles(dir, { "src/staged.ts": "export {};\n" });
  git(dir, ["add", "src/staged.ts"]); // staged
  writeFiles(dir, { "untracked/new.ts": "export {};\n" }); // untracked

  assert.deepEqual(getGitChangedFiles(dir), ["src/a.ts", "src/staged.ts", "untracked/new.ts"]);
  assert.deepEqual(getGitChangedFiles(dir, { includeUntracked: false }), ["src/a.ts", "src/staged.ts"]);
  assert.deepEqual(getGitChangedFiles(dir, { baseRef: baseSha }), [
    "lib/committed.ts",
    "src/a.ts",
    "src/staged.ts",
    "untracked/new.ts"
  ]);
  assert.deepEqual(getGitChangedFiles(dir, { baseRef: "HEAD~1", includeUntracked: false }), [
    "lib/committed.ts",
    "src/a.ts",
    "src/staged.ts"
  ]);

  // Paths are relative to cwd when run from a subdirectory.
  assert.deepEqual(getGitChangedFiles(path.join(dir, "src"), { includeUntracked: false }), ["a.ts", "staged.ts"]);
});

test("getGitChangedFiles works in a repo with no commits and lists deleted files", { skip: !hasGit() }, () => {
  const dir = initRepo();
  writeFiles(dir, { "x.ts": "1\n" });
  git(dir, ["add", "x.ts"]);
  assert.deepEqual(getGitChangedFiles(dir), ["x.ts"]);
  git(dir, ["commit", "-q", "-m", "c"]);
  fs.rmSync(path.join(dir, "x.ts"));
  assert.deepEqual(getGitChangedFiles(dir), ["x.ts"]);
});

test("getGitChangedFiles rejects flag-injection and malformed baseRef values", () => {
  const dir = tmpDir();
  const bad = [
    "--output=/tmp/pwned",
    "-c",
    "-",
    "--upload-pack=touch x",
    "main;rm -rf /",
    "main branch",
    "$(whoami)",
    "`id`",
    "a..b",
    "",
    "x".repeat(129),
    "main\nHEAD",
    "ref:with:colon"
  ];
  for (const baseRef of bad) {
    assert.throws(
      () => getGitChangedFiles(dir, { baseRef }),
      (err: { code?: string }) => err.code === "CONFIG_INVALID",
      `expected CONFIG_INVALID for ${JSON.stringify(baseRef)}`
    );
  }
  assert.throws(
    () => getGitChangedFiles(dir, { baseRef: 42 as unknown as string }),
    (err: { code?: string }) => err.code === "CONFIG_INVALID"
  );
});

test("getGitChangedFiles throws EXEC_ERROR outside a git repo or for a missing dir", { skip: !hasGit() }, () => {
  const dir = tmpDir("vibecode-impact-nogit-");
  // Guard against tmpdir itself being inside a repo.
  let insideRepo = false;
  try {
    insideRepo = git(dir, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    insideRepo = false;
  }
  if (!insideRepo) {
    assert.throws(() => getGitChangedFiles(dir), (err: { code?: string }) => err.code === "EXEC_ERROR");
  }
  assert.throws(
    () => getGitChangedFiles(path.join(dir, "does-not-exist")),
    (err: { code?: string }) => err.code === "EXEC_ERROR"
  );
});

test("getGitChangedFiles fails cleanly for an unknown but well-formed baseRef", { skip: !hasGit() }, () => {
  const dir = initRepo();
  writeFiles(dir, { "a.ts": "1\n" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "c"]);
  assert.throws(
    () => getGitChangedFiles(dir, { baseRef: "no-such-branch-xyz" }),
    (err: { code?: string; message: string }) => err.code === "EXEC_ERROR" && err.message.startsWith("git diff failed")
  );
});

// ---------------------------------------------------------------------------
// import extraction + graph
// ---------------------------------------------------------------------------

test("extractLocalImportSpecifiers finds static local imports and ignores comments/strings", () => {
  const src = [
    `import a from "./a.js";`,
    `import { b } from '../lib/b';`,
    `import type { T } from "./types.js";`,
    `import "./side-effect";`,
    `export * from "./reexport.js";`,
    `export { c } from "./c";`,
    `const d = await import("./dynamic.js");`,
    `const e = require( "./cjs.cjs" );`,
    `import pkg from "node:fs";`,
    `import lodash from "lodash";`,
    `// import fake from "./commented";`,
    `/* import fake2 from "./block-commented"; */`,
    `const s = "./just-a-string";`,
    "const t = `import x from \"./in-template\"`;",
    `obj.from("./not-import");`,
    `const r = require.resolve("./resolved");`,
    `import dup from "./a.js";`,
    `import idx from ".";`
  ].join("\n");
  assert.deepEqual(extractLocalImportSpecifiers(src), [
    "./a.js",
    "../lib/b",
    "./types.js",
    "./side-effect",
    "./reexport.js",
    "./c",
    "./dynamic.js",
    "./cjs.cjs",
    "."
  ]);
});

test("extractLocalImportSpecifiers is linear on adversarial input", () => {
  const evil = `${"import ".repeat(20_000)}${"'".repeat(20_000)}${" from ".repeat(20_000)}${"/*".repeat(5_000)}`;
  const started = Date.now();
  extractLocalImportSpecifiers(evil);
  extractLocalImportSpecifiers(`${" ".repeat(200_000)}from "./x"`);
  assert.ok(Date.now() - started < 2000, "scanner should stay linear");
  assert.deepEqual(extractLocalImportSpecifiers(undefined as unknown as string), []);
});

test("buildLocalImportGraph resolves .js->.ts, extensionless, index dirs, json and cycles; skips vendored dirs", () => {
  const dir = tmpDir();
  writeFiles(dir, {
    "src/a.ts": `import { b } from "./b.js";\nimport lib from "./lib";\nimport data from "../data/seed.json";\nimport "./styles.css";`,
    "src/b.ts": `import { a } from "./a.js";\nexport const b = 1;`,
    "src/lib/index.ts": `export * from "./inner";`,
    "src/lib/inner.tsx": `export const x = 1;`,
    "src/c.mjs": `const y = require("./b.js");\nimport("./missing.js");`,
    "src/styles.css": "body{}",
    "data/seed.json": "{}",
    "node_modules/pkg/index.js": `import "./x.js";`,
    "dist/out.js": `import "../src/a.js";`,
    ".vibecode/x.js": `import "./y.js";`,
    "src/escape.ts": `import "../../outside.js";`
  });
  const g = buildLocalImportGraph(dir);
  assert.deepEqual([...g.keys()].sort(), ["src/a.ts", "src/b.ts", "src/c.mjs", "src/escape.ts", "src/lib/index.ts", "src/lib/inner.tsx"]);
  assert.deepEqual([...(g.get("src/a.ts") ?? [])], ["data/seed.json", "src/b.ts", "src/lib/index.ts", "src/styles.css"]);
  assert.deepEqual([...(g.get("src/b.ts") ?? [])], ["src/a.ts"]);
  assert.deepEqual([...(g.get("src/lib/index.ts") ?? [])], ["src/lib/inner.tsx"]);
  assert.deepEqual([...(g.get("src/c.mjs") ?? [])], ["src/b.ts"]);
  assert.deepEqual([...(g.get("src/escape.ts") ?? [])], []);
  assert.equal(isImportGraphTruncated(g), false);
});

test("buildLocalImportGraph refuses symlinks escaping cwd", (t) => {
  const outside = tmpDir("vibecode-impact-outside-");
  writeFiles(outside, { "secret.ts": `import "./other.js";`, "other.ts": "" });
  const dir = tmpDir();
  writeFiles(dir, { "src/a.ts": "export {};" });
  try {
    fs.symlinkSync(outside, path.join(dir, "linked"), "junction");
  } catch {
    t.skip("directory symlinks not permitted on this platform");
    return;
  }
  try {
    fs.symlinkSync(path.join(outside, "secret.ts"), path.join(dir, "src", "evil.ts"));
  } catch {
    // File symlinks need elevated rights on some Windows hosts; the junction case still runs.
  }
  const g = buildLocalImportGraph(dir);
  assert.deepEqual([...g.keys()], ["src/a.ts"]);
});

test("buildLocalImportGraph marks truncation for maxFiles/maxFileBytes bounds and rejects bad roots", () => {
  const dir = tmpDir();
  writeFiles(dir, { "a.ts": `import "./b.js";`, "b.ts": "", "c.ts": `${"x".repeat(100)}\nimport "./b.js";` });
  const small = buildLocalImportGraph(dir, { maxFiles: 2 });
  assert.equal(small.size, 2);
  assert.equal(isImportGraphTruncated(small), true);
  const tinyBytes = buildLocalImportGraph(dir, { maxFileBytes: 20 });
  assert.equal(isImportGraphTruncated(tinyBytes), true);
  assert.deepEqual([...(tinyBytes.get("c.ts") ?? [])], []);
  assert.throws(() => buildLocalImportGraph(path.join(dir, "nope")), (err: { code?: string }) => err.code === "CONFIG_INVALID");
  assert.equal(isImportGraphTruncated(new Map()), false);
});

test("collectTransitiveImporters is cycle-safe, sorted, and includes changed files", () => {
  const g = graphOf({
    "src/a.ts": ["src/b.ts"],
    "src/b.ts": ["src/c.ts"],
    "src/c.ts": ["src/a.ts"], // cycle
    "src/d.ts": ["src/c.ts"],
    "src/e.ts": []
  });
  assert.deepEqual(collectTransitiveImporters(["src/c.ts"], g), ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
  assert.deepEqual(collectTransitiveImporters(["./src\\e.ts"], g), ["src/e.ts"]);
  assert.deepEqual(collectTransitiveImporters(["new/file.ts"], g), ["new/file.ts"]);
  assert.deepEqual(collectTransitiveImporters([], g), []);
});

// ---------------------------------------------------------------------------
// analyzeImpact mapping
// ---------------------------------------------------------------------------

test("route token match selects only the matching endpoint invariant", () => {
  const r = analyzeImpact(fullContract(), ["src/routes/users.ts"], { graph: new Map() });
  assert.equal(r.fallbackToFull, false);
  assert.equal(r.fallbackReason, "none");
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list"]);
  assert.deepEqual(r.skippedInvariantIds, ["api-orders-list", "cli-build", "web-home", "svg-logo", "state-db"]);
  assert.deepEqual(r.matches, [
    { id: "api-users-list", domain: "api", matchedBy: ["route_token"], files: ["src/routes/users.ts"] }
  ]);
  assert.deepEqual(r.summary, { total: 6, selected: 1, skipped: 5, reductionPct: 83.3 });
});

test("route tokens handle singular stems, compound names, and id/description/tags", () => {
  const profileInv = inv({ id: "api-profile", input: { method: "GET", path: "/user-profile/me" } });
  const taggedInv = inv({ id: "inv-x", tags: ["billing"], input: { path: "/v1/x" } });
  const stepsInv = inv({
    id: "wf",
    type: "http_workflow",
    input: { steps: [{ id: "add", method: "POST", path: "/carts" }, { id: "pay", url: "http://shop.test/checkout" }] }
  });
  const contract = makeContract([usersInv, profileInv, taggedInv, stepsInv]);
  // "user" also prefixes /user-profile, so both are conservatively selected.
  assert.deepEqual(analyzeImpact(contract, ["src/models/user.ts"]).selectedInvariantIds, ["api-users-list", "api-profile"]);
  assert.deepEqual(analyzeImpact(contract, ["src/userProfile.controller.ts"]).selectedInvariantIds, ["api-profile"]);
  assert.deepEqual(analyzeImpact(contract, ["src/billing/charge.ts"]).selectedInvariantIds, ["inv-x"]);
  assert.deepEqual(analyzeImpact(contract, ["src/cart/index.ts"]).selectedInvariantIds, ["wf"]);
  assert.deepEqual(analyzeImpact(contract, ["pages/checkout/[id].tsx"]).selectedInvariantIds, ["wf"]);
});

test("transitive importers propagate impact from a leaf module", () => {
  const graph = graphOf({
    "src/routes/users.ts": ["src/db/repo-core.ts"],
    "src/routes/orders.ts": [],
    "src/db/repo-core.ts": []
  });
  const r = analyzeImpact(fullContract(), ["src/db/repo-core.ts"], { graph });
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.transitiveFiles, ["src/routes/users.ts"]);
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list"]);
  assert.deepEqual(r.matches[0]?.files, ["src/routes/users.ts"]);
});

test("explicit file references in args, modulePath, statePath, svgPath and target sources", () => {
  const repoInv = inv({ id: "repo-exports", domain: "repo", type: "repo_exports", input: { modulePath: "./src/lib/api.js" } });
  const stateFileInv = inv({ id: "state", domain: "repo", type: "plugin_state_file", input: { statePath: "data/db.json" } });
  const svgFileInv = inv({ id: "svg", domain: "image", type: "plugin_svg_a11y", input: { svgPath: "assets/logo.svg" } });
  const srcInv = inv({ id: "cli-src", domain: "cli", type: "command", sourceId: "src-cli", input: { args: ["--version"] } });
  const contract = makeContract([cliInv, repoInv, stateFileInv, svgFileInv, srcInv]);
  contract.target.sources.push({ id: "src-cli", kind: "cli", ref: "node ./tools/run.js", meta: {} });

  const pick = (files: string[]): string[] => analyzeImpact(contract, files, { graph: new Map() }).selectedInvariantIds;
  assert.deepEqual(pick(["scripts/build.mjs"]), ["cli-build"]);
  assert.deepEqual(pick(["out/report.json"]), ["cli-build"]);
  assert.deepEqual(pick(["src/lib/api.ts"]), ["repo-exports"]); // .js -> .ts mapping
  assert.deepEqual(pick(["data/db.json"]), ["state"]);
  assert.deepEqual(pick(["assets/logo.svg"]), ["svg"]);
  // Source refs apply to invariants with that sourceId and to sourceId-less invariants of the source's domain.
  assert.deepEqual(pick(["tools/run.ts"]), ["cli-build", "cli-src"]);
  const r = analyzeImpact(contract, ["data/db.json"], { graph: new Map() });
  assert.deepEqual(r.matches, [{ id: "state", domain: "repo", matchedBy: ["explicit_path"], files: ["data/db.json"] }]);
});

test("domain affinity maps unmatched files by path/extension", () => {
  const c = fullContract();
  const pick = (f: string): string[] => analyzeImpact(c, [f], { graph: new Map() }).selectedInvariantIds;
  assert.deepEqual(pick("src/styles/main.css"), ["web-home"]);
  assert.deepEqual(pick("src/components/Button.tsx"), ["web-home"]);
  assert.deepEqual(pick("src/cli/parse.ts"), ["cli-build"]);
  assert.deepEqual(pick("bin/tool.js"), ["cli-build"]);
  assert.deepEqual(pick("src/api/middleware.ts"), ["api-users-list", "api-orders-list"]);
  assert.deepEqual(pick("icons/arrow.svg"), ["svg-logo"]);
  assert.deepEqual(pick("fixtures/state.json"), ["state-db"]);
  const r = analyzeImpact(c, ["src/cli/parse.ts"], { graph: new Map() });
  assert.deepEqual(r.matches[0]?.matchedBy, ["domain_affinity"]);
});

// ---------------------------------------------------------------------------
// docs-only + previous failures
// ---------------------------------------------------------------------------

test("docs-only changes skip everything except previously failed invariants", () => {
  const r = analyzeImpact(fullContract(), ["README.md", "docs/guide/setup.ts", "LICENSE", ".gitignore", "notes.txt"], {
    graph: new Map(),
    previousFailedIds: ["cli-build", "ghost-id", "api-users-list"]
  });
  assert.equal(r.docsOnly, true);
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list", "cli-build"]); // contract order, unknown id dropped
  assert.deepEqual(r.matches.map((m) => m.matchedBy), [["previous_failure"], ["previous_failure"]]);

  const none = analyzeImpact(fullContract(), ["CHANGELOG.md"], { graph: new Map(), selectAllOnEmpty: true });
  assert.equal(none.docsOnly, true);
  assert.deepEqual(none.selectedInvariantIds, []);
  assert.equal(none.summary.reductionPct, 100);
});

test("docs explicitly referenced by an invariant are not treated as docs-only", () => {
  const readmeInv = inv({ id: "cli-readme", domain: "cli", type: "command", input: { args: ["lint", "README.md"] } });
  const r = analyzeImpact(makeContract([readmeInv, usersInv]), ["README.md"], { graph: new Map() });
  assert.equal(r.docsOnly, false);
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.selectedInvariantIds, ["cli-readme"]);
});

test("requirements.txt is runtime input, not documentation", () => {
  const r = analyzeImpact(fullContract(), ["requirements.txt"], { graph: new Map() });
  assert.equal(r.docsOnly, false);
  assert.equal(r.fallbackReason, "unmapped_code_change");
});

test("previousFailedIds are always unioned into targeted selections", () => {
  const r = analyzeImpact(fullContract(), ["src/routes/orders.ts"], {
    graph: new Map(),
    previousFailedIds: ["state-db", "api-users-list"]
  });
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list", "api-orders-list", "state-db"]);
});

// ---------------------------------------------------------------------------
// fail-closed fallbacks
// ---------------------------------------------------------------------------

test("contract changes force a full run", () => {
  const r = analyzeImpact(fullContract(), ["src/routes/users.ts", ".vibecode/contract.json"], { graph: new Map() });
  assert.equal(r.fallbackToFull, true);
  assert.equal(r.fallbackReason, "contract_changed");
  assert.equal(r.selectedInvariantIds.length, 6);
  assert.deepEqual(r.skippedInvariantIds, []);
  assert.equal(r.summary.reductionPct, 0);
});

test("global config and entrypoints force a full run", () => {
  for (const f of [
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "tsconfig.json",
    "tsconfig.build.json",
    "vite.config.ts",
    "next.config.mjs",
    "webpack.config.js",
    "Dockerfile",
    ".env",
    ".env.local",
    "src/index.ts",
    "src/server.js",
    "src/app.tsx",
    "server.ts",
    "app.js",
    "packages/web/package.json"
  ]) {
    const r = analyzeImpact(fullContract(), [f], { graph: new Map() });
    assert.equal(r.fallbackReason, "global_config", f);
    assert.equal(r.fallbackToFull, true, f);
  }
  // Nested index files are not global entrypoints.
  assert.notEqual(analyzeImpact(fullContract(), ["src/users/index.ts"], { graph: new Map() }).fallbackReason, "global_config");
});

test("shared hub touching most of the graph across domains forces a full run", () => {
  const graph = graphOf({
    "src/shared/hub.ts": [],
    "src/routes/users.ts": ["src/shared/hub.ts"],
    "src/routes/orders.ts": ["src/shared/hub.ts"],
    "src/cli/main.ts": ["src/shared/hub.ts"],
    "src/components/Nav.tsx": ["src/shared/hub.ts"],
    "src/misc/other.ts": []
  });
  const r = analyzeImpact(fullContract(), ["src/shared/hub.ts"], { graph });
  assert.equal(r.fallbackToFull, true);
  assert.equal(r.fallbackReason, "shared_hub");
  assert.equal(r.selectedInvariantIds.length, 6);
  assert.ok(r.transitiveFiles.includes("src/cli/main.ts"));

  // Same fan-in but single domain: stays targeted.
  const apiOnly = graphOf({
    "src/shared/hub.ts": [],
    "src/routes/users.ts": ["src/shared/hub.ts"],
    "src/routes/orders.ts": ["src/shared/hub.ts"],
    "src/routes/users-admin.ts": ["src/shared/hub.ts"],
    "src/x1.ts": [],
    "src/x2.ts": []
  });
  const t = analyzeImpact(fullContract(), ["src/shared/hub.ts"], { graph: apiOnly });
  assert.equal(t.fallbackToFull, false);
  assert.deepEqual(t.selectedInvariantIds, ["api-users-list", "api-orders-list"]);
});

test("unmapped code changes force a full run", () => {
  const r = analyzeImpact(fullContract(), ["src/routes/users.ts", "src/internal/zzz.ts"], { graph: new Map() });
  assert.equal(r.fallbackToFull, true);
  assert.equal(r.fallbackReason, "unmapped_code_change");
  assert.equal(r.summary.skipped, 0);
  // Mapped matches are still reported for diagnostics.
  assert.deepEqual(r.matches.map((m) => m.id), ["api-users-list"]);
});

test("truncated import graphs fail closed", () => {
  const dir = tmpDir();
  writeFiles(dir, { "src/routes/users.ts": `import "./x.js";`, "src/routes/x.ts": "", "src/z.ts": "" });
  const graph = buildLocalImportGraph(dir, { maxFiles: 1 });
  const r = analyzeImpact(fullContract(), ["src/routes/users.ts"], { graph });
  assert.equal(r.fallbackReason, "unmapped_code_change");
});

test("oversized change lists fall back to a full run", () => {
  const files = Array.from({ length: MAX_IMPACT_FILES_INPUT + 1 }, (_, i) => `src/routes/f${i}.ts`);
  const r = analyzeImpact(fullContract(), files, { graph: new Map() });
  assert.equal(r.fallbackToFull, true);
  assert.equal(r.fallbackReason, "shared_hub");
  assert.equal(r.changedFiles.length, MAX_IMPACT_FILES_INPUT);
});

test("empty change sets select nothing unless selectAllOnEmpty", () => {
  const r = analyzeImpact(fullContract(), [], { previousFailedIds: ["web-home"] });
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.selectedInvariantIds, ["web-home"]);
  const all = analyzeImpact(fullContract(), [], { selectAllOnEmpty: true });
  assert.equal(all.fallbackToFull, true);
  assert.equal(all.fallbackReason, "empty_selection_full");
  assert.equal(all.selectedInvariantIds.length, 6);
});

// ---------------------------------------------------------------------------
// normalization, slices, determinism, real cwd
// ---------------------------------------------------------------------------

test("changed paths are normalized and escape/vault paths are ignored", () => {
  const cwd = tmpDir();
  const r = analyzeImpact(
    fullContract(),
    [
      "./src\\routes\\users.ts",
      "src//routes/./users.ts",
      "../outside.ts",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      ".vibecode-vault/holdouts.json",
      "tests/holdout/x.ts",
      "\\\\server\\share\\x.ts",
      "bad\0name.ts",
      path.join(cwd, "src", "routes", "users.ts"),
      42 as unknown as string
    ],
    { cwd, graph: new Map() }
  );
  assert.deepEqual(r.changedFiles, ["src/routes/users.ts"]);
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list"]);
  assert.throws(() => analyzeImpact(null as unknown as ContractV02, []), (e: { code?: string }) => e.code === "CONTRACT_INVALID");
});

test("affected slices intersect the selection and can be disabled", () => {
  const slices: ContractSlice[] = [
    { id: "slice-users", title: "Users", invariantIds: ["api-users-list"], status: "pending" },
    { id: "slice-orders", title: "Orders", invariantIds: ["api-orders-list"], status: "pending" },
    { id: "slice-mixed", title: "Mixed", invariantIds: ["cli-build", "api-users-list"], status: "pending" }
  ];
  const c = fullContract(slices);
  const r = analyzeImpact(c, ["src/routes/users.ts"], { graph: new Map() });
  assert.deepEqual(r.affectedSliceIds, ["slice-users", "slice-mixed"]);
  assert.deepEqual(analyzeImpact(c, ["src/routes/users.ts"], { graph: new Map(), includeSlices: false }).affectedSliceIds, []);
  assert.deepEqual(analyzeImpact(c, ["package.json"]).affectedSliceIds, ["slice-users", "slice-orders", "slice-mixed"]);
});

test("analysis is deterministic regardless of input order and preserves contract order", () => {
  const c = fullContract();
  const graph = graphOf({ "src/routes/orders.ts": [], "src/routes/users.ts": [] });
  const a = analyzeImpact(c, ["src/routes/orders.ts", "src/routes/users.ts", "src/routes/users.ts"], { graph });
  const b = analyzeImpact(c, ["src/routes/users.ts", "src/routes/orders.ts"], { graph });
  assert.deepEqual(a, b);
  assert.deepEqual(a.selectedInvariantIds, ["api-users-list", "api-orders-list"]);
  assert.deepEqual(a.changedFiles, ["src/routes/orders.ts", "src/routes/users.ts"]);
});

test("analyzeImpact builds the import graph from cwd when no graph is passed", () => {
  const dir = tmpDir();
  writeFiles(dir, {
    "src/routes/users.ts": `import { find } from "../db/query-core.js";\nexport const r = find;`,
    "src/routes/orders.ts": `export const o = 1;`,
    "src/db/query-core.ts": `export const find = () => 1;`
  });
  const r = analyzeImpact(fullContract(), ["src/db/query-core.ts"], { cwd: dir });
  assert.equal(r.fallbackToFull, false);
  assert.deepEqual(r.transitiveFiles, ["src/routes/users.ts"]);
  assert.deepEqual(r.selectedInvariantIds, ["api-users-list"]);
});

// ---------------------------------------------------------------------------
// pretty formatting
// ---------------------------------------------------------------------------

test("formatPrettyImpact renders plain text by default and ANSI only with color", () => {
  const r = analyzeImpact(fullContract([{ id: "s1", title: "S", invariantIds: ["api-users-list"], status: "pending" }]), [
    "src/db/core-q.ts"
  ], { graph: graphOf({ "src/routes/users.ts": ["src/db/core-q.ts"], "src/db/core-q.ts": [] }) });
  const plain = formatPrettyImpact(r);
  assert.ok(!plain.includes("\x1b"));
  assert.match(plain, /Impact analysis: 1\/6 invariants selected, 5 skipped \(83\.3% reduction\)/);
  assert.match(plain, /Mode: targeted/);
  assert.match(plain, /Transitive importers \(1\):\n {2}- src\/routes\/users\.ts/);
  assert.match(plain, /api-users-list \[api\] via route_token: src\/routes\/users\.ts/);
  assert.match(plain, /Affected slices: s1/);
  const colored = formatPrettyImpact(r, { color: true });
  assert.ok(colored.includes("\x1b[1m"));

  const full = formatPrettyImpact(analyzeImpact(fullContract(), ["package.json"]));
  assert.match(full, /FULL RUN \(fallback: global_config\)/);
  const docs = formatPrettyImpact(analyzeImpact(fullContract(), ["README.md"]));
  assert.match(docs, /docs-only/);
});

test("formatPrettyImpact strips control chars and redacts vault/secret material", () => {
  const secretParam = ["tok", "en=", "abcdef0123456789secret"].join("");
  const report: ImpactAnalysisReport = {
    changedFiles: ["\x1b[31mevil\x1b[0m.ts\nInjected: line", ".vibecode-vault/holdouts.json", `src/x.ts?${secretParam}&a=1`],
    transitiveFiles: [],
    selectedInvariantIds: ["id\u0007bell"],
    skippedInvariantIds: [],
    affectedSliceIds: [],
    fallbackToFull: false,
    fallbackReason: "none",
    docsOnly: false,
    matches: [],
    summary: { total: 1, selected: 1, skipped: 0, reductionPct: 0 }
  };
  const out = formatPrettyImpact(report);
  assert.ok(!out.includes("\x1b"));
  assert.ok(!out.includes("\u0007"));
  assert.ok(!out.includes(".vibecode-vault"));
  assert.ok(!out.includes("abcdef0123456789secret"));
  assert.ok(!/\nInjected: line/.test(out));
  assert.match(out, /\[REDACTED_VAULT\]/);
  // Many entries are bounded.
  const many = formatPrettyImpact({ ...report, changedFiles: Array.from({ length: 80 }, (_, i) => `f${i}.ts`) });
  assert.match(many, /\.\.\. and 30 more/);
  assert.doesNotThrow(() => formatPrettyImpact({} as ImpactAnalysisReport));
});

test("ephemeral .vibecode/SPEC.md and CI report artifacts do not trigger contract_changed or fallbackToFull", () => {
  const ephemeralFiles = [
    ".vibecode/SPEC.md",
    ".vibecode/spec.md",
    ".vibecode/SPEC.md.tmp",
    ".vibecode/results.sarif",
    ".vibecode/results.sarif.tmp",
    ".vibecode/junit.xml",
    ".vibecode/parity-badge.svg",
    ".vibecode/pr-comment.md",
    ".vibecode/last-report.json",
    ".vibecode/report.html",
    ".vibecode/trends.ndjson"
  ];
  const r = analyzeImpact(fullContract(), ephemeralFiles, { graph: new Map() });
  assert.equal(r.fallbackToFull, false);
  assert.equal(r.fallbackReason, "none");
  assert.deepEqual(r.selectedInvariantIds, []);

  // Combined with a real targeted change, ephemeral artifacts do not widen selection.
  const combined = analyzeImpact(fullContract(), [".vibecode/SPEC.md", ".vibecode/results.sarif", "src/routes/orders.ts"], {
    graph: new Map()
  });
  assert.equal(combined.fallbackToFull, false);
  assert.equal(combined.fallbackReason, "none");
  assert.deepEqual(combined.selectedInvariantIds, ["api-orders-list"]);
});
