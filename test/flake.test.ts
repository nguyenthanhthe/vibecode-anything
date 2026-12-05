import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeFlakes,
  detectNondeterminismKinds,
  formatPrettyFlake,
  synthesizeNormalizeRules,
  type FlakeAnalysisReport
} from "../dist/diagnostics/flake.js";
import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { readContract, writeContract } from "../dist/core/store.js";
import { verifyContract } from "../dist/oracles/index.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withTempVault<T>(fn: (vaultDir: string) => T | Promise<T>): Promise<T> {
  const vaultDir = makeTempDir("vibecode-flake-vault-");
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
    input: overrides.input ?? { args: [] },
    expected: overrides.expected ?? { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function makeTestContract(name: string, invariants: Invariant[]): ContractV02 {
  const base = makeDefaultContract({ name, domain: "cli", source: "node ref.mjs" });
  base.invariants = invariants;
  return base;
}

function nodeTarget(scriptPath: string): string {
  return `"${process.execPath}" "${scriptPath}"`;
}

test("detectNondeterminismKinds: detects all 6 nondeterminism kinds and avoids false positives", () => {
  // Timestamps: ISO-8601, SQL, epoch ms, RFC-2822
  assert.deepEqual(detectNondeterminismKinds(["generated at 2026-12-04T12:34:56.789Z"]), ["timestamps"]);
  assert.deepEqual(detectNondeterminismKinds(["ts: 2026-12-04 12:34:56"]), ["timestamps"]);
  assert.deepEqual(detectNondeterminismKinds(["epoch=1700000000000"]), ["timestamps"]);
  assert.deepEqual(detectNondeterminismKinds(["Date: Fri, 04 Dec 2026 12:34:56 GMT"]), ["timestamps"]);

  // UUIDs & dynamic IDs
  assert.deepEqual(detectNondeterminismKinds(["id=550e8400-e29b-41d4-a716-446655440000"]), ["uuids_or_ids"]);
  assert.deepEqual(detectNondeterminismKinds(["request failed req_9f8e7d6c5b"]), ["uuids_or_ids"]);
  assert.deepEqual(detectNondeterminismKinds(["id=run-alpha-1", "id=run-beta-2"]), ["uuids_or_ids"]);
  assert.deepEqual(detectNondeterminismKinds(["trace=0123456789abcdef0123456789abcdef"]), ["uuids_or_ids"]);

  // Paths & PIDs
  assert.deepEqual(detectNondeterminismKinds(["wrote /tmp/vibecode-run-123/out.txt"]), ["paths_or_pids"]);
  assert.deepEqual(detectNondeterminismKinds(["cache /var/folders/ab/cd123/T/app.sock"]), ["paths_or_pids"]);
  assert.deepEqual(detectNondeterminismKinds(["C:\\Users\\Admin\\AppData\\Local\\Temp\\run-9\\out.log"]), [
    "paths_or_pids"
  ]);
  assert.deepEqual(detectNondeterminismKinds(["worker pid=42198 crashed"]), ["paths_or_pids"]);

  // ANSI & CRLF
  assert.deepEqual(detectNondeterminismKinds(["\x1b[31mERROR\x1b[0m"]), ["ansi_or_crlf"]);
  assert.deepEqual(detectNondeterminismKinds(["line1\r\nline2"]), ["ansi_or_crlf"]);

  // Latency jitter
  assert.deepEqual(detectNondeterminismKinds(["latency 245ms > maxLatencyMs 100ms"]), ["latency_jitter"]);

  // Line / array order
  assert.deepEqual(detectNondeterminismKinds(["alpha\nbeta\ngamma", "gamma\nalpha\nbeta"]), ["line_or_array_order"]);
  assert.deepEqual(
    detectNondeterminismKinds(["--- expected\n+++ actual\n@@\n-item-a\n-item-b\n+item-b\n+item-a"]),
    ["line_or_array_order"]
  );
  assert.deepEqual(
    detectNondeterminismKinds(['jsonPath $.tags: expected ["a","b"], got ["b","a"]']),
    ["line_or_array_order"]
  );
  assert.deepEqual(detectNondeterminismKinds(["array order mismatch at element 0"]), ["line_or_array_order"]);

  // Negative control: deterministic failures emit no nondeterminism kinds
  assert.deepEqual(
    detectNondeterminismKinds([
      "exitCode expected [0], got 1",
      "exitCode expected [1], got 0",
      "stdoutExact mismatch",
      "missing header x-custom"
    ]),
    []
  );

  // Linear-time ReDoS safety check on adversarial 50KB input
  const start = Date.now();
  const huge = `${"a".repeat(25_000)}:${"b".repeat(25_000)}`;
  assert.deepEqual(detectNondeterminismKinds([huge]), []);
  assert.ok(Date.now() - start < 500, "detector should run in linear time");
});

test("synthesizeNormalizeRules: maps kinds to valid NormalizeMode values and omits already configured modes", () => {
  const all = synthesizeNormalizeRules([
    "timestamps",
    "uuids_or_ids",
    "paths_or_pids",
    "ansi_or_crlf",
    "latency_jitter",
    "line_or_array_order",
    "timestamps"
  ]);
  assert.equal(all.length, 6);
  assert.deepEqual(
    all.find((r) => r.kind === "timestamps")?.normalizeModes,
    ["timestamps"]
  );
  assert.deepEqual(
    all.find((r) => r.kind === "paths_or_pids")?.normalizeModes,
    ["paths"]
  );
  assert.deepEqual(
    all.find((r) => r.kind === "ansi_or_crlf")?.normalizeModes,
    ["ansi", "crlf"]
  );
  assert.deepEqual(
    all.find((r) => r.kind === "uuids_or_ids")?.normalizeModes,
    []
  );
  assert.match(all.find((r) => r.kind === "latency_jitter")?.contractHint ?? "", /maxLatencyMs/);

  // Omitting already configured normalize modes
  const filtered = synthesizeNormalizeRules(["timestamps", "paths_or_pids", "ansi_or_crlf"], ["timestamps", "ansi"]);
  assert.deepEqual(filtered.find((r) => r.kind === "timestamps")?.normalizeModes, []);
  assert.deepEqual(filtered.find((r) => r.kind === "paths_or_pids")?.normalizeModes, ["paths"]);
  assert.deepEqual(filtered.find((r) => r.kind === "ansi_or_crlf")?.normalizeModes, ["crlf"]);
});

test("analyzeFlakes: deterministic passing CLI classifies as deterministic_pass (3/3)", async () => {
  await withTempVault(async () => {
    const tmpDir = makeTempDir("vibecode-flake-pass-");
    try {
      const script = path.join(tmpDir, "pass-cli.mjs");
      fs.writeFileSync(script, 'console.log("hello deterministic world");\nprocess.exit(0);\n', "utf8");

      const contract = makeTestContract("deterministic-pass-cli", [
        makeCliInvariant({
          id: "inv-pass",
          expected: { exitCode: 0, goldenStdout: "hello deterministic world\n" }
        })
      ]);

      const report = await analyzeFlakes(contract, { target: nodeTarget(script), cwd: tmpDir });
      assert.equal(report.ok, true);
      assert.equal(report.hasFlakes, false);
      assert.equal(report.runs, 3);
      assert.equal(report.evaluated, 1);
      assert.equal(report.deterministicPass, 1);
      assert.equal(report.deterministicFail, 0);
      assert.equal(report.flakyIntermittent, 0);
      assert.equal(report.nondeterministicOutput, 0);
      assert.equal(report.skipped, 0);
      assert.deepEqual(report.suggestedNormalizeModes, []);
      assert.equal(report.invariants.length, 1);
      assert.equal(report.invariants[0].classification, "deterministic_pass");
      assert.equal(report.invariants[0].passCount, 3);
      assert.equal(report.invariants[0].failCount, 0);
      assert.equal(report.invariants[0].distinctOutputHashes, 1);
      assert.deepEqual(report.invariants[0].sampleFailures, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("analyzeFlakes: deterministic buggy CLI classifies as deterministic_fail (0/3)", async () => {
  await withTempVault(async () => {
    const tmpDir = makeTempDir("vibecode-flake-fail-");
    try {
      const script = path.join(tmpDir, "buggy-cli.mjs");
      fs.writeFileSync(script, 'console.log("wrong static answer");\nprocess.exit(1);\n', "utf8");

      const contract = makeTestContract("deterministic-fail-cli", [
        makeCliInvariant({
          id: "inv-buggy",
          expected: { exitCode: 0, goldenStdout: "expected static answer\n" }
        })
      ]);

      const report = await analyzeFlakes(contract, { target: nodeTarget(script), cwd: tmpDir, runs: 3 });
      assert.equal(report.ok, false);
      assert.equal(report.hasFlakes, false);
      assert.equal(report.evaluated, 1);
      assert.equal(report.deterministicFail, 1);
      assert.equal(report.flakyIntermittent, 0);
      assert.equal(report.nondeterministicOutput, 0);

      const inv = report.invariants[0];
      assert.equal(inv.classification, "deterministic_fail");
      assert.equal(inv.passCount, 0);
      assert.equal(inv.failCount, 3);
      assert.equal(inv.distinctOutputHashes, 1);
      assert.equal(inv.distinctFailureSignatures, 1);
      assert.deepEqual(inv.nondeterminismKinds, []);
      assert.ok(inv.sampleFailures.some((f) => f.includes("exitCode")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("analyzeFlakes: alternating exit 0 / exit 1 CLI classifies as flaky_intermittent", async () => {
  await withTempVault(async () => {
    const tmpDir = makeTempDir("vibecode-flake-intermittent-");
    try {
      const counterFile = path.join(tmpDir, "counter.txt");
      const script = path.join(tmpDir, "flaky-cli.mjs");
      fs.writeFileSync(
        script,
        `import fs from "node:fs";
const counterPath = ${JSON.stringify(counterFile)};
const count = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8").trim()) : 0;
fs.writeFileSync(counterPath, String(count + 1), "utf8");
if (count % 2 === 0) {
  console.log("OK");
  process.exit(0);
}
console.log("TRANSIENT_FAILURE");
process.exit(1);
`,
        "utf8"
      );

      const contract = makeTestContract("flaky-cli", [
        makeCliInvariant({
          id: "inv-flaky",
          expected: { exitCode: 0, stdoutContains: ["OK"] }
        })
      ]);

      // Prime replay cache with a passing run; analyzeFlakes must always bypass cache
      const warmed = await verifyContract(contract, {
        target: nodeTarget(script),
        cwd: tmpDir,
        useCache: true
      });
      assert.equal(warmed.results[0].status, "pass");

      const report = await analyzeFlakes(contract, { target: nodeTarget(script), cwd: tmpDir, runs: 4 });
      assert.equal(report.ok, false);
      assert.equal(report.hasFlakes, true);
      assert.equal(report.flakyIntermittent, 1);
      assert.equal(report.deterministicPass, 0);
      assert.equal(report.deterministicFail, 0);

      const inv = report.invariants[0];
      assert.equal(inv.classification, "flaky_intermittent");
      assert.equal(inv.passCount, 2);
      assert.equal(inv.failCount, 2);
      assert.equal(inv.skippedCount, 0);
      assert.equal(inv.redacted, false);
      assert.ok(inv.sampleFailures.length > 0 && inv.sampleFailures.length <= 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("analyzeFlakes: nondeterministic CLI emitting timestamp + UUID + temp path synthesizes normalize rules", async () => {
  await withTempVault(async () => {
    const tmpDir = makeTempDir("vibecode-flake-nondet-");
    try {
      const counterFile = path.join(tmpDir, "nondet-counter.txt");
      const script = path.join(tmpDir, "nondet-cli.mjs");
      fs.writeFileSync(
        script,
        `import fs from "node:fs";
import crypto from "node:crypto";
const counterPath = ${JSON.stringify(counterFile)};
const n = (fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8").trim()) : 0) + 1;
fs.writeFileSync(counterPath, String(n), "utf8");
const ts = \`2026-12-04T12:00:0\${n}Z\`;
const uuid = crypto.randomUUID();
const tmpPath = \`/tmp/job-run-\${n}/artifact.json\`;
console.log(\`OK ts=\${ts} uuid=\${uuid} path=\${tmpPath}\`);
process.exit(0);
`,
        "utf8"
      );

      const contract = makeTestContract("nondet-cli", [
        makeCliInvariant({
          id: "inv-nondet-golden",
          expected: {
            exitCode: 0,
            goldenStdout: "OK ts=2026-12-04T12:00:00Z uuid=00000000-0000-4000-8000-000000000000 path=/tmp/job-run-0/artifact.json\n"
          }
        }),
        makeCliInvariant({
          id: "inv-nondet-pass-hash",
          expected: {
            exitCode: 0,
            stdoutContains: ["OK"]
          }
        })
      ]);

      const report = await analyzeFlakes(contract, { target: nodeTarget(script), cwd: tmpDir, runs: 3 });
      assert.equal(report.ok, false);
      assert.equal(report.hasFlakes, true);
      assert.equal(report.nondeterministicOutput, 2);

      const goldenInv = report.invariants.find((i) => i.id === "inv-nondet-golden");
      assert.ok(goldenInv);
      assert.equal(goldenInv.classification, "nondeterministic_output");
      assert.equal(goldenInv.failCount, 3);
      assert.equal(goldenInv.distinctOutputHashes, 3);
      assert.equal(goldenInv.distinctFailureSignatures, 3);
      assert.ok(goldenInv.nondeterminismKinds.includes("timestamps"));
      assert.ok(goldenInv.nondeterminismKinds.includes("uuids_or_ids"));
      assert.ok(goldenInv.nondeterminismKinds.includes("paths_or_pids"));
      assert.ok(report.suggestedNormalizeModes.includes("timestamps"));
      assert.ok(report.suggestedNormalizeModes.includes("paths"));
      assert.ok(goldenInv.suggestedRules.some((r) => r.kind === "uuids_or_ids" && r.contractHint.includes("jsonPaths")));

      // Even when passing stdoutContains, changing candidateOutputHash across runs flags nondeterministic_output
      const passHashInv = report.invariants.find((i) => i.id === "inv-nondet-pass-hash");
      assert.ok(passHashInv);
      assert.equal(passHashInv.classification, "nondeterministic_output");
      assert.equal(passHashInv.passCount, 3);
      assert.equal(passHashInv.distinctOutputHashes, 3);

      // Verify invariantIds filtering + omitting already configured expected.normalize modes
      const preNormalizedContract = makeTestContract("nondet-cli-pre", [
        makeCliInvariant({
          id: "inv-nondet-pre",
          expected: {
            exitCode: 0,
            normalize: ["timestamps"],
            goldenStdout: "OK ts=<TS> uuid=00000000-0000-4000-8000-000000000000 path=/tmp/job-run-0/artifact.json\n"
          }
        }),
        makeCliInvariant({
          id: "inv-ignored",
          expected: { exitCode: 0 }
        })
      ]);
      const filteredReport = await analyzeFlakes(preNormalizedContract, {
        target: nodeTarget(script),
        cwd: tmpDir,
        runs: 2,
        invariantIds: ["inv-nondet-pre"]
      });
      assert.equal(filteredReport.invariants.length, 1);
      assert.equal(filteredReport.invariants[0].id, "inv-nondet-pre");
      assert.equal(filteredReport.suggestedNormalizeModes.includes("timestamps"), false);
      assert.equal(filteredReport.suggestedNormalizeModes.includes("paths"), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("analyzeFlakes: holdout redaction prevents leaking expected text, hashes, or vault path", async () => {
  await withTempVault(async (vaultDir) => {
    const tmpDir = makeTempDir("vibecode-flake-holdout-");
    try {
      const counterFile = path.join(tmpDir, "holdout-counter.txt");
      const script = path.join(tmpDir, "holdout-cli.mjs");
      fs.writeFileSync(
        script,
        `import fs from "node:fs";
const arg = process.argv[2];
if (arg === "--visible") {
  console.log("VISIBLE_OK");
  process.exit(0);
}
if (arg === "--holdout-flaky") {
  const counterPath = ${JSON.stringify(counterFile)};
  const n = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8").trim()) : 0;
  fs.writeFileSync(counterPath, String(n + 1), "utf8");
  if (n % 2 === 0) {
    console.log("SECRET_FLAKY_EXPECTED_TOKEN_777");
    process.exit(0);
  }
  console.log("WRONG_OUTPUT_" + n);
  process.exit(2);
}
console.log("ALWAYS_WRONG");
process.exit(9);
`,
        "utf8"
      );

      const secretFailToken = "TOP_SECRET_HOLDOUT_EXPECTATION_991";
      const secretFlakyToken = "SECRET_FLAKY_EXPECTED_TOKEN_777";
      const secretHint = "PRIVATE_HINT_SHOULD_NOT_LEAK_882";

      const fullContract = makeTestContract("holdout-flake-contract", [
        makeCliInvariant({
          id: "inv-visible",
          input: { args: ["--visible"] },
          expected: { exitCode: 0, stdoutContains: ["VISIBLE_OK"] }
        }),
        makeCliInvariant({
          id: "inv-holdout-fail",
          holdout: true,
          holdoutHint: secretHint,
          input: { args: ["--holdout-fail"] },
          expected: { exitCode: 0, goldenStdout: `${secretFailToken}\n` }
        }),
        makeCliInvariant({
          id: "inv-holdout-flaky",
          holdout: true,
          holdoutHint: secretHint,
          input: { args: ["--holdout-flaky"] },
          expected: { exitCode: 0, goldenStdout: `${secretFlakyToken}\n` }
        })
      ]);

      writeContract(fullContract, tmpDir);
      const visibleContract = readContract(tmpDir);
      assert.equal(visibleContract.invariants.length, 1);

      const report = await analyzeFlakes(visibleContract, {
        target: nodeTarget(script),
        cwd: tmpDir,
        runs: 3
      });

      const holdoutFail = report.invariants.find((i) => i.id === "inv-holdout-fail");
      assert.ok(holdoutFail);
      assert.equal(holdoutFail.redacted, true);
      assert.equal(holdoutFail.classification, "deterministic_fail");
      assert.equal(holdoutFail.passCount, 0);
      assert.equal(holdoutFail.failCount, 3);
      assert.equal(holdoutFail.distinctOutputHashes, 0);
      assert.equal(holdoutFail.distinctFailureSignatures, 0);
      assert.deepEqual(holdoutFail.nondeterminismKinds, []);
      assert.deepEqual(holdoutFail.suggestedRules, []);
      assert.deepEqual(holdoutFail.sampleFailures, []);

      const holdoutFlaky = report.invariants.find((i) => i.id === "inv-holdout-flaky");
      assert.ok(holdoutFlaky);
      assert.equal(holdoutFlaky.redacted, true);
      assert.equal(holdoutFlaky.classification, "flaky_intermittent");
      assert.equal(holdoutFlaky.passCount, 2);
      assert.equal(holdoutFlaky.failCount, 1);
      assert.equal(holdoutFlaky.distinctOutputHashes, 0);
      assert.deepEqual(holdoutFlaky.sampleFailures, []);

      const serialized = JSON.stringify(report);
      const pretty = formatPrettyFlake(report);
      for (const forbidden of [secretFailToken, secretFlakyToken, secretHint, vaultDir, ".vibecode-vault", "holdouts.json"]) {
        assert.equal(serialized.includes(forbidden), false, `report leaked ${forbidden}`);
        assert.equal(pretty.includes(forbidden), false, `pretty output leaked ${forbidden}`);
      }
      assert.match(pretty, /\[holdout redacted\]/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("analyzeFlakes: strips secrets and vault paths from sampleFailures and detects latency jitter", async () => {
  const bearerSecret = "eyJhbGciOiJIUzI1NiJ9.superSecretPayload.sig999";
  const basicSecret = "dXNlcjpzdXBlcnNlY3JldHBhc3M=";
  const apiKeySecret = "sk-proj-secretKeyValue1234567890";
  const querySecret = "mySuperSecretQueryToken999";
  const cookieSecret = "sid=topSecretSessionCookie888";
  const urlPassSecret = "alice:ultraSecretPass@api.example.com";
  const vaultPath = "/home/dev/.vibecode-vault/deadbeef12345678/holdouts.json";
  const winVaultPath = "C:\\Users\\Admin\\.vibecode-vault\\deadbeef12345678\\holdouts.json";
  const bareCred = "svc_user:bareSecretPass42@db.internal";
  const headerKey = "topSecretHeaderApiKey777";

  let callCount = 0;
  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "secret-redaction-api", domain: "api", source: "https://api.example.com" }),
    invariants: [
      {
        id: "inv-http-secrets",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "HTTP call with secret-bearing error",
        tags: [],
        sourceId: "src-1",
        input: { method: "GET", path: "/secret" },
        expected: { status: 200 },
        tolerance: {}
      },
      {
        id: "inv-http-latency",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "HTTP call with intermittent latency jitter",
        tags: [],
        sourceId: "src-1",
        input: { method: "GET", path: "/slow" },
        expected: { status: 200, maxLatencyMs: 5 },
        tolerance: {}
      },
      {
        id: "inv-skipped-web",
        domain: "web",
        type: "web_network",
        severity: "hard",
        description: "Skipped when playwright missing",
        tags: [],
        sourceId: "src-1",
        input: { path: "/" },
        expected: {},
        tolerance: {}
      }
    ]
  };

  const report = await analyzeFlakes(
    contract,
    { target: "https://api.example.com", runs: 2 },
    {
      playwright: null,
      fetchWithTimeout: async (url) => {
        if (url.includes("/secret")) {
          throw new Error(
            `Auth failed: Bearer ${bearerSecret} Basic ${basicSecret} https://${urlPassSecret}/v1?api_key=${querySecret} db=${bareCred} x-api-key: ${headerKey} key=${apiKeySecret} file=${vaultPath} win=${winVaultPath} Cookie: ${cookieSecret}`
          );
        }
        callCount++;
        if (callCount === 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return { status: 200, headers: { "content-type": "application/json" }, text: '{"ok":true}', json: { ok: true } };
      }
    }
  );

  const secretInv = report.invariants.find((i) => i.id === "inv-http-secrets");
  assert.ok(secretInv);
  assert.equal(secretInv.sampleFailures.length, 1);
  const serialized = JSON.stringify(report);
  const pretty = formatPrettyFlake(report);
  for (const secret of [
    bearerSecret,
    basicSecret,
    apiKeySecret,
    querySecret,
    cookieSecret,
    "ultraSecretPass",
    "bareSecretPass42",
    headerKey,
    ".vibecode-vault",
    "holdouts.json"
  ]) {
    assert.equal(serialized.includes(secret), false, `report leaked secret: ${secret}`);
    assert.equal(pretty.includes(secret), false, `pretty output leaked secret: ${secret}`);
  }
  assert.ok(secretInv.sampleFailures[0].includes("[REDACTED]"));
  assert.ok(secretInv.sampleFailures[0].includes("[REDACTED_VAULT]"));

  const latencyInv = report.invariants.find((i) => i.id === "inv-http-latency");
  assert.ok(latencyInv);
  assert.ok(latencyInv.nondeterminismKinds.includes("latency_jitter"));
  assert.ok(latencyInv.suggestedRules.some((r) => r.kind === "latency_jitter"));

  const skippedInv = report.invariants.find((i) => i.id === "inv-skipped-web");
  assert.ok(skippedInv);
  assert.equal(skippedInv.classification, "skipped");
  assert.equal(report.skipped, 1);
});

test("analyzeFlakes: rejects invalid runs values with VibecodeError CONFIG_INVALID", async () => {
  const contract = makeTestContract("invalid-runs", []);
  for (const badRuns of [1, 0, -3, 11, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => analyzeFlakes(contract, { runs: badRuns }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }
});

test("formatPrettyFlake: renders plain and ANSI output for stable, flaky, and failing reports", () => {
  const flakyReport: FlakeAnalysisReport = {
    ok: false,
    contractName: "demo-cli",
    runs: 3,
    evaluated: 3,
    deterministicPass: 1,
    deterministicFail: 1,
    flakyIntermittent: 1,
    nondeterministicOutput: 0,
    skipped: 0,
    hasFlakes: true,
    suggestedNormalizeModes: ["timestamps", "paths"],
    generatedAt: "2026-12-04T12:00:00.000Z",
    invariants: [
      {
        id: "inv-ok",
        type: "command",
        severity: "hard",
        redacted: false,
        runs: 3,
        passCount: 3,
        failCount: 0,
        skippedCount: 0,
        classification: "deterministic_pass",
        distinctOutputHashes: 1,
        distinctFailureSignatures: 0,
        nondeterminismKinds: [],
        suggestedRules: [],
        sampleFailures: []
      },
      {
        id: "inv-flaky",
        type: "command",
        severity: "hard",
        redacted: false,
        runs: 3,
        passCount: 2,
        failCount: 1,
        skippedCount: 0,
        classification: "flaky_intermittent",
        distinctOutputHashes: 2,
        distinctFailureSignatures: 1,
        nondeterminismKinds: ["timestamps"],
        suggestedRules: [
          {
            kind: "timestamps",
            normalizeModes: ["timestamps"],
            description: "Volatile timestamps",
            contractHint: 'Add "timestamps" to expected.normalize.'
          }
        ],
        sampleFailures: ["stdout differs from golden (1 added, 1 removed)"]
      },
      {
        id: "inv-redacted",
        type: "command",
        severity: "hard",
        redacted: true,
        runs: 3,
        passCount: 0,
        failCount: 3,
        skippedCount: 0,
        classification: "deterministic_fail",
        distinctOutputHashes: 0,
        distinctFailureSignatures: 0,
        nondeterminismKinds: [],
        suggestedRules: [],
        sampleFailures: []
      }
    ]
  };

  const plain = formatPrettyFlake(flakyReport);
  assert.equal(ANSI_RE.test(plain), false, "plain output must not contain ANSI escapes");
  assert.match(plain, /\[FLAKY\] demo-cli \(3 runs\)/);
  assert.match(plain, /Normalize Modes: timestamps, paths/);
  assert.match(plain, /\[PASS\] inv-ok/);
  assert.match(plain, /\[FLAKY\] inv-flaky/);
  assert.match(plain, /\[FAIL\] inv-redacted.*\[holdout redacted\]/);
  assert.match(plain, /hint: Add "timestamps" to expected\.normalize/);

  const colored = formatPrettyFlake(flakyReport, { color: true });
  assert.equal(ANSI_RE.test(colored), true, "colored output should contain ANSI escapes");
  assert.match(colored, /FLAKY/);

  const stablePlain = formatPrettyFlake({
    ...flakyReport,
    ok: true,
    hasFlakes: false,
    deterministicFail: 0,
    flakyIntermittent: 0,
    suggestedNormalizeModes: [],
    invariants: [flakyReport.invariants[0]]
  });
  assert.match(stablePlain, /\[STABLE\] demo-cli \(3 runs\)/);
  assert.equal(ANSI_RE.test(stablePlain), false);

  const failPlain = formatPrettyFlake({
    ...flakyReport,
    ok: false,
    hasFlakes: false,
    flakyIntermittent: 0,
    suggestedNormalizeModes: [],
    invariants: [flakyReport.invariants[2]]
  });
  assert.match(failPlain, /\[DETERMINISTIC FAIL\] demo-cli \(3 runs\)/);
});
