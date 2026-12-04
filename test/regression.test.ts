import test from "node:test";
import assert from "node:assert/strict";
import {
  compareReports,
  formatPrettyRegression,
  renderRegressionMarkdown,
  type ReportRegressionResult
} from "../dist/core/regression.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { AntiCheatReport, InvariantResult, ParityReport } from "../dist/core/types.js";

function makeContract() {
  return makeDefaultContract({
    name: "regression-fixture",
    domain: "cli",
    source: "node ./ref.mjs"
  });
}

function buildReport(
  results: InvariantResult[],
  options: { strict?: boolean; antiCheat?: AntiCheatReport } = {}
): ParityReport {
  return scoreReport(makeContract(), results, options);
}

test("compareReports detects pass -> fail regression with negative deltas and newlyBroken details", () => {
  const baseline = buildReport([
    { id: "inv-hard-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-hard-2", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const current = buildReport([
    { id: "inv-hard-1", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-hard-2",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["exitCode expected 0, got 1"]
    }
  ]);

  const diff = compareReports(baseline, current);

  assert.equal(diff.ok, false);
  assert.equal(diff.regressed, true);
  assert.equal(diff.improved, false);
  assert.equal(diff.gateBefore, "pass");
  assert.equal(diff.gateAfter, "fail");
  assert.equal(diff.gateChanged, true);
  assert.equal(diff.hardParityBefore, 1);
  assert.equal(diff.hardParityAfter, 0.5);
  assert.equal(diff.hardParityDelta, -0.5);
  assert.equal(diff.compositeScoreBefore, 1);
  assert.equal(diff.compositeScoreAfter, 0.5);
  assert.equal(diff.compositeScoreDelta, -0.5);
  assert.deepEqual(diff.stillPassing, ["inv-hard-1"]);
  assert.equal(diff.newlyBroken.length, 1);
  assert.deepEqual(diff.newlyBroken[0], {
    id: "inv-hard-2",
    severity: "hard",
    beforeStatus: "pass",
    afterStatus: "fail",
    beforeScore: 1,
    afterScore: 0,
    failures: ["exitCode expected 0, got 1"]
  });
  assert.deepEqual(diff.newlyFixed, []);
  assert.deepEqual(diff.stillFailing, []);
  assert.deepEqual(diff.addedInvariants, []);
  assert.deepEqual(diff.removedInvariants, []);
  assert.match(diff.summary, /^Regression detected:/);
  assert.match(diff.summary, /gate pass -> fail/);
  assert.match(diff.summary, /1 newly broken/);
});

test("compareReports detects fail -> pass recovery as improved with newlyFixed populated", () => {
  const baseline = buildReport([
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-2",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["stdout mismatch"]
    },
    {
      id: "inv-3",
      type: "command",
      severity: "hard",
      status: "error",
      score: 0,
      failures: ["timeout"]
    }
  ]);
  const current = buildReport([
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-2", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-3",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["still broken"]
    }
  ]);

  const diff = compareReports(baseline, current);

  assert.equal(diff.ok, true);
  assert.equal(diff.regressed, false);
  assert.equal(diff.improved, true);
  assert.equal(diff.gateBefore, "fail");
  assert.equal(diff.gateAfter, "fail");
  assert.equal(diff.gateChanged, false);
  assert.ok(diff.hardParityDelta > 0);
  assert.ok(diff.compositeScoreDelta > 0);
  assert.deepEqual(diff.stillPassing, ["inv-1"]);
  assert.equal(diff.newlyBroken.length, 0);
  assert.equal(diff.newlyFixed.length, 1);
  assert.deepEqual(diff.newlyFixed[0], {
    id: "inv-2",
    severity: "hard",
    beforeStatus: "fail",
    afterStatus: "pass",
    beforeScore: 0,
    afterScore: 1
  });
  assert.equal(diff.stillFailing.length, 1);
  assert.equal(diff.stillFailing[0]?.id, "inv-3");
  assert.equal(diff.stillFailing[0]?.beforeStatus, "error");
  assert.equal(diff.stillFailing[0]?.afterStatus, "fail");
  assert.match(diff.summary, /^Improved:/);
  assert.match(diff.summary, /1 newly fixed/);
  assert.match(diff.summary, /1 still failing/);

  // Full recovery fail -> pass
  const allPass = buildReport([
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-2", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-3", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const fullRecovery = compareReports(baseline, allPass);
  assert.equal(fullRecovery.ok, true);
  assert.equal(fullRecovery.regressed, false);
  assert.equal(fullRecovery.improved, true);
  assert.equal(fullRecovery.gateBefore, "fail");
  assert.equal(fullRecovery.gateAfter, "pass");
  assert.equal(fullRecovery.gateChanged, true);
  assert.equal(fullRecovery.newlyFixed.length, 2);
  assert.equal(fullRecovery.stillFailing.length, 0);
});

test("compareReports reports unchanged pass cleanly (ok: true, regressed: false, improved: false)", () => {
  const baseline = buildReport([
    { id: "inv-a", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-b", type: "image_perceptual", severity: "soft", status: "pass", score: 0.95 }
  ]);
  const current = buildReport([
    { id: "inv-a", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-b", type: "image_perceptual", severity: "soft", status: "pass", score: 0.95 }
  ]);

  const diff = compareReports(baseline, current);

  assert.equal(diff.ok, true);
  assert.equal(diff.regressed, false);
  assert.equal(diff.improved, false);
  assert.equal(diff.gateBefore, "pass");
  assert.equal(diff.gateAfter, "pass");
  assert.equal(diff.gateChanged, false);
  assert.equal(diff.hardParityDelta, 0);
  assert.equal(diff.compositeScoreDelta, 0);
  assert.deepEqual(diff.stillPassing, ["inv-a", "inv-b"]);
  assert.deepEqual(diff.newlyBroken, []);
  assert.deepEqual(diff.newlyFixed, []);
  assert.deepEqual(diff.stillFailing, []);
  assert.match(diff.summary, /^No regression:/);
  assert.match(diff.summary, /gate pass \(unchanged\)/);

  const pretty = formatPrettyRegression(diff);
  assert.match(pretty, /\[NO REGRESSION\]/);
  assert.doesNotMatch(pretty, /\x1b\[/);

  const md = renderRegressionMarkdown(diff);
  assert.match(md, /### Vibecode Regression Comparison/);
  assert.match(md, /NO REGRESSION/);
});

test("compareReports strict mode promotes pass -> warn and pass -> pass_with_warnings to regression", () => {
  const baseline = buildReport([
    { id: "inv-hard", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-soft", type: "image_perceptual", severity: "soft", status: "pass", score: 0.96 }
  ]);
  const current = buildReport([
    { id: "inv-hard", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-soft",
      type: "image_perceptual",
      severity: "soft",
      status: "warn",
      score: 0.88,
      failures: ["SSIM dropped slightly from 0.96 to 0.88"]
    }
  ]);

  assert.equal(baseline.gate.status, "pass");
  assert.equal(current.gate.status, "pass_with_warnings");

  // Non-strict: pass -> warn is NOT a regression
  const lenientDiff = compareReports(baseline, current);
  assert.equal(lenientDiff.ok, true);
  assert.equal(lenientDiff.regressed, false);
  assert.equal(lenientDiff.improved, false);
  assert.equal(lenientDiff.newlyBroken.length, 0);
  assert.equal(lenientDiff.gateBefore, "pass");
  assert.equal(lenientDiff.gateAfter, "pass_with_warnings");
  assert.equal(lenientDiff.gateChanged, true);

  // Strict: pass -> warn IS a regression
  const strictDiff = compareReports(baseline, current, { strict: true });
  assert.equal(strictDiff.ok, false);
  assert.equal(strictDiff.regressed, true);
  assert.equal(strictDiff.improved, false);
  assert.equal(strictDiff.newlyBroken.length, 1);
  assert.equal(strictDiff.newlyBroken[0]?.id, "inv-soft");
  assert.equal(strictDiff.newlyBroken[0]?.beforeStatus, "pass");
  assert.equal(strictDiff.newlyBroken[0]?.afterStatus, "warn");
  assert.deepEqual(strictDiff.newlyBroken[0]?.failures, ["SSIM dropped slightly from 0.96 to 0.88"]);

  // Also test pass -> skipped is ALWAYS a regression even without strict
  const currentSkipped = buildReport([
    { id: "inv-hard", type: "command", severity: "hard", status: "skipped", score: 0 },
    { id: "inv-soft", type: "image_perceptual", severity: "soft", status: "pass", score: 0.96 }
  ]);
  const skippedDiff = compareReports(baseline, currentSkipped);
  assert.equal(skippedDiff.ok, false);
  assert.equal(skippedDiff.regressed, true);
  assert.equal(skippedDiff.newlyBroken.length, 1);
  assert.equal(skippedDiff.newlyBroken[0]?.id, "inv-hard");
  assert.equal(skippedDiff.newlyBroken[0]?.afterStatus, "skipped");
});

test("compareReports tracks added/removed invariants, failing added hard invariants, and anti-cheat degradation", () => {
  // 1. Added passing + removed invariant without regression
  const base1 = buildReport([
    { id: "inv-keep", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-old", type: "command", severity: "hard", status: "pass", score: 1 }
  ], { antiCheat: { status: "clean", reasons: [] } });

  const curr1 = buildReport([
    { id: "inv-keep", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-new", type: "command", severity: "hard", status: "pass", score: 1 }
  ], { antiCheat: { status: "clean", reasons: [] } });

  const diffAddedPassing = compareReports(base1, curr1);
  assert.equal(diffAddedPassing.ok, true);
  assert.equal(diffAddedPassing.regressed, false);
  assert.deepEqual(diffAddedPassing.stillPassing, ["inv-keep"]);
  assert.deepEqual(diffAddedPassing.addedInvariants, ["inv-new"]);
  assert.deepEqual(diffAddedPassing.removedInvariants, ["inv-old"]);
  assert.equal(diffAddedPassing.newlyBroken.length, 0);

  // 2. Added hard invariant that already fails -> regressed: true
  const currAddedFail = buildReport([
    { id: "inv-keep", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-new-broken",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["new invariant failed immediately"]
    }
  ], { antiCheat: { status: "clean", reasons: [] } });

  const diffAddedFail = compareReports(base1, currAddedFail);
  assert.equal(diffAddedFail.ok, false);
  assert.equal(diffAddedFail.regressed, true);
  assert.deepEqual(diffAddedFail.addedInvariants, ["inv-new-broken"]);
  assert.deepEqual(diffAddedFail.removedInvariants, ["inv-old"]);
  assert.equal(diffAddedFail.newlyBroken.length, 1);
  assert.equal(diffAddedFail.newlyBroken[0]?.id, "inv-new-broken");
  assert.equal(diffAddedFail.newlyBroken[0]?.beforeStatus, null);
  assert.equal(diffAddedFail.newlyBroken[0]?.beforeScore, null);
  assert.equal(diffAddedFail.newlyBroken[0]?.afterStatus, "fail");

  // 3. Anti-cheat degradation ("clean" -> "suspected") even if all invariants still pass
  const currAntiCheat: ParityReport = {
    ...curr1,
    antiCheat: { status: "suspected", reasons: ["Hardcoded lookup table detected"] }
  };
  const diffAntiCheat = compareReports(base1, currAntiCheat);
  assert.equal(diffAntiCheat.ok, false);
  assert.equal(diffAntiCheat.regressed, true);
  assert.equal(diffAntiCheat.improved, false);
  assert.match(diffAntiCheat.summary, /anti-cheat clean -> suspected/);
});

test("strict holdout & secret redaction holds across compareReports, formatPrettyRegression, and renderRegressionMarkdown", () => {
  const SECRET_HOLDOUT_ANSWER = "TOP_SECRET_EXPECTED_OUTPUT_999";
  const SECRET_VAULT_WIN = "C:\\repo\\.vibecode-vault\\holdouts-deadbeef.json";
  const SECRET_VAULT_POSIX = "/home/user/app/.vibecode-vault/holdouts.json";
  const SECRET_HOLDOUT_FILE = "holdouts-abcdef01.json";
  const SECRET_BASIC_PASS = "s3cr3tP4ssword!";
  const SECRET_QUERY_KEY = "sk_live_query_987654321";
  const SECRET_COOKIE = "session_cookie_val_xyz789";
  const SECRET_BEARER = "eyJhbGciOiJIUzI1NiJ9.superSecretPayload.sig999";
  const SECRET_HEADER_KEY = "my-internal-x-api-key-777";
  const SECRET_OPENAI_KEY = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx";

  const baseline = buildReport([
    {
      id: "holdout-hidden-1",
      type: "command",
      severity: "hard",
      status: "pass",
      score: 1,
      metrics: { redacted: true }
    },
    {
      id: "inv-api-leak",
      type: "http",
      severity: "hard",
      status: "pass",
      score: 1
    },
    {
      id: "inv-still-bad",
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`Cookie: ${SECRET_COOKIE}; HttpOnly`]
    }
  ]);

  const current = buildReport([
    {
      id: "holdout-hidden-1",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`Expected ${SECRET_HOLDOUT_ANSWER} from ${SECRET_VAULT_WIN}`],
      metrics: { redacted: true }
    },
    {
      id: "inv-api-leak",
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [
        `Request to https://admin:${SECRET_BASIC_PASS}@api.internal.test/v1?api_key=${SECRET_QUERY_KEY} failed`,
        `Headers Authorization: Bearer ${SECRET_BEARER} X-Api-Key: ${SECRET_HEADER_KEY}`,
        `Vault paths ${SECRET_VAULT_POSIX} and ${SECRET_HOLDOUT_FILE} and key ${SECRET_OPENAI_KEY}`
      ]
    },
    {
      id: "inv-still-bad",
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`Set-Cookie: sid=${SECRET_COOKIE}; Path=/; Secure`]
    }
  ]);

  const diff = compareReports(baseline, current);

  // Check compareReports output structure
  assert.equal(diff.regressed, true);
  assert.equal(diff.ok, false);
  const holdoutChange = diff.newlyBroken.find((c) => c.id === "holdout-hidden-1");
  assert.ok(holdoutChange);
  assert.equal(holdoutChange.redacted, true);
  assert.deepEqual(holdoutChange.failures, ["[REDACTED_HOLDOUT]"]);

  const apiChange = diff.newlyBroken.find((c) => c.id === "inv-api-leak");
  assert.ok(apiChange);
  assert.equal(apiChange.redacted, undefined);
  assert.ok(Array.isArray(apiChange.failures) && apiChange.failures.length === 3);

  const prettyNoColor = formatPrettyRegression(diff);
  const prettyNoColorExplicit = formatPrettyRegression(diff, { color: false });
  const prettyColor = formatPrettyRegression(diff, { color: true });
  const markdown = renderRegressionMarkdown(diff);

  // Zero ANSI codes when color is omitted or false
  assert.equal(prettyNoColor, prettyNoColorExplicit);
  assert.doesNotMatch(prettyNoColor, /\x1b\[/);
  assert.match(prettyNoColor, /\[REGRESSION\]/);
  assert.match(prettyNoColor, /Gate:\s+fail -> fail|Gate:\s+pass -> fail/);
  assert.match(prettyNoColor, /Hard Parity:/);
  assert.match(prettyNoColor, /Composite Score:/);
  assert.match(prettyNoColor, /Newly Broken \(2\):/);
  assert.match(prettyNoColor, /Still Failing \(1\):/);
  assert.match(prettyNoColor, /\[REDACTED_HOLDOUT\]/);
  assert.match(prettyNoColor, /Summary:/);

  // ANSI codes present when color: true
  assert.match(prettyColor, /\x1b\[/);
  assert.match(prettyColor, /\[REGRESSION\]/);

  // Markdown structure checks
  assert.match(markdown, /^### Vibecode Regression Comparison/m);
  assert.match(markdown, /REGRESSION/);
  assert.match(markdown, /\| Metric \| Baseline \| Current \| Delta \|/);
  assert.match(markdown, /#### Newly Broken \(2\)/);
  assert.match(markdown, /#### Still Failing \(1\)/);
  assert.match(markdown, /\[REDACTED_HOLDOUT\]/);

  // Ensure ZERO raw secrets or vault paths leak in ANY serialized output
  const allOutputs = [
    JSON.stringify(diff),
    prettyNoColor,
    prettyColor,
    markdown
  ];
  const forbiddenSecrets = [
    SECRET_HOLDOUT_ANSWER,
    SECRET_VAULT_WIN,
    SECRET_VAULT_POSIX,
    SECRET_HOLDOUT_FILE,
    ".vibecode-vault",
    "holdouts.json",
    "holdouts-deadbeef.json",
    SECRET_BASIC_PASS,
    SECRET_QUERY_KEY,
    SECRET_COOKIE,
    SECRET_BEARER,
    SECRET_HEADER_KEY,
    SECRET_OPENAI_KEY
  ];

  for (const output of allOutputs) {
    for (const secret of forbiddenSecrets) {
      assert.equal(
        output.includes(secret),
        false,
        `Secret leaked in output: ${secret}`
      );
    }
  }
});

test("formatPrettyRegression and renderRegressionMarkdown enforce defense-in-depth redaction, Markdown escaping, and list capping", () => {
  const manyBroken = Array.from({ length: 20 }, (_, idx) => ({
    id: idx === 0 ? "inv`pipe|tag<script>" : `inv-broken-${idx + 1}`,
    severity: "hard",
    beforeStatus: "pass",
    afterStatus: "fail",
    beforeScore: 1,
    afterScore: 0,
    ...(idx === 1
      ? { redacted: true, failures: ["RAW_SHOULD_NEVER_PRINT_FROM_MANUAL_DIFF"] }
      : { failures: ["expected <b>ok</b> | got fail with Bearer tok_secret_123456"] })
  }));

  const manualDiff: ReportRegressionResult = {
    ok: false,
    regressed: true,
    improved: false,
    gateBefore: "pass",
    gateAfter: "fail",
    gateChanged: true,
    hardParityBefore: 1,
    hardParityAfter: 0,
    hardParityDelta: -1,
    compositeScoreBefore: 1,
    compositeScoreAfter: 0,
    compositeScoreDelta: -1,
    newlyBroken: manyBroken,
    newlyFixed: [],
    stillFailing: [],
    stillPassing: [],
    addedInvariants: [],
    removedInvariants: [],
    summary: "Regression detected with Bearer tok_summary_secret999"
  };

  const pretty = formatPrettyRegression(manualDiff, { color: false });
  assert.doesNotMatch(pretty, /\x1b\[/);
  assert.doesNotMatch(pretty, /RAW_SHOULD_NEVER_PRINT_FROM_MANUAL_DIFF/);
  assert.doesNotMatch(pretty, /tok_secret_123456/);
  assert.doesNotMatch(pretty, /tok_summary_secret999/);
  assert.match(pretty, /\.\.\. and 5 more/);

  const md = renderRegressionMarkdown(manualDiff);
  assert.doesNotMatch(md, /RAW_SHOULD_NEVER_PRINT_FROM_MANUAL_DIFF/);
  assert.doesNotMatch(md, /tok_secret_123456/);
  assert.doesNotMatch(md, /tok_summary_secret999/);
  assert.match(md, /``inv`pipe\|tag<script>``|``inv`pipe\|tag&lt;script&gt;``/);
  assert.match(md, /&lt;b&gt;ok&lt;\/b&gt; \\\| got fail/);
  assert.match(md, /\.\.\. and 5 more\./);
});

test("formatPrettyRegression and renderRegressionMarkdown render improved diffs, added/removed lists, and gate degradations to incomplete", () => {
  const baseline = buildReport([
    { id: "inv-1", type: "command", severity: "hard", status: "fail", score: 0, failures: ["bad exit"] },
    { id: "inv-removed", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const current = buildReport([
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-added", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);

  const diff = compareReports(baseline, current);
  assert.equal(diff.ok, true);
  assert.equal(diff.improved, true);
  assert.equal(diff.regressed, false);

  const prettyPlain = formatPrettyRegression(diff, { color: false });
  assert.doesNotMatch(prettyPlain, /\x1b\[/);
  assert.match(prettyPlain, /\[IMPROVED\]/);
  assert.match(prettyPlain, /Newly Fixed \(1\):/);
  assert.match(prettyPlain, /Added \(1\):.*inv-added/);
  assert.match(prettyPlain, /Removed \(1\):.*inv-removed/);

  const prettyColor = formatPrettyRegression(diff, { color: true });
  assert.match(prettyColor, /\x1b\[/);
  assert.match(prettyColor, /\[IMPROVED\]/);

  const md = renderRegressionMarkdown(diff);
  assert.match(md, /### Vibecode Regression Comparison/);
  assert.match(md, /IMPROVED/);
  assert.match(md, /#### Newly Fixed \(1\)/);
  assert.match(md, /\*\*Added Invariants \(1\):\*\* `inv-added`/);
  assert.match(md, /\*\*Removed Invariants \(1\):\*\* `inv-removed`/);

  // pass_with_warnings -> incomplete degrades gate and marks regressed
  const baseWarn = buildReport([
    { id: "inv-soft", type: "image_perceptual", severity: "soft", status: "warn", score: 0.85 }
  ]);
  const currIncomplete = buildReport([]);
  assert.equal(baseWarn.gate.status, "pass_with_warnings");
  assert.equal(currIncomplete.gate.status, "incomplete");

  const degDiff = compareReports(baseWarn, currIncomplete);
  assert.equal(degDiff.ok, false);
  assert.equal(degDiff.regressed, true);
  assert.equal(degDiff.gateBefore, "pass_with_warnings");
  assert.equal(degDiff.gateAfter, "incomplete");
});

test("compareReports validates malformed inputs gracefully", () => {
  assert.throws(
    () => compareReports(null as unknown as ParityReport, {} as ParityReport),
    TypeError
  );
  assert.throws(
    () => compareReports({} as ParityReport, undefined as unknown as ParityReport),
    TypeError
  );
});
