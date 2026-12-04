#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractLintReport } from "../../dist/core/lint.js";
import type { ContractV02, ParityReport } from "../../dist/core/types.js";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
  errorJson: { error?: { code?: string; message?: string } } | null;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const VAULT_CANARY = "vault-plugins-parallel-canary-6104";

const EXPECTED_INVARIANT_ORDER = [
  "inv-cli-01-alpha",
  "inv-cli-02-beta",
  "inv-cli-03-gamma",
  "inv-cli-04-delta",
  "inv-plugin-svg-logo",
  "inv-plugin-state-file",
  "inv-plugin-semver"
] as const;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function runVibecode<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): CliRunResult<T> {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60000
  });
  if (res.error) throw res.error;

  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  let json: T | null = null;
  try {
    json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
  } catch {
    json = null;
  }
  let errorJson: { error?: { code?: string; message?: string } } | null = null;
  try {
    errorJson = stderr.trim()
      ? (JSON.parse(stderr) as { error?: { code?: string; message?: string } })
      : null;
  } catch {
    errorJson = null;
  }

  return { status: res.status, stdout, stderr, json, errorJson };
}

function assertNoVaultLeaks(entries: Array<{ label: string; content: string }>): void {
  const forbidden = [VAULT_CANARY, ".vibecode-vault", "holdouts.json"] as const;
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

function buildMiniCliScript(): string {
  return [
    "// Deterministic mini CLI target with reverse-skewed task latencies",
    "const args = process.argv.slice(2);",
    'const cmd = args[0] ?? "help";',
    'const name = args[1] ?? "unknown";',
    'const delayIdx = args.indexOf("--delay");',
    "const delayMs = delayIdx >= 0 ? Math.max(0, Math.min(500, Number(args[delayIdx + 1]) || 0)) : 0;",
    "",
    "const CODES = { alpha: 101, beta: 202, gamma: 303, delta: 404 };",
    "",
    'if (cmd !== "task" || !Object.prototype.hasOwnProperty.call(CODES, name)) {',
    '  process.stderr.write(`unknown command: ${args.join(" ")}\\n`);',
    "  process.exit(1);",
    "}",
    "",
    "setTimeout(() => {",
    "  const payload = {",
    "    ok: true,",
    "    task: name,",
    "    code: CODES[name],",
    "    summary: `task:${name}:ok`",
    "  };",
    '  process.stdout.write(JSON.stringify(payload) + "\\n");',
    "}, delayMs);",
    ""
  ].join("\n");
}

function buildCustomSemverPluginSource(): string {
  return [
    'import crypto from "node:crypto";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    "const SEMVER_RE =",
    "  /^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$/;",
    "",
    "/** @type {{ kind: 'oracle', name: string, version: string, invariantTypes: readonly string[], verify: Function }} */",
    "const customSemverPlugin = {",
    '  kind: "oracle",',
    '  name: "custom-semver-check",',
    '  version: "1.0.0",',
    '  invariantTypes: ["plugin_semver_check"],',
    "  verify(invariant, ctx) {",
    '    const rawPath = typeof invariant.input?.path === "string" && invariant.input.path.trim()',
    '      ? invariant.input.path.trim()',
    '      : "state.json";',
    '    const field = typeof invariant.input?.field === "string" && invariant.input.field.trim()',
    '      ? invariant.input.field.trim()',
    '      : "version";',
    "    const baseDir = path.resolve(ctx.cwd || process.cwd());",
    "    const resolved = path.resolve(baseDir, rawPath);",
    "    const rel = path.relative(baseDir, resolved);",
    '    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {',
    '      return { status: "fail", score: 0, failures: [`Path escapes workspace: ${rawPath}`] };',
    "    }",
    "    if (!fs.existsSync(resolved)) {",
    '      return { status: "fail", score: 0, failures: [`JSON file not found: ${rel}`] };',
    "    }",
    "    let data;",
    "    try {",
    '      data = JSON.parse(fs.readFileSync(resolved, "utf8"));',
    "    } catch (err) {",
    '      return { status: "fail", score: 0, failures: [`Invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`] };',
    "    }",
    "    const versionVal = data && typeof data === 'object' ? data[field] : undefined;",
    "    const failures = [];",
    '    if (typeof versionVal !== "string" || !SEMVER_RE.test(versionVal)) {',
    '      failures.push(`Field "${field}" in ${rel} must be valid SemVer, got ${JSON.stringify(versionVal)}`);',
    "    } else if (typeof invariant.expected?.minMajor === 'number') {",
    "      const major = Number.parseInt(versionVal.split('.')[0], 10);",
    "      if (major < invariant.expected.minMajor) {",
    '        failures.push(`SemVer major ${major} is below required minMajor ${invariant.expected.minMajor}`);',
    "      }",
    "    }",
    '    const candidateOutputHash = crypto.createHash("sha256").update(`${rel}:${field}:${String(versionVal ?? "")}`, "utf8").digest("hex");',
    "    return {",
    '      status: failures.length === 0 ? "pass" : "fail",',
    "      score: failures.length === 0 ? 1 : 0,",
    "      failures,",
    "      metrics: {",
    '        path: rel.replace(/\\\\/g, "/"),',
    "        field,",
    '        version: typeof versionVal === "string" ? versionVal : null,',
    "        validSemver: failures.length === 0,",
    "        candidateOutputHash",
    "      }",
    "    };",
    "  }",
    "};",
    "",
    "export default customSemverPlugin;",
    ""
  ].join("\n");
}

function buildContract(): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: {
      name: "vibecode-anything",
      version: "0.4.0",
      adapter: "manual"
    },
    target: {
      name: "plugins-parallel-gauntlet",
      domains: ["cli", "repo"],
      sources: [
        {
          id: "src-gauntlet-cli",
          kind: "cli",
          ref: "node cli.mjs",
          meta: {}
        },
        {
          id: "src-gauntlet-assets",
          kind: "repo",
          ref: "workspace-assets",
          meta: {}
        }
      ]
    },
    artifacts: {
      root: ".vibecode/artifacts",
      files: {}
    },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      {
        id: "inv-cli-01-alpha",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI task alpha returns deterministic JSON (slowest task first to prove ordered parallel output)",
        tags: ["cli", "parallel"],
        sourceId: "src-gauntlet-cli",
        input: { args: ["task", "alpha", "--delay", "140"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.ok", equals: true },
            { path: "$.task", equals: "alpha" },
            { path: "$.code", equals: 101 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-02-beta",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI task beta returns deterministic JSON",
        tags: ["cli", "parallel"],
        sourceId: "src-gauntlet-cli",
        input: { args: ["task", "beta", "--delay", "100"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.ok", equals: true },
            { path: "$.task", equals: "beta" },
            { path: "$.code", equals: 202 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-03-gamma",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI task gamma returns deterministic JSON",
        tags: ["cli", "parallel"],
        sourceId: "src-gauntlet-cli",
        input: { args: ["task", "gamma", "--delay", "60"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.ok", equals: true },
            { path: "$.task", equals: "gamma" },
            { path: "$.code", equals: 303 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-04-delta",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI task delta returns deterministic JSON (fastest task last)",
        tags: ["cli", "parallel"],
        sourceId: "src-gauntlet-cli",
        input: { args: ["task", "delta", "--delay", "20"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.ok", equals: true },
            { path: "$.task", equals: "delta" },
            { path: "$.code", equals: 404 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-plugin-svg-logo",
        domain: "repo",
        type: "plugin_svg_a11y",
        severity: "hard",
        description: "Workspace logo.svg must be accessible, XSS-free, and contain required vector structure",
        tags: ["plugin", "svg", "a11y"],
        sourceId: "src-gauntlet-assets",
        input: { path: "logo.svg" },
        expected: {
          requireViewBox: true,
          requireAccessibleName: true,
          minElements: 3,
          requiredIds: ["brand-mark", "mark-bg", "mark-glyph"]
        },
        tolerance: {}
      },
      {
        id: "inv-plugin-state-file",
        domain: "repo",
        type: "plugin_state_file",
        severity: "hard",
        description: "Workspace state.json preserves deterministic state while ignoring volatile updatedAt timestamp",
        tags: ["plugin", "state"],
        sourceId: "src-gauntlet-assets",
        input: {
          path: "state.json",
          ignorePaths: ["$.updatedAt"]
        },
        expected: {
          jsonSchema: {
            type: "object",
            required: ["version", "status", "items"],
            additionalProperties: false,
            properties: {
              version: { type: "string", minLength: 5 },
              status: { type: "string", enum: ["ready"] },
              items: {
                type: "array",
                minItems: 2,
                maxItems: 2
              }
            }
          },
          jsonSubset: {
            version: "2.4.1",
            status: "ready",
            updatedAt: "2000-01-01T00:00:00.000Z"
          },
          jsonPaths: [
            { path: "$.items[0].id", equals: "alpha" },
            { path: "$.items[0].qty", equals: 3 },
            { path: "$.items[1].id", equals: "beta" },
            { path: "$.items[1].qty", equals: 5 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-plugin-semver",
        domain: "repo",
        type: "plugin_semver_check",
        severity: "hard",
        description: "Custom workspace plugin enforces valid SemVer >= 2.x on state.json version field",
        tags: ["plugin", "custom", "semver"],
        sourceId: "src-gauntlet-assets",
        input: { path: "state.json", field: "version" },
        expected: { semver: true, minMajor: 2 },
        tolerance: {}
      }
    ]
  };
}

const GOOD_LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
  "  <title>Vibecode Gauntlet Mark</title>",
  '  <g id="brand-mark">',
  '    <rect id="mark-bg" x="0" y="0" width="120" height="40" rx="8" fill="#0f172a"/>',
  '    <path id="mark-glyph" d="M18 10 L30 30 L42 10" stroke="#38bdf8" stroke-width="4" fill="none"/>',
  "  </g>",
  "</svg>",
  ""
].join("\n");

const BROKEN_LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg">',
  "  <script>alert(1)</script>",
  '  <rect width="120" height="40" fill="#ff0000"/>',
  "</svg>",
  ""
].join("\n");

const GOOD_STATE_JSON = {
  version: "2.4.1",
  status: "ready",
  updatedAt: "2026-12-04T16:20:00.000Z",
  items: [
    { id: "alpha", qty: 3 },
    { id: "beta", qty: 5 }
  ]
};

const BROKEN_STATE_JSON = {
  version: "2.4-not-semver",
  status: "corrupted",
  updatedAt: "2026-12-04T16:15:00.000Z",
  items: [{ id: "alpha", qty: 99 }]
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-plugins-parallel-gauntlet-"));
const workDir = path.join(tempRoot, "workspace");
const vaultDir = path.join(tempRoot, VAULT_CANARY);

fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  VIBECODE_VAULT_DIR: vaultDir
};

try {
  // Scaffold realistic mini workspace inside temp dir
  fs.writeFileSync(path.join(workDir, "cli.mjs"), buildMiniCliScript(), "utf8");
  fs.writeFileSync(path.join(workDir, "plugins", "custom-header-check.mjs"), buildCustomSemverPluginSource(), "utf8");
  fs.writeFileSync(path.join(workDir, "broken-logo.svg"), BROKEN_LOGO_SVG, "utf8");
  fs.writeFileSync(path.join(workDir, "broken-state.json"), JSON.stringify(BROKEN_STATE_JSON, null, 2) + "\n", "utf8");
  // Start with broken SVG + broken state active so Step 2 proves failure detection
  fs.writeFileSync(path.join(workDir, "logo.svg"), BROKEN_LOGO_SVG, "utf8");
  fs.writeFileSync(path.join(workDir, "state.json"), JSON.stringify(BROKEN_STATE_JSON, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    path.join(workDir, ".vibecode", "contract.json"),
    JSON.stringify(buildContract(), null, 2) + "\n",
    "utf8"
  );

  // 1. lint --strict -> exit 0 (zero errors/warnings on plugin contract)
  const lintRes = runVibecode<ContractLintReport & { command?: string }>(
    ["lint", "--strict"],
    workDir,
    env
  );
  assert.equal(lintRes.status, 0, `lint --strict failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
  assert.ok(lintRes.json, "expected JSON output from lint --strict");
  assert.equal(lintRes.json.ok, true);
  assert.equal(lintRes.json.summary.invariants, 7);
  assert.equal(lintRes.json.summary.hard, 7);
  assert.equal(lintRes.json.summary.errors, 0);
  assert.equal(lintRes.json.summary.warnings, 0);
  assert.deepEqual(lintRes.json.issues, []);
  console.log(
    `1. lint --strict -> exit 0 (ok=${lintRes.json.ok}, invariants=${lintRes.json.summary.invariants}, hard=${lintRes.json.summary.hard}, errors=${lintRes.json.summary.errors}, warnings=${lintRes.json.summary.warnings})`
  );

  // 2. verify against broken SVG/state with --concurrency 4 --plugin --strict -> exit 1
  const brokenRes = runVibecode<ParityReport>(
    [
      "verify",
      "--target",
      "node cli.mjs",
      "--concurrency",
      "4",
      "--plugin",
      "plugins/custom-header-check.mjs",
      "--strict"
    ],
    workDir,
    env
  );
  assert.equal(
    brokenRes.status,
    1,
    `expected broken verify exit 1, got ${brokenRes.status}\nstdout:\n${brokenRes.stdout}\nstderr:\n${brokenRes.stderr}`
  );
  assert.ok(brokenRes.json, "expected JSON ParityReport from broken verify");
  assert.equal(brokenRes.json.gate.passed, false);
  assert.equal(brokenRes.json.gate.status, "fail");
  assert.equal(brokenRes.json.hard.passed, 4);
  assert.equal(brokenRes.json.hard.failed, 3);
  assert.deepEqual(
    brokenRes.json.results.map((r) => r.id),
    [...EXPECTED_INVARIANT_ORDER],
    "broken parallel verify must preserve exact contract invariant order"
  );

  const svgBroken = brokenRes.json.results.find((r) => r.id === "inv-plugin-svg-logo");
  assert.ok(svgBroken && svgBroken.status === "fail");
  assert.ok(
    svgBroken.failures?.some((f) => f.includes("<script>")),
    `expected SVG <script> XSS failure, got ${JSON.stringify(svgBroken.failures)}`
  );
  assert.ok(
    svgBroken.failures?.some((f) => /accessible name/i.test(f)),
    `expected SVG accessible name failure, got ${JSON.stringify(svgBroken.failures)}`
  );
  assert.ok(
    svgBroken.failures?.some((f) => /viewBox/i.test(f)),
    `expected SVG viewBox failure, got ${JSON.stringify(svgBroken.failures)}`
  );

  const stateBroken = brokenRes.json.results.find((r) => r.id === "inv-plugin-state-file");
  assert.ok(stateBroken && stateBroken.status === "fail");
  assert.ok(
    (stateBroken.failures?.length ?? 0) >= 2,
    `expected multiple state semantic drift failures, got ${JSON.stringify(stateBroken.failures)}`
  );

  const semverBroken = brokenRes.json.results.find((r) => r.id === "inv-plugin-semver");
  assert.ok(semverBroken && semverBroken.status === "fail");
  assert.ok(
    semverBroken.failures?.some((f) => /SemVer/i.test(f)),
    `expected custom SemVer plugin failure, got ${JSON.stringify(semverBroken.failures)}`
  );
  assert.equal(semverBroken.metrics?.plugin, "custom-semver-check");

  const brokenFailedIds = brokenRes.json.results.filter((r) => r.status === "fail").map((r) => r.id);
  console.log(
    `2. verify broken SVG/state (--concurrency 4 --plugin --strict) -> exit 1 (gate=fail, passed=${brokenRes.json.hard.passed}/${brokenRes.json.hard.total}, failed=${brokenFailedIds.join(",")})`
  );

  // 3. Fix SVG & state -> compare --concurrency 1 vs --concurrency 4 AND exercise --concurrency 4 --cache
  fs.writeFileSync(path.join(workDir, "logo.svg"), GOOD_LOGO_SVG, "utf8");
  fs.writeFileSync(path.join(workDir, "state.json"), JSON.stringify(GOOD_STATE_JSON, null, 2) + "\n", "utf8");

  const fixedSeq = runVibecode<ParityReport>(
    [
      "verify",
      "--target",
      "node cli.mjs",
      "--concurrency",
      "1",
      "--strict",
      "--plugin",
      "plugins/custom-header-check.mjs"
    ],
    workDir,
    env
  );
  assert.equal(
    fixedSeq.status,
    0,
    `expected --concurrency 1 verify exit 0, got ${fixedSeq.status}\n${fixedSeq.stdout}\n${fixedSeq.stderr}`
  );
  assert.ok(fixedSeq.json && fixedSeq.json.gate.passed === true);
  assert.equal(fixedSeq.json.gate.status, "pass");
  assert.equal(fixedSeq.json.hard.passed, 7);
  assert.equal(fixedSeq.json.hard.total, 7);
  assert.equal(fixedSeq.json.antiCheat?.status, "clean");

  const fixedPar = runVibecode<ParityReport>(
    [
      "verify",
      "--target",
      "node cli.mjs",
      "--concurrency",
      "4",
      "--strict",
      "--plugin",
      "plugins/custom-header-check.mjs"
    ],
    workDir,
    env
  );
  assert.equal(
    fixedPar.status,
    0,
    `expected --concurrency 4 verify exit 0, got ${fixedPar.status}\n${fixedPar.stdout}\n${fixedPar.stderr}`
  );
  assert.ok(fixedPar.json && fixedPar.json.gate.passed === true);
  assert.equal(fixedPar.json.gate.status, "pass");
  assert.equal(fixedPar.json.hard.passed, 7);
  assert.equal(fixedPar.json.hard.total, 7);
  assert.equal(fixedPar.json.antiCheat?.status, "clean");

  const seqIds = fixedSeq.json.results.map((r) => r.id);
  const parIds = fixedPar.json.results.map((r) => r.id);
  assert.deepEqual(seqIds, [...EXPECTED_INVARIANT_ORDER]);
  assert.deepEqual(parIds, seqIds, "--concurrency 4 must produce 100% identical ordered invariant IDs to --concurrency 1");
  assert.deepEqual(
    fixedPar.json.results.map((r) => ({ id: r.id, type: r.type, status: r.status, score: r.score })),
    fixedSeq.json.results.map((r) => ({ id: r.id, type: r.type, status: r.status, score: r.score }))
  );

  // Confirm --concurrency 4 works cleanly with --cache (cold populate + warm cache hit)
  const cacheCold = runVibecode<ParityReport>(
    [
      "verify",
      "--target",
      "node cli.mjs",
      "--concurrency",
      "4",
      "--cache",
      "--strict",
      "--plugin",
      "plugins/custom-header-check.mjs"
    ],
    workDir,
    env
  );
  assert.equal(cacheCold.status, 0, `cold --cache verify failed:\n${cacheCold.stdout}\n${cacheCold.stderr}`);
  assert.ok(cacheCold.json && cacheCold.json.gate.passed === true);
  assert.deepEqual(cacheCold.json.results.map((r) => r.id), seqIds);
  assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "cache", "replay.json")), true);

  const cacheWarm = runVibecode<ParityReport>(
    [
      "verify",
      "--target",
      "node cli.mjs",
      "--concurrency",
      "4",
      "--cache",
      "--strict",
      "--plugin",
      "plugins/custom-header-check.mjs"
    ],
    workDir,
    env
  );
  assert.equal(cacheWarm.status, 0, `warm --cache verify failed:\n${cacheWarm.stdout}\n${cacheWarm.stderr}`);
  assert.ok(cacheWarm.json && cacheWarm.json.gate.passed === true);
  assert.deepEqual(cacheWarm.json.results.map((r) => r.id), seqIds);
  const cachedHits = cacheWarm.json.results.filter((r) => r.metrics?.cached === true).length;
  assert.equal(cachedHits, 7, `expected all 7 invariants served from replay cache, got ${cachedHits}`);

  console.log(
    `3. verify fixed (--concurrency 1 vs 4 + --cache --plugin --strict) -> exit 0 (gate=pass, ${fixedPar.json.hard.passed}/${fixedPar.json.hard.total}, identicalOrder=true, cachedHits=${cachedHits}/${fixedPar.json.hard.total})`
  );

  // 4. Verify plugin path traversal rejection -> exit 2 (CONFIG_INVALID)
  const traversalRes = runVibecode(
    ["verify", "--target", "node cli.mjs", "--plugin", "../../evil.mjs"],
    workDir,
    env
  );
  assert.equal(
    traversalRes.status,
    2,
    `expected exit 2 for --plugin ../../evil.mjs, got ${traversalRes.status}\nstdout:\n${traversalRes.stdout}\nstderr:\n${traversalRes.stderr}`
  );
  assert.equal(traversalRes.errorJson?.error?.code, "CONFIG_INVALID");
  assert.match(traversalRes.errorJson?.error?.message ?? "", /escapes workspace/i);
  console.log(
    `4. verify traversal guard (--plugin ../../evil.mjs) -> exit 2 (code=${traversalRes.errorJson?.error?.code})`
  );

  assertNoVaultLeaks([
    { label: "lint stdout", content: lintRes.stdout },
    { label: "lint stderr", content: lintRes.stderr },
    { label: "broken verify stdout", content: brokenRes.stdout },
    { label: "broken verify stderr", content: brokenRes.stderr },
    { label: "fixed seq stdout", content: fixedSeq.stdout },
    { label: "fixed par stdout", content: fixedPar.stdout },
    { label: "cache warm stdout", content: cacheWarm.stdout },
    { label: "traversal stderr", content: traversalRes.stderr },
    { label: ".vibecode/last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
    { label: ".vibecode/report.html", content: fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8") }
  ]);
} finally {
  removeDirSafe(tempRoot);
}
