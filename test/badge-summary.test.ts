import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  renderParityBadgeSvg,
  renderPrCommentMarkdown,
  writeParityBadgeSvg,
  writePrCommentMarkdown
} from "../dist/core/badge.js";
import { redactHoldoutResult, scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { Invariant, InvariantResult, ParityReport, SliceSummary } from "../dist/core/types.js";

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

function assertValidFlatSquareSvg(svg: string): { totalWidth: number; leftWidth: number; rightWidth: number } {
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d+)" height="20" role="img" aria-label="[^"]+">/);
  assert.match(svg, /<\/svg>\s*$/);
  assert.match(svg, /shape-rendering="crispEdges"/);
  assert.match(svg, /font-family="[^"]*Verdana[^"]*system-ui[^"]*"/);

  // Zero external http:// or https:// links (only standard SVG XML namespace allowed)
  const withoutXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
  assert.doesNotMatch(withoutXmlns, /https?:\/\//i);
  assert.doesNotMatch(svg, /\b(?:href|xlink:href|src)\s*=/i);
  assert.doesNotMatch(svg, /url\(/i);
  assert.doesNotMatch(svg, /<script/i);

  // Check balanced tags for our SVG structure
  const openG = (svg.match(/<g\b/g) ?? []).length;
  const closeG = (svg.match(/<\/g>/g) ?? []).length;
  assert.equal(openG, closeG);
  assert.equal((svg.match(/<title>/g) ?? []).length, 1);
  assert.equal((svg.match(/<\/title>/g) ?? []).length, 1);
  assert.equal((svg.match(/<text\b/g) ?? []).length, 2);
  assert.equal((svg.match(/<\/text>/g) ?? []).length, 2);

  const widthMatch = svg.match(/<svg[^>]+width="(\d+)"/);
  const leftRectMatch = svg.match(/<rect width="(\d+)" height="20" fill="#555555"\/>/);
  const rightRectMatch = svg.match(/<rect x="(\d+)" width="(\d+)" height="20" fill="#[0-9a-f]{6}"\/>/);
  assert.ok(widthMatch && leftRectMatch && rightRectMatch);

  const totalWidth = Number(widthMatch[1]);
  const leftWidth = Number(leftRectMatch[1]);
  const rightX = Number(rightRectMatch[1]);
  const rightWidth = Number(rightRectMatch[2]);
  assert.equal(rightX, leftWidth);
  assert.equal(totalWidth, leftWidth + rightWidth);

  return { totalWidth, leftWidth, rightWidth };
}

test("renderParityBadgeSvg emits valid flat-square SVG across all 4 gate statuses with dynamic widths", () => {
  const contract = makeContract();

  // 1. pass (100% PASS)
  const passReport = scoreReport(contract, [
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-2", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const passSvg = renderParityBadgeSvg(passReport);
  assertValidFlatSquareSvg(passSvg);
  assert.match(passSvg, /fill="#16a34a"/);
  assert.match(passSvg, />100% PASS</);
  assert.match(passSvg, />vibecode parity</);

  // 1b. pass with non-100% soft score (e.g. 97% PASS)
  const passPartialSoft = scoreReport(contract, [
    { id: "inv-h", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-s", type: "image_perceptual", severity: "soft", status: "pass", score: 0.9 }
  ]);
  const passPartialSvg = renderParityBadgeSvg(passPartialSoft);
  assertValidFlatSquareSvg(passPartialSvg);
  assert.match(passPartialSvg, /fill="#16a34a"/);
  assert.match(passPartialSvg, />97% PASS</);

  // 2. pass_with_warnings
  const warnReport = scoreReport(contract, [
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-s", type: "image_perceptual", severity: "soft", status: "warn", score: 0.8 }
  ]);
  assert.equal(warnReport.gate.status, "pass_with_warnings");
  const warnSvg = renderParityBadgeSvg(warnReport);
  assertValidFlatSquareSvg(warnSvg);
  assert.match(warnSvg, /fill="#d97706"/);
  assert.match(warnSvg, />94% WARN</);

  // 3. fail
  const failReport = scoreReport(contract, [
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-2", type: "command", severity: "hard", status: "fail", score: 0, failures: ["exit code 1 != 0"] }
  ]);
  assert.equal(failReport.gate.status, "fail");
  const failSvg = renderParityBadgeSvg(failReport);
  assertValidFlatSquareSvg(failSvg);
  assert.match(failSvg, /fill="#dc2626"/);
  assert.match(failSvg, />50% FAIL</);

  // 4. incomplete
  const incompleteReport = scoreReport(contract, [
    { id: "inv-1", type: "web_route", severity: "hard", status: "skipped", score: 0, reason: "playwright missing" }
  ]);
  assert.equal(incompleteReport.gate.status, "incomplete");
  const incompleteSvg = renderParityBadgeSvg(incompleteReport);
  assertValidFlatSquareSvg(incompleteSvg);
  assert.match(incompleteSvg, /fill="#64748b"/);
  assert.match(incompleteSvg, />INCOMPLETE</);

  // Dynamic width grows with label length
  const shortDims = assertValidFlatSquareSvg(renderParityBadgeSvg(passReport, { label: "ci" }));
  const longDims = assertValidFlatSquareSvg(
    renderParityBadgeSvg(passReport, { label: "differential-oracle-parity-check" })
  );
  assert.ok(longDims.leftWidth > shortDims.leftWidth);
  assert.ok(longDims.totalWidth > shortDims.totalWidth);
});

test("renderParityBadgeSvg strictly XML-escapes malicious <script> and quote/entity payloads", () => {
  const contract = makeContract();
  const report = scoreReport(contract, [
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const maliciousLabel = `<script>alert("xss'&")</script>`;
  const svg = renderParityBadgeSvg(report, { label: maliciousLabel });

  assertValidFlatSquareSvg(svg);
  assert.equal(svg.includes("<script"), false);
  assert.equal(svg.includes("</script>"), false);
  assert.ok(svg.includes("&lt;script&gt;alert(&quot;xss&apos;&amp;&quot;)&lt;/script&gt;"));

  // Control chars, newlines, and non-finite/out-of-range scores stay valid XML
  const edgeReport: ParityReport = { ...report, compositeScore: Number.NaN };
  const edgeSvg = renderParityBadgeSvg(edgeReport, { label: "ci\u0000\nparity" });
  assertValidFlatSquareSvg(edgeSvg);
  assert.match(edgeSvg, />ci parity</);
  assert.match(edgeSvg, />0% PASS</);
});

test("renderPrCommentMarkdown handles pass, pass_with_warnings, incomplete statuses and clean/absent antiCheat", () => {
  const contract = makeContract();

  const passReport = scoreReport(
    contract,
    [{ id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 }],
    { antiCheat: { status: "clean", reasons: [] } }
  );
  const passMd = renderPrCommentMarkdown(passReport, { contractName: "clean-cli" });
  assert.match(passMd, /^## ✅ Vibecode Parity: PASS — `clean-cli`/);
  assert.ok(passMd.includes("| Anti-Cheat | ✅ Clean |"));
  assert.ok(passMd.includes("| Gate Exit Code | `0` (PASS) |"));
  assert.equal(passMd.includes("### Failing & Warned Invariants"), false);

  const warnReport = scoreReport(contract, [
    { id: "inv-h", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "inv-s", type: "image_perceptual", severity: "soft", status: "warn", score: 0.81, failures: ["palette drift"] }
  ]);
  const warnMd = renderPrCommentMarkdown(warnReport);
  assert.match(warnMd, /^## ⚠️ Vibecode Parity: PASS WITH WARNINGS/);
  assert.ok(warnMd.includes("| Anti-Cheat | N/A |"));
  assert.ok(warnMd.includes("| Gate Exit Code | `0` (PASS WITH WARNINGS) |"));

  const incompleteReport = scoreReport(contract, [
    { id: "inv-skip", type: "web_route", severity: "hard", status: "skipped", score: 0, reason: "playwright missing" }
  ]);
  const incompleteMd = renderPrCommentMarkdown(incompleteReport);
  assert.match(incompleteMd, /^## ⚪ Vibecode Parity: INCOMPLETE/);
  assert.ok(incompleteMd.includes("| Gate Exit Code | `2` (INCOMPLETE) |"));
});

test("renderPrCommentMarkdown renders metrics table, slices table, anti-cheat suspected reason, and visible repro", () => {
  const contract = makeContract();
  const results: InvariantResult[] = [
    { id: "inv-ok", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-cli-json",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["stdout differs from golden (1 added, 1 removed)"],
      repro: "node ./candidate.mjs --json"
    },
    {
      id: "inv-soft-layout",
      type: "image_perceptual",
      severity: "soft",
      status: "warn",
      score: 0.82,
      failures: ["SSIM 0.82 below preferred 0.90"]
    }
  ];

  const report = scoreReport(contract, results, {
    antiCheat: {
      status: "suspected",
      reasons: ["Candidate process invoked reference binary path directly"]
    }
  });

  const slices: SliceSummary = {
    total: 2,
    passed: 1,
    failed: 1,
    inProgress: 0,
    pending: 0,
    skipped: 0,
    completionRatio: 0.5,
    nextSlice: "slice-2",
    slices: [
      { id: "slice-1", title: "Core CLI flags", status: "passed", invariantCount: 1, dependsOn: [], lastScore: 1 },
      { id: "slice-2", title: "JSON flattening | pipes", status: "failed", invariantCount: 2, dependsOn: ["slice-1"], lastScore: 0.41 }
    ]
  };

  const md = renderPrCommentMarkdown(report, {
    contractName: "gron-clone",
    target: "node ./candidate.mjs",
    slices,
    reportHtmlPath: ".vibecode/report.html",
    holdoutCount: 3
  });

  // Header & metadata
  assert.match(md, /^## ❌ Vibecode Parity: FAIL — `gron-clone`/);
  assert.ok(md.includes("**Target:** `node ./candidate.mjs`"));
  assert.ok(md.includes("**Holdouts:** 3 hidden"));
  assert.ok(md.includes("**HTML Report:** `.vibecode/report.html`"));

  // Metrics summary table rows
  assert.ok(md.includes("| Hard Parity |"));
  assert.ok(md.includes("| Soft Perceptual |"));
  assert.ok(md.includes("| Composite Score |"));
  assert.ok(md.includes("| Anti-Cheat | 🚨 Suspected — Candidate process invoked reference binary path directly |"));
  assert.ok(md.includes("| Gate Exit Code | `1` (FAIL) |"));

  // Slices table
  assert.ok(md.includes("### Slices Progress (1/2 passed — 50.0%) · Next: `slice-2`"));
  assert.ok(md.includes("| `slice-1` | Core CLI flags | ✅ passed | 1 | 100.0% |"));
  assert.ok(md.includes("| `slice-2` | JSON flattening \\| pipes | ❌ failed | 2 | 41.0% |"));

  // Visible failing & warned invariants with copyable repro
  assert.ok(md.includes("### Failing & Warned Invariants (2)"));
  assert.ok(md.includes("`inv-cli-json`"));
  assert.ok(md.includes("stdout differs from golden (1 added, 1 removed)"));
  assert.ok(md.includes("```sh\n  node ./candidate.mjs --json\n  ```"));
  assert.ok(md.includes("`inv-soft-layout`"));
  assert.ok(md.includes("SSIM 0.82 below preferred 0.90"));
});

test("renderPrCommentMarkdown caps visible failures at 15 and omits slices table when empty", () => {
  const contract = makeContract();
  const results: InvariantResult[] = [];
  for (let i = 1; i <= 18; i++) {
    results.push({
      id: `inv-fail-${i}`,
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`Failure detail #${i}`]
    });
  }
  const report = scoreReport(contract, results);
  const md = renderPrCommentMarkdown(report, {
    slices: {
      total: 0,
      passed: 0,
      failed: 0,
      inProgress: 0,
      pending: 0,
      skipped: 0,
      completionRatio: 0,
      nextSlice: null,
      slices: []
    }
  });

  assert.equal(md.includes("### Slices Progress"), false);
  assert.ok(md.includes("`inv-fail-1`"));
  assert.ok(md.includes("`inv-fail-15`"));
  assert.equal(md.includes("`inv-fail-16`"), false);
  assert.ok(md.includes("and 3 more visible failing/warned invariant(s)"));
});

test("renderPrCommentMarkdown strictly prevents leaking holdout secrets, vault paths, auth headers, cookies, API keys, and URL tokens", () => {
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
    failures: ["expected TOP_SECRET_GOLDEN_VALUE_777"],
    reason: "RAW_HOLDOUT_REASON_SHOULD_NOT_APPEAR",
    diff: { goldenStdout: { unified: "-TOP_SECRET_GOLDEN_VALUE_777\n+actual" } },
    repro: "node ./cand.mjs --secret-flag-999"
  };

  // Standard redacted holdout from parity.ts, plus an attacker/caller-injected unredacted holdout carrying sensitive fields
  const redactedHoldout = redactHoldoutResult(holdoutInv, rawHoldoutOutcome, false);
  const adversarialHoldout: InvariantResult = {
    id: "inv-holdout-vault-leak",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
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
    status: "fail",
    score: 0,
    holdout: true,
    failures: ["expected UNREDACTED_HOLDOUT_SECRET_888"],
    repro: "node ./cand.mjs --unredacted-secret-arg"
  } as InvariantResult;

  const visibleWithSecrets: InvariantResult = {
    id: "inv-api-auth",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: [
      "Unexpected response from /home/ci/.vibecode-vault/deadbeef/holdouts.json with Set-Cookie: session=SECRET_SET_COOKIE_11; HttpOnly and Cookie: sid=SECRET_COOKIE_22; theme=dark"
    ],
    repro:
      'curl -H "Authorization: Bearer SECRET_BEARER_JWT_12345" -H "X-Api-Key: SECRET_X_API_KEY_67890" -H "Cookie: sid=SECRET_COOKIE_33" "https://user:SECRET_URL_PASS@api.example.com/v1/items?token=SECRET_QUERY_TOKEN_555&access_token=SECRET_ACCESS_TOK_666&page=1"'
  };

  const report: ParityReport = scoreReport(
    contract,
    [redactedHoldout, adversarialHoldout, unredactedHoldout, visibleWithSecrets],
    {
      antiCheat: {
        status: "suspected",
        reasons: ["Read /tmp/work/.vibecode-vault/abc123/holdouts.json with Bearer SECRET_ANTICHEAT_TOK"]
      }
    }
  );

  const md = renderPrCommentMarkdown(report, {
    contractName: "api-clone",
    target: "https://admin:SECRET_TARGET_PASS@api.example.com?token=SECRET_TARGET_TOK"
  });

  // Safe redacted hint IS shown for the clean holdout
  assert.ok(md.includes("### Holdout Failures (3 redacted)"));
  assert.ok(md.includes("`inv-holdout-secret`"));
  assert.ok(md.includes("edge-case exit code handling"));
  assert.ok(md.includes("`inv-holdout-vault-leak`"));
  assert.ok(md.includes("`inv-holdout-unredacted`"));
  assert.ok(md.includes("Holdout invariant failed (expected details redacted)"));

  // Safe non-secret parts of visible repro remain usable
  assert.ok(md.includes("api.example.com/v1/items?token=[REDACTED]&access_token=[REDACTED]&page=1"));
  assert.ok(md.includes("Authorization: [REDACTED]"));
  assert.ok(md.includes("X-Api-Key: [REDACTED]"));
  assert.ok(md.includes("Cookie: [REDACTED]"));
  assert.ok(md.includes("Set-Cookie: [REDACTED]"));
  assert.ok(md.includes("[REDACTED_VAULT_PATH]"));

  // Strict non-leakage assertions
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
    ".vibecode-vault",
    "holdouts.json",
    "SECRET_SET_COOKIE_11",
    "SECRET_COOKIE_22",
    "SECRET_COOKIE_33",
    "SECRET_BEARER_JWT_12345",
    "SECRET_X_API_KEY_67890",
    "SECRET_URL_PASS",
    "SECRET_QUERY_TOKEN_555",
    "SECRET_ACCESS_TOK_666",
    "SECRET_ANTICHEAT_TOK",
    "SECRET_TARGET_PASS",
    "SECRET_TARGET_TOK"
  ];
  for (const secret of forbiddenSecrets) {
    assert.equal(md.includes(secret), false, `Markdown output must never leak "${secret}"`);
  }
});

test("writeParityBadgeSvg and writePrCommentMarkdown perform atomic disk writes and create parent dirs", () => {
  const tmpDir = makeTempDir("vibecode-badge-write-");
  try {
    const contract = makeContract();
    const passReport = scoreReport(contract, [
      { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1 }
    ]);
    const failReport = scoreReport(contract, [
      { id: "inv-1", type: "command", severity: "hard", status: "fail", score: 0, failures: ["exit 1 != 0"] }
    ]);

    const badgeOut = path.join(tmpDir, "nested", "ci", "parity-badge.svg");
    const mdOut = path.join(tmpDir, "nested", "ci", "pr-summary.md");

    const writtenBadgePath = writeParityBadgeSvg(badgeOut, passReport, { label: "parity" });
    const writtenMdPath = writePrCommentMarkdown(mdOut, passReport, { contractName: "demo" });

    assert.equal(writtenBadgePath, path.resolve(badgeOut));
    assert.equal(writtenMdPath, path.resolve(mdOut));
    assert.equal(fs.existsSync(writtenBadgePath), true);
    assert.equal(fs.existsSync(writtenMdPath), true);
    assert.equal(fs.existsSync(`${writtenBadgePath}.tmp`), false);
    assert.equal(fs.existsSync(`${writtenMdPath}.tmp`), false);

    assert.equal(fs.readFileSync(writtenBadgePath, "utf8"), renderParityBadgeSvg(passReport, { label: "parity" }));
    assert.equal(fs.readFileSync(writtenMdPath, "utf8"), renderPrCommentMarkdown(passReport, { contractName: "demo" }));

    // Atomic overwrite works cleanly with no leftover .tmp files
    writeParityBadgeSvg(badgeOut, failReport, { label: "parity" });
    writePrCommentMarkdown(mdOut, failReport, { contractName: "demo" });

    assert.equal(fs.existsSync(`${writtenBadgePath}.tmp`), false);
    assert.equal(fs.existsSync(`${writtenMdPath}.tmp`), false);
    assert.match(fs.readFileSync(writtenBadgePath, "utf8"), /fill="#dc2626"/);
    assert.match(fs.readFileSync(writtenMdPath, "utf8"), /## ❌ Vibecode Parity: FAIL/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
