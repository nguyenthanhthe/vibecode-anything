import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeContract,
  validateContract,
  validateJsonSchema,
  queryJsonPath,
  makeDefaultContract
} from "../dist/core/schema.js";
import { scoreReport } from "../dist/core/parity.js";
import { normalizeText, diffLines, diffJsonSubset } from "../dist/core/diff.js";
import type { Invariant, InvariantResult, InvariantStatus } from "../dist/core/types.js";

function v02Contract() {
  const base = makeDefaultContract({ name: "demo", domain: "cli", source: "node ref.mjs" });
  base.invariants.push({
    id: "inv-web-home",
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: "home",
    input: { path: "/" },
    expected: { status: 200 },
    tolerance: {}
  } as Invariant);
  base.invariants.push({
    id: "inv-img-soft",
    domain: "image",
    type: "image_perceptual",
    severity: "soft",
    description: "pixel",
    input: { referenceArtifact: "ref" },
    expected: { dimensions: { width: 10, height: 10 } },
    tolerance: { minSSIM: 0.85 }
  } as Invariant);
  base.artifacts.files.ref = "ref.png";
  return base;
}

test("M1: valid v0.2 multi-modal contract passes validateContract", () => {
  const c = v02Contract();
  const res = validateContract(c);
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
  assert.equal(c.schemaVersion, "0.2.0");
  assert.equal(c.invariants.length, 3);
});

test("M1: invalid severity / duplicate ids / out-of-range thresholds report exact field paths", () => {
  const c = v02Contract();
  (c.invariants[0] as { severity: string }).severity = "medium";
  c.invariants[1].id = c.invariants[0].id;
  c.thresholds.softPerceptualParity = 1.5;
  const res = validateContract(c);
  assert.equal(res.ok, false);
  const paths = res.errors.map((e) => e.path);
  assert.ok(paths.includes("$.invariants[0].severity"));
  assert.ok(paths.includes("$.invariants[1].id"));
  assert.ok(paths.includes("$.thresholds.softPerceptualParity"));
});

test("M1: v0.1 contract normalizes transparently to v0.2", () => {
  const raw = {
    version: "0.1.0",
    target: { name: "old", domain: "cli", source: "node old.mjs" },
    thresholds: { behavioralParity: 0.9, visualSimilarity: 0.7 },
    invariants: [
      { id: "inv-help", type: "command", description: "help", args: ["--help"], expected: { exitCode: 0, stdoutContains: ["Usage"] } }
    ]
  };
  const c = normalizeContract(raw);
  assert.equal(c.schemaVersion, "0.2.0");
  assert.deepEqual(c.target.domains, ["cli"]);
  assert.equal(c.target.sources[0].ref, "node old.mjs");
  assert.equal(c.thresholds.hardBehavioralParity, 0.9);
  assert.equal(c.thresholds.softPerceptualParity, 0.7);
  assert.deepEqual(c.invariants[0].input.args, ["--help"]);
  assert.equal(c.invariants[0].severity, "hard");
  // raw not mutated
  assert.equal(raw.version, "0.1.0");
  assert.equal(raw.invariants[0].args.length, 1);
  assert.equal(validateContract(c).ok, true);
});

test("M1: validateJsonSchema catches missing required keys, wrong types, enum mismatches", () => {
  const schema = {
    type: "object",
    required: ["name", "score"],
    properties: {
      name: { type: "string", minLength: 2 },
      score: { type: "number", minimum: 0 },
      role: { enum: ["admin", "user"] },
      tags: { type: "array", items: { type: "string" } }
    }
  };
  const errs = validateJsonSchema({ name: "a", score: "x", role: "root", tags: [1] }, schema);
  const paths = errs.map((e) => e.path);
  assert.ok(paths.includes("$.name"));
  assert.ok(paths.includes("$.score"));
  assert.ok(paths.includes("$.role"));
  assert.ok(paths.includes("$.tags[0]"));
  assert.deepEqual(validateJsonSchema({ name: "alice", score: 10, role: "user", tags: ["x"] }, schema), []);
  assert.ok(validateJsonSchema({}, { type: "object", required: ["name"] }).some((e) => e.path === "$.name"));
});

test("M1: queryJsonPath supports dotted and bracket paths", () => {
  const obj = { a: { b: [{ c: 42 }] } };
  assert.deepEqual(queryJsonPath(obj, "$.a.b[0].c"), { found: true, value: 42 });
  assert.deepEqual(queryJsonPath(obj, "$.a.b[2].c"), { found: false, value: undefined });
  assert.deepEqual(queryJsonPath(obj, "$['a']['b'][0]"), { found: true, value: { c: 42 } });
});

test("M1: normalizeText and diff utilities", () => {
  assert.equal(normalizeText("a\r\n\u001b[31mb\u001b[0m", ["crlf", "ansi"]), "a\nb");
  assert.equal(normalizeText("at 2026-12-03T10:11:12.000Z", ["timestamps"]), "at <TS>");
  const d = diffLines("a\nb\nc\n", "a\nx\nc\n");
  assert.equal(d.identical, false);
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.match(d.unified, /\+x/);
  const subset = diffJsonSubset({ ok: true, nested: { a: 1 } }, { ok: false, nested: { a: 1 } });
  assert.deepEqual(subset, [{ path: "$.ok", expected: true, actual: false }]);
});

test("M1: scoreReport enforces hard=100%, soft warn exit 0, strict soft fail exit 1, all-skipped incomplete exit 2", () => {
  const c = v02Contract();
  const hard = (id: string, status: InvariantStatus, score: number = status === "pass" ? 1 : 0): InvariantResult => ({ id, type: "command", severity: "hard", status, score, failures: status === "fail" ? ["x"] : [] });
  const soft = (id: string, status: InvariantStatus, score: number): InvariantResult => ({ id, type: "image_perceptual", severity: "soft", status, score, failures: [] });

  const hardFail = scoreReport(c, [hard("a", "pass"), hard("b", "fail")]);
  assert.equal(hardFail.gate.status, "fail");
  assert.equal(hardFail.gate.exitCode, 1);
  assert.equal(hardFail.nextAction, "fix_hard_invariants_first");
  assert.equal(hardFail.hard.parity, 0.5);

  const softWarn = scoreReport(c, [hard("a", "pass"), soft("s", "warn", 0.9)]);
  assert.equal(softWarn.gate.exitCode, 0);
  assert.equal(softWarn.gate.status, "pass_with_warnings");

  const strictFail = scoreReport(c, [hard("a", "pass"), soft("s", "fail", 0.5)], { strict: true });
  assert.equal(strictFail.gate.exitCode, 1);
  assert.equal(strictFail.gate.status, "fail");

  const incomplete = scoreReport(c, [{ id: "x", severity: "soft", status: "skipped", score: 0 } as unknown as InvariantResult]);
  assert.equal(incomplete.gate.status, "incomplete");
  assert.equal(incomplete.gate.exitCode, 2);

  const both = scoreReport(c, [hard("a", "pass"), soft("s", "pass", 0.8)]);
  assert.ok(Math.abs(both.compositeScore - (0.7 * 1 + 0.3 * 0.8)) < 1e-9);
});

test("M1 regression: hard error status, skipped soft exclusion, strict individual soft fail, NaN/softGateMode validation", () => {
  const c = v02Contract();

  // Hard status "error" must fail the gate
  const hardErr = scoreReport(c, [{ id: "a", type: "command", severity: "hard", status: "error", score: 0, failures: ["boom"] }]);
  assert.equal(hardErr.gate.status, "fail");
  assert.equal(hardErr.gate.exitCode, 1);
  assert.equal(hardErr.hard.failed, 1);
  assert.equal(hardErr.hard.parity, 0);

  // Skipped soft invariant with score 0 must NOT drag down soft.meanScore
  const skippedSoft = scoreReport(c, [
    { id: "h", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "s1", type: "image_perceptual", severity: "soft", status: "pass", score: 0.95 },
    { id: "s2", type: "image_layout", severity: "soft", status: "skipped", score: 0 }
  ]);
  assert.equal(skippedSoft.soft.meanScore, 0.95);
  assert.equal(skippedSoft.gate.status, "pass");

  // Strict mode fails when an individual soft invariant has status "fail", even if soft mean >= 0.85
  const strictIndiv = scoreReport(
    c,
    [
      { id: "h", type: "command", severity: "hard", status: "pass", score: 1 },
      { id: "s1", type: "image_perceptual", severity: "soft", status: "pass", score: 0.99 },
      { id: "s2", type: "image_layout", severity: "soft", status: "fail", score: 0.82 }
    ],
    { strict: true }
  );
  assert.equal(strictIndiv.gate.status, "fail");
  assert.equal(strictIndiv.gate.exitCode, 1);

  // normalizeContract preserves invalid threshold types/modes and validateContract catches NaN/invalid mode
  const bad = normalizeContract({
    schemaVersion: "0.2.0",
    target: { name: "x", domains: ["cli"], sources: [{ id: "s", kind: "cli", ref: "x" }] },
    thresholds: { hardBehavioralParity: "bad", softPerceptualParity: 0.85, softGateMode: "strictish" },
    invariants: []
  });
  const val = validateContract(bad);
  assert.equal(val.ok, false);
  const paths = val.errors.map((e) => e.path);
  assert.ok(paths.includes("$.thresholds.hardBehavioralParity"));
  assert.ok(paths.includes("$.thresholds.softGateMode"));
  const nanVal = validateContract({ ...c, thresholds: { ...c.thresholds, hardBehavioralParity: Number.NaN } });
  assert.equal(nanVal.ok, false);
  assert.ok(nanVal.errors.some((e) => e.path === "$.thresholds.hardBehavioralParity"));
});
