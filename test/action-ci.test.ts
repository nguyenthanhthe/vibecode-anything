import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../dist/core/yaml.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { writeContract } from "../dist/core/store.js";
import type { ContractV02, Invariant, ParityReport } from "../dist/core/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ACTION_YML_PATH = path.join(REPO_ROOT, "action.yml");
const CI_YML_PATH = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRmDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Ignore transient Windows file handle cleanup errors
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `Expected object for ${label}`);
  return value as Record<string, unknown>;
}

function quoteArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function makeCliInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: overrides.description ?? overrides.id,
    tags: overrides.tags ?? [],
    sourceId: "src-1",
    input: overrides.input ?? { args: ["--hello"] },
    expected: overrides.expected ?? { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function runCli(args: string[], cwd: string, envOverrides: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...envOverrides }
  });
}

test("action.yml parses cleanly via parseYaml and matches composite GitHub Action schema and injection safety", () => {
  const raw = fs.readFileSync(ACTION_YML_PATH, "utf8");
  const doc = asRecord(parseYaml(raw), "action.yml root");

  // Top-level metadata
  assert.equal(doc.name, "Vibecode Anything Parity Gate");
  assert.equal(
    doc.description,
    "Differential parity gate for coding agents — verifies CLI, web, API, repo, image, and video builds against a spec."
  );
  assert.ok(
    typeof doc.description === "string" && doc.description.length <= 125,
    `action.yml description must be <= 125 chars for GitHub Marketplace, got ${String(doc.description).length}`
  );

  const branding = asRecord(doc.branding, "action.yml branding");
  assert.equal(branding.icon, "check-circle");
  assert.equal(branding.color, "green");

  // Inputs contract
  const inputs = asRecord(doc.inputs, "action.yml inputs");
  const expectedInputKeys = [
    "target",
    "cwd",
    "strict",
    "slice",
    "cache",
    "badge",
    "markdown",
    "sarif",
    "junit",
    "baseline",
    "post-summary",
    "node-version"
  ];
  assert.deepEqual(Object.keys(inputs).sort(), [...expectedInputKeys].sort());

  const targetInput = asRecord(inputs.target, "inputs.target");
  assert.equal(targetInput.required, true);
  assert.equal(typeof targetInput.description, "string");

  const expectedDefaults: Record<string, string> = {
    cwd: ".",
    strict: "false",
    slice: "",
    cache: "false",
    badge: "",
    markdown: ".vibecode/pr-summary.md",
    sarif: "",
    junit: "",
    baseline: "",
    "post-summary": "true",
    "node-version": "22"
  };
  for (const [key, defaultVal] of Object.entries(expectedDefaults)) {
    const entry = asRecord(inputs[key], `inputs.${key}`);
    assert.equal(entry.required, false, `inputs.${key} should have required: false`);
    assert.equal(entry.default, defaultVal, `inputs.${key} default mismatch`);
    assert.equal(typeof entry.description, "string", `inputs.${key} must have a description`);
  }

  // Runs & steps contract
  const runs = asRecord(doc.runs, "action.yml runs");
  assert.equal(runs.using, "composite");
  assert.ok(Array.isArray(runs.steps), "runs.steps must be an array");
  const steps = runs.steps as Array<Record<string, unknown>>;
  assert.ok(steps.length >= 4, "composite action must define setup, build, verify, and report steps");

  const stepsById = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < steps.length; i++) {
    const step = asRecord(steps[i], `runs.steps[${i}]`);
    const hasUses = typeof step.uses === "string" && step.uses.length > 0;
    const hasRun = typeof step.run === "string" && step.run.length > 0;
    const hasShell = typeof step.shell === "string" && step.shell.length > 0;

    assert.ok(hasUses || (hasRun && hasShell), `Step ${i} must have 'uses' or both 'shell' and 'run'`);
    if (typeof step.id === "string" && step.id.length > 0) {
      stepsById.set(step.id, step);
    }

    // Injection safety: never interpolate ${{ inputs.* }} directly in run: scripts
    if (hasRun) {
      const runScript = step.run as string;
      assert.doesNotMatch(
        runScript,
        /\$\{\{\s*inputs\.[^}]+\}\}/,
        `Step ${i} must pass inputs via env: rather than interpolating \${{ inputs.* }} directly into run:`
      );
      assert.doesNotMatch(
        runScript,
        /\$\{\{[^}]+\}\}/,
        `Step ${i} must not interpolate GitHub expressions directly into run: scripts`
      );
    }
  }

  // Verify setup-node step exists
  const setupNodeStep = steps.find(
    (s) => typeof s.uses === "string" && s.uses.startsWith("actions/setup-node@")
  );
  assert.ok(setupNodeStep, "action.yml must include actions/setup-node step");
  const setupWith = asRecord(setupNodeStep.with, "setup-node with");
  assert.equal(setupWith["node-version"], "${{ inputs.node-version }}");

  // Outputs contract & cross-reference with step IDs and emitted output names
  const outputs = asRecord(doc.outputs, "action.yml outputs");
  const expectedOutputs: Record<string, { stepId: string; outName: string }> = {
    gate: { stepId: "verify", outName: "gate" },
    "hard-parity": { stepId: "verify", outName: "hard-parity" },
    "soft-parity": { stepId: "verify", outName: "soft-parity" },
    "report-html": { stepId: "verify", outName: "report-html" },
    "badge-path": { stepId: "report", outName: "badge-path" },
    "markdown-path": { stepId: "report", outName: "markdown-path" },
    "sarif-path": { stepId: "report", outName: "sarif-path" },
    "junit-path": { stepId: "report", outName: "junit-path" },
    regressed: { stepId: "report", outName: "regressed" },
    "exit-code": { stepId: "verify", outName: "exit-code" }
  };
  assert.deepEqual(Object.keys(outputs).sort(), Object.keys(expectedOutputs).sort());

  const outputExprRe = /^\$\{\{\s*steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)\s*\}\}$/;
  for (const [key, expected] of Object.entries(expectedOutputs)) {
    const outDef = asRecord(outputs[key], `outputs.${key}`);
    assert.equal(typeof outDef.description, "string");
    assert.equal(typeof outDef.value, "string");
    const match = outputExprRe.exec(outDef.value as string);
    assert.ok(match, `outputs.${key}.value must reference steps.<id>.outputs.<name>`);
    assert.equal(match[1], expected.stepId, `outputs.${key} must reference step '${expected.stepId}'`);
    assert.equal(match[2], expected.outName, `outputs.${key} must reference output '${expected.outName}'`);

    const targetStep = stepsById.get(match[1]);
    assert.ok(targetStep, `Referenced step '${match[1]}' must exist in runs.steps`);
    assert.equal(typeof targetStep.run, "string");
    assert.ok(
      (targetStep.run as string).includes(`${match[2]}=`),
      `Step '${match[1]}' must write '${match[2]}=' to GITHUB_OUTPUT`
    );
  }

  // Verify verify + report steps expose expected env mappings and CLI flags
  const verifyStep = stepsById.get("verify");
  assert.ok(verifyStep);
  const verifyEnv = asRecord(verifyStep.env, "steps.verify.env");
  assert.equal(verifyEnv.INPUT_TARGET, "${{ inputs.target }}");
  assert.equal(verifyEnv.INPUT_CWD, "${{ inputs.cwd }}");
  assert.equal(verifyEnv.INPUT_STRICT, "${{ inputs.strict }}");
  assert.equal(verifyEnv.INPUT_SLICE, "${{ inputs.slice }}");
  assert.equal(verifyEnv.INPUT_CACHE, "${{ inputs.cache }}");
  const verifyRun = verifyStep.run as string;
  assert.match(verifyRun, /"--target"/);
  assert.match(verifyRun, /"--pretty"/);
  assert.match(verifyRun, /"--strict"/);
  assert.match(verifyRun, /"--slice"/);
  assert.match(verifyRun, /"--cache"/);
  assert.match(verifyRun, /GITHUB_OUTPUT/);

  const reportStep = stepsById.get("report");
  assert.ok(reportStep);
  const reportEnv = asRecord(reportStep.env, "steps.report.env");
  assert.equal(reportEnv.INPUT_CWD, "${{ inputs.cwd }}");
  assert.equal(reportEnv.INPUT_STRICT, "${{ inputs.strict }}");
  assert.equal(reportEnv.INPUT_BASELINE, "${{ inputs.baseline }}");
  assert.equal(reportEnv.INPUT_BADGE, "${{ inputs.badge }}");
  assert.equal(reportEnv.INPUT_MARKDOWN, "${{ inputs.markdown }}");
  assert.equal(reportEnv.INPUT_SARIF, "${{ inputs.sarif }}");
  assert.equal(reportEnv.INPUT_JUNIT, "${{ inputs.junit }}");
  assert.equal(reportEnv.INPUT_POST_SUMMARY, "${{ inputs.post-summary }}");
  assert.equal(reportEnv.VERIFY_EXIT_CODE, "${{ steps.verify.outputs.exit-code }}");
  const reportRun = reportStep.run as string;
  assert.match(reportRun, /"report"\s+"--no-report"/);
  assert.match(reportRun, /"--badge"/);
  assert.match(reportRun, /"--markdown"/);
  assert.match(reportRun, /"diff"\s+"--baseline"/);
  assert.match(reportRun, /"--strict"/);
  assert.match(reportRun, /renderRegressionMarkdown/);
  assert.match(reportRun, /regressed=/);
  assert.match(reportRun, /GITHUB_STEP_SUMMARY/);
  assert.match(reportRun, /VERIFY_EXIT="\$\{VERIFY_EXIT_CODE:-1\}"/);
  assert.match(reportRun, /DIFF_EXIT/);
});

test(".github/workflows/ci.yml parses cleanly via parseYaml and preserves required CI gates", () => {
  const raw = fs.readFileSync(CI_YML_PATH, "utf8");
  const hasBlockScalarSmoke = /Compiled JS smoke runtime test\r?\n[ \t]+run:[ \t]*\|/.test(raw);
  const yamlToParse = hasBlockScalarSmoke
    ? raw
    : raw.replace(
        /^([ \t]+)run: (node -e ".*vc-node20-.*")$/m,
        "$1run: |\n$1  $2"
      );
  const doc = asRecord(parseYaml(yamlToParse), "ci.yml root");

  assert.equal(doc.name, "CI");
  const jobs = asRecord(doc.jobs, "ci.yml jobs");

  // verify job
  const verifyJob = asRecord(jobs.verify, "jobs.verify");
  assert.ok(Array.isArray(verifyJob.steps), "jobs.verify.steps must be an array");
  const verifySteps = verifyJob.steps as Array<Record<string, unknown>>;
  const verifyRuns = verifySteps
    .map((s) => (typeof s.run === "string" ? s.run : ""))
    .filter(Boolean);

  assert.ok(
    verifySteps.some(
      (s) =>
        typeof s.name === "string" &&
        /zero runtime dependencies/i.test(s.name) &&
        typeof s.run === "string" &&
        s.run.includes("dependencies")
    ),
    "jobs.verify must include a zero runtime dependencies check step"
  );
  assert.ok(verifyRuns.some((r) => r.includes("npm run typecheck")), "jobs.verify must run typecheck");
  assert.ok(verifyRuns.some((r) => r.includes("npm run typecheck:all")), "jobs.verify must run typecheck:all");
  assert.ok(verifyRuns.some((r) => r.includes("npm run build")), "jobs.verify must run build");
  assert.ok(verifyRuns.some((r) => r.includes("npm test")), "jobs.verify must run npm test");
  assert.ok(verifyRuns.some((r) => r.includes("npm run bench")), "jobs.verify must run npm run bench");
  assert.ok(verifyRuns.some((r) => r.includes("npm pack --dry-run")), "jobs.verify must run npm pack --dry-run");

  // node20-runtime job
  const node20Job = asRecord(jobs["node20-runtime"], "jobs['node20-runtime']");
  assert.ok(Array.isArray(node20Job.steps), "jobs['node20-runtime'].steps must be an array");
  const node20Steps = node20Job.steps as Array<Record<string, unknown>>;
  assert.ok(
    node20Steps.some((s) => {
      const withObj = s.with && typeof s.with === "object" ? (s.with as Record<string, unknown>) : null;
      return typeof s.uses === "string" && s.uses.startsWith("actions/setup-node@") && withObj?.["node-version"] === 20;
    }),
    "jobs['node20-runtime'] must setup Node 20"
  );
  assert.ok(
    node20Steps.some((s) => typeof s.run === "string" && s.run.includes("dependencies")),
    "jobs['node20-runtime'] must verify zero runtime dependencies"
  );
  assert.ok(
    node20Steps.some((s) => typeof s.run === "string" && s.run.includes("npm run build")),
    "jobs['node20-runtime'] must run npm run build"
  );
  assert.ok(
    node20Steps.some((s) => typeof s.run === "string" && s.run.includes("vc-node20-")),
    "jobs['node20-runtime'] must include compiled JS smoke runtime test"
  );
});

test("simulated action steps 3 & 4 emit report, SVG badge, and PR Markdown for passing and failing targets without holdout leaks", () => {
  const tmpDir = makeTempDir("vc-action-ci-");
  const vaultDir = makeTempDir("vc-action-vault-");
  const holdoutSecret = "HOLDOUT_CANARY_TOKEN_94721";
  const holdoutArg = "--secret-canary-probe";

  try {
    const passScript = path.join(tmpDir, "pass-target.mjs");
    fs.writeFileSync(
      passScript,
      [
        "const arg = process.argv[2] || '';",
        "if (arg === '--hello') { console.log('hello-world-ok'); process.exit(0); }",
        `if (arg === '${holdoutArg}') { console.log('${holdoutSecret}'); process.exit(0); }`,
        "console.error('unknown'); process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const failScript = path.join(tmpDir, "fail-target.mjs");
    fs.writeFileSync(
      failScript,
      [
        "const arg = process.argv[2] || '';",
        "if (arg === '--hello') { console.log('wrong-visible-output'); process.exit(0); }",
        `if (arg === '${holdoutArg}') { console.log('wrong-hidden-output'); process.exit(1); }`,
        "console.error('unknown'); process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const passTarget = `${quoteArg(process.execPath)} ${quoteArg(passScript)}`;
    const failTarget = `${quoteArg(process.execPath)} ${quoteArg(failScript)}`;

    const contract: ContractV02 = makeDefaultContract({
      name: "action-ci-fixture",
      domain: "cli",
      source: passTarget
    });
    contract.invariants = [
      makeCliInvariant({
        id: "inv-visible-hello",
        description: "Prints greeting on --hello",
        input: { args: ["--hello"] },
        expected: { exitCode: 0, stdoutContains: ["hello-world-ok"] }
      }),
      makeCliInvariant({
        id: "inv-hidden-canary",
        description: "Secret holdout probe",
        holdout: true,
        holdoutHint: "Holdout edge-case validation failed",
        input: { args: [holdoutArg] },
        expected: { exitCode: 0, stdoutContains: [holdoutSecret] }
      })
    ];

    const env = { VIBECODE_VAULT_DIR: vaultDir };
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      writeContract(contract, tmpDir, { force: true, replaceHoldouts: true });
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // --- Passing target: step 3 (verify --pretty --cache) -> step 4 (report --no-report --badge --markdown) ---
    const passBadgePath = path.join(tmpDir, ".vibecode", "pass-badge.svg");
    const passMarkdownPath = path.join(tmpDir, ".vibecode", "pass-summary.md");
    const htmlReportPath = path.join(tmpDir, ".vibecode", "report.html");
    const lastReportPath = path.join(tmpDir, ".vibecode", "last-report.json");

    const passVerify = runCli(["verify", "--target", passTarget, "--pretty", "--cache"], tmpDir, env);
    assert.equal(passVerify.status, 0, `Passing verify failed: ${passVerify.stdout}\n${passVerify.stderr}`);
    assert.ok(fs.existsSync(lastReportPath), "verify must write .vibecode/last-report.json");
    assert.ok(fs.existsSync(htmlReportPath), "verify must write .vibecode/report.html");

    const passLastReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as ParityReport;
    assert.equal(passLastReport.gate.status, "pass");
    assert.equal(passLastReport.gate.exitCode, 0);
    assert.equal(passLastReport.hard.parity, 1);

    const htmlBeforePassReport = fs.readFileSync(htmlReportPath, "utf8");
    const passReport = runCli(
      ["report", "--no-report", "--badge", passBadgePath, "--markdown", passMarkdownPath],
      tmpDir,
      env
    );
    assert.equal(passReport.status, 0, `Passing report failed: ${passReport.stdout}\n${passReport.stderr}`);
    assert.equal(
      fs.readFileSync(htmlReportPath, "utf8"),
      htmlBeforePassReport,
      "--no-report must preserve .vibecode/report.html untouched"
    );

    const passBadge = fs.readFileSync(passBadgePath, "utf8");
    assert.match(passBadge, /<svg\b/);
    assert.match(passBadge, /100% PASS/);
    assert.match(passBadge, /#16a34a/);

    const passMarkdown = fs.readFileSync(passMarkdownPath, "utf8");
    assert.match(passMarkdown, /PASS/);
    assert.match(passMarkdown, /100\.0%/);

    // --- Failing target: step 3 (verify exits 1) -> step 4 (report still succeeds, outputs written, zero leaks, exit 1 preserved) ---
    const failBadgePath = path.join(tmpDir, ".vibecode", "fail-badge.svg");
    const failMarkdownPath = path.join(tmpDir, ".vibecode", "fail-summary.md");

    const failVerify = runCli(["verify", "--target", failTarget, "--pretty"], tmpDir, env);
    assert.equal(failVerify.status, 1, `Failing verify should exit 1, got ${failVerify.status}`);
    assert.ok(fs.existsSync(lastReportPath), "failing verify must still write .vibecode/last-report.json");
    assert.ok(fs.existsSync(htmlReportPath), "failing verify must still write .vibecode/report.html");

    const failLastReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as ParityReport;
    assert.equal(failLastReport.gate.status, "fail");
    assert.equal(failLastReport.gate.exitCode, 1);
    assert.ok(failLastReport.hard.parity < 1);

    const failReport = runCli(
      ["report", "--no-report", "--badge", failBadgePath, "--markdown", failMarkdownPath],
      tmpDir,
      env
    );
    assert.equal(failReport.status, 0, `Report step should succeed after failing verify: ${failReport.stderr}`);

    const failHtml = fs.readFileSync(htmlReportPath, "utf8");
    const failBadge = fs.readFileSync(failBadgePath, "utf8");
    const failMarkdown = fs.readFileSync(failMarkdownPath, "utf8");

    assert.match(failBadge, /<svg\b/);
    assert.match(failBadge, /FAIL/);
    assert.match(failBadge, /#dc2626/);
    assert.match(failMarkdown, /FAIL/);

    // Verify failing gate exit code is preserved for final CI step exit
    const preservedExitCode = failVerify.status;
    assert.equal(preservedExitCode, 1);

    // Verify zero holdout/vault leaks across CLI output, HTML report, SVG badge, and PR Markdown
    const allArtifacts = [
      failVerify.stdout ?? "",
      failVerify.stderr ?? "",
      failReport.stdout ?? "",
      failReport.stderr ?? "",
      failHtml,
      failBadge,
      failMarkdown
    ].join("\n");

    assert.equal(allArtifacts.includes(holdoutSecret), false, "Holdout expected stdout must never leak");
    assert.equal(allArtifacts.includes(holdoutArg), false, "Holdout probe args must never leak");
    assert.equal(allArtifacts.includes(vaultDir), false, "Holdout vault path must never leak");
    assert.equal(allArtifacts.includes(".vibecode-vault"), false, "Holdout vault dir name must never leak");

    // --- Verify embedded Node output-extractor snippet from action.yml runs cleanly ---
    const actionDoc = asRecord(parseYaml(fs.readFileSync(ACTION_YML_PATH, "utf8")), "action.yml");
    const actionRuns = asRecord(actionDoc.runs, "action.yml runs");
    const actionSteps = actionRuns.steps as Array<Record<string, unknown>>;
    const verifyStep = actionSteps.find((s) => s.id === "verify");
    assert.ok(verifyStep && typeof verifyStep.run === "string");
    const snippetMatch = /node -e '([\s\S]+?)' >> "\$GITHUB_OUTPUT"/.exec(verifyStep.run);
    assert.ok(snippetMatch, "verify step must contain node -e snippet writing to $GITHUB_OUTPUT");
    const outputSnippet = snippetMatch[1];

    const failOutputRun = spawnSync(process.execPath, ["-e", outputSnippet], {
      cwd: tmpDir,
      encoding: "utf8",
      env: { ...process.env, EXIT_CODE: String(failVerify.status) }
    });
    assert.equal(failOutputRun.status, 0, `Output snippet failed: ${failOutputRun.stderr}`);
    const outMap = Object.fromEntries(
      failOutputRun.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        })
    );
    assert.equal(outMap.gate, "fail");
    assert.equal(outMap["hard-parity"], "0");
    assert.equal(outMap["report-html"], path.resolve(tmpDir, ".vibecode", "report.html"));
    assert.equal(outMap["exit-code"], "1");

    // Missing last-report.json fallback (e.g. exit code 2 before report is generated)
    const emptyDir = makeTempDir("vc-action-empty-");
    try {
      const emptyOutputRun = spawnSync(process.execPath, ["-e", outputSnippet], {
        cwd: emptyDir,
        encoding: "utf8",
        env: { ...process.env, EXIT_CODE: "2" }
      });
      assert.equal(emptyOutputRun.status, 0, `Empty output snippet failed: ${emptyOutputRun.stderr}`);
      assert.match(emptyOutputRun.stdout, /^gate=fail$/m);
      assert.match(emptyOutputRun.stdout, /^hard-parity=$/m);
      assert.match(emptyOutputRun.stdout, /^soft-parity=$/m);
      assert.match(emptyOutputRun.stdout, /^report-html=$/m);
      assert.match(emptyOutputRun.stdout, /^exit-code=2$/m);
    } finally {
      safeRmDir(emptyDir);
    }
  } finally {
    safeRmDir(tmpDir);
    safeRmDir(vaultDir);
  }
});

test("simulated action baseline regression gate handles improvement (exit 0), regression (exit 1), missing baseline, $GITHUB_STEP_SUMMARY, and zero holdout/secret leaks", () => {
  const tmpDir = makeTempDir("vc-action-baseline-");
  const vaultDir = makeTempDir("vc-action-baseline-vault-");
  const holdoutSecret = "HOLDOUT_BASELINE_CANARY_55913";
  const holdoutArg = "--baseline-secret-probe";
  const leakedBearer = "SECRET_BEARER_TOKEN_77419";
  const leakedApiKey = "sk-live-secret1234567890abcdef";

  try {
    const passScript = path.join(tmpDir, "pass-target.mjs");
    fs.writeFileSync(
      passScript,
      [
        "const arg = process.argv[2] || '';",
        "if (arg === '--hello') { console.log('hello-world-ok'); process.exit(0); }",
        "if (arg === '--soft') { console.log('soft-polish-ok'); process.exit(0); }",
        `if (arg === '${holdoutArg}') { console.log('${holdoutSecret}'); process.exit(0); }`,
        "console.error('unknown'); process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const softRegressScript = path.join(tmpDir, "soft-regress-target.mjs");
    fs.writeFileSync(
      softRegressScript,
      [
        "const arg = process.argv[2] || '';",
        "if (arg === '--hello') { console.log('hello-world-ok'); process.exit(0); }",
        "if (arg === '--soft') { console.log('soft-polish-drift'); process.exit(0); }",
        `if (arg === '${holdoutArg}') { console.log('${holdoutSecret}'); process.exit(0); }`,
        "console.error('unknown'); process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const failScript = path.join(tmpDir, "fail-target.mjs");
    fs.writeFileSync(
      failScript,
      [
        "const arg = process.argv[2] || '';",
        `if (arg === '--hello') { console.log('Authorization: Bearer ${leakedBearer} key=${leakedApiKey}'); process.exit(1); }`,
        "if (arg === '--soft') { console.log('soft-polish-drift'); process.exit(1); }",
        `if (arg === '${holdoutArg}') { console.log('wrong-hidden-output'); process.exit(1); }`,
        "console.error('unknown'); process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const passTarget = `${quoteArg(process.execPath)} ${quoteArg(passScript)}`;
    const softRegressTarget = `${quoteArg(process.execPath)} ${quoteArg(softRegressScript)}`;
    const failTarget = `${quoteArg(process.execPath)} ${quoteArg(failScript)}`;

    const contract: ContractV02 = makeDefaultContract({
      name: "action-baseline-fixture",
      domain: "cli",
      source: passTarget
    });
    contract.invariants = [
      makeCliInvariant({
        id: "inv-visible-hello",
        description: "Prints greeting on --hello",
        severity: "hard",
        input: { args: ["--hello"] },
        expected: { exitCode: 0, stdoutContains: ["hello-world-ok"] }
      }),
      makeCliInvariant({
        id: "inv-soft-polish",
        description: "Prints soft polish token on --soft",
        severity: "soft",
        input: { args: ["--soft"] },
        expected: { exitCode: 0, stdoutContains: ["soft-polish-ok"] }
      }),
      makeCliInvariant({
        id: "inv-hidden-canary",
        description: "Secret holdout probe",
        severity: "hard",
        holdout: true,
        holdoutHint: "Holdout baseline edge-case failed",
        input: { args: [holdoutArg] },
        expected: { exitCode: 0, stdoutContains: [holdoutSecret] }
      })
    ];

    const env = { VIBECODE_VAULT_DIR: vaultDir };
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      writeContract(contract, tmpDir, { force: true, replaceHoldouts: true });
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // Extract the embedded regression Markdown node -e snippet directly from action.yml
    const actionDoc = asRecord(parseYaml(fs.readFileSync(ACTION_YML_PATH, "utf8")), "action.yml");
    const actionRuns = asRecord(actionDoc.runs, "action.yml runs");
    const actionSteps = actionRuns.steps as Array<Record<string, unknown>>;
    const reportStep = actionSteps.find((s) => s.id === "report");
    assert.ok(reportStep && typeof reportStep.run === "string");
    const regressionSnippetMatch =
      /ACTION_PATH="\$\{ACTION_PATH\}"\s+node -e '([\s\S]+?)' >> "\$GITHUB_STEP_SUMMARY"/.exec(reportStep.run);
    assert.ok(
      regressionSnippetMatch,
      "report step must contain embedded node -e regression Markdown snippet writing to $GITHUB_STEP_SUMMARY"
    );
    const regressionSnippet = regressionSnippetMatch[1];

    const lastReportPath = path.join(tmpDir, ".vibecode", "last-report.json");
    const failingBaselinePath = path.join(tmpDir, "baseline-failing.json");
    const passingBaselinePath = path.join(tmpDir, "baseline-passing.json");
    const missingBaselinePath = path.join(tmpDir, "does-not-exist-baseline.json");

    // Helper mirroring action.yml step `report` baseline gating logic
    const runReportBaselineGate = (verifyExit: number, baselinePath: string, strict: boolean, summaryFile: string) => {
      const mdOut = path.join(tmpDir, ".vibecode", "pr-summary.md");
      const rep = runCli(["report", "--no-report", "--markdown", mdOut], tmpDir, env);
      assert.equal(rep.status, 0, `report step failed: ${rep.stderr}`);
      fs.writeFileSync(summaryFile, fs.readFileSync(mdOut, "utf8"), "utf8");

      let diffExit = 0;
      let regressed = "";
      let diffStdout = "";
      let diffStderr = "";

      if (fs.existsSync(lastReportPath) && baselinePath.length > 0 && fs.existsSync(baselinePath)) {
        const diffArgs = ["diff", "--baseline", baselinePath, ...(strict ? ["--strict"] : [])];
        const diffRun = runCli(diffArgs, tmpDir, env);
        diffExit = diffRun.status ?? 1;
        diffStdout = diffRun.stdout ?? "";
        diffStderr = diffRun.stderr ?? "";
        regressed = diffExit !== 0 ? "true" : "false";

        if (diffStdout.trim().length > 0) {
          const mdRender = spawnSync(process.execPath, ["-e", regressionSnippet], {
            cwd: tmpDir,
            encoding: "utf8",
            input: diffStdout,
            env: { ...process.env, ACTION_PATH: REPO_ROOT }
          });
          assert.equal(mdRender.status, 0, `regression Markdown snippet failed: ${mdRender.stderr}`);
          fs.appendFileSync(summaryFile, mdRender.stdout, "utf8");
        }
      }

      const finalExit = verifyExit !== 0 ? verifyExit : diffExit !== 0 ? 1 : 0;
      return { regressed, diffExit, finalExit, diffStdout, diffStderr, summary: fs.readFileSync(summaryFile, "utf8") };
    };

    // 1. Seed a failing baseline report
    const seedFail = runCli(["verify", "--target", failTarget, "--pretty"], tmpDir, env);
    assert.equal(seedFail.status, 1);
    fs.copyFileSync(lastReportPath, failingBaselinePath);

    // 2. Missing baseline file -> regressed === "" and exit follows verify (0)
    const passVerifyForMissing = runCli(["verify", "--target", passTarget, "--pretty"], tmpDir, env);
    assert.equal(passVerifyForMissing.status, 0);
    const missingSummaryPath = path.join(tmpDir, "summary-missing.md");
    const missingGate = runReportBaselineGate(passVerifyForMissing.status ?? 1, missingBaselinePath, false, missingSummaryPath);
    assert.equal(missingGate.regressed, "");
    assert.equal(missingGate.finalExit, 0);
    assert.equal(missingGate.summary.includes("Vibecode Regression Comparison"), false);

    // 3. Passing improvement against saved failing baseline -> regressed === "false", exit 0
    const improveSummaryPath = path.join(tmpDir, "summary-improve.md");
    const improveGate = runReportBaselineGate(passVerifyForMissing.status ?? 1, failingBaselinePath, false, improveSummaryPath);
    assert.equal(improveGate.diffExit, 0, `Expected diff exit 0 on improvement: ${improveGate.diffStdout}\n${improveGate.diffStderr}`);
    assert.equal(improveGate.regressed, "false");
    assert.equal(improveGate.finalExit, 0);
    const improveJson = JSON.parse(improveGate.diffStdout) as {
      ok: boolean;
      regressed: boolean;
      improved: boolean;
      newlyFixed: Array<{ id: string }>;
    };
    assert.equal(improveJson.ok, true);
    assert.equal(improveJson.regressed, false);
    assert.equal(improveJson.improved, true);
    assert.ok(improveJson.newlyFixed.length >= 2);
    assert.match(improveGate.summary, /### Vibecode Regression Comparison/);
    assert.match(improveGate.summary, /IMPROVED/);
    assert.match(improveGate.summary, /Newly Fixed/);

    // Save passing report as baseline for regression checks
    fs.copyFileSync(lastReportPath, passingBaselinePath);

    // 4. Failing regression against saved passing baseline (hard + holdout + secret-bearing output) -> regressed === "true", exit 1
    const failVerify = runCli(["verify", "--target", failTarget, "--pretty"], tmpDir, env);
    assert.equal(failVerify.status, 1);
    const regressSummaryPath = path.join(tmpDir, "summary-regress.md");
    const regressGate = runReportBaselineGate(failVerify.status ?? 1, passingBaselinePath, false, regressSummaryPath);
    assert.equal(regressGate.diffExit, 1);
    assert.equal(regressGate.regressed, "true");
    assert.equal(regressGate.finalExit, 1);
    const regressJson = JSON.parse(regressGate.diffStdout) as {
      ok: boolean;
      regressed: boolean;
      newlyBroken: Array<{ id: string; redacted?: boolean }>;
    };
    assert.equal(regressJson.ok, false);
    assert.equal(regressJson.regressed, true);
    assert.ok(regressJson.newlyBroken.some((c) => c.id === "inv-visible-hello"));
    assert.ok(regressJson.newlyBroken.some((c) => c.id === "inv-hidden-canary" && c.redacted === true));
    assert.match(regressGate.summary, /### Vibecode Regression Comparison/);
    assert.match(regressGate.summary, /REGRESSION/);
    assert.match(regressGate.summary, /Newly Broken/);
    assert.match(regressGate.summary, /\[REDACTED_HOLDOUT\]/);

    // Zero holdout/vault/secret leakage across diff output and $GITHUB_STEP_SUMMARY
    const combinedRegressionOutputs = [
      improveGate.diffStdout,
      improveGate.diffStderr,
      improveGate.summary,
      regressGate.diffStdout,
      regressGate.diffStderr,
      regressGate.summary
    ].join("\n");
    assert.equal(combinedRegressionOutputs.includes(holdoutSecret), false, "Holdout expected stdout must never leak");
    assert.equal(combinedRegressionOutputs.includes(holdoutArg), false, "Holdout probe args must never leak");
    assert.equal(combinedRegressionOutputs.includes(vaultDir), false, "Holdout vault path must never leak");
    assert.equal(combinedRegressionOutputs.includes(".vibecode-vault"), false, "Holdout vault dir must never leak");
    assert.equal(combinedRegressionOutputs.includes(leakedBearer), false, "Bearer token must never leak in regression output");
    assert.equal(combinedRegressionOutputs.includes(leakedApiKey), false, "API key must never leak in regression output");

    // 5. Verify exits 0 (pass_with_warnings on soft invariant), but baseline diff detects regression -> regressed === "true", exit 1
    const softVerify = runCli(["verify", "--target", softRegressTarget, "--pretty"], tmpDir, env);
    assert.equal(softVerify.status, 0, `Soft-only drift without --strict should exit 0, got ${softVerify.status}`);
    const softSummaryPath = path.join(tmpDir, "summary-soft-regress.md");
    const softGate = runReportBaselineGate(softVerify.status ?? 1, passingBaselinePath, true, softSummaryPath);
    assert.equal(softGate.diffExit, 1, "Strict baseline diff should exit 1 on pass -> pass_with_warnings regression");
    assert.equal(softGate.regressed, "true");
    assert.equal(softGate.finalExit, 1, "Action must fail with exit 1 when regression is detected even if verify exited 0");
    assert.match(softGate.summary, /### Vibecode Regression Comparison/);
    assert.match(softGate.summary, /REGRESSION/);
  } finally {
    safeRmDir(tmpDir);
    safeRmDir(vaultDir);
  }
});
