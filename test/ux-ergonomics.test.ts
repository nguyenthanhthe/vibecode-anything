import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectDomain, ingest } from "../dist/ingestors/index.js";
import {
  formatPrettyDiff,
  formatPrettyReport,
  formatPrettyRun,
  formatPrettyStatus
} from "../dist/core/format.js";
import type { PrettyStatusInput } from "../dist/core/format.js";
import type {
  AdapterProbeResults,
  InvariantResult,
  ParityReport,
  SliceSummary
} from "../dist/core/types.js";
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

function makeAdapters(overrides: Partial<Record<keyof AdapterProbeResults, boolean>> = {}): AdapterProbeResults {
  return {
    playwright: { available: overrides.playwright ?? true, installHint: "npm i playwright" },
    ffmpeg: { available: overrides.ffmpeg ?? false, installHint: "brew install ffmpeg" },
    ffprobe: { available: overrides.ffprobe ?? false, installHint: "brew install ffmpeg" },
    sharp: { available: overrides.sharp ?? true, installHint: "npm i sharp" }
  };
}

test("formatPrettyStatus renders contract, slices, adapters, and lastReport with ANSI color toggle", () => {
  const status: PrettyStatusInput = {
    ok: true,
    command: "status",
    contract: {
      exists: true,
      schemaVersion: "0.2.0",
      name: "orders-api",
      domains: ["api", "cli"],
      invariants: 12,
      holdouts: 2,
      hard: 9,
      soft: 3,
      slices: {
        total: 4,
        passed: 2,
        failed: 1,
        inProgress: 0,
        pending: 1,
        skipped: 0,
        completionRatio: 0.5,
        nextSlice: "slice-3-checkout",
        slices: []
      }
    },
    adapters: makeAdapters({ playwright: true, ffmpeg: false, ffprobe: false, sharp: true }),
    lastReport: {
      timestamp: "2026-06-01T12:00:00.000Z",
      gate: {
        status: "fail",
        passed: false,
        exitCode: 1,
        reasons: ["Hard parity below 100%"]
      },
      hard: { passed: 7, failed: 2, skipped: 0, evaluated: 9, total: 9, parity: 7 / 9 },
      soft: { passed: 2, warned: 1, failed: 0, skipped: 0, evaluated: 3, total: 3, meanScore: 0.85, parity: 1.0 },
      compositeScore: 0.8,
      parity: 7 / 9,
      nextAction: "fix_hard_invariants_first"
    }
  };

  const plain = formatPrettyStatus(status, { color: false });
  assert.equal(/\x1b\[/.test(plain), false, "expected zero ANSI escapes when color=false");
  assert.match(plain, /\[CONTRACT\] orders-api \(v0\.2\.0\)/);
  assert.match(plain, /Domains:\s+api, cli/);
  assert.match(plain, /Invariants:\s+12 total \(9 hard, 3 soft, 2 holdouts\)/);
  assert.match(plain, /Slices:\s+\[#####\.\.\.\.\.\] 50\.0% \(2\/4 passed, 1 failed, 1 pending, next: slice-3-checkout\)/);
  assert.match(plain, /Adapters:\s+playwright \(ok\), ffmpeg \(missing\), ffprobe \(missing\), sharp \(ok\)/);
  assert.match(plain, /Last Report:\s+\[FAIL\] 2026-06-01T12:00:00\.000Z/);
  assert.match(plain, /Hard Parity:\s+\[########\.\.\] 77\.8% \(7\/9 passed\)/);
  assert.match(plain, /Soft Parity:\s+\[#########\.\] 85\.0% \(2\/3 passed, 1 warned\)/);
  assert.match(plain, /Composite Score:\s+\[########\.\.\] 80\.0%/);
  assert.match(plain, /Next Action:\s+fix_hard_invariants_first/);

  const colored = formatPrettyStatus(status, { color: true });
  assert.equal(/\x1b\[/.test(colored), true, "expected ANSI escapes when color=true");
  assert.ok(colored.includes("CONTRACT"));
  assert.ok(colored.includes("orders-api"));
  assert.ok(colored.includes("FAIL"));
});

test("formatPrettyStatus renders clean output without contract and without lastReport", () => {
  const status: PrettyStatusInput = {
    ok: true,
    contract: { exists: false },
    adapters: makeAdapters({ playwright: false, ffmpeg: true, ffprobe: true, sharp: false }),
    lastReport: null
  };

  const plain = formatPrettyStatus(status);
  assert.equal(/\x1b\[/.test(plain), false);
  assert.match(plain, /\[NO CONTRACT\]/);
  assert.match(plain, /Adapters:\s+playwright \(missing\), ffmpeg \(ok\), ffprobe \(ok\), sharp \(missing\)/);
  assert.match(plain, /Last Report:\s+No parity report yet/);
});

test("formatPrettyDiff renders single passing, warning, skipped, and failing invariants with colorized unified & JSON diffs", () => {
  const passing: InvariantResult = {
    id: "inv-health",
    type: "http",
    severity: "hard",
    status: "pass",
    score: 1
  };
  const passOut = formatPrettyDiff(passing, { color: false });
  assert.equal(/\x1b\[/.test(passOut), false);
  assert.match(passOut, /\[PASS\] inv-health \(http, hard\)/);
  assert.match(passOut, /No differences\./);

  const skipped: InvariantResult = {
    id: "inv-video-1",
    type: "video_timeline",
    severity: "soft",
    status: "skipped",
    score: 0,
    reason: "ffmpeg adapter missing"
  };
  const skipOut = formatPrettyDiff(skipped, { color: false });
  assert.match(skipOut, /\[SKIP\] inv-video-1 \(video_timeline, soft\)/);
  assert.match(skipOut, /- ffmpeg adapter missing/);

  const failing: InvariantResult = {
    id: "inv-cli-help",
    type: "command",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["stdout differs from golden (1 added, 1 removed)", "jsonPath $.version: expected \"2.0\", got \"1.0\""],
    repro: "vibecode-anything verify --target 'node cli.js' --id inv-cli-help",
    diff: {
      unified: [
        "--- expected",
        "+++ actual",
        "@@ -1,3 +1,3 @@",
        " Usage: demo",
        "-Version: 2.0",
        "+Version: 1.0"
      ].join("\n"),
      jsonPaths: [
        { path: "$.version", expected: "2.0", actual: "1.0" }
      ]
    }
  };

  const failPlain = formatPrettyDiff(failing, { color: false });
  assert.equal(/\x1b\[/.test(failPlain), false);
  assert.match(failPlain, /\[FAIL\] inv-cli-help \(command, hard\)/);
  assert.match(failPlain, /- stdout differs from golden/);
  assert.match(failPlain, /repro: vibecode-anything verify --target 'node cli\.js' --id inv-cli-help/);
  assert.match(failPlain, /JSON Path Diff:/);
  assert.match(failPlain, /\$\.version: expected "2\.0", got "1\.0"/);
  assert.match(failPlain, /Unified Diff:/);
  assert.match(failPlain, /@@ -1,3 \+1,3 @@/);
  assert.match(failPlain, /-Version: 2\.0/);
  assert.match(failPlain, /\+Version: 1\.0/);

  const failColored = formatPrettyDiff(failing, { color: true });
  assert.ok(failColored.includes("\x1b[36m@@ -1,3 +1,3 @@\x1b[0m"), "hunk header should be cyan");
  assert.ok(failColored.includes("\x1b[31m-Version: 2.0\x1b[0m"), "removed line should be red");
  assert.ok(failColored.includes("\x1b[32m+Version: 1.0\x1b[0m"), "added line should be green");

  // Cap large unified diffs so terminal output never floods
  const hugeUnified = Array.from({ length: 80 }, (_, idx) => `+line-${idx + 1}`).join("\n");
  const capped = formatPrettyDiff(
    { ...failing, diff: { unified: hugeUnified } },
    { color: false }
  );
  assert.match(capped, /\+line-1/);
  assert.equal(capped.includes("+line-80"), false, "excess diff lines must be truncated");
  assert.match(capped, /\.\.\. \(\d+ more diff line\(s\) truncated\)/);
});

test("formatPrettyDiff renders full ParityReport diff and strictly redacts holdouts, vault paths, headers, cookies, API keys, and query tokens", () => {
  const report = makeBaseReport({
    hard: { passed: 1, failed: 2, skipped: 0, evaluated: 3, total: 3, parity: 1 / 3 },
    soft: { passed: 0, warned: 1, failed: 0, skipped: 0, evaluated: 1, total: 1, meanScore: 0.72, parity: 1 },
    compositeScore: 0.45,
    gate: { passed: false, status: "fail", exitCode: 1, reasons: ["Hard parity failed"] },
    results: [
      {
        id: "inv-ok",
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1
      },
      {
        id: "inv-holdout-secret",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["Holdout failed reading C:\\Users\\dev\\.vibecode-vault\\holdouts-deadbeef.json"],
        repro: "node app.js --secret-flag=HOLDOUT_REPRO_LEAK",
        diff: {
          unified: "@@ -1 +1 @@\n-HOLDOUT_EXPECTED_SECRET\n+wrong",
          jsonPaths: [{ path: "$.secret", expected: "HOLDOUT_JSON_SECRET", actual: "x" }]
        },
        metrics: { redacted: true }
      },
      {
        id: "inv-api-secrets",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "Request to https://alice:hunter2@api.example.test/v1/me?token=QUERY_SECRET_TOK&api_key=QUERY_API_KEY_999&limit=5 failed",
          "Vault error at /home/ci/.vibecode-vault/holdouts-1234abcd.json"
        ],
        repro:
          "curl -H 'Authorization: Bearer SUPER_SECRET_JWT_123' -H 'Cookie: sid=COOKIE_SECRET_XYZ; csrf=abc' -H 'X-Api-Key: HEADER_API_KEY_777' https://api.example.test/v1/me?access_token=ACC_TOK_888",
        diff: {
          goldenStdout: {
            unified: [
              "@@ -1,4 +1,4 @@",
              "-Authorization: Bearer DIFF_BEARER_SECRET",
              "+Cookie: session=DIFF_COOKIE_SECRET",
              "-X-Api-Key: DIFF_API_KEY_SECRET",
              "+GET https://api.example.test/data?token=DIFF_QUERY_TOKEN&limit=10",
              "-/tmp/proj/.vibecode-vault/holdouts.json"
            ].join("\n")
          },
          jsonPaths: [
            {
              path: "$.auth",
              expected: "Bearer JSONPATH_BEARER_SECRET",
              actual: "https://api.example.test/cb?api_key=JSONPATH_QUERY_KEY"
            }
          ],
          headers: {
            authorization: "Bearer HEADER_OBJ_SECRET",
            "set-cookie": "sid=OBJ_COOKIE_SECRET"
          }
        }
      },
      {
        id: "inv-soft-warn",
        type: "image_perceptual",
        severity: "soft",
        status: "warn",
        score: 0.72,
        failures: ["SSIM 0.72 < 0.85"]
      }
    ]
  });

  const out = formatPrettyDiff(report, { color: false });
  assert.equal(/\x1b\[/.test(out), false);
  assert.match(out, /\[FAIL\] Parity Diff \(1\/3 hard passed, 33\.3%\)/);
  assert.match(out, /Issues \(3\):/);
  assert.equal(out.includes("inv-ok"), false, "passing invariants should not be listed in full report diff");
  assert.match(out, /\[FAIL\] inv-holdout-secret \(command, hard\) \[holdout redacted\]/);
  assert.match(out, /\[WARN\] inv-soft-warn \(image_perceptual, soft\)/);
  assert.match(out, /limit=5/);
  assert.match(out, /limit=10/);

  // Strict zero-leak checks
  const forbiddenSecrets = [
    "HOLDOUT_REPRO_LEAK",
    "HOLDOUT_EXPECTED_SECRET",
    "HOLDOUT_JSON_SECRET",
    "holdouts-deadbeef.json",
    "holdouts-1234abcd.json",
    ".vibecode-vault",
    "hunter2",
    "QUERY_SECRET_TOK",
    "QUERY_API_KEY_999",
    "SUPER_SECRET_JWT_123",
    "COOKIE_SECRET_XYZ",
    "HEADER_API_KEY_777",
    "ACC_TOK_888",
    "DIFF_BEARER_SECRET",
    "DIFF_COOKIE_SECRET",
    "DIFF_API_KEY_SECRET",
    "DIFF_QUERY_TOKEN",
    "JSONPATH_BEARER_SECRET",
    "JSONPATH_QUERY_KEY",
    "HEADER_OBJ_SECRET",
    "OBJ_COOKIE_SECRET"
  ];
  for (const secret of forbiddenSecrets) {
    assert.equal(out.includes(secret), false, `Secret leaked in formatPrettyDiff output: ${secret}`);
  }
  assert.match(out, /\[REDACTED\]/);
  assert.match(out, /\[REDACTED_VAULT\]/);

  // Single redacted holdout check as well
  const singleHoldout = formatPrettyDiff(report.results[1], { color: false });
  assert.match(singleHoldout, /\[FAIL\] inv-holdout-secret \(command, hard\) \[holdout redacted\]/);
  assert.equal(singleHoldout.includes("HOLDOUT_EXPECTED_SECRET"), false);
  assert.equal(singleHoldout.includes("HOLDOUT_REPRO_LEAK"), false);
  assert.equal(singleHoldout.includes("holdouts-deadbeef.json"), false);

  // All-passing report diff check
  const cleanReportDiff = formatPrettyDiff(makeBaseReport(), { color: false });
  assert.match(cleanReportDiff, /\[PASS\] Parity Diff/);
  assert.match(cleanReportDiff, /No failing or warning invariants\./);
});
