import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAgentCliArgs,
  buildGoldfishPrompt,
  detectAvailableAgent,
  invokeAgent,
  parseAgentSpec
} from "../dist/core/agent-adapter.js";
import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { writeSpecFile } from "../dist/core/spec-writer.js";
import { readLastReport, resolveWorkspace, writeContract } from "../dist/core/store.js";
import { readRunHistory, runClosedLoop, sortSlicesTopologically } from "../dist/core/run.js";
import type { AgentCommandRunInput } from "../dist/core/agent-adapter.js";
import type { ContractSlice, ContractV02, Invariant } from "../dist/core/types.js";

function withTempWorkspace(
  fn: (dirs: { root: string; vaultDir: string }) => Promise<void> | void
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-run-loop-"));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-run-vault-"));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  return Promise.resolve()
    .then(() => fn({ root, vaultDir }))
    .finally(() => {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      fs.rmSync(vaultDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    });
}

function makeCliContract(invariants: Invariant[], slices?: ContractSlice[]): ContractV02 {
  const contract = makeDefaultContract({ name: "run-loop-demo", domain: "cli", source: "ref.js" });
  contract.invariants = invariants;
  if (slices) contract.slices = slices;
  return contract;
}

function cmdInv(
  id: string,
  args: string[],
  expected: Invariant["expected"],
  extra: Partial<Invariant> = {}
): Invariant {
  return {
    id,
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `Check ${id}`,
    tags: [],
    input: { args },
    expected,
    tolerance: {},
    ...extra
  };
}

test("parseAgentSpec, detectAvailableAgent, and CLI arg mapping", () => {
  assert.deepEqual(parseAgentSpec(undefined), { kind: "auto" });
  assert.deepEqual(parseAgentSpec(""), { kind: "auto" });
  assert.deepEqual(parseAgentSpec("CLAUDE"), { kind: "claude" });
  assert.deepEqual(parseAgentSpec("codex"), { kind: "codex" });
  assert.deepEqual(parseAgentSpec("agy"), { kind: "agy" });
  assert.deepEqual(parseAgentSpec("opencode"), { kind: "opencode" });
  assert.deepEqual(parseAgentSpec("mock:scripts/fixer.mjs"), {
    kind: "mock",
    mockScript: "scripts/fixer.mjs"
  });

  assert.throws(
    () => parseAgentSpec("mock:"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => parseAgentSpec("unknown-agent"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  assert.equal(
    detectAvailableAgent("auto", { probeCommand: (cmd) => cmd === "codex" || cmd === "opencode" }),
    "codex"
  );
  assert.equal(
    detectAvailableAgent("agy", { probeCommand: (cmd) => cmd === "claude" }),
    null
  );
  assert.equal(detectAvailableAgent("mock", { probeCommand: () => false }), "mock");

  assert.deepEqual(buildAgentCliArgs("claude", "fix it"), ["-p", "fix it"]);
  assert.deepEqual(buildAgentCliArgs("codex", "fix it"), ["exec", "fix it"]);
  assert.deepEqual(buildAgentCliArgs("agy", "fix it"), ["-p", "fix it"]);
  assert.deepEqual(buildAgentCliArgs("opencode", "fix it"), ["run", "fix it"]);
});

test("--dry-run returns deterministic topological slice plan without invoking agent or mutating files", async () => {
  await withTempWorkspace(async ({ root }) => {
    const slices: ContractSlice[] = [
      { id: "slice-c", title: "Step C", invariantIds: ["inv-c"], dependsOn: ["slice-b"], status: "pending" },
      { id: "slice-b", title: "Step B", invariantIds: ["inv-b"], dependsOn: ["slice-a"], status: "pending" },
      { id: "slice-a", title: "Step A", invariantIds: ["inv-a"], status: "pending" }
    ];
    const contract = makeCliContract(
      [
        cmdInv("inv-a", ["a"], { exitCode: 0, stdoutExact: "A\n" }),
        cmdInv("inv-b", ["b"], { exitCode: 0, stdoutExact: "B\n" }),
        cmdInv("inv-c", ["c"], { exitCode: 0, stdoutExact: "C\n" })
      ],
      slices
    );
    writeContract(contract, root, { force: true });

    const markerFile = path.join(root, "should-not-exist.txt");
    const mockScript = path.join(root, "mock-agent.mjs");
    fs.writeFileSync(
      mockScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "touched");\n`,
      "utf8"
    );

    const beforeContract = fs.readFileSync(resolveWorkspace(root).contractPath, "utf8");
    const res = await runClosedLoop({
      target: "node app.mjs",
      cwd: root,
      agent: `mock:${mockScript}`,
      dryRun: true
    });

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.stoppedReason, "dry_run");
    assert.equal(res.finalReport, null);
    assert.deepEqual(res.iterations, []);
    assert.deepEqual(
      res.plannedSlices.map((s) => s.id),
      ["slice-a", "slice-b", "slice-c"]
    );
    assert.equal(fs.existsSync(markerFile), false);
    assert.equal(fs.existsSync(res.historyPath), false);
    assert.equal(fs.existsSync(resolveWorkspace(root).specPath), false);
    assert.equal(fs.readFileSync(resolveWorkspace(root).contractPath, "utf8"), beforeContract);

    // Also confirm sortSlicesTopologically directly.
    assert.deepEqual(
      sortSlicesTopologically(slices).map((s) => s.id),
      ["slice-a", "slice-b", "slice-c"]
    );
  });
});

test("offline mock:<script> closed loop fixes broken target in Iter 2 and persists history.json", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "app.mjs");
    fs.writeFileSync(
      targetFile,
      [
        'const arg = process.argv[2] || "";',
        'if (arg === "--greet") { console.log("wrong output"); process.exit(0); }',
        'console.log("usage: app --greet");'
      ].join("\n") + "\n",
      "utf8"
    );

    const contract = makeCliContract([
      cmdInv("inv-help", ["--help"], { exitCode: 0, stdoutContains: ["usage: app"] }),
      cmdInv("inv-greet", ["--greet"], { exitCode: 0, goldenStdout: "hello vibecode\n" })
    ]);
    writeContract(contract, root, { force: true });
    writeSpecFile(root, { contract, holdoutCount: 0 });

    const observedPromptFileRecord = path.join(root, "observed-prompt-path.txt");
    const mockAgentPath = path.join(root, "fix-agent.mjs");
    fs.writeFileSync(
      mockAgentPath,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const stdinRaw = fs.readFileSync(0, "utf8");',
        'const payload = JSON.parse(stdinRaw);',
        'const promptFile = process.env.VIBECODE_PROMPT_FILE || "";',
        'if (!promptFile || !fs.existsSync(promptFile)) {',
        '  console.error("missing VIBECODE_PROMPT_FILE");',
        '  process.exit(2);',
        '}',
        `fs.writeFileSync(${JSON.stringify(observedPromptFileRecord)}, promptFile, "utf8");`,
        'const filePrompt = fs.readFileSync(promptFile, "utf8");',
        'if (filePrompt !== payload.prompt) {',
        '  console.error("prompt file mismatch");',
        '  process.exit(3);',
        '}',
        'if (!payload.prompt.includes("inv-greet") || !payload.prompt.includes("hello vibecode")) {',
        '  console.error("prompt missing expected failing diff");',
        '  process.exit(4);',
        '}',
        'const targetPath = path.join(process.cwd(), "app.mjs");',
        'const fixed = fs.readFileSync(targetPath, "utf8").replace("wrong output", "hello vibecode");',
        'fs.writeFileSync(targetPath, fixed, "utf8");',
        'console.log("patched app.mjs");'
      ].join("\n") + "\n",
      "utf8"
    );

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${mockAgentPath}`,
      maxIterations: 4
    });

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.agent, "mock");
    assert.equal(res.stoppedReason, "passed");
    assert.ok(res.finalReport);
    assert.equal(res.finalReport.gate.passed, true);
    assert.equal(res.finalReport.hard.parity, 1);
    assert.equal(res.finalReport.hard.passed, 2);
    assert.equal(res.finalReport.hard.total, 2);
    assert.ok(res.iterations.length >= 2, `Expected >= 2 iterations, got ${res.iterations.length}`);
    assert.equal(res.iterations[0].gateStatus, "fail");
    assert.deepEqual(res.iterations[0].failingInvariantIds, ["inv-greet"]);
    assert.equal(res.iterations[1].gateStatus, "pass");
    assert.equal(res.iterations[1].hardPassed, 2);
    assert.equal(res.iterations[1].agent, "mock");

    // Persisted history.json and last-report.json match.
    assert.equal(fs.existsSync(res.historyPath), true);
    const savedHistory = readRunHistory(root);
    assert.equal(savedHistory.length, res.iterations.length);
    const lastReport = readLastReport(root);
    assert.ok(lastReport);
    assert.equal(lastReport.gate.passed, true);

    // Temp VIBECODE_PROMPT_FILE was created and cleaned up after invocation.
    const recordedTempPath = fs.readFileSync(observedPromptFileRecord, "utf8").trim();
    assert.ok(recordedTempPath.length > 0);
    assert.equal(fs.existsSync(recordedTempPath), false, "Temp VIBECODE_PROMPT_FILE should be cleaned up");
  });
});

test("tamper detection aborts immediately with CONTRACT_TAMPERED when agent edits contract.json or SPEC.md", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "broken.mjs");
    fs.writeFileSync(targetFile, 'console.log("nope");\n', "utf8");

    const contract = makeCliContract([
      cmdInv("inv-must-pass", [], { exitCode: 0, stdoutExact: "ok\n" })
    ]);
    writeContract(contract, root, { force: true });
    writeSpecFile(root, { contract, holdoutCount: 0 });

    const tamperContractAgent = path.join(root, "tamper-contract.mjs");
    fs.writeFileSync(
      tamperContractAgent,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const contractPath = path.join(process.cwd(), ".vibecode", "contract.json");',
        'const doc = JSON.parse(fs.readFileSync(contractPath, "utf8"));',
        'doc.invariants[0].expected.stdoutExact = "nope\\n";',
        'fs.writeFileSync(contractPath, JSON.stringify(doc, null, 2), "utf8");'
      ].join("\n") + "\n",
      "utf8"
    );

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${tamperContractAgent}`,
      maxIterations: 3
    });

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "contract_tampered");
    assert.deepEqual(res.tamperedFiles, [".vibecode/contract.json"]);
    assert.equal(res.diagnostic?.code, "CONTRACT_TAMPERED");
    // Aborted immediately without running a second verification iteration.
    assert.equal(res.iterations.length, 1);

    // Reset contract and verify SPEC.md tamper is also caught.
    writeContract(contract, root, { force: true });
    writeSpecFile(root, { contract, holdoutCount: 0 });
    const tamperSpecAgent = path.join(root, "tamper-spec.mjs");
    fs.writeFileSync(
      tamperSpecAgent,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'fs.appendFileSync(path.join(process.cwd(), ".vibecode", "SPEC.md"), "\\n<!-- tampered -->\\n", "utf8");'
      ].join("\n") + "\n",
      "utf8"
    );

    const specRes = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${tamperSpecAgent}`,
      maxIterations: 3
    });
    assert.equal(specRes.ok, false);
    assert.equal(specRes.stoppedReason, "contract_tampered");
    assert.deepEqual(specRes.tamperedFiles, [".vibecode/SPEC.md"]);
  });
});

test("plateau detection stops after plateauLimit identical non-improving iterations", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "stuck.mjs");
    fs.writeFileSync(targetFile, 'console.log("still broken");\n', "utf8");

    const contract = makeCliContract([
      cmdInv("inv-stuck", [], { exitCode: 0, stdoutExact: "fixed\n" })
    ]);
    writeContract(contract, root, { force: true });

    const noopAgent = path.join(root, "noop-agent.mjs");
    fs.writeFileSync(noopAgent, 'console.log("did nothing");\n', "utf8");

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${noopAgent}`,
      maxIterations: 10,
      plateauLimit: 2
    });

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "plateau");
    // 1 initial baseline failure + 2 stagnant fix iterations = 3 entries.
    assert.equal(res.iterations.length, 3);
  });
});

test("quota-exceeded stop detects QuotaExceeded and HTTP 429 signals", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "app.mjs");
    fs.writeFileSync(targetFile, 'console.log("broken");\n', "utf8");

    const contract = makeCliContract([
      cmdInv("inv-1", [], { exitCode: 0, stdoutExact: "ok\n" })
    ]);
    writeContract(contract, root, { force: true });

    const quotaAgent = path.join(root, "quota-agent.mjs");
    fs.writeFileSync(
      quotaAgent,
      'console.error("Error: QuotaExceeded - HTTP 429 Too Many Requests"); process.exit(1);\n',
      "utf8"
    );

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${quotaAgent}`,
      maxIterations: 5
    });

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "quota_exceeded");
    assert.equal(res.iterations.length, 1);
  });
});

test("missing agent throws ADAPTER_MISSING with installHint and runClosedLoop returns adapter_missing", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "app.mjs");
    fs.writeFileSync(targetFile, 'console.log("broken");\n', "utf8");

    const contract = makeCliContract([
      cmdInv("inv-1", [], { exitCode: 0, stdoutExact: "ok\n" })
    ]);
    writeContract(contract, root, { force: true });

    await assert.rejects(
      () =>
        invokeAgent(
          parseAgentSpec("auto"),
          {
            workspaceDir: root,
            specPath: resolveWorkspace(root).specPath,
            target: `"${process.execPath}" "${targetFile}"`,
            iteration: 1,
            maxIterations: 3,
            failingSummary: []
          },
          { detectAgent: () => null }
        ),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "ADAPTER_MISSING" &&
        typeof err.installHint === "string" &&
        err.installHint.length > 0
    );

    const res = await runClosedLoop(
      {
        target: `"${process.execPath}" "${targetFile}"`,
        cwd: root,
        agent: "claude",
        maxIterations: 3
      },
      { detectAgent: () => null }
    );

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "adapter_missing");
    assert.equal(res.diagnostic?.code, "ADAPTER_MISSING");
    assert.ok(res.diagnostic?.installHint && res.diagnostic.installHint.includes("claude"));
  });
});

test("Goldfish prompt never leaks holdout expected outputs, vault paths, or secret headers", async () => {
  await withTempWorkspace(async ({ root }) => {
    const targetFile = path.join(root, "app.mjs");
    fs.writeFileSync(
      targetFile,
      [
        'const arg = process.argv[2] || "";',
        'if (arg === "--public") { console.log("public-ok"); process.exit(0); }',
        'console.log("fallback");',
        'process.exit(0);'
      ].join("\n") + "\n",
      "utf8"
    );

    const secretHoldoutExpected = "ULTRA_SECRET_HOLDOUT_SENTINEL_991";
    const contract = makeCliContract([
      cmdInv("inv-visible", ["--public"], { exitCode: 0, stdoutExact: "public-ok\n" }),
      cmdInv(
        "inv-holdout-secret",
        ["--missing-val"],
        { exitCode: 2, stderrContains: [secretHoldoutExpected] },
        { holdout: true, holdoutHint: "Missing flag value should exit non-zero" }
      )
    ]);
    writeContract(contract, root, { force: true });
    writeSpecFile(root, { contract, holdoutCount: 1 });

    const capturedPromptPath = path.join(root, "captured-prompt.txt");
    const spyAgent = path.join(root, "spy-agent.mjs");
    fs.writeFileSync(
      spyAgent,
      [
        'import fs from "node:fs";',
        'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
        `fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, JSON.stringify(payload, null, 2), "utf8");`
      ].join("\n") + "\n",
      "utf8"
    );

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${spyAgent}`,
      maxIterations: 1,
      headers: { Authorization: "Bearer super-secret-token-xyz" }
    });

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "max_iterations");
    const capturedRaw = fs.readFileSync(capturedPromptPath, "utf8");
    const captured = JSON.parse(capturedRaw) as { prompt: string; context: { failingSummary: Array<{ repro?: string; diffSummary?: string }> } };

    // Safe holdout hint is allowed, but secret expected output, vault paths, repro, diff, and headers MUST NOT leak.
    assert.ok(captured.prompt.includes("Missing flag value should exit non-zero"));
    assert.equal(capturedRaw.includes(secretHoldoutExpected), false, "Holdout expected output leaked!");
    assert.equal(capturedRaw.includes(".vibecode-vault"), false, "Vault path leaked!");
    assert.equal(capturedRaw.includes("holdouts.json"), false, "Holdouts file path leaked!");
    assert.equal(capturedRaw.includes("super-secret-token-xyz"), false, "Secret header leaked!");
    assert.equal(capturedRaw.includes("--missing-val"), false, "Holdout input flag leaked!");
    for (const item of captured.context.failingSummary) {
      assert.equal(item.repro, undefined);
      assert.equal(item.diffSummary, undefined);
    }

    // Direct buildGoldfishPrompt sanitizer test as defense-in-depth.
    const directPrompt = buildGoldfishPrompt({
      workspaceDir: root,
      specPath: path.join(root, ".vibecode", "SPEC.md"),
      target: "http://127.0.0.1:8080",
      iteration: 1,
      maxIterations: 2,
      failingSummary: [
        {
          id: "inv-x",
          severity: "hard",
          status: "fail",
          failures: [
            "Error reading C:\\Users\\me\\.vibecode-vault\\abc123\\holdouts.json with Authorization: Bearer secret123456"
          ]
        }
      ]
    });
    assert.equal(directPrompt.includes(".vibecode-vault"), false);
    assert.equal(directPrompt.includes("holdouts.json"), false);
    assert.equal(directPrompt.includes("secret123456"), false);
  });
});

test("validates maxIterations >= 1 and enforces invocation timeout cleanly", async () => {
  await withTempWorkspace(async ({ root }) => {
    await assert.rejects(
      () =>
        runClosedLoop({
          target: "node app.mjs",
          cwd: root,
          maxIterations: 0
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const targetFile = path.join(root, "app.mjs");
    fs.writeFileSync(targetFile, 'console.log("broken");\n', "utf8");
    const contract = makeCliContract([
      cmdInv("inv-timeout", [], { exitCode: 0, stdoutExact: "ok\n" })
    ]);
    writeContract(contract, root, { force: true });

    const slowAgent = path.join(root, "slow-agent.mjs");
    fs.writeFileSync(slowAgent, "setTimeout(() => {}, 10000);\n", "utf8");

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${targetFile}"`,
      cwd: root,
      agent: `mock:${slowAgent}`,
      maxIterations: 2,
      timeoutMs: 200
    });

    assert.equal(res.ok, false);
    assert.equal(res.stoppedReason, "agent_error");
    assert.equal(res.diagnostic?.code, "EXEC_TIMEOUT");
  });
});

test("invokeAgent wires CLI commands via injected commandRunner without spawning real CLIs", async () => {
  await withTempWorkspace(async ({ root }) => {
    const calls: AgentCommandRunInput[] = [];
    const result = await invokeAgent(
      parseAgentSpec("codex"),
      {
        workspaceDir: root,
        specPath: path.join(root, ".vibecode", "SPEC.md"),
        target: "node app.mjs",
        sliceId: "cli-core",
        iteration: 1,
        maxIterations: 3,
        failingSummary: [
          { id: "inv-1", severity: "hard", status: "fail", failures: ["exitCode mismatch"] }
        ]
      },
      {
        detectAgent: () => "codex",
        commandRunner: async (input) => {
          calls.push(input);
          return {
            exitCode: 0,
            signal: null,
            stdout: "done",
            stderr: "",
            timedOut: false,
            durationMs: 12,
            error: null
          };
        }
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.agent, "codex");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], "exec");
    assert.ok(calls[0].args[1].includes("Active Slice: `cli-core`"));
    assert.ok(calls[0].args[1].includes("inv-1"));
  });
});

test("multi-slice closed loop skips already-passing slice and auto-ingests from source when contract is missing", async () => {
  await withTempWorkspace(async ({ root }) => {
    const refFile = path.join(root, "ref.mjs");
    fs.writeFileSync(
      refFile,
      [
        'const arg = process.argv[2] || "";',
        'if (arg === "--version") { console.log("1.0.0"); process.exit(0); }',
        'console.log("usage: tool --version");'
      ].join("\n") + "\n",
      "utf8"
    );

    const candFile = path.join(root, "cand.mjs");
    fs.writeFileSync(
      candFile,
      [
        'const arg = process.argv[2] || "";',
        'if (arg === "--version") { console.log("0.0.0"); process.exit(0); }',
        'console.log("usage: tool --version");'
      ].join("\n") + "\n",
      "utf8"
    );

    const fixVersionAgent = path.join(root, "fix-version.mjs");
    fs.writeFileSync(
      fixVersionAgent,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const p = path.join(process.cwd(), "cand.mjs");',
        'fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("0.0.0", "1.0.0"), "utf8");'
      ].join("\n") + "\n",
      "utf8"
    );

    // 1) Auto-ingest from source when .vibecode/contract.json does not exist yet.
    const autoRes = await runClosedLoop({
      target: `"${process.execPath}" "${candFile}"`,
      source: `"${process.execPath}" "${refFile}"`,
      domain: "cli",
      cwd: root,
      agent: `mock:${fixVersionAgent}`,
      maxIterations: 3
    });

    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.stoppedReason, "passed");
    assert.equal(fs.existsSync(resolveWorkspace(root).contractPath), true);
    assert.equal(fs.existsSync(resolveWorkspace(root).specPath), true);

    // 2) Multi-slice test: slice-a already passes (skipped), only slice-b invokes agent.
    const appFile = path.join(root, "multi.mjs");
    fs.writeFileSync(
      appFile,
      [
        'const arg = process.argv[2] || "";',
        'if (arg === "a") { console.log("A"); process.exit(0); }',
        'if (arg === "b") { console.log("BAD"); process.exit(0); }'
      ].join("\n") + "\n",
      "utf8"
    );

    const invokedSlicesFile = path.join(root, "invoked-slices.json");
    const sliceAgent = path.join(root, "slice-agent.mjs");
    fs.writeFileSync(
      sliceAgent,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
        `const logPath = ${JSON.stringify(invokedSlicesFile)};`,
        'const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];',
        'prev.push(payload.context.sliceId);',
        'fs.writeFileSync(logPath, JSON.stringify(prev), "utf8");',
        'const appPath = path.join(process.cwd(), "multi.mjs");',
        'fs.writeFileSync(appPath, fs.readFileSync(appPath, "utf8").replace("BAD", "B"), "utf8");'
      ].join("\n") + "\n",
      "utf8"
    );

    const multiContract = makeCliContract(
      [
        cmdInv("inv-a", ["a"], { exitCode: 0, stdoutExact: "A\n" }),
        cmdInv("inv-b", ["b"], { exitCode: 0, stdoutExact: "B\n" })
      ],
      [
        { id: "slice-b", title: "Slice B", invariantIds: ["inv-b"], dependsOn: ["slice-a"], status: "pending" },
        { id: "slice-a", title: "Slice A", invariantIds: ["inv-a"], status: "pending" }
      ]
    );
    writeContract(multiContract, root, { force: true });
    writeSpecFile(root, { contract: multiContract, holdoutCount: 0 });

    const multiRes = await runClosedLoop({
      target: `"${process.execPath}" "${appFile}"`,
      cwd: root,
      agent: `mock:${sliceAgent}`,
      maxIterations: 4
    });

    assert.equal(multiRes.ok, true);
    assert.equal(multiRes.stoppedReason, "passed");
    assert.deepEqual(
      multiRes.plannedSlices.map((s) => s.id),
      ["slice-a", "slice-b"]
    );
    const invokedSlices = JSON.parse(fs.readFileSync(invokedSlicesFile, "utf8")) as string[];
    assert.deepEqual(invokedSlices, ["slice-b"]);
  });
});

test("Windows .cmd agent shim executes cleanly via buildWindowsCmdSpawn without DEP0190", async () => {
  if (process.platform !== "win32") return;
  await withTempWorkspace(async ({ root }) => {
    const binDir = path.join(root, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, "claude.cmd");
    fs.writeFileSync(shimPath, "@echo off\r\necho SHIM_OK %1\r\n", "utf8");

    const env = { ...process.env, PATH: `${binDir};${process.env.PATH ?? ""}`, PATHEXT: ".CMD;.EXE;.BAT" };
    const result = await invokeAgent(
      parseAgentSpec("claude"),
      {
        workspaceDir: root,
        specPath: path.join(root, ".vibecode", "SPEC.md"),
        target: "node app.mjs",
        iteration: 1,
        maxIterations: 1,
        failingSummary: [
          { id: "inv-1", severity: "hard", status: "fail", failures: ["line1\nline2"] }
        ]
      },
      { env, platform: "win32", timeoutMs: 10000 }
    );

    assert.equal(result.ok, true);
    assert.equal(result.agent, "claude");
    assert.ok(result.stdout.includes("SHIM_OK -p"));
  });
});

test("runClosedLoop scrubs runtime vars secrets from agent prompts and run summaries while passing vars to verify", async () => {
  await withTempWorkspace(async ({ root }) => {
    const secretVal = "RUN_LOOP_SECRET_VAL_7788";
    const candFile = path.join(root, "cand.mjs");
    fs.writeFileSync(
      candFile,
      [
        'const arg = process.argv[2] || "";',
        'console.log("WRONG_" + arg);',
        "process.exit(1);"
      ].join("\n") + "\n",
      "utf8"
    );

    const capturedPromptPath = path.join(root, "captured-prompt.txt");
    const agentFile = path.join(root, "capture-agent.mjs");
    fs.writeFileSync(
      agentFile,
      [
        'import fs from "node:fs";',
        'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
        `fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, JSON.stringify(payload), "utf8");`,
        `fs.writeFileSync(${JSON.stringify(candFile)}, 'console.log("OK_" + (process.argv[2] || "")); process.exit(0);\\n', "utf8");`
      ].join("\n") + "\n",
      "utf8"
    );

    const contract = makeCliContract([
      {
        id: "inv-secret-var",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "uses secret var",
        tags: [],
        input: { args: ["{{vars.apiToken}}"] },
        expected: { exitCode: 0, stdoutContains: ["OK_"] },
        tolerance: {}
      }
    ]);
    writeContract(contract, root, { force: true });
    writeSpecFile(root, { contract, holdoutCount: 0 });

    const res = await runClosedLoop({
      target: `"${process.execPath}" "${candFile}"`,
      cwd: root,
      agent: `mock:${agentFile}`,
      maxIterations: 2,
      vars: { apiToken: secretVal }
    });

    assert.equal(res.ok, true);
    const agentPayloadText = fs.readFileSync(capturedPromptPath, "utf8");
    assert.equal(agentPayloadText.includes(secretVal), false, "agent prompt must never leak runtime var secret");
    assert.equal(JSON.stringify(res).includes(secretVal), false, "runClosedLoop result must never leak runtime var secret");
  });
});

