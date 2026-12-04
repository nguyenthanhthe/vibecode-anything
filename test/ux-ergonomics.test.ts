import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectDomain, ingest } from "../dist/ingestors/index.js";
import { formatPrettyReport, formatPrettyRun } from "../dist/core/format.js";
import type { InvariantResult, ParityReport, SliceSummary } from "../dist/core/types.js";
import type { RunLoopResult } from "../dist/core/run.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseReport(overrides: Partial<ParityReport> = {}): ParityReport {
  return {
    schemaVersion: "0.2.0",
    timestamp: "2026-01-01T00:00:00.000Z",
    passed: 5,
    total: 5,
    parity: 1.0,
    compositeScore: 1.0,
    hard: {
      passed: 5,
      failed: 0,
      skipped: 0,
      evaluated: 5,
      total: 5,
      parity: 1.0
    },
    soft: {
      passed: 0,
      warned: 0,
      failed: 0,
      skipped: 0,
      evaluated: 0,
      total: 0,
      meanScore: 1.0,
      parity: 1.0
    },
    gate: {
      passed: true,
      status: "pass",
      exitCode: 0,
      reasons: []
    },
    nextAction: "none",
    antiCheat: {
      status: "clean",
      reasons: []
    },
    results: [],
    ...overrides
  };
}

function makeSampleHar(): Record<string, unknown> {
  return {
    log: {
      version: "1.2",
      entries: [
        {
          request: {
            method: "GET",
            url: "https://api.example.test/v1/items?limit=10",
            headers: [
              { name: "Accept", value: "application/json" },
              { name: "Authorization", value: "Bearer top-secret-token" }
            ]
          },
          response: {
            status: 200,
            headers: [{ name: "content-type", value: "application/json" }],
            content: {
              mimeType: "application/json",
              text: JSON.stringify({ ok: true, items: [{ id: 1, name: "alpha" }] })
            }
          }
        },
        {
          request: {
            method: "GET",
            url: "https://api.example.test/v1/health",
            headers: [{ name: "Accept", value: "application/json" }]
          },
          response: {
            status: 200,
            headers: [{ name: "content-type", value: "application/json" }],
            content: {
              mimeType: "application/json",
              text: JSON.stringify({ healthy: true })
            }
          }
        }
      ]
    }
  };
}

test("detectDomain detects .har and OpenAPI .yaml/.yml as api while preserving existing behavior", () => {
  const tmp = mkTmp("vibecode-ux-detect-");
  try {
    const harFile = path.join(tmp, "session.har");
    fs.writeFileSync(harFile, JSON.stringify(makeSampleHar()), "utf8");
    assert.equal(detectDomain(harFile), "api");

    // Non-existent .har falls through to cli
    assert.equal(detectDomain(path.join(tmp, "missing.har")), "cli");

    const openapiYaml = path.join(tmp, "openapi.yaml");
    fs.writeFileSync(
      openapiYaml,
      [
        "openapi: 3.1.0",
        "info:",
        "  title: Demo API",
        "  version: 1.0.0",
        "paths:",
        "  /ping:",
        "    get:",
        "      responses:",
        "        '200':",
        "          description: ok"
      ].join("\n"),
      "utf8"
    );
    assert.equal(detectDomain(openapiYaml), "api");

    const swaggerYml = path.join(tmp, "swagger.yml");
    fs.writeFileSync(
      swaggerYml,
      [
        "swagger: '2.0'",
        "info:",
        "  title: Legacy API",
        "paths:",
        "  /status:",
        "    get:",
        "      responses:",
        "        200:",
        "          description: ok"
      ].join("\n"),
      "utf8"
    );
    assert.equal(detectDomain(swaggerYml), "api");

    // Non-OpenAPI YAML files must fall through to cli
    const ciYaml = path.join(tmp, "ci.yml");
    fs.writeFileSync(ciYaml, "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n", "utf8");
    assert.equal(detectDomain(ciYaml), "cli");

    const partialYaml = path.join(tmp, "partial.yaml");
    fs.writeFileSync(partialYaml, "openapi: 3.0.0\ninfo:\n  title: Missing paths\n", "utf8");
    assert.equal(detectDomain(partialYaml), "cli");

    // Existing assertions remain intact
    assert.equal(detectDomain("https://example.com"), "web");
    assert.equal(detectDomain(tmp), "repo");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ingest automatically routes --source <file.har> through ingestFromHar without --from-har", async () => {
  const tmp = mkTmp("vibecode-ux-har-");
  try {
    const harFile = path.join(tmp, "capture.har");
    fs.writeFileSync(harFile, JSON.stringify(makeSampleHar()), "utf8");

    // Relative source path, no domain, no fromHar
    const relRes = await ingest({ source: "capture.har", cwd: tmp });
    assert.equal(relRes.domain, "api");
    assert.ok(relRes.invariants.length >= 2);
    assert.ok(relRes.invariants.some((inv) => inv.type === "http" && inv.input.path === "/v1/items"));
    assert.ok(relRes.invariants.some((inv) => inv.type === "http" && inv.input.path === "/v1/health"));
    // Sensitive Authorization header must remain stripped
    for (const inv of relRes.invariants) {
      const headers = inv.input.headers || {};
      const keys = Object.keys(headers).map((k) => k.toLowerCase());
      assert.equal(keys.includes("authorization"), false);
    }

    // Explicit domain: "api" with absolute path also routes through ingestFromHar
    const absRes = await ingest({ source: harFile, domain: "api", cwd: tmp });
    assert.equal(absRes.domain, "api");
    assert.equal(absRes.invariants.length, relRes.invariants.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("formatPrettyReport renders PASS summary cleanly with zero ANSI when color is off", () => {
  const slices: SliceSummary = {
    total: 3,
    passed: 3,
    failed: 0,
    inProgress: 0,
    pending: 0,
    skipped: 0,
    completionRatio: 1,
    nextSlice: null,
    slices: []
  };
  const report = makeBaseReport();
  const out = formatPrettyReport(report, {
    contractName: "demo-api",
    target: "http://127.0.0.1:8080",
    reportHtmlPath: ".vibecode/report.html",
    slices
  });

  assert.equal(/\x1b\[/.test(out), false, "expected no ANSI escape codes when color is omitted");
  assert.match(out, /\[PASS\] demo-api -> http:\/\/127\.0\.0\.1:8080/);
  assert.match(out, /Hard Parity:\s+\[##########\] 100\.0% \(5\/5 passed\)/);
  assert.match(out, /Composite Score:\s+\[##########\] 100\.0%/);
  assert.match(out, /Anti-Cheat:\s+CLEAN/);
  assert.match(out, /Slices:\s+3\/3 passed \(100\.0%\)/);
  assert.match(out, /HTML Report:\s+\.vibecode\/report\.html/);
});

test("formatPrettyReport renders FAIL details, caps issues at 10, and supports ANSI color toggle", () => {
  const results: InvariantResult[] = [];
  for (let i = 1; i <= 11; i++) {
    results.push({
      id: `inv-fail-${i}`,
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`GET /item/${i} returned 500 expected 200`],
      repro: `vibecode-anything verify --target http://127.0.0.1:3000 --id inv-fail-${i}`
    });
  }
  results.push({
    id: "inv-soft-warn",
    type: "image_perceptual",
    severity: "soft",
    status: "warn",
    score: 0.78,
    failures: ["SSIM 0.78 < 0.85"]
  });

  const report = makeBaseReport({
    passed: 4,
    total: 16,
    parity: 0.8,
    compositeScore: 0.79,
    hard: { passed: 4, failed: 1, skipped: 0, evaluated: 5, total: 5, parity: 0.8 },
    soft: { passed: 0, warned: 1, failed: 0, skipped: 0, evaluated: 1, total: 1, meanScore: 0.78, parity: 1.0 },
    gate: {
      passed: false,
      status: "fail",
      exitCode: 1,
      reasons: ["Hard behavioral parity 80.0% < required 100.0%"]
    },
    nextAction: "fix_hard_invariants_first",
    antiCheat: {
      status: "suspected",
      reasons: ["Identical candidate output across distinct probes"]
    },
    results
  });

  const plain = formatPrettyReport(report, { color: false });
  assert.equal(/\x1b\[/.test(plain), false);
  assert.match(plain, /\[FAIL\]/);
  assert.match(plain, /Hard Parity:\s+\[########\.\.\] 80\.0% \(4\/5 passed\)/);
  assert.match(plain, /Anti-Cheat:\s+SUSPECTED/);
  assert.match(plain, /Issues \(12\):/);
  assert.match(plain, /inv-fail-1 \(hard\): GET \/item\/1 returned 500 expected 200/);
  assert.match(plain, /repro: vibecode-anything verify --target http:\/\/127\.0\.0\.1:3000 --id inv-fail-1/);
  assert.match(plain, /\.\.\. and 2 more/);

  const colored = formatPrettyReport(report, { color: true });
  assert.equal(/\x1b\[/.test(colored), true, "expected ANSI escape codes when color=true");
  assert.ok(colored.includes("FAIL"));
});

test("formatPrettyReport strictly preserves holdout redaction and sanitizes secrets/vault paths", () => {
  const report = makeBaseReport({
    gate: { passed: false, status: "fail", exitCode: 1, reasons: ["Hard parity failed"] },
    hard: { passed: 1, failed: 2, skipped: 0, evaluated: 3, total: 3, parity: 1 / 3 },
    compositeScore: 1 / 3,
    results: [
      {
        id: "inv-holdout-1",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["Holdout CLI trace failed (expected details redacted)"],
        diff: { expected: "SECRET_EXPECTED_PAYLOAD_999", actual: "wrong" },
        repro: "node app.js --secret-holdout-arg=SHOULD_NOT_APPEAR",
        metrics: { redacted: true, exitCode: 1 }
      },
      {
        id: "inv-api-leak-check",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["Failed reading C:\\Users\\dev\\.vibecode-vault\\holdouts-abc123.json"],
        repro: "curl -H 'Authorization: Bearer my-super-secret-jwt' http://127.0.0.1:8080/me"
      }
    ]
  });

  const out = formatPrettyReport(report);
  assert.match(out, /inv-holdout-1 \(hard\) \[holdout redacted\]: Holdout CLI trace failed/);
  assert.equal(out.includes("SECRET_EXPECTED_PAYLOAD_999"), false, "redacted diff must never be printed");
  assert.equal(out.includes("SHOULD_NOT_APPEAR"), false, "redacted holdout repro must never be printed");
  assert.equal(out.includes("my-super-secret-jwt"), false, "secret Authorization token must be redacted");
  assert.equal(out.includes("holdouts-abc123.json"), false, "vault file path must be redacted");
  assert.match(out, /\[REDACTED\]/);
  assert.match(out, /\[REDACTED_VAULT\]/);
});

test("formatPrettyRun renders passed, dry-run, and tampered/diagnostic loop results", () => {
  const passedRun: RunLoopResult = {
    ok: true,
    dryRun: false,
    agent: "claude",
    specPath: ".vibecode/SPEC.md",
    historyPath: ".vibecode/run-history.json",
    plannedSlices: [{ id: "slice-1", title: "Core", invariantIds: ["inv-1"] }],
    iterations: [
      {
        iteration: 1,
        sliceId: "slice-1",
        agent: "claude",
        timestamp: "2026-01-01T00:00:00.000Z",
        durationMs: 2500,
        parity: 0.5,
        compositeScore: 0.5,
        hardPassed: 1,
        hardTotal: 2,
        gateStatus: "fail",
        failingInvariantIds: ["inv-2"]
      },
      {
        iteration: 2,
        sliceId: "slice-1",
        agent: "claude",
        timestamp: "2026-01-01T00:00:03.000Z",
        durationMs: 1500,
        parity: 1.0,
        compositeScore: 1.0,
        hardPassed: 2,
        hardTotal: 2,
        gateStatus: "pass",
        failingInvariantIds: []
      }
    ],
    finalReport: makeBaseReport(),
    stoppedReason: "passed"
  };

  const outPass = formatPrettyRun(passedRun, { reportHtmlPath: ".vibecode/report.html" });
  assert.equal(/\x1b\[/.test(outPass), false);
  assert.match(outPass, /\[RUN PASS\] agent=claude reason=passed/);
  assert.match(outPass, /iterations=2, plannedSlices=1, duration=4\.0s/);
  assert.match(outPass, /#1 \[slice-1\] hard=1\/2 \(50\.0%\) composite=50\.0% gate=fail/);
  assert.match(outPass, /#2 \[slice-1\] hard=2\/2 \(100\.0%\) composite=100\.0% gate=pass/);
  assert.match(outPass, /\[PASS\]/);
  assert.match(outPass, /HTML Report:\s+\.vibecode\/report\.html/);

  const stoppedRun: RunLoopResult = {
    ok: false,
    dryRun: false,
    agent: "codex",
    specPath: ".vibecode/SPEC.md",
    historyPath: ".vibecode/run-history.json",
    plannedSlices: [],
    iterations: [],
    finalReport: null,
    stoppedReason: "contract_tampered",
    tamperedFiles: [".vibecode/contract.json", "holdout-vault"],
    diagnostic: {
      code: "CONTRACT_TAMPERED",
      message: "Protected contract files were modified during run",
      installHint: "Restore .vibecode/contract.json from git"
    }
  };

  const outStopped = formatPrettyRun(stoppedRun, { color: true });
  assert.equal(/\x1b\[/.test(outStopped), true);
  assert.match(outStopped, /RUN STOPPED/);
  assert.match(outStopped, /Tampered Files:.*\.vibecode\/contract\.json, holdout-vault/);
  assert.match(outStopped, /\[CONTRACT_TAMPERED\] Protected contract files were modified/);
  assert.match(outStopped, /Install Hint:\s+Restore \.vibecode\/contract\.json from git/);

  const dryRun: RunLoopResult = {
    ok: true,
    dryRun: true,
    agent: "auto",
    specPath: ".vibecode/SPEC.md",
    historyPath: ".vibecode/run-history.json",
    plannedSlices: [],
    iterations: [],
    finalReport: null,
    stoppedReason: "dry_run"
  };
  const outDry = formatPrettyRun(dryRun, { reportHtmlPath: ".vibecode/report.html" });
  assert.match(outDry, /\[DRY RUN\] agent=auto reason=dry_run/);
  assert.match(outDry, /HTML Report:\s+\.vibecode\/report\.html/);
});
