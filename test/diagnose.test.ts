import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildRepairBrief,
  classifyFailure,
  diagnoseReport,
  formatPrettyDiagnosis,
  type FailureCategory
} from "../dist/diagnostics/diagnose.js";
import {
  computeBBoxShiftVectors,
  computeSpatialHeatmapFromFiles,
  computeSpatialQuadrantHeatmap
} from "../dist/diagnostics/spatial.js";
import { encodePng } from "../dist/core/png.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type {
  AntiCheatReport,
  ContractV02,
  Invariant,
  InvariantResult,
  LayoutRegion,
  ParityReport,
  RgbaImage
} from "../dist/core/types.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeContract(invariants: Invariant[] = [], name = "diagnose-fixture"): ContractV02 {
  const base = makeDefaultContract({
    name,
    domain: "cli",
    source: "node ./ref.mjs"
  });
  return { ...base, invariants };
}

function makeInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: [],
    input: {},
    expected: {},
    tolerance: {},
    ...overrides
  };
}

function buildReport(
  results: InvariantResult[],
  options: { contract?: ContractV02; strict?: boolean; antiCheat?: AntiCheatReport } = {}
): ParityReport {
  return scoreReport(options.contract || makeContract(), results, {
    strict: options.strict,
    antiCheat: options.antiCheat
  });
}

function makeSolidImage(width: number, height: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

function paintRect(
  img: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a = 255
): void {
  const xEnd = Math.min(img.width, x0 + w);
  const yEnd = Math.min(img.height, y0 + h);
  for (let y = Math.max(0, y0); y < yEnd; y++) {
    for (let x = Math.max(0, x0); x < xEnd; x++) {
      const p = (y * img.width + x) * 4;
      img.data[p] = r;
      img.data[p + 1] = g;
      img.data[p + 2] = b;
      img.data[p + 3] = a;
    }
  }
}

test("classifyFailure accurately classifies all 12 FailureCategory cases", () => {
  const cases: Array<{
    name: string;
    expected: FailureCategory;
    result: InvariantResult;
    invariant?: Invariant;
  }> = [
    {
      name: "OFF_BY_ONE from jsonPath integer delta +/-1",
      expected: "OFF_BY_ONE",
      result: {
        id: "api-count",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["jsonPath $.total: expected 10, got 9"],
        diff: { jsonPaths: [{ path: "$.total", expected: 10, actual: 9 }] }
      }
    },
    {
      name: "MISSING_FLAG from CLI unknown option",
      expected: "MISSING_FLAG",
      result: {
        id: "cli-format-flag",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["exitCode expected [0], got 2", "stderr: error: unknown option '--format'"],
        metrics: { exitCode: 2 }
      },
      invariant: makeInvariant({ id: "cli-format-flag", input: { args: ["--format", "json"] } })
    },
    {
      name: "SCHEMA_DRIFT from jsonSchema validation errors",
      expected: "SCHEMA_DRIFT",
      result: {
        id: "api-users-schema",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["jsonSchema $.users[0].email: expected string, got number"],
        diff: { jsonSchema: [{ path: "$.users[0].email", message: "expected string, got number" }] }
      }
    },
    {
      name: "AUTH_FAILURE from HTTP 401 (takes precedence over schema error on error body)",
      expected: "AUTH_FAILURE",
      result: {
        id: "api-profile",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "status expected [200], got 401",
          "jsonSchema $.user: missing required property 'user'"
        ],
        diff: { jsonSchema: [{ path: "$.user", message: "missing required property" }] },
        metrics: { status: 401 }
      }
    },
    {
      name: "LAYOUT_SHIFT from regionIoU and dimension mismatch",
      expected: "LAYOUT_SHIFT",
      result: {
        id: "img-pricing-layout",
        type: "image_layout",
        severity: "soft",
        status: "fail",
        score: 0.42,
        failures: ["regionIoU 0.420 < 0.75"],
        metrics: { regionIoU: 0.42 }
      }
    },
    {
      name: "COLOR_CONTRAST_FAIL from paletteSimilarity failure",
      expected: "COLOR_CONTRAST_FAIL",
      result: {
        id: "img-theme-palette",
        type: "image_layout",
        severity: "soft",
        status: "warn",
        score: 0.51,
        failures: ["paletteSimilarity 0.512 < 0.8"],
        metrics: { paletteSimilarity: 0.512 }
      }
    },
    {
      name: "STATE_ORDER_BROKEN from video monotonic alignment failure",
      expected: "STATE_ORDER_BROKEN",
      result: {
        id: "video-wizard-flow",
        type: "video_timeline",
        severity: "hard",
        status: "fail",
        score: 0.33,
        failures: [
          "state s2 not reachable in monotonic order (best similarity 0.412 at candidate #0, floor 0.7)"
        ]
      }
    },
    {
      name: "STREAM_TRUNCATED from CLI timeout",
      expected: "STREAM_TRUNCATED",
      result: {
        id: "cli-stream",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["TIMEOUT: command exceeded 10000ms"],
        diagnostic: { code: "EXEC_TIMEOUT", message: "Command timed out after 10000ms" }
      }
    },
    {
      name: "FLAKY_NONDETERMINISM from timestamp and UUID drift",
      expected: "FLAKY_NONDETERMINISM",
      result: {
        id: "cli-timestamp-drift",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["stdout differs from golden (1 added, 1 removed)"],
        diff: {
          goldenStdout: {
            identical: false,
            added: 1,
            removed: 1,
            truncated: false,
            unified:
              "--- golden\n+++ actual\n@@ -1,1 +1,1 @@\n" +
              "-2026-12-04T12:00:00Z req=550e8400-e29b-41d4-a716-446655440000\n" +
              "+2026-12-04T12:00:01Z req=9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
          }
        }
      }
    },
    {
      name: "ANTI_CHEAT_VIOLATION from tampered/stubbed signal",
      expected: "ANTI_CHEAT_VIOLATION",
      result: {
        id: "anti-cheat-check",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["STUB_CONSTANT_OUTPUT: 4 distinct command probes returned identical candidate output"],
        diagnostic: { code: "CONTRACT_TAMPERED", message: "Tampering suspected" }
      }
    },
    {
      name: "ADAPTER_UNAVAILABLE from skipped Playwright ADAPTER_MISSING",
      expected: "ADAPTER_UNAVAILABLE",
      result: {
        id: "web-flow-login",
        type: "web_flow",
        severity: "hard",
        status: "skipped",
        score: 0,
        reason: "web_flow verification requires Playwright",
        diagnostic: {
          code: "ADAPTER_MISSING",
          adapter: "playwright",
          message: "web_flow verification requires Playwright",
          installHint: "npm install -D playwright && npx playwright install chromium"
        }
      }
    },
    {
      name: "BEHAVIORAL_MISMATCH from generic CLI exit/stdout failure (does not false-positive as OFF_BY_ONE)",
      expected: "BEHAVIORAL_MISMATCH",
      result: {
        id: "cli-calc",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["exitCode expected [0], got 1", 'stdout missing "READY"'],
        metrics: { exitCode: 1 }
      }
    }
  ];

  const seen = new Set<FailureCategory>();
  for (const tc of cases) {
    const cls = classifyFailure(tc.result, tc.invariant);
    assert.equal(cls.category, tc.expected, `${tc.name}: expected ${tc.expected}, got ${cls.category}`);
    assert.ok(cls.headline.length > 0, `${tc.name}: headline must be non-empty`);
    assert.ok(cls.suggestedFix.length > 0, `${tc.name}: suggestedFix must be non-empty`);
    seen.add(cls.category);
  }
  assert.equal(seen.size, 12, "all 12 FailureCategory values must be covered");
});

test("classifyFailure catches nuanced variants: WCAG contrast, reordered lines, truncated JSON, latency jitter, domAssertion off-by-one", () => {
  const wcag = classifyFailure({
    id: "web-contrast",
    type: "web_route",
    severity: "soft",
    status: "warn",
    score: 0.6,
    failures: ["contrast ratio 2.4:1 fails WCAG AA 4.5:1"]
  });
  assert.equal(wcag.category, "COLOR_CONTRAST_FAIL");

  const reordered = classifyFailure({
    id: "cli-sort",
    type: "command",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["stdout differs from golden (2 added, 2 removed)"],
    diff: {
      goldenStdout: {
        identical: false,
        added: 2,
        removed: 2,
        truncated: false,
        unified: "--- golden\n+++ actual\n@@ -1,2 +1,2 @@\n-alpha\n-beta\n+beta\n+alpha"
      }
    }
  });
  assert.equal(reordered.category, "STATE_ORDER_BROKEN");

  const truncJson = classifyFailure({
    id: "api-stream-eof",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["request failed: Unexpected end of JSON input", "response is not valid JSON"]
  });
  assert.equal(truncJson.category, "STREAM_TRUNCATED");

  const latency = classifyFailure({
    id: "api-sla",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["latency 480ms > maxLatencyMs 200ms"]
  });
  assert.equal(latency.category, "FLAKY_NONDETERMINISM");

  const domOffByOne = classifyFailure({
    id: "web-rows",
    type: "web_flow",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["domAssertion .row: expected count 5, found 4"]
  });
  assert.equal(domOffByOne.category, "OFF_BY_ONE");

  // Missing element (0 < 1) must NOT be misclassified as OFF_BY_ONE.
  const domMissing = classifyFailure({
    id: "web-missing-el",
    type: "web_route",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["domAssertion #submit: found 0 < 1"]
  });
  assert.equal(domMissing.category, "BEHAVIORAL_MISMATCH");
});

test("computeSpatialQuadrantHeatmap and computeSpatialHeatmapFromFiles localize bottom-right block diff on real PNGs", async () => {
  const tmpDir = mkTmp("vibecode-spatial-");
  try {
    const refImg = makeSolidImage(90, 90, 255, 255, 255, 255);
    const candImg = makeSolidImage(90, 90, 255, 255, 255, 255);
    // Paint a bright red block strictly inside the bottom-right quadrant (x: 62..88, y: 62..88).
    paintRect(candImg, 62, 62, 26, 26, 230, 20, 20, 255);

    const sameHeatmap = computeSpatialQuadrantHeatmap(refImg, refImg);
    assert.equal(sameHeatmap.overallDiffRatio, 0);
    assert.deepEqual(sameHeatmap.hottestQuadrants, []);
    assert.equal(sameHeatmap.cells.length, 9);

    const refPath = path.join(tmpDir, "ref.png");
    const candPath = path.join(tmpDir, "cand.png");
    fs.writeFileSync(refPath, encodePng(refImg));
    fs.writeFileSync(candPath, encodePng(candImg));

    const heatmap = await computeSpatialHeatmapFromFiles(refPath, candPath);
    assert.ok(heatmap !== null, "heatmap should decode real PNG files");
    assert.equal(heatmap.width, 90);
    assert.equal(heatmap.height, 90);
    assert.equal(heatmap.cells.length, 9);
    assert.equal(heatmap.hottestQuadrants[0], "bottom-right");

    const brCell = heatmap.cells.find((c) => c.id === "bottom-right");
    assert.ok(brCell && brCell.diffRatio > 0.7, `expected bottom-right diffRatio > 0.7, got ${brCell?.diffRatio}`);
    assert.ok(brCell.meanColorDelta > 0.4, "bottom-right meanColorDelta should be significant");
    for (const cell of heatmap.cells) {
      if (cell.id !== "bottom-right") {
        assert.equal(cell.changedPixels, 0, `quadrant ${cell.id} should have 0 changed pixels`);
      }
    }
    assert.equal(heatmap.asciiGrid.split("\n").length, 3);
    assert.match(heatmap.summary, /bottom-right/);

    // Large image downscaling preserves quadrant accuracy and caps working dimensions.
    const bigRef = makeSolidImage(600, 600, 240, 240, 240, 255);
    const bigCand = makeSolidImage(600, 600, 240, 240, 240, 255);
    paintRect(bigCand, 10, 10, 180, 180, 10, 10, 220, 255);
    const scaled = computeSpatialQuadrantHeatmap(bigRef, bigCand, { maxEdge: 120 });
    assert.ok(scaled.width <= 120 && scaled.height <= 120);
    assert.equal(scaled.hottestQuadrants[0], "top-left");

    // Missing or corrupt files return null gracefully.
    assert.equal(await computeSpatialHeatmapFromFiles(path.join(tmpDir, "nope.png"), candPath), null);
    const corruptPath = path.join(tmpDir, "bad.png");
    fs.writeFileSync(corruptPath, "not-a-png");
    assert.equal(await computeSpatialHeatmapFromFiles(corruptPath, candPath), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("computeBBoxShiftVectors computes dx, dy, dw, dh, magnitudePx, IoU, and human direction", () => {
  const refRegions: LayoutRegion[] = [
    { id: "cta", bbox: { x: 100, y: 50, w: 200, h: 40 } },
    { id: "badge", bbox: { x: 40, y: 20, w: 60, h: 24 } },
    { id: "logo", bbox: { x: 10, y: 10, w: 32, h: 32 } }
  ];
  const candRegions: LayoutRegion[] = [
    { id: "cta", bbox: { x: 124, y: 62, w: 216, h: 40 } },
    { id: "badge", bbox: { x: 30, y: 12, w: 56, h: 18 } },
    { id: "logo", bbox: { x: 10, y: 10, w: 32, h: 32 } }
  ];

  const vectors = computeBBoxShiftVectors(refRegions, candRegions);
  assert.equal(vectors.length, 3);

  // Sorted by largest shift magnitude first: cta (hypot(24,12)=26.83) > badge (hypot(10,8)=12.81) > logo (0).
  const [cta, badge, logo] = vectors;
  assert.equal(cta.refId, "cta");
  assert.equal(cta.candId, "cta");
  assert.equal(cta.dx, 24);
  assert.equal(cta.dy, 12);
  assert.equal(cta.dw, 16);
  assert.equal(cta.dh, 0);
  assert.equal(cta.magnitudePx, 26.83);
  assert.ok(cta.iou > 0 && cta.iou < 1);
  assert.equal(cta.direction, "right +24px, down +12px, wider +16px");

  assert.equal(badge.refId, "badge");
  assert.equal(badge.dx, -10);
  assert.equal(badge.dy, -8);
  assert.equal(badge.dw, -4);
  assert.equal(badge.dh, -6);
  assert.equal(badge.direction, "left -10px, up -8px, narrower -4px, shorter -6px");

  assert.equal(logo.refId, "logo");
  assert.equal(logo.magnitudePx, 0);
  assert.equal(logo.iou, 1);
  assert.equal(logo.direction, "unchanged");
});

test("diagnoseReport enriches visual items with spatialHeatmap and bboxShifts while blocking path traversal", async () => {
  const tmpDir = mkTmp("vibecode-diag-vis-");
  const outsideDir = mkTmp("vibecode-outside-");
  try {
    const refImg = makeSolidImage(60, 60, 250, 250, 250, 255);
    const candImg = makeSolidImage(60, 60, 250, 250, 250, 255);
    paintRect(candImg, 40, 40, 18, 18, 0, 120, 255, 255);

    const refFile = path.join(tmpDir, "ref.png");
    const candFile = path.join(tmpDir, "cand.png");
    const outsideFile = path.join(outsideDir, "outside.png");
    fs.writeFileSync(refFile, encodePng(refImg));
    fs.writeFileSync(candFile, encodePng(candImg));
    fs.writeFileSync(outsideFile, encodePng(candImg));

    const inv = makeInvariant({
      id: "img-card",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      expected: {
        regions: [{ id: "card-btn", bbox: { x: 10, y: 10, w: 80, h: 30 } }]
      }
    });
    const contract = makeContract([inv], "pricing-card");
    const report = buildReport(
      [
        {
          id: "img-card",
          type: "image_perceptual",
          severity: "soft",
          status: "fail",
          score: 0.62,
          failures: ["ssim 0.7100 < 0.85", "diffRatio 0.1900 > 0.1"],
          metrics: { referencePath: refFile, candidatePath: candFile, ssim: 0.71, diffRatio: 0.19 },
          diff: {
            candRegions: [{ id: "card-btn", bbox: { x: 34, y: 22, w: 96, h: 30 } }]
          }
        },
        {
          id: "img-escape",
          type: "image_perceptual",
          severity: "soft",
          status: "fail",
          score: 0.5,
          failures: ["ssim 0.5000 < 0.85"],
          metrics: { referencePath: refFile, candidatePath: outsideFile }
        }
      ],
      { contract }
    );

    const diag = await diagnoseReport(report, { contract, cwd: tmpDir });
    const cardItem = diag.items.find((i) => i.invariantId === "img-card");
    assert.ok(cardItem);
    assert.equal(cardItem.category, "LAYOUT_SHIFT");
    assert.ok(cardItem.spatialHeatmap, "in-workspace images should produce spatialHeatmap");
    assert.equal(cardItem.spatialHeatmap.hottestQuadrants[0], "bottom-right");
    assert.ok(cardItem.bboxShifts && cardItem.bboxShifts.length === 1);
    assert.equal(cardItem.bboxShifts[0].direction, "right +24px, down +12px, wider +16px");

    const escapeItem = diag.items.find((i) => i.invariantId === "img-escape");
    assert.ok(escapeItem);
    assert.equal(escapeItem.spatialHeatmap, undefined, "paths outside cwd must not be read for heatmap");

    const noHeatmapDiag = await diagnoseReport(report, {
      contract,
      cwd: tmpDir,
      includeVisualHeatmap: false
    });
    assert.equal(
      noHeatmapDiag.items.find((i) => i.invariantId === "img-card")?.spatialHeatmap,
      undefined
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("diagnoseReport enforces strict holdout redaction (no expected value, diff, command, or vault path leaked)", async () => {
  const holdoutInv = makeInvariant({
    id: "holdout-edge-1",
    holdout: true,
    holdoutHint: "Verify negative rounding boundary",
    input: { args: ["--secret-holdout-cmd", "42"] },
    expected: { stdoutExact: "SUPER_SECRET_EXPECTED_VALUE_999" }
  });
  const holdoutNoHint = makeInvariant({
    id: "holdout-edge-2",
    holdout: true,
    input: { args: ["--hidden-arg"] },
    expected: { stdoutExact: "ANOTHER_SECRET_888" }
  });
  const contract = makeContract([holdoutInv, holdoutNoHint], "holdout-app");

  // Deliberately include raw sensitive fields on the result to prove diagnoseReport never leaks them.
  const report = buildReport(
    [
      {
        id: "holdout-edge-1",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "stdoutExact mismatch: expected SUPER_SECRET_EXPECTED_VALUE_999 from C:\\Users\\Admin\\.vibecode-vault\\abcd1234\\holdouts.json"
        ],
        diff: {
          unified: "-SUPER_SECRET_EXPECTED_VALUE_999\n+wrong-output",
          candRegions: [{ id: "r0", bbox: { x: 1, y: 1, w: 10, h: 10 } }]
        },
        metrics: { redacted: true, referencePath: "ref.png", candidatePath: "cand.png" },
        repro: "node app.js --secret-holdout-cmd 42"
      },
      {
        id: "holdout-edge-2",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["ANOTHER_SECRET_888"],
        repro: "node app.js --hidden-arg"
      }
    ],
    { contract }
  );

  const diag = await diagnoseReport(report, { contract });
  assert.equal(diag.totalDiagnosed, 2);
  for (const item of diag.items) {
    assert.equal(item.redacted, true);
    assert.equal(item.repro, undefined);
    assert.equal(item.spatialHeatmap, undefined);
    assert.equal(item.bboxShifts, undefined);
  }

  const item1 = diag.items.find((i) => i.invariantId === "holdout-edge-1")!;
  assert.match(item1.headline, /Verify negative rounding boundary/);
  assert.match(item1.evidence[0], /Verify negative rounding boundary/);

  const serialized = JSON.stringify(diag) + "\n" + formatPrettyDiagnosis(diag);
  for (const forbidden of [
    "SUPER_SECRET_EXPECTED_VALUE_999",
    "ANOTHER_SECRET_888",
    "--secret-holdout-cmd",
    "--hidden-arg",
    ".vibecode-vault",
    "holdouts.json"
  ]) {
    assert.ok(!serialized.includes(forbidden), `holdout secret leaked: ${forbidden}`);
  }
});

test("diagnoseReport strips all secrets (Bearer, Basic, URL creds, api_key, Cookie, X-Api-Key, vault paths) everywhere", async () => {
  const report = buildReport(
    [
      {
        id: "api-secret-test",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "status expected [200], got 401 with Authorization: Bearer eyJhbGciOi.topSecretJwt.sig999",
          "url https://alice:hunter2pass@api.example.test/v1?api_key=ak_secret_777&access_token=at_secret_888&secret=s_secret_111",
          "Cookie: session_id=cookie_secret_222; Set-Cookie: sid=setcookie_secret_333",
          "header X-Api-Key: xapikey_secret_444 and Basic dXNlcjpwYXNzMTIz",
          "vault ref /home/dev/.vibecode-vault/9f8e7d/holdouts.json"
        ],
        repro:
          'curl -H "Authorization: Bearer repro_bearer_555" -H "Cookie: sid=repro_cookie_666" "https://bob:bobpass99@api.example.test?token=repro_tok_777"'
      }
    ],
    {
      antiCheat: {
        status: "suspected",
        reasons: ["STUB_CONSTANT_OUTPUT using api_key=anticheat_secret_999 from .vibecode-vault/xyz/holdouts.json"]
      }
    }
  );

  const diag = await diagnoseReport(report);
  assert.equal(diag.items[0].category, "ANTI_CHEAT_VIOLATION");
  assert.equal(diag.items[1].category, "AUTH_FAILURE");

  const combined =
    JSON.stringify(diag) +
    "\n" +
    diag.repairBrief +
    "\n" +
    formatPrettyDiagnosis(diag) +
    "\n" +
    formatPrettyDiagnosis(diag, { color: true });

  const secrets = [
    "eyJhbGciOi.topSecretJwt.sig999",
    "alice:hunter2pass",
    "ak_secret_777",
    "at_secret_888",
    "s_secret_111",
    "cookie_secret_222",
    "setcookie_secret_333",
    "xapikey_secret_444",
    "dXNlcjpwYXNzMTIz",
    "repro_bearer_555",
    "repro_cookie_666",
    "bob:bobpass99",
    "repro_tok_777",
    "anticheat_secret_999",
    ".vibecode-vault",
    "holdouts.json"
  ];
  for (const secret of secrets) {
    assert.ok(!combined.includes(secret), `secret leaked into output: ${secret}`);
  }
});

test("diagnoseReport prioritizes anti-cheat and hard failures, bounds repairBrief, and formats plain & ANSI output", async () => {
  const contract = makeContract([], "billing-service");
  const report = buildReport(
    [
      {
        id: "soft-palette",
        type: "image_layout",
        severity: "soft",
        status: "warn",
        score: 0.72,
        failures: ["paletteSimilarity 0.720 < 0.8"]
      },
      {
        id: "skip-pw",
        type: "web_flow",
        severity: "hard",
        status: "skipped",
        score: 0,
        reason: "web_flow verification requires Playwright",
        diagnostic: {
          code: "ADAPTER_MISSING",
          adapter: "playwright",
          message: "web_flow verification requires Playwright",
          installHint: "npm install -D playwright"
        }
      },
      {
        id: "hard-schema",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["jsonSchema $.amount: expected number, got string"],
        diff: { jsonSchema: [{ path: "$.amount", message: "expected number, got string" }] },
        repro: "curl http://127.0.0.1:3000/v1/invoice"
      },
      {
        id: "hard-pass",
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1
      }
    ],
    {
      contract,
      antiCheat: {
        status: "suspected",
        reasons: ["STUB_CONSTANT_OUTPUT: 3 distinct http probes returned identical candidate output"]
      }
    }
  );

  const diag = await diagnoseReport(report, { contract, maxBriefChars: 260 });
  assert.equal(diag.ok, false);
  assert.equal(diag.contractName, "billing-service");
  assert.equal(diag.totalDiagnosed, 4);
  assert.deepEqual(
    diag.items.map((i) => i.category),
    ["ANTI_CHEAT_VIOLATION", "SCHEMA_DRIFT", "COLOR_CONTRAST_FAIL", "ADAPTER_UNAVAILABLE"]
  );
  assert.equal(diag.categoryCounts.ANTI_CHEAT_VIOLATION, 1);
  assert.equal(diag.categoryCounts.SCHEMA_DRIFT, 1);
  assert.equal(diag.categoryCounts.COLOR_CONTRAST_FAIL, 1);
  assert.equal(diag.categoryCounts.ADAPTER_UNAVAILABLE, 1);

  // Strict maxBriefChars bounding.
  assert.ok(diag.repairBrief.length <= 260, `repairBrief length ${diag.repairBrief.length} exceeded 260`);
  assert.match(diag.repairBrief, /\(truncated\)$/);

  // Full brief includes grouped sections and priority items.
  const fullBrief = buildRepairBrief(diag.items, report, 4000);
  assert.match(fullBrief, /## Priority: Anti-Cheat & Hard Failures/);
  assert.match(fullBrief, /## Soft Warnings & Failures/);
  assert.match(fullBrief, /## Missing Adapters/);
  assert.ok(fullBrief.indexOf("ANTI_CHEAT_VIOLATION") < fullBrief.indexOf("COLOR_CONTRAST_FAIL"));

  // Plain vs ANSI formatting.
  const plain = formatPrettyDiagnosis(diag, { color: false });
  assert.ok(!plain.includes("\x1b["), "plain output must not contain ANSI escape codes");
  assert.match(plain, /\[DIAGNOSE\] billing-service/);
  assert.match(plain, /\[ANTI_CHEAT_VIOLATION\]/);
  assert.match(plain, /\[SCHEMA_DRIFT\]/);

  const colored = formatPrettyDiagnosis(diag, { color: true });
  assert.ok(colored.includes("\x1b["), "colored output must include ANSI escape codes");

  // Clean passing report produces ok: true and 0 diagnosed items.
  const cleanReport = buildReport([
    { id: "ok-1", type: "command", severity: "hard", status: "pass", score: 1 }
  ]);
  const cleanDiag = await diagnoseReport(cleanReport, { contract });
  assert.equal(cleanDiag.ok, true);
  assert.equal(cleanDiag.totalDiagnosed, 0);
  assert.deepEqual(cleanDiag.categoryCounts, {});
  assert.match(formatPrettyDiagnosis(cleanDiag), /\[DIAGNOSE OK\]/);
});

test("diagnoseReport blocks VIBECODE_VAULT_DIR images inside cwd, supports top-level redacted flag without contract, and runs sanitization in linear time", async () => {
  const tmpDir = mkTmp("vibecode-vault-guard-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  try {
    const vaultSubdir = path.join(tmpDir, "secret-vault");
    fs.mkdirSync(vaultSubdir, { recursive: true });
    process.env.VIBECODE_VAULT_DIR = vaultSubdir;

    const img = makeSolidImage(30, 30, 100, 150, 200, 255);
    const safeImg = path.join(tmpDir, "safe.png");
    const vaultImg = path.join(vaultSubdir, "hidden.png");
    fs.writeFileSync(safeImg, encodePng(img));
    fs.writeFileSync(vaultImg, encodePng(img));

    // Explicit matches on generic r-0/r-1 IDs.
    const explicitShifts = computeBBoxShiftVectors(
      [{ id: "r-0", bbox: { x: 0, y: 0, w: 50, h: 50 } }],
      [{ id: "r-1", bbox: { x: 10, y: -5, w: 50, h: 50 } }],
      [{ refId: "r-0", candId: "r-1", iou: 0.65 }]
    );
    assert.equal(explicitShifts.length, 1);
    assert.equal(explicitShifts[0].refId, "r-0");
    assert.equal(explicitShifts[0].candId, "r-1");
    assert.equal(explicitShifts[0].direction, "right +10px, up -5px");

    // Top-level `redacted: true` without contract passed + vault image path inside cwd.
    const redactedResult = {
      id: "hidden-top-level",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      redacted: true,
      failures: ["NEVER_LEAK_TOP_LEVEL_SECRET"],
      repro: "node app.js --never-leak"
    } as unknown as InvariantResult;

    const pathological = "status expected ".repeat(2000) + "a".repeat(30000);
    const report = buildReport([
      redactedResult,
      {
        id: "img-vault-ref",
        type: "image_perceptual",
        severity: "soft",
        status: "fail",
        score: 0.5,
        failures: ["ssim 0.5000 < 0.85"],
        metrics: { referencePath: safeImg, candidatePath: vaultImg }
      },
      {
        id: "redos-guard",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [pathological]
      }
    ]);

    const started = Date.now();
    const diag = await diagnoseReport(report, { cwd: tmpDir });
    const elapsedMs = Date.now() - started;

    assert.ok(elapsedMs < 1500, `diagnoseReport should stay linear-time, took ${elapsedMs}ms`);
    const topRedacted = diag.items.find((i) => i.invariantId === "hidden-top-level")!;
    assert.equal(topRedacted.redacted, true);
    assert.equal(topRedacted.repro, undefined);
    assert.ok(!JSON.stringify(diag).includes("NEVER_LEAK_TOP_LEVEL_SECRET"));
    assert.ok(!JSON.stringify(diag).includes("--never-leak"));

    const vaultItem = diag.items.find((i) => i.invariantId === "img-vault-ref")!;
    assert.equal(vaultItem.spatialHeatmap, undefined, "images inside VIBECODE_VAULT_DIR must be blocked even inside cwd");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cycle 10 diagnose: classifies perf_budget & PERFORMANCE_REGRESSION cleanly while preserving holdout opacity", async () => {
  const perfLatency = classifyFailure({
    id: "perf-api-search",
    type: "perf_budget",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["p95 latency 185.4ms > maxP95Ms 100ms"],
    diff: {
      code: "PERFORMANCE_REGRESSION",
      actual: { latency: { p95Ms: 185.4 } },
      budget: { maxP95Ms: 100 }
    }
  });
  assert.equal(perfLatency.category, "PERFORMANCE_REGRESSION");
  assert.equal(perfLatency.confidence, "high");
  assert.match(perfLatency.suggestedFix, /Optimize hot path \/ eliminate N\+1 or payload bloat/);

  const perfBytes = classifyFailure({
    id: "perf-api-payload",
    type: "perf_budget",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["payload maxBytes 81920 > maxBytes 16384"]
  });
  assert.equal(perfBytes.category, "PERFORMANCE_REGRESSION");
  assert.equal(perfBytes.confidence, "high");

  const taggedDiff = classifyFailure({
    id: "custom-perf",
    type: "http",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["response budget exceeded"],
    diff: { code: "PERFORMANCE_REGRESSION" }
  });
  assert.equal(taggedDiff.category, "PERFORMANCE_REGRESSION");
  assert.equal(taggedDiff.confidence, "high");

  // Holdout-redacted perf_budget stays strictly opaque
  const redactedHoldout = classifyFailure({
    id: "holdout-perf",
    type: "perf_budget",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["p95 latency 999ms > maxP95Ms 50ms SECRET_ROUTE_XYZ"],
    diff: { code: "PERFORMANCE_REGRESSION" },
    metrics: { redacted: true }
  });
  assert.equal(redactedHoldout.category, "BEHAVIORAL_MISMATCH");
  assert.equal(redactedHoldout.headline.includes("SECRET_ROUTE_XYZ"), false);

  // Full diagnoseReport & pretty output surface PERFORMANCE_REGRESSION
  const report = buildReport([
    {
      id: "perf-api-search",
      type: "perf_budget",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["p95 latency 185.4ms > maxP95Ms 100ms"],
      diff: { code: "PERFORMANCE_REGRESSION" }
    }
  ]);
  const diag = await diagnoseReport(report);
  assert.equal(diag.categoryCounts.PERFORMANCE_REGRESSION, 1);
  assert.match(diag.repairBrief, /PERFORMANCE_REGRESSION/);
  assert.match(diag.repairBrief, /Optimize hot path \/ eliminate N\+1 or payload bloat/);
  assert.match(formatPrettyDiagnosis(diag), /\[PERFORMANCE_REGRESSION\]/);
});
