import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  renderJunitXml,
  renderSarifReport,
  writeJunitXml,
  writeSarifReport
} from "../dist/core/ci-formats.js";
import { redactHoldoutResult, scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { Invariant, InvariantResult, ParityReport } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeContract() {
  return makeDefaultContract({
    name: "gron-clone",
    domain: "cli",
    source: "node ./ref.mjs"
  });
}

function assertWellFormedJunitXml(xml: string): void {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  assert.ok(xml.endsWith("</testsuites>\n"));
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(xml), false, "XML must contain zero invalid control chars");
  assert.equal(xml.includes("]]>"), false, "XML must never contain unescaped ]]>");
  assert.equal(/<script\b/i.test(xml), false, "XML must never contain unescaped <script>");

  assert.equal((xml.match(/<testsuites\b/g) ?? []).length, 1);
  assert.equal((xml.match(/<\/testsuites>/g) ?? []).length, 1);
  assert.equal((xml.match(/<testsuite\b/g) ?? []).length, 1);
  assert.equal((xml.match(/<\/testsuite>/g) ?? []).length, 1);

  // Verify every non-self-closing <testcase ...> has a matching </testcase>
  const allTestcases = xml.match(/<testcase\b[^>]*>/g) ?? [];
  const selfClosingTestcases = xml.match(/<testcase\b[^>]*\/>/g) ?? [];
  const closingTestcases = xml.match(/<\/testcase>/g) ?? [];
  assert.equal(allTestcases.length - selfClosingTestcases.length, closingTestcases.length);

  // Verify attribute counts on <testsuite> match actual emitted elements
  const suiteMatch = xml.match(
    /<testsuite name="[^"]*" tests="(\d+)" failures="(\d+)" errors="(\d+)" skipped="(\d+)" time="(\d+\.\d{3})" timestamp="[^"]+">/
  );
  assert.ok(suiteMatch, "Expected valid <testsuite> header with numeric counts, 3-decimal time, and timestamp");
  const [, testsStr, failuresStr, errorsStr, skippedStr] = suiteMatch;
  assert.equal(Number(testsStr), allTestcases.length);
  assert.equal(Number(failuresStr), (xml.match(/<failure\b/g) ?? []).length);
  assert.equal(Number(errorsStr), (xml.match(/<error\b/g) ?? []).length);
  assert.equal(Number(skippedStr), (xml.match(/<skipped\b/g) ?? []).length);
}

interface ParsedSarifLog {
  $schema: string;
  version: string;
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: Array<{
          id: string;
          shortDescription: { text: string };
          defaultConfiguration: { level: string };
          properties: Record<string, unknown>;
        }>;
      };
    };
    invocations: Array<{ executionSuccessful: boolean; endTimeUtc?: string }>;
    results: Array<{
      ruleId: string;
      level: string;
      message: { text: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: { uri: string; uriBaseId?: string };
        };
      }>;
      properties: Record<string, unknown>;
    }>;
    properties?: Record<string, unknown>;
  }>;
}

function parseSarif(sarifJson: string): ParsedSarifLog {
  assert.ok(sarifJson.endsWith("\n"), "SARIF output must end with trailing newline");
  assert.ok(sarifJson.includes('\n  "$schema":'), "SARIF output must be pretty 2-space formatted");
  const parsed = JSON.parse(sarifJson) as ParsedSarifLog;
  assert.equal(parsed.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
  assert.equal(parsed.version, "2.1.0");
  assert.equal(parsed.runs.length, 1);
  assert.equal(parsed.runs[0].tool.driver.name, "vibecode-anything");
  assert.equal(
    parsed.runs[0].tool.driver.informationUri,
    "https://github.com/nguyenthanhthe/vibecode-anything"
  );
  assert.equal(parsed.runs[0].invocations.length, 1);

  // Every result.ruleId must reference a unique rule in tool.driver.rules
  const ruleIds = parsed.runs[0].tool.driver.rules.map((r) => r.id);
  assert.equal(new Set(ruleIds).size, ruleIds.length, "SARIF rules must be unique");
  for (const res of parsed.runs[0].results) {
    assert.ok(ruleIds.includes(res.ruleId), `Result ruleId ${res.ruleId} must exist in driver.rules`);
  }
  return parsed;
}

test("renderSarifReport and renderJunitXml handle all gate states: pass, pass_with_warnings, fail, incomplete, and anti-cheat suspected", () => {
  const contract = makeContract();

  // 1. pass
  const passReport = scoreReport(contract, [
    { id: "inv-cli-1", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 12 },
    { id: "inv-http-1", type: "http", severity: "hard", status: "pass", score: 1, durationMs: 138 }
  ]);
  assert.equal(passReport.gate.status, "pass");

  const passSarif = parseSarif(
    renderSarifReport(passReport, {
      contractName: "demo-cli",
      target: "src/cli.ts",
      toolVersion: "0.4.1",
      uriBaseId: "SRCROOT"
    })
  );
  assert.equal(passSarif.runs[0].tool.driver.version, "0.4.1");
  assert.equal(passSarif.runs[0].invocations[0].executionSuccessful, true);
  assert.equal(passSarif.runs[0].tool.driver.rules.length, 0);
  assert.equal(passSarif.runs[0].results.length, 0);
  assert.equal(passSarif.runs[0].properties?.contractName, "demo-cli");
  assert.equal(passSarif.runs[0].properties?.gateStatus, "pass");

  const passJunit = renderJunitXml(passReport, { suiteName: "demo-cli", target: "node ./cand.mjs" });
  assertWellFormedJunitXml(passJunit);
  assert.ok(passJunit.includes('tests="2" failures="0" errors="0" skipped="0" time="0.150"'));
  assert.ok(passJunit.includes('<testcase classname="vibecode.command" name="inv-cli-1" time="0.012"/>'));
  assert.ok(passJunit.includes('<testcase classname="vibecode.http" name="inv-http-1" time="0.138"/>'));

  // 2. pass_with_warnings
  const warnReport = scoreReport(contract, [
    { id: "inv-hard-ok", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 10 },
    {
      id: "inv-soft-warn",
      type: "image_perceptual",
      severity: "soft",
      status: "warn",
      score: 0.82,
      durationMs: 245,
      failures: ["SSIM 0.82 below preferred 0.90"],
      repro: "node ./render.mjs --out /tmp/cand.png"
    }
  ]);
  assert.equal(warnReport.gate.status, "pass_with_warnings");

  const warnSarif = parseSarif(renderSarifReport(warnReport, { target: "src/render.ts", uriBaseId: "SRCROOT" }));
  assert.equal(warnSarif.runs[0].invocations[0].executionSuccessful, true);
  assert.equal(warnSarif.runs[0].tool.driver.rules.length, 1);
  assert.equal(warnSarif.runs[0].tool.driver.rules[0].id, "vibecode/inv-soft-warn");
  assert.deepEqual(
    (warnSarif.runs[0].tool.driver.rules[0].properties.tags as string[]).includes("vibecode/image_perceptual"),
    true
  );
  assert.equal(warnSarif.runs[0].results.length, 1);
  assert.equal(warnSarif.runs[0].results[0].level, "warning");
  assert.ok(warnSarif.runs[0].results[0].message.text.includes("SSIM 0.82 below preferred 0.90"));
  assert.ok(warnSarif.runs[0].results[0].message.text.includes("Repro: node ./render.mjs --out /tmp/cand.png"));
  assert.equal(warnSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "src/render.ts");
  assert.equal(warnSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uriBaseId, "SRCROOT");
  assert.deepEqual(warnSarif.runs[0].results[0].properties, {
    invariantId: "inv-soft-warn",
    invariantType: "image_perceptual",
    severity: "soft",
    status: "warn",
    score: 0.82,
    redacted: false
  });

  const warnJunit = renderJunitXml(warnReport);
  assertWellFormedJunitXml(warnJunit);
  assert.ok(warnJunit.includes('tests="2" failures="0" errors="0" skipped="0" time="0.255"'));
  assert.ok(warnJunit.includes("<system-out>SSIM 0.82 below preferred 0.90"));

  // 3. fail (hard fail + soft fail + error + anti-cheat suspected)
  const failReport = scoreReport(
    contract,
    [
      { id: "inv-ok", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 5 },
      {
        id: "inv-hard-fail",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        durationMs: 42,
        failures: ["exit code 1 != 0"],
        repro: "node ./candidate.mjs --json"
      },
      {
        id: "inv-soft-fail",
        type: "image_layout",
        severity: "soft",
        status: "fail",
        score: 0.4,
        durationMs: 100,
        failures: ["layout IoU 0.40 < 0.75"]
      },
      {
        id: "inv-err",
        type: "web_route",
        severity: "hard",
        status: "error",
        score: 0,
        durationMs: 300,
        reason: "Navigation timeout exceeded"
      },
      {
        id: "inv-skip",
        type: "video_timeline",
        severity: "soft",
        status: "skipped",
        score: 0,
        reason: "ffmpeg missing"
      }
    ],
    {
      antiCheat: {
        status: "suspected",
        reasons: ["Candidate process invoked reference binary directly"]
      }
    }
  );
  assert.equal(failReport.gate.status, "fail");

  const failSarif = parseSarif(renderSarifReport(failReport));
  assert.equal(failSarif.runs[0].invocations[0].executionSuccessful, false);
  assert.equal(failSarif.runs[0].tool.driver.version, "0.4.0");
  // 3 failing/errored invariants + 1 anti-cheat = 4 results & 4 unique rules
  assert.equal(failSarif.runs[0].results.length, 4);
  assert.equal(failSarif.runs[0].tool.driver.rules.length, 4);

  const byRule = new Map(failSarif.runs[0].results.map((r) => [r.ruleId, r]));
  assert.equal(byRule.get("vibecode/inv-hard-fail")?.level, "error");
  assert.equal(byRule.get("vibecode/inv-soft-fail")?.level, "warning");
  assert.equal(byRule.get("vibecode/inv-err")?.level, "error");
  assert.equal(byRule.get("vibecode/anti-cheat")?.level, "error");
  assert.equal(
    byRule.get("vibecode/anti-cheat")?.message.text,
    "Candidate process invoked reference binary directly"
  );
  // Default artifactLocation falls back to .vibecode/contract.json when target omitted
  assert.equal(
    byRule.get("vibecode/inv-hard-fail")?.locations[0].physicalLocation.artifactLocation.uri,
    ".vibecode/contract.json"
  );

  const failJunit = renderJunitXml(failReport, { suiteName: "full-suite" });
  assertWellFormedJunitXml(failJunit);
  // 5 invariants + 1 anti-cheat = 6 tests; 2 fail + 1 anti-cheat = 3 failures; 1 error; 1 skipped; 447ms = 0.447s
  assert.ok(failJunit.includes('tests="6" failures="3" errors="1" skipped="1" time="0.447"'));
  assert.ok(failJunit.includes('<testcase classname="vibecode.command" name="inv-ok" time="0.005"/>'));
  assert.ok(failJunit.includes('<failure message="exit code 1 != 0" type="hard:command">'));
  assert.ok(failJunit.includes('<error message="Navigation timeout exceeded" type="hard:web_route">'));
  assert.ok(failJunit.includes('<skipped message="ffmpeg missing"/>'));
  assert.ok(failJunit.includes('<testcase classname="vibecode.antiCheat" name="anti-cheat-gate" time="0.000">'));
  assert.ok(failJunit.includes("Candidate process invoked reference binary directly"));

  // 4. incomplete
  const incompleteReport = scoreReport(contract, [
    { id: "inv-skip-only", type: "web_route", severity: "hard", status: "skipped", score: 0, reason: "playwright missing" }
  ]);
  assert.equal(incompleteReport.gate.status, "incomplete");

  const incompleteSarif = parseSarif(renderSarifReport(incompleteReport));
  assert.equal(incompleteSarif.runs[0].invocations[0].executionSuccessful, false);
  assert.equal(incompleteSarif.runs[0].results.length, 0);
  assert.equal(incompleteSarif.runs[0].properties?.gateStatus, "incomplete");

  const incompleteJunit = renderJunitXml(incompleteReport);
  assertWellFormedJunitXml(incompleteJunit);
  assert.ok(incompleteJunit.includes('tests="1" failures="0" errors="0" skipped="1" time="0.000"'));

  // 5. empty results (incomplete) + vault-path target fallback in SARIF
  const emptyReport = scoreReport(contract, []);
  const emptySarif = parseSarif(
    renderSarifReport(emptyReport, { target: "/home/ci/.vibecode-vault/abc123/holdouts.json" })
  );
  assert.equal(emptySarif.runs[0].invocations[0].executionSuccessful, false);
  assert.equal(emptySarif.runs[0].results.length, 0);
  const emptyJunit = renderJunitXml(emptyReport);
  assertWellFormedJunitXml(emptyJunit);
  assert.ok(emptyJunit.includes('tests="0" failures="0" errors="0" skipped="0" time="0.000"'));
});

test("renderSarifReport deduplicates rules when duplicate invariant IDs appear", () => {
  const contract = makeContract();
  const report = scoreReport(contract, [
    { id: "dup-id", type: "command", severity: "hard", status: "fail", score: 0, failures: ["first failure"] },
    { id: "dup-id", type: "command", severity: "hard", status: "fail", score: 0, failures: ["second failure"] }
  ]);

  const sarif = parseSarif(renderSarifReport(report));
  assert.equal(sarif.runs[0].tool.driver.rules.length, 1);
  assert.equal(sarif.runs[0].results.length, 2);
});

test("renderSarifReport and renderJunitXml safely fuzz XML metacharacters, <script>, ]]>&\"', and control chars", () => {
  const contract = makeContract();
  const payload = `<script>alert("xss")</script> ]]>&"' \x00\x07\x1b[31mred\x1b[0m`;

  const report: ParityReport = {
    ...scoreReport(
      contract,
      [
        {
          id: `inv-${payload}`,
          type: "command",
          severity: "hard",
          status: "fail",
          score: Number.NaN,
          durationMs: Number.NaN,
          failures: [`Mismatch: ${payload}`],
          repro: `node ./cand.mjs --arg '${payload}'`
        },
        {
          id: "inv-warn-fuzz",
          type: "image_perceptual",
          severity: "soft",
          status: "warn",
          score: 0.7,
          durationMs: -15,
          failures: [`Warn: ${payload}`]
        },
        {
          id: "inv-skip-fuzz",
          type: "web_route",
          severity: "soft",
          status: "skipped",
          score: 0,
          reason: `Skip: ${payload}`
        }
      ],
      {
        antiCheat: {
          status: "suspected",
          reasons: [`Cheat: ${payload}`]
        }
      }
    ),
    compositeScore: Number.NaN
  };

  // JUnit XML must remain strictly well-formed XML 1.0
  const junit = renderJunitXml(report, {
    suiteName: `suite-${payload}`,
    target: `target-${payload}`
  });
  assertWellFormedJunitXml(junit);
  assert.ok(junit.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
  assert.ok(junit.includes("]]&gt;&amp;&quot;&apos;"));
  assert.equal(junit.includes("\x00"), false);
  assert.equal(junit.includes("\x07"), false);
  assert.equal(junit.includes("\x1b"), false);

  // SARIF JSON must parse cleanly and strip control chars
  const sarifRaw = renderSarifReport(report, {
    contractName: `contract-${payload}`,
    target: `target-${payload}`,
    toolVersion: `0.4.0\x00\x07\x1b`
  });
  const sarif = parseSarif(sarifRaw);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(sarifRaw), false);
  assert.equal(sarif.runs[0].tool.driver.version, "0.4.0");
  assert.equal(sarif.runs[0].results[0].properties.score, 0);
  assert.equal(sarif.runs[0].properties?.compositeScore, 0);
});

test("renderSarifReport and renderJunitXml leak ZERO holdout details, vault paths, auth headers, cookies, API keys, or URL secrets", () => {
  const contract = makeContract();

  const holdoutInv: Invariant = {
    id: "inv-holdout-secret",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "HIDDEN_HOLDOUT_DESCRIPTION_DO_NOT_LEAK",
    tags: [],
    holdout: true,
    holdoutHint: "edge-case exit code handling",
    input: { args: ["--secret-flag-999"] },
    expected: { exitCode: 2, goldenStdout: "TOP_SECRET_GOLDEN_VALUE_777" },
    tolerance: {}
  };

  const rawHoldoutOutcome: InvariantResult = {
    id: holdoutInv.id,
    type: holdoutInv.type,
    severity: holdoutInv.severity,
    status: "fail",
    score: 0,
    durationMs: 18,
    failures: ["expected TOP_SECRET_GOLDEN_VALUE_777"],
    reason: "RAW_HOLDOUT_REASON_SHOULD_NOT_APPEAR",
    diff: { goldenStdout: { unified: "-TOP_SECRET_GOLDEN_VALUE_777\n+actual" } },
    repro: "node ./cand.mjs --secret-flag-999"
  };

  const redactedHoldout = redactHoldoutResult(holdoutInv, rawHoldoutOutcome, false);

  const adversarialHoldout: InvariantResult = {
    id: "inv-holdout-vault-leak",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    durationMs: 25,
    failures: [
      "Failed loading C:\\Users\\Admin\\.vibecode-vault\\a1b2c3d4\\holdouts.json expected SECRET_HOLDOUT_BODY_42"
    ],
    reason: "SECRET_REASON_SHOULD_NEVER_LEAK",
    diff: { expected: "SECRET_DIFF_PAYLOAD_99" },
    repro: "curl -H 'Authorization: Bearer HOLDOUT_BEARER_XYZ' https://secret.local/private?token=HOLDOUT_URL_TOK",
    metrics: { redacted: true }
  };

  const unredactedHoldout = {
    id: "inv-holdout-unredacted",
    type: "command",
    severity: "hard",
    status: "error",
    score: 0,
    durationMs: 11,
    holdout: true,
    failures: ["expected UNREDACTED_HOLDOUT_SECRET_888"],
    repro: "node ./cand.mjs --unredacted-secret-arg"
  } as InvariantResult;

  const skippedHoldout: InvariantResult = {
    id: "inv-holdout-skipped",
    type: "web_route",
    severity: "hard",
    status: "skipped",
    score: 0,
    reason: "Skipped /home/ci/.vibecode-vault/beef01/holdouts-deadbeef.json SECRET_SKIP_PAYLOAD_33",
    metrics: { redacted: true }
  };

  const visibleWithSecrets: InvariantResult = {
    id: "inv-api-auth",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    durationMs: 73,
    failures: [
      "Failed reading /home/ci/.vibecode-vault/deadbeef/holdouts-a1b2c3.json with Set-Cookie: session=SECRET_SET_COOKIE_11; HttpOnly and Cookie: sid=SECRET_COOKIE_22; theme=dark"
    ],
    repro:
      'curl -H "Authorization: Bearer SECRET_BEARER_JWT_12345" -H "X-Api-Key: SECRET_X_API_KEY_67890" -H "X-Auth-Token: SECRET_X_AUTH_TOKEN_444" -H "Cookie: sid=SECRET_COOKIE_33" "https://user:SECRET_URL_PASS@api.example.com/v1/items?token=SECRET_QUERY_TOKEN_555&access_token=SECRET_ACCESS_TOK_666&api_key=SECRET_QUERY_APIKEY_777&jwt=SECRET_JWT_888&secret=SECRET_PARAM_999&password=SECRET_PASSWORD_101&session_id=SECRET_SESS_202&page=1"'
  };

  const report = scoreReport(
    contract,
    [redactedHoldout, adversarialHoldout, unredactedHoldout, skippedHoldout, visibleWithSecrets],
    {
      antiCheat: {
        status: "suspected",
        reasons: [
          "Accessed /tmp/work/.vibecode-vault/abc123/holdouts.json with Bearer SECRET_ANTICHEAT_TOK and X-Auth-Token: SECRET_ANTICHEAT_XAUTH"
        ]
      }
    }
  );

  const sarifRaw = renderSarifReport(report, {
    contractName: "api-clone",
    target: "https://admin:SECRET_TARGET_PASS@api.example.com?token=SECRET_TARGET_TOK"
  });
  const sarif = parseSarif(sarifRaw);

  // Vault-path target in SARIF must fall back safely to .vibecode/contract.json
  const vaultTargetSarif = parseSarif(
    renderSarifReport(report, {
      target: "C:\\Users\\Admin\\.vibecode-vault\\a1b2c3d4\\holdouts.json"
    })
  );
  assert.equal(
    vaultTargetSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ".vibecode/contract.json"
  );

  const junitRaw = renderJunitXml(report, {
    suiteName: "api-clone",
    target: "https://admin:SECRET_TARGET_PASS@api.example.com?token=SECRET_TARGET_TOK"
  });
  assertWellFormedJunitXml(junitRaw);

  // Verify safe holdout hint IS preserved cleanly and redacted flag is true
  const holdoutSarifRes = sarif.runs[0].results.find((r) => r.ruleId === "vibecode/inv-holdout-secret");
  assert.ok(holdoutSarifRes);
  assert.equal(holdoutSarifRes.message.text, "edge-case exit code handling");
  assert.equal(holdoutSarifRes.properties.redacted, true);

  const vaultLeakSarifRes = sarif.runs[0].results.find((r) => r.ruleId === "vibecode/inv-holdout-vault-leak");
  assert.ok(vaultLeakSarifRes);
  assert.equal(vaultLeakSarifRes.message.text, "Holdout invariant failed (expected details redacted)");
  assert.equal(vaultLeakSarifRes.properties.redacted, true);

  const unredactedSarifRes = sarif.runs[0].results.find((r) => r.ruleId === "vibecode/inv-holdout-unredacted");
  assert.ok(unredactedSarifRes);
  assert.equal(unredactedSarifRes.message.text, "Holdout invariant failed (expected details redacted)");
  assert.equal(unredactedSarifRes.properties.redacted, true);

  // Safe non-secret parts of visible repro remain usable
  assert.ok(sarifRaw.includes("api.example.com/v1/items?token=[REDACTED]&access_token=[REDACTED]&api_key=[REDACTED]&jwt=[REDACTED]&secret=[REDACTED]&password=[REDACTED]&session_id=[REDACTED]&page=1"));
  assert.ok(junitRaw.includes("edge-case exit code handling"));
  assert.ok(junitRaw.includes("Holdout invariant skipped (details redacted)"));

  const forbiddenSecrets = [
    "TOP_SECRET_GOLDEN_VALUE_777",
    "HIDDEN_HOLDOUT_DESCRIPTION_DO_NOT_LEAK",
    "RAW_HOLDOUT_REASON_SHOULD_NOT_APPEAR",
    "--secret-flag-999",
    "SECRET_HOLDOUT_BODY_42",
    "SECRET_REASON_SHOULD_NEVER_LEAK",
    "SECRET_DIFF_PAYLOAD_99",
    "HOLDOUT_BEARER_XYZ",
    "HOLDOUT_URL_TOK",
    "UNREDACTED_HOLDOUT_SECRET_888",
    "--unredacted-secret-arg",
    "SECRET_SKIP_PAYLOAD_33",
    ".vibecode-vault",
    "holdouts.json",
    "holdouts-deadbeef.json",
    "holdouts-a1b2c3.json",
    "SECRET_SET_COOKIE_11",
    "SECRET_COOKIE_22",
    "SECRET_COOKIE_33",
    "SECRET_BEARER_JWT_12345",
    "SECRET_X_API_KEY_67890",
    "SECRET_X_AUTH_TOKEN_444",
    "SECRET_URL_PASS",
    "SECRET_QUERY_TOKEN_555",
    "SECRET_ACCESS_TOK_666",
    "SECRET_QUERY_APIKEY_777",
    "SECRET_JWT_888",
    "SECRET_PARAM_999",
    "SECRET_PASSWORD_101",
    "SECRET_SESS_202",
    "SECRET_ANTICHEAT_TOK",
    "SECRET_ANTICHEAT_XAUTH",
    "SECRET_TARGET_PASS",
    "SECRET_TARGET_TOK"
  ];

  for (const secret of forbiddenSecrets) {
    assert.equal(sarifRaw.includes(secret), false, `SARIF output must never leak "${secret}"`);
    assert.equal(junitRaw.includes(secret), false, `JUnit XML output must never leak "${secret}"`);
  }
});

test("writeSarifReport and writeJunitXml create parent dirs, write atomically, and overwrite cleanly", () => {
  const tmpDir = makeTempDir("vibecode-ci-formats-");
  try {
    const contract = makeContract();
    const passReport = scoreReport(contract, [
      { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 12 }
    ]);
    const failReport = scoreReport(contract, [
      { id: "inv-1", type: "command", severity: "hard", status: "fail", score: 0, durationMs: 34, failures: ["exit 1 != 0"] }
    ]);

    const sarifOut = path.join(tmpDir, "nested", "ci", "results.sarif");
    const junitOut = path.join(tmpDir, "nested", "ci", "junit.xml");

    const writtenSarif = writeSarifReport(passReport, sarifOut, { contractName: "demo", target: "src/app.ts" });
    const writtenJunit = writeJunitXml(passReport, junitOut, { suiteName: "demo", target: "src/app.ts" });

    assert.equal(writtenSarif, path.resolve(sarifOut));
    assert.equal(writtenJunit, path.resolve(junitOut));
    assert.equal(fs.existsSync(writtenSarif), true);
    assert.equal(fs.existsSync(writtenJunit), true);
    assert.equal(fs.existsSync(`${writtenSarif}.tmp`), false);
    assert.equal(fs.existsSync(`${writtenJunit}.tmp`), false);

    assert.equal(
      fs.readFileSync(writtenSarif, "utf8"),
      renderSarifReport(passReport, { contractName: "demo", target: "src/app.ts" })
    );
    assert.equal(
      fs.readFileSync(writtenJunit, "utf8"),
      renderJunitXml(passReport, { suiteName: "demo", target: "src/app.ts" })
    );

    // Atomic overwrite leaves zero .tmp files and updates disk content cleanly
    writeSarifReport(failReport, sarifOut, { contractName: "demo", target: "src/app.ts" });
    writeJunitXml(failReport, junitOut, { suiteName: "demo", target: "src/app.ts" });

    assert.equal(fs.existsSync(`${writtenSarif}.tmp`), false);
    assert.equal(fs.existsSync(`${writtenJunit}.tmp`), false);

    const overwrittenSarif = parseSarif(fs.readFileSync(writtenSarif, "utf8"));
    assert.equal(overwrittenSarif.runs[0].invocations[0].executionSuccessful, false);
    assert.equal(overwrittenSarif.runs[0].results.length, 1);

    const overwrittenJunit = fs.readFileSync(writtenJunit, "utf8");
    assertWellFormedJunitXml(overwrittenJunit);
    assert.ok(overwrittenJunit.includes('failures="1"'));
    assert.ok(overwrittenJunit.includes('time="0.034"'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
});
