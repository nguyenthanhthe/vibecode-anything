import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError } from "../dist/core/errors.js";
import { redactHoldoutResult } from "../dist/core/parity.js";
import { makeDefaultContract, normalizeContract, validateContract } from "../dist/core/schema.js";
import {
  HOLDOUTS_FILE,
  SPEC_FILE,
  readContract,
  readContractWithHoldouts,
  readHoldouts,
  readLastReport,
  resolveWorkspace,
  writeContract,
  writeLastReport
} from "../dist/core/store.js";
import { verifyContract, verifyInvariant } from "../dist/oracles/index.js";
import type { ContractV02, Invariant, InvariantResult } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCliInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: overrides.description ?? overrides.id,
    tags: overrides.tags ?? [],
    sourceId: "src-1",
    input: overrides.input ?? { args: ["--ok"] },
    expected: overrides.expected ?? { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function makeTestContract(invariants: Invariant[]): ContractV02 {
  const base = makeDefaultContract({ name: "holdout-demo", domain: "cli", source: "node ref.mjs" });
  base.invariants = invariants;
  return base;
}

test("schema: validateContract and normalizeContract handle holdout and holdoutHint", () => {
  const valid = makeTestContract([
    makeCliInvariant({ id: "inv-visible" }),
    makeCliInvariant({
      id: "inv-holdout",
      holdout: true,
      holdoutHint: "missing flag handling"
    })
  ]);
  const validRes = validateContract(valid);
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.errors, []);

  const normalized = normalizeContract(valid);
  assert.equal("holdout" in normalized.invariants[0], false);
  assert.equal("holdoutHint" in normalized.invariants[0], false);
  assert.equal(normalized.invariants[1].holdout, true);
  assert.equal(normalized.invariants[1].holdoutHint, "missing flag handling");

  const v01Normalized = normalizeContract({
    version: "0.1.0",
    target: { name: "legacy", domain: "cli", source: "node ref.mjs" },
    invariants: [
      { id: "inv-plain", type: "command", args: ["--help"], expected: { exitCode: 0 } },
      {
        id: "inv-sec",
        type: "command",
        args: ["--secret"],
        holdout: true,
        holdoutHint: "secret subcommand rejection",
        expected: { exitCode: 2 }
      }
    ]
  });
  assert.equal("holdout" in v01Normalized.invariants[0], false);
  assert.equal("holdoutHint" in v01Normalized.invariants[0], false);
  assert.equal(v01Normalized.invariants[1].holdout, true);
  assert.equal(v01Normalized.invariants[1].holdoutHint, "secret subcommand rejection");

  const badNormalized = normalizeContract({
    schemaVersion: "0.2.0",
    target: { name: "bad", domains: ["cli"], sources: [{ id: "src-1", kind: "cli", ref: "node ref.mjs" }] },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
    invariants: [
      {
        id: "inv-bad-holdout",
        domain: "cli",
        type: "command",
        severity: "hard",
        holdout: "yes",
        holdoutHint: 123,
        input: {},
        expected: {}
      }
    ]
  });
  const badRes = validateContract(badNormalized);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.path === "$.invariants[0].holdout" && e.message === "holdout must be a boolean"));
  assert.ok(
    badRes.errors.some((e) => e.path === "$.invariants[0].holdoutHint" && e.message === "holdoutHint must be a string")
  );
});

test("store: writeContract partitions holdouts, filters slices, and preserves/replaces cleanly", () => {
  const tmpDir = makeTempDir("vibecode-holdout-store-");
  try {
    const paths = resolveWorkspace(tmpDir);
    assert.equal(paths.specPath, path.join(paths.rootDir, SPEC_FILE));
    assert.equal(paths.holdoutsPath, path.join(paths.rootDir, HOLDOUTS_FILE));

    const secretArg = "--__secret_flag_alpha__";
    const secretOut = "TOP_SECRET_EXPECTED_TOKEN_991";
    const secretHint = "hidden edge case category";

    const full = makeTestContract([
      makeCliInvariant({
        id: "inv-visible-1",
        input: { args: ["--ok"] },
        expected: { exitCode: 0, stdoutContains: ["OK"] }
      }),
      makeCliInvariant({
        id: "inv-holdout-1",
        holdout: true,
        holdoutHint: secretHint,
        input: { args: [secretArg] },
        expected: { exitCode: 2, goldenStdout: secretOut }
      })
    ]);
    full.slices = [
      {
        id: "slice-1",
        title: "Core behavior",
        invariantIds: ["inv-visible-1", "inv-holdout-1"],
        status: "pending"
      }
    ];

    writeContract(full, tmpDir);

    const rawContractText = fs.readFileSync(paths.contractPath, "utf8");
    assert.equal(rawContractText.includes("inv-holdout-1"), false);
    assert.equal(rawContractText.includes(secretArg), false);
    assert.equal(rawContractText.includes(secretOut), false);
    assert.equal(rawContractText.includes(secretHint), false);

    assert.equal(fs.existsSync(paths.holdoutsPath), true);
    const visibleOnly = readContract(tmpDir);
    assert.deepEqual(
      visibleOnly.invariants.map((inv) => inv.id),
      ["inv-visible-1"]
    );
    assert.deepEqual(visibleOnly.slices?.[0]?.invariantIds, ["inv-visible-1"]);

    const holdoutsOnly = readHoldouts(tmpDir);
    assert.equal(holdoutsOnly.length, 1);
    assert.equal(holdoutsOnly[0].id, "inv-holdout-1");
    assert.equal(holdoutsOnly[0].holdout, true);
    assert.equal(holdoutsOnly[0].holdoutHint, secretHint);

    const merged = readContractWithHoldouts(tmpDir);
    assert.deepEqual(
      merged.invariants.map((inv) => inv.id),
      ["inv-visible-1", "inv-holdout-1"]
    );

    // Simulating slice progress save with only visible invariants preserves holdouts.json
    const updatedVisible: ContractV02 = {
      ...visibleOnly,
      slices: [{ ...visibleOnly.slices![0], status: "passed" }]
    };
    writeContract(updatedVisible, tmpDir, { force: true });
    assert.equal(fs.existsSync(paths.holdoutsPath), true);
    assert.equal(readHoldouts(tmpDir).length, 1);

    // Explicit preserveHoldouts overrides replaceHoldouts
    writeContract(updatedVisible, tmpDir, { force: true, replaceHoldouts: true, preserveHoldouts: true });
    assert.equal(fs.existsSync(paths.holdoutsPath), true);

    // Explicit replaceHoldouts without preserveHoldouts removes stale holdouts.json
    writeContract(updatedVisible, tmpDir, { force: true, replaceHoldouts: true });
    assert.equal(fs.existsSync(paths.holdoutsPath), false);
    assert.deepEqual(readHoldouts(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("store: readHoldouts rejects malformed or invalid holdouts.json", () => {
  const tmpDir = makeTempDir("vibecode-holdout-invalid-");
  try {
    const { holdoutsPath } = resolveWorkspace(tmpDir);
    fs.mkdirSync(path.dirname(holdoutsPath), { recursive: true });

    fs.writeFileSync(holdoutsPath, "{not-valid-json", "utf8");
    assert.throws(
      () => readHoldouts(tmpDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    fs.writeFileSync(holdoutsPath, JSON.stringify({ nope: [] }), "utf8");
    assert.throws(
      () => readHoldouts(tmpDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    fs.writeFileSync(
      holdoutsPath,
      JSON.stringify({
        schemaVersion: "0.2.0",
        invariants: [{ id: "bad", domain: "cli", type: "not_a_type", severity: "hard", input: {}, expected: {} }]
      }),
      "utf8"
    );
    assert.throws(
      () => readHoldouts(tmpDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parity: redactHoldoutResult protects failing/errored holdouts and preserves non-holdouts/passes/reveal", () => {
  const holdoutInv = makeCliInvariant({
    id: "inv-h",
    holdout: true,
    holdoutHint: "boundary argument validation"
  });
  const holdoutNoHint = makeCliInvariant({
    id: "inv-h-nohint",
    holdout: true
  });
  const visibleInv = makeCliInvariant({ id: "inv-v" });

  const failOutcome: InvariantResult = {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "fail",
    score: 0.25,
    failures: ["expected SECRET_TOKEN"],
    reason: "SECRET_REASON",
    diff: { goldenStdout: { identical: false, unified: "-SECRET_TOKEN\n+wrong" } },
    metrics: { exitCode: 2, stdoutBytes: 42 },
    diagnostic: { code: "EXEC_ERROR", message: "SECRET_DIAG" },
    durationMs: 17
  };

  const redacted = redactHoldoutResult(holdoutInv, failOutcome, false);
  assert.deepEqual(redacted, {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["boundary argument validation"],
    metrics: { exitCode: 2, redacted: true },
    durationMs: 17
  });
  assert.equal("diff" in redacted, false);
  assert.equal("reason" in redacted, false);
  assert.equal("diagnostic" in redacted, false);

  const errorOutcome: InvariantResult = {
    ...failOutcome,
    id: "inv-h-nohint",
    status: "error",
    metrics: { stdoutBytes: 10 }
  };
  const redactedDefault = redactHoldoutResult(holdoutNoHint, errorOutcome, false);
  assert.deepEqual(redactedDefault.failures, ["Holdout invariant failed (expected details redacted)"]);
  assert.deepEqual(redactedDefault.metrics, { redacted: true });
  assert.equal(redactedDefault.status, "error");
  assert.equal(redactedDefault.score, 0);

  // revealHoldouts=true, pass, skipped, and non-holdout remain unchanged
  assert.equal(redactHoldoutResult(holdoutInv, failOutcome, true), failOutcome);
  assert.equal(redactHoldoutResult(visibleInv, failOutcome, false), failOutcome);
  const passOutcome: InvariantResult = {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "pass",
    score: 1,
    failures: []
  };
  assert.equal(redactHoldoutResult(holdoutInv, passOutcome, false), passOutcome);
  const skipOutcome: InvariantResult = {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "skipped",
    score: 0,
    reason: "missing adapter"
  };
  assert.equal(redactHoldoutResult(holdoutInv, skipOutcome, false), skipOutcome);
});

test("oracles: verifyContract transparently runs holdouts and redacts secrets until revealHoldouts=true", async () => {
  const tmpDir = makeTempDir("vibecode-holdout-e2e-");
  try {
    const targetScript = path.join(tmpDir, "target-cli.mjs");
    fs.writeFileSync(
      targetScript,
      `const args = process.argv.slice(2);
if (args[0] === "--ok") {
  console.log("visible-pass");
  process.exit(0);
}
if (args[0] === "--edge-one") {
  console.log("wrong-output");
  console.error("wrong-stderr");
  process.exit(5);
}
console.log("fallback-wrong");
process.exit(9);
`,
      "utf8"
    );
    const targetCmd = `"${process.execPath}" "${targetScript}"`;

    const secretGolden = "SECRET_GOLDEN_STDOUT_XYZ_401";
    const secretStdoutNeedle = "SECRET_STDOUT_CONTAINS_XYZ_402";
    const secretStderrNeedle = "SECRET_STDERR_CONTAINS_XYZ_403";
    const secretSecondNeedle = "SECRET_SECOND_HOLDOUT_XYZ_404";

    const fullContract = makeTestContract([
      makeCliInvariant({
        id: "inv-visible-ok",
        input: { args: ["--ok"] },
        expected: { exitCode: 0, stdoutContains: ["visible-pass"] }
      }),
      makeCliInvariant({
        id: "inv-holdout-hinted",
        holdout: true,
        holdoutHint: "edge-one boundary formatting",
        input: { args: ["--edge-one"] },
        expected: {
          exitCode: 2,
          goldenStdout: `${secretGolden}\n`,
          stdoutContains: [secretStdoutNeedle],
          stderrContains: [secretStderrNeedle]
        }
      }),
      makeCliInvariant({
        id: "inv-holdout-default",
        holdout: true,
        input: { args: ["--edge-two"] },
        expected: {
          exitCode: 0,
          stdoutContains: [secretSecondNeedle]
        }
      })
    ]);

    writeContract(fullContract, tmpDir);
    const visibleContract = readContract(tmpDir);
    assert.equal(visibleContract.invariants.length, 1);

    // Transparently loads .vibecode/holdouts.json from cwd and redacts failures
    const report = await verifyContract(visibleContract, { target: targetCmd, cwd: tmpDir });
    writeLastReport(report, tmpDir);
    const savedReport = readLastReport(tmpDir);
    const rawReportText = fs.readFileSync(resolveWorkspace(tmpDir).reportPath, "utf8");
    const rawContractText = fs.readFileSync(resolveWorkspace(tmpDir).contractPath, "utf8");

    assert.equal(report.gate.status, "fail");
    assert.equal(report.gate.exitCode, 1);
    assert.equal(report.total, 3);
    assert.equal(report.passed, 1);
    assert.equal(report.hard.passed, 1);
    assert.equal(report.hard.failed, 2);

    for (const secret of [secretGolden, secretStdoutNeedle, secretStderrNeedle, secretSecondNeedle]) {
      assert.equal(JSON.stringify(report).includes(secret), false, `report leaked ${secret}`);
      assert.equal(rawReportText.includes(secret), false, `last-report.json leaked ${secret}`);
      assert.equal(JSON.stringify(savedReport).includes(secret), false, `readLastReport leaked ${secret}`);
      assert.equal(rawContractText.includes(secret), false, `contract.json leaked ${secret}`);
    }

    const hintedRes = report.results.find((r) => r.id === "inv-holdout-hinted");
    assert.ok(hintedRes);
    assert.equal(hintedRes.status, "fail");
    assert.equal(hintedRes.score, 0);
    assert.deepEqual(hintedRes.failures, ["edge-one boundary formatting"]);
    assert.deepEqual(hintedRes.metrics, { exitCode: 5, redacted: true });
    assert.equal(hintedRes.diff, undefined);
    assert.equal(hintedRes.reason, undefined);
    assert.equal(hintedRes.diagnostic, undefined);

    const defaultRes = report.results.find((r) => r.id === "inv-holdout-default");
    assert.ok(defaultRes);
    assert.equal(defaultRes.status, "fail");
    assert.equal(defaultRes.score, 0);
    assert.deepEqual(defaultRes.failures, ["Holdout invariant failed (expected details redacted)"]);
    assert.deepEqual(defaultRes.metrics, { exitCode: 9, redacted: true });
    assert.equal(defaultRes.diff, undefined);
    assert.equal(defaultRes.reason, undefined);
    assert.equal(defaultRes.diagnostic, undefined);

    // revealHoldouts: true reveals full failures, diffs, and unredacted metrics
    const revealed = await verifyContract(visibleContract, {
      target: targetCmd,
      cwd: tmpDir,
      revealHoldouts: true
    });
    const revealedHinted = revealed.results.find((r) => r.id === "inv-holdout-hinted");
    assert.ok(revealedHinted);
    assert.equal(revealedHinted.status, "fail");
    assert.ok(revealedHinted.failures?.some((f) => f.includes(secretStdoutNeedle)));
    assert.ok(revealedHinted.failures?.some((f) => f.includes(secretStderrNeedle)));
    assert.ok(revealedHinted.diff?.goldenStdout);
    assert.match(String((revealedHinted.diff?.goldenStdout as { unified?: string }).unified), new RegExp(secretGolden));
    assert.equal(revealedHinted.metrics?.exitCode, 5);
    assert.equal(typeof revealedHinted.metrics?.stdoutBytes, "number");
    assert.equal("redacted" in (revealedHinted.metrics ?? {}), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("oracles: verifyInvariant redacts catch-block errors on holdouts while keeping ADAPTER_MISSING skipped", async () => {
  const holdoutCli = makeCliInvariant({
    id: "inv-holdout-catch",
    holdout: true,
    holdoutHint: "CLI invocation prerequisite check"
  });

  const redactedCatch = await verifyInvariant(holdoutCli, { target: "" });
  assert.equal(redactedCatch.status, "fail");
  assert.equal(redactedCatch.score, 0);
  assert.deepEqual(redactedCatch.failures, ["CLI invocation prerequisite check"]);
  assert.deepEqual(redactedCatch.metrics, { redacted: true });
  assert.equal(redactedCatch.diagnostic, undefined);

  const revealedCatch = await verifyInvariant(holdoutCli, { target: "", revealHoldouts: true });
  assert.equal(revealedCatch.status, "fail");
  assert.equal(revealedCatch.diagnostic?.code, "TARGET_MISSING");
  assert.ok(revealedCatch.failures?.[0]?.includes("Missing --target"));

  const holdoutWebNet: Invariant = {
    id: "inv-holdout-net",
    domain: "web",
    type: "web_network",
    severity: "hard",
    description: "network check",
    tags: [],
    holdout: true,
    holdoutHint: "hidden network expectation",
    input: { path: "/" },
    expected: {},
    tolerance: {}
  };
  const skipped = await verifyInvariant(holdoutWebNet, { target: "http://127.0.0.1:1" }, { playwright: null });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.diagnostic?.code, "ADAPTER_MISSING");
});
