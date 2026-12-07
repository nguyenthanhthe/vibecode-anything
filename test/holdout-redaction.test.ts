import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateAntiCheat } from "../dist/core/anti-cheat.js";
import { VibecodeError } from "../dist/core/errors.js";
import { redactHoldoutResult, scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract, normalizeContract, validateContract } from "../dist/core/schema.js";
import {
  HOLDOUTS_FILE,
  SPEC_FILE,
  readContract,
  readContractWithHoldouts,
  readHoldouts,
  readLastReport,
  resolveHoldoutVaultPath,
  resolveWorkspace,
  writeContract,
  writeLastReport
} from "../dist/core/store.js";
import { verifyContract, verifyInvariant } from "../dist/oracles/index.js";
import type { ContractV02, Invariant, InvariantResult } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withTempVault<T>(fn: (vaultDir: string) => T | Promise<T>): Promise<T> {
  const vaultDir = makeTempDir("vibecode-vault-test-");
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn(vaultDir);
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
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

test("store: writeContract partitions holdouts into external vault, filters slices, and preserves/replaces cleanly", async () => {
  await withTempVault((vaultDir) => {
    const tmpDir = makeTempDir("vibecode-holdout-store-");
    try {
      const paths = resolveWorkspace(tmpDir);
      const expectedVaultPath = resolveHoldoutVaultPath(tmpDir);
      assert.equal(paths.specPath, path.join(paths.rootDir, SPEC_FILE));
      assert.equal(paths.holdoutsPath, expectedVaultPath);
      assert.equal(paths.legacyHoldoutsPath, path.join(paths.rootDir, HOLDOUTS_FILE));
      assert.equal(paths.holdoutsPath.startsWith(vaultDir), true);
      assert.equal(paths.holdoutsPath.startsWith(paths.rootDir), false);
      assert.equal(resolveHoldoutVaultPath(path.join(tmpDir, ".")), expectedVaultPath);
      if (process.platform === "win32") {
        assert.equal(resolveHoldoutVaultPath(tmpDir.toUpperCase()), expectedVaultPath);
        assert.equal(resolveHoldoutVaultPath(tmpDir.toLowerCase()), expectedVaultPath);
      }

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

      assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "holdouts.json")), false);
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

      // Simulating slice progress save with only visible invariants preserves vault holdouts.json
      const updatedVisible: ContractV02 = {
        ...visibleOnly,
        slices: [{ ...visibleOnly.slices![0], status: "passed" }]
      };
      writeContract(updatedVisible, tmpDir, { force: true });
      assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "holdouts.json")), false);
      assert.equal(fs.existsSync(paths.holdoutsPath), true);
      assert.equal(readHoldouts(tmpDir).length, 1);

      // Explicit preserveHoldouts overrides replaceHoldouts
      writeContract(updatedVisible, tmpDir, { force: true, replaceHoldouts: true, preserveHoldouts: true });
      assert.equal(fs.existsSync(paths.holdoutsPath), true);

      // Explicit replaceHoldouts without preserveHoldouts removes stale vault holdouts.json
      writeContract(updatedVisible, tmpDir, { force: true, replaceHoldouts: true });
      assert.equal(fs.existsSync(paths.holdoutsPath), false);
      assert.deepEqual(readHoldouts(tmpDir), []);

      // Blank VIBECODE_VAULT_DIR falls back to ~/.vibecode-vault without writing anything
      const savedEnv = process.env.VIBECODE_VAULT_DIR;
      process.env.VIBECODE_VAULT_DIR = "   ";
      try {
        const defaultVault = resolveHoldoutVaultPath(tmpDir);
        assert.equal(defaultVault.startsWith(path.join(os.homedir(), ".vibecode-vault")), true);
      } finally {
        process.env.VIBECODE_VAULT_DIR = savedEnv;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("store: readHoldouts rejects malformed or invalid vault holdouts.json without leaking vault path", async () => {
  await withTempVault((vaultDir) => {
    const tmpDir = makeTempDir("vibecode-holdout-invalid-");
    try {
      const { holdoutsPath } = resolveWorkspace(tmpDir);
      fs.mkdirSync(path.dirname(holdoutsPath), { recursive: true });

      fs.writeFileSync(holdoutsPath, "{not-valid-json", "utf8");
      assert.throws(
        () => readHoldouts(tmpDir),
        (err: unknown) =>
          err instanceof VibecodeError &&
          err.code === "CONTRACT_INVALID" &&
          !err.message.includes(vaultDir) &&
          !err.message.includes(holdoutsPath)
      );

      fs.writeFileSync(holdoutsPath, JSON.stringify({ nope: [] }), "utf8");
      assert.throws(
        () => readHoldouts(tmpDir),
        (err: unknown) =>
          err instanceof VibecodeError &&
          err.code === "CONTRACT_INVALID" &&
          !err.message.includes(vaultDir) &&
          !err.message.includes(holdoutsPath)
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
        (err: unknown) =>
          err instanceof VibecodeError &&
          err.code === "CONTRACT_INVALID" &&
          !err.message.includes(vaultDir) &&
          !err.message.includes(holdoutsPath)
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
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

  // revealHoldouts=true and non-holdout remain unchanged; passing/skipped holdouts redact metrics unconditionally (P0 security fix)
  assert.equal(redactHoldoutResult(holdoutInv, failOutcome, true), failOutcome);
  assert.equal(redactHoldoutResult(visibleInv, failOutcome, false), failOutcome);
  const passOutcome: InvariantResult = {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "pass",
    score: 1,
    failures: [],
    metrics: { exitCode: 0, stdoutBytes: 99 }
  };
  const redactedPass = redactHoldoutResult(holdoutInv, passOutcome, false);
  assert.equal(redactedPass.status, "pass");
  assert.deepEqual(redactedPass.metrics, { redacted: true });
  const skipOutcome: InvariantResult = {
    id: "inv-h",
    type: "command",
    severity: "hard",
    status: "skipped",
    score: 0,
    reason: "missing adapter"
  };
  const redactedSkip = redactHoldoutResult(holdoutInv, skipOutcome, false);
  assert.equal(redactedSkip.status, "skipped");
  assert.deepEqual(redactedSkip.metrics, { redacted: true });
  assert.equal(redactedSkip.reason, undefined);
});

test("oracles: verifyContract transparently runs holdouts and redacts secrets until revealHoldouts=true", async () => {
  await withTempVault(async (vaultDir) => {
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
      assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "holdouts.json")), false);
      const visibleContract = readContract(tmpDir);
      assert.equal(visibleContract.invariants.length, 1);

      // Transparently loads vault holdouts.json for cwd and redacts failures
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
      assert.equal(rawReportText.includes(vaultDir), false);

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

test("store: auto-migrates legacy .vibecode/holdouts.json into vault and unlinks legacy file on writeContract", async () => {
  await withTempVault(() => {
    const tmpDir = makeTempDir("vibecode-holdout-migrate-");
    try {
      const paths = resolveWorkspace(tmpDir);
      const legacyPath = paths.legacyHoldoutsPath!;
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
      const legacyHoldout = makeCliInvariant({
        id: "inv-legacy-holdout",
        holdout: true,
        holdoutHint: "legacy migrated hint",
        input: { args: ["--legacy"] },
        expected: { exitCode: 2 }
      });
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ schemaVersion: "0.2.0", invariants: [legacyHoldout] }, null, 2) + "\n",
        "utf8"
      );

      // Read-only fallback reads legacy file before migration
      assert.equal(fs.existsSync(paths.holdoutsPath), false);
      const beforeMigration = readHoldouts(tmpDir);
      assert.deepEqual(
        beforeMigration.map((inv) => inv.id),
        ["inv-legacy-holdout"]
      );

      // Next writeContract migrates legacy holdouts into the vault and removes legacy file from workspace
      const visibleContract = makeTestContract([makeCliInvariant({ id: "inv-visible" })]);
      writeContract(visibleContract, tmpDir, { force: true });
      assert.equal(fs.existsSync(legacyPath), false);
      assert.equal(fs.existsSync(paths.holdoutsPath), true);
      const afterMigration = readHoldouts(tmpDir);
      assert.deepEqual(
        afterMigration.map((inv) => inv.id),
        ["inv-legacy-holdout"]
      );

      // If replaceHoldouts is set when legacy exists, legacy is removed without migrating
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ schemaVersion: "0.2.0", invariants: [legacyHoldout] }, null, 2) + "\n",
        "utf8"
      );
      fs.rmSync(paths.holdoutsPath, { force: true });
      writeContract(visibleContract, tmpDir, { force: true, replaceHoldouts: true });
      assert.equal(fs.existsSync(legacyPath), false);
      assert.equal(fs.existsSync(paths.holdoutsPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("schema: validateContract and normalizeContract validate expected.fsEffects", () => {
  const valid = makeTestContract([
    makeCliInvariant({
      id: "inv-fs-valid",
      expected: {
        exitCode: 0,
        fsEffects: [
          { path: "out/result.txt", status: "created", sha256: "abc123", size: 0, preview: "hello" },
          { path: "state.json", status: "modified", size: 42 },
          { path: "tmp.lock", status: "deleted" }
        ]
      }
    })
  ]);
  const validRes = validateContract(valid);
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.errors, []);

  const normalized = normalizeContract(valid);
  assert.deepEqual(normalized.invariants[0].expected.fsEffects, valid.invariants[0].expected.fsEffects);

  const v01 = normalizeContract({
    version: "0.1.0",
    target: { name: "legacy-fs", domain: "cli", source: "node ref.mjs" },
    invariants: [
      {
        id: "inv-v01-fs",
        type: "command",
        args: ["--write"],
        expected: { exitCode: 0, fsEffects: [{ path: "a.txt", status: "created", size: 5 }] }
      }
    ]
  });
  assert.deepEqual(v01.invariants[0].expected.fsEffects, [{ path: "a.txt", status: "created", size: 5 }]);

  const nonArray = validateContract(
    makeTestContract([
      makeCliInvariant({
        id: "inv-fs-non-array",
        expected: { fsEffects: "not-array" as unknown as Invariant["expected"]["fsEffects"] }
      })
    ])
  );
  assert.equal(nonArray.ok, false);
  assert.ok(
    nonArray.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects" && e.message === "fsEffects must be an array")
  );

  const badItems = validateContract(
    makeTestContract([
      makeCliInvariant({
        id: "inv-fs-bad-items",
        expected: {
          fsEffects: [
            "not-object" as unknown as NonNullable<Invariant["expected"]["fsEffects"]>[number],
            {
              path: "   ",
              status: "renamed" as unknown as "created",
              sha256: 123 as unknown as string,
              size: -1,
              preview: false as unknown as string
            },
            {
              path: "ok.txt",
              status: "created",
              size: Number.NaN
            }
          ]
        }
      })
    ])
  );
  assert.equal(badItems.ok, false);
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[0]"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[1].path"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[1].status"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[1].sha256"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[1].size"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[1].preview"));
  assert.ok(badItems.errors.some((e) => e.path === "$.invariants[0].expected.fsEffects[2].size"));
});

test("anti-cheat: STUB_CONSTANT_OUTPUT flags constant CLI/HTTP stub outputs while allowing subset-compatible --help/no-args", () => {
  // 1. CLI failing stub returning identical candidateOutputHash across distinct goldenStdout expectations
  const cliInvs: Invariant[] = [
    makeCliInvariant({ id: "cli-a", input: { args: ["a"] }, expected: { exitCode: 0, goldenStdout: "ALPHA\n" } }),
    makeCliInvariant({ id: "cli-b", input: { args: ["b"] }, expected: { exitCode: 0, goldenStdout: "BETA\n" } })
  ];
  const cliResults: InvariantResult[] = [
    { id: "cli-a", type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: "hash-stub-1" } },
    { id: "cli-b", type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: "hash-stub-1" } }
  ];
  const cliAntiCheat = evaluateAntiCheat(cliInvs, cliResults);
  assert.equal(cliAntiCheat.status, "suspected");
  assert.ok(cliAntiCheat.reasons.some((r) => r.startsWith("STUB_CONSTANT_OUTPUT:") && r.includes("command")));

  const cliScored = scoreReport(makeTestContract(cliInvs), cliResults, { antiCheat: cliAntiCheat });
  assert.equal(cliScored.gate.passed, false);
  assert.equal(cliScored.gate.status, "fail");
  assert.equal(cliScored.gate.exitCode, 1);
  assert.equal(cliScored.nextAction, "fix_hard_invariants_first");
  assert.deepEqual(cliScored.antiCheat, cliAntiCheat);

  // 2. HTTP kitchen-sink stub passing disjoint bodyContains (including redacted holdout hash supplied via candidateHashes)
  const httpInvs: Invariant[] = [
    {
      id: "http-visible",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "endpoint A",
      tags: [],
      input: { path: "/a" },
      expected: { status: 200, bodyContains: ["SECRET_ALPHA_ONLY"] },
      tolerance: {}
    },
    {
      id: "http-holdout-secret",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "endpoint B",
      tags: [],
      holdout: true,
      holdoutHint: "endpoint B",
      input: { path: "/b" },
      expected: { status: 200, bodyContains: ["SECRET_BETA_ONLY"] },
      tolerance: {}
    }
  ];
  const httpResults: InvariantResult[] = [
    { id: "http-visible", type: "http", severity: "hard", status: "pass", score: 1, metrics: {} },
    { id: "http-holdout-secret", type: "http", severity: "hard", status: "pass", score: 1, metrics: { redacted: true } }
  ];
  const candidateHashes = new Map<string, string>([
    ["http-visible", "hash-http-same"],
    ["http-holdout-secret", "hash-http-same"]
  ]);
  const httpAntiCheat = evaluateAntiCheat(httpInvs, httpResults, candidateHashes);
  assert.equal(httpAntiCheat.status, "suspected");
  assert.ok(httpAntiCheat.reasons.some((r) => r.startsWith("STUB_CONSTANT_OUTPUT:") && r.includes("http")));
  assert.equal(httpAntiCheat.reasons.join("\n").includes("http-holdout-secret"), false);
  assert.equal(httpAntiCheat.reasons.join("\n").includes("SECRET_BETA_ONLY"), false);

  const httpReport = scoreReport(makeTestContract(httpInvs), httpResults, { antiCheat: httpAntiCheat });
  assert.equal(httpReport.hard.parity, 1);
  assert.equal(httpReport.gate.passed, false);
  assert.equal(httpReport.gate.status, "fail");
  assert.equal(httpReport.gate.exitCode, 1);
  assert.equal(httpReport.nextAction, "investigate_anti_cheat");

  // 3. Negative control: --help vs no-args passing probes with subset-compatible stdoutContains
  const helpInvs: Invariant[] = [
    makeCliInvariant({
      id: "cli-help",
      input: { args: ["--help"] },
      expected: { exitCode: 0, stdoutContains: ["Usage", "Commands", "parse", "format"], stdoutRegex: ["1\\.0\\.0"] }
    }),
    makeCliInvariant({
      id: "cli-noargs",
      input: { args: [] },
      expected: { exitCode: 0, stdoutContains: ["Usage", "Commands"] }
    })
  ];
  const helpResults: InvariantResult[] = [
    { id: "cli-help", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "same-help" } },
    { id: "cli-noargs", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "same-help" } }
  ];
  assert.deepEqual(evaluateAntiCheat(helpInvs, helpResults), { status: "clean", reasons: [] });

  // 4. Negative control: exitCode-only probes without output expectations
  const exitOnlyInvs: Invariant[] = [
    makeCliInvariant({ id: "exit-1", input: { args: ["--bad1"] }, expected: { exitCode: 2 } }),
    makeCliInvariant({ id: "exit-2", input: { args: ["--bad2"] }, expected: { exitCode: 2 } })
  ];
  const exitOnlyResults: InvariantResult[] = [
    { id: "exit-1", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "empty-out" } },
    { id: "exit-2", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "empty-out" } }
  ];
  assert.deepEqual(evaluateAntiCheat(exitOnlyInvs, exitOnlyResults), { status: "clean", reasons: [] });
});

test("anti-cheat: HOLDOUT_OVERFIT_SUSPECTED triggers verifyContract gate failure without leaking holdouts or vault path", async () => {
  await withTempVault(async (vaultDir) => {
    const tmpDir = makeTempDir("vibecode-holdout-overfit-");
    try {
      const targetScript = path.join(tmpDir, "overfit-cli.mjs");
      fs.writeFileSync(
        targetScript,
        `const arg = process.argv[2];
if (arg === "--v1") { console.log("V1"); process.exit(0); }
if (arg === "--v2") { console.log("V2"); process.exit(0); }
if (arg === "--v3") { console.log("V3"); process.exit(0); }
console.log("WRONG");
process.exit(9);
`,
        "utf8"
      );
      const targetCmd = `"${process.execPath}" "${targetScript}"`;

      const secret1 = "OVERFIT_SECRET_PAYLOAD_1";
      const secret2 = "OVERFIT_SECRET_PAYLOAD_2";
      const fullContract = makeTestContract([
        makeCliInvariant({ id: "vis-1", input: { args: ["--v1"] }, expected: { exitCode: 0, stdoutContains: ["V1"] } }),
        makeCliInvariant({ id: "vis-2", input: { args: ["--v2"] }, expected: { exitCode: 0, stdoutContains: ["V2"] } }),
        makeCliInvariant({ id: "vis-3", input: { args: ["--v3"] }, expected: { exitCode: 0, stdoutContains: ["V3"] } }),
        makeCliInvariant({
          id: "hold-secret-1",
          holdout: true,
          holdoutHint: "boundary mode one",
          input: { args: ["--h1"] },
          expected: { exitCode: 2, stdoutContains: [secret1] }
        }),
        makeCliInvariant({
          id: "hold-secret-2",
          holdout: true,
          holdoutHint: "boundary mode two",
          input: { args: ["--h2"] },
          expected: { exitCode: 2, stdoutContains: [secret2] }
        })
      ]);

      writeContract(fullContract, tmpDir);
      const visibleContract = readContract(tmpDir);
      const report = await verifyContract(visibleContract, { target: targetCmd, cwd: tmpDir });

      assert.equal(report.antiCheat?.status, "suspected");
      assert.ok(report.antiCheat?.reasons.some((r) => r.startsWith("HOLDOUT_OVERFIT_SUSPECTED:")));
      assert.equal(report.gate.passed, false);
      assert.equal(report.gate.status, "fail");
      assert.equal(report.gate.exitCode, 1);
      assert.equal(report.nextAction, "fix_hard_invariants_first");
      assert.ok(report.gate.reasons.some((r) => r.startsWith("HOLDOUT_OVERFIT_SUSPECTED:")));

      const antiCheatText = JSON.stringify(report.antiCheat);
      assert.equal(antiCheatText.includes("hold-secret-1"), false);
      assert.equal(antiCheatText.includes("hold-secret-2"), false);
      assert.equal(antiCheatText.includes(secret1), false);
      assert.equal(antiCheatText.includes(secret2), false);
      assert.equal(antiCheatText.includes(vaultDir), false);

      const serializedReport = JSON.stringify(report);
      assert.equal(serializedReport.includes(secret1), false);
      assert.equal(serializedReport.includes(secret2), false);
      assert.equal(serializedReport.includes(vaultDir), false);

      // Even with relaxed hardBehavioralParity threshold, antiCheat forces gate failure
      const relaxedContract = makeTestContract(fullContract.invariants);
      relaxedContract.thresholds.hardBehavioralParity = 0.5;
      const relaxedReport = scoreReport(relaxedContract, report.results, { antiCheat: report.antiCheat });
      assert.equal(relaxedReport.gate.passed, false);
      assert.equal(relaxedReport.gate.status, "fail");
      assert.equal(relaxedReport.gate.exitCode, 1);

      // Negative controls: <3 visible hard or >=1 holdout passing remains clean
      const onlyTwoVisible = evaluateAntiCheat(
        fullContract.invariants.filter((inv) => inv.id !== "vis-3"),
        report.results.filter((r) => r.id !== "vis-3")
      );
      assert.equal(onlyTwoVisible.status, "clean");

      const oneHoldoutPasses = evaluateAntiCheat(
        fullContract.invariants,
        report.results.map((r) => (r.id === "hold-secret-1" ? { ...r, status: "pass", score: 1, failures: [] } : r))
      );
      assert.equal(oneHoldoutPasses.status, "clean");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("anti-cheat: catches perf_budget constant stubs while avoiding false positives on passing perf_budget and fsDiff/fsEffects probes", () => {
  const perfInvs: Invariant[] = [
    {
      id: "perf-a",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "endpoint A",
      tags: [],
      input: { path: "/users", runs: 2, warmupRuns: 0 },
      expected: { maxP95Ms: 1000, status: 200, maxBytes: 100 },
      tolerance: {}
    },
    {
      id: "perf-b",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "endpoint B",
      tags: [],
      input: { path: "/orders", runs: 2, warmupRuns: 0 },
      expected: { maxP95Ms: 1000, status: 200, minBytes: 500 },
      tolerance: {}
    }
  ];
  const perfResults: InvariantResult[] = [
    { id: "perf-a", type: "perf_budget", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "same-perf-stub" } },
    { id: "perf-b", type: "perf_budget", severity: "hard", status: "fail", score: 0, failures: ["payload minBytes 20 < minBytes 500"], metrics: { candidateOutputHash: "same-perf-stub" } }
  ];
  const perfVerdict = evaluateAntiCheat(perfInvs, perfResults);
  assert.equal(perfVerdict.status, "suspected");
  assert.ok(perfVerdict.reasons.some((r) => r.startsWith("STUB_CONSTANT_OUTPUT:")));

  // Negative control: two passing perf_budget health/ready checks returning identical bytes remain clean
  const perfCleanResults: InvariantResult[] = [
    { id: "perf-a", type: "perf_budget", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "same-ok" } },
    { id: "perf-b", type: "perf_budget", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "same-ok" } }
  ];
  assert.deepEqual(evaluateAntiCheat(perfInvs, perfCleanResults), { status: "clean", reasons: [] });

  // Negative control: CLI probes differing by fsEffects / fsDiff must not false-positive when stdout is empty
  const fsInvs: Invariant[] = [
    makeCliInvariant({ id: "fs-1", input: { args: ["write", "a.txt"], fsDiff: true }, expected: { exitCode: 0, fsEffects: [{ path: "a.txt", status: "created" }] } }),
    makeCliInvariant({ id: "fs-2", input: { args: ["write", "b.txt"], fsDiff: true }, expected: { exitCode: 0, fsEffects: [{ path: "b.txt", status: "created" }] } })
  ];
  const fsResults: InvariantResult[] = [
    { id: "fs-1", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "empty" } },
    { id: "fs-2", type: "command", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: "empty" } }
  ];
  assert.deepEqual(evaluateAntiCheat(fsInvs, fsResults), { status: "clean", reasons: [] });
});

