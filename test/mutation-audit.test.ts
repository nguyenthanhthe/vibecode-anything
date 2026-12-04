import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  DEFAULT_MIN_STRENGTH_SCORE,
  auditContractStrength,
  formatPrettyMutationAudit,
  scoreToGrade,
  type MutationAuditReport
} from "../dist/diagnostics/mutation-audit.js";
import type { ContractV02 } from "../dist/core/types.js";

type Inv = Record<string, unknown>;

function contract(invariants: unknown[]): ContractV02 {
  return {
    schemaVersion: "0.2",
    createdAt: "2026-01-01T00:00:00.000Z",
    generator: { name: "test", version: "0" },
    target: { kind: "cli", entry: "app" },
    artifacts: {},
    thresholds: {},
    invariants
  } as unknown as ContractV02;
}

function inv(id: string, type: string, expected: Inv = {}, input: Inv = {}, extra: Inv = {}): Inv {
  return { id, type, severity: "hard", description: id, tags: [], input, expected, tolerance: {}, ...extra };
}

function codesOf(report: MutationAuditReport, id: string): string[] {
  const found = report.invariants.find((i) => i.id === id);
  assert.ok(found, `invariant ${id} missing`);
  return found.risks.map((r) => r.code).sort();
}

function single(i: Inv): MutationAuditReport {
  return auditContractStrength(contract([i]), { holdoutCount: 3 });
}

const STRONG_CLI: Inv = inv("cli-help", "command", { exitCode: 0, stdoutExact: "usage: app [options]\n" }, { args: ["--help"] });
const STRONG_CLI_ERR: Inv = inv("cli-bad", "command", { exitCode: 2, stderrContains: ["unknown option"] }, { args: ["--nope"] });
const STRONG_HTTP: Inv = inv("api-users", "http", {
  status: 200,
  headers: { "Content-Type": "application/json" },
  jsonSchema: { type: "object", required: ["users"] },
  jsonSubset: { users: [] }
});
const STRONG_WEB: Inv = inv("web-home", "web_route", {
  status: 200,
  titleContains: "Home",
  landmarks: [{ tag: "main" }],
  responsiveViewports: [{ name: "mobile", width: 375, height: 812 }]
});

test("constants and scoreToGrade boundaries", () => {
  assert.equal(DEFAULT_MAX_HARDENING_BRIEF_CHARS, 2000);
  assert.equal(DEFAULT_MIN_STRENGTH_SCORE, 60);
  assert.equal(scoreToGrade(100), "A");
  assert.equal(scoreToGrade(90), "A");
  assert.equal(scoreToGrade(89.9), "B");
  assert.equal(scoreToGrade(75), "B");
  assert.equal(scoreToGrade(60), "C");
  assert.equal(scoreToGrade(59), "D");
  assert.equal(scoreToGrade(45), "D");
  assert.equal(scoreToGrade(44), "F");
  assert.equal(scoreToGrade(0), "F");
  assert.equal(scoreToGrade(Number.NaN), "F");
});

test("strong multi-domain contract with holdouts grades A and passes strict", () => {
  const report = auditContractStrength(contract([STRONG_CLI, STRONG_CLI_ERR, STRONG_HTTP, STRONG_WEB]), {
    holdoutCount: 2,
    strict: true
  });
  assert.equal(report.grade, "A");
  assert.equal(report.score, 100);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.contractRisks, []);
  assert.deepEqual(report.topRisks, []);
  assert.deepEqual(report.summary, { invariants: 4, hard: 4, soft: 0, holdouts: 2, critical: 0, high: 0, medium: 0, low: 0 });
  assert.deepEqual(Object.keys(report.byDomain), ["api", "cli", "web"]);
  assert.deepEqual(report.byDomain.cli, { count: 2, avgScore: 100, grade: "A" });
  for (const i of report.invariants) assert.equal(i.grade, "A");
  assert.match(report.hardeningBrief, /^Oracle strength: A \(100\/100\) PASS \[strict\]/);
});

test("holdout-flagged invariants are counted, not scored", () => {
  const report = auditContractStrength(contract([STRONG_CLI, STRONG_HTTP, { ...STRONG_WEB, holdout: true }]));
  assert.equal(report.summary.invariants, 2);
  assert.equal(report.summary.holdouts, 1);
  assert.ok(!report.contractRisks.some((r) => r.code === "ZERO_HOLDOUTS"));
});

test("command: exit-only, weak match, unchecked side effect", () => {
  const exitOnly = single(inv("c1", "command", { exitCode: 0 }));
  assert.deepEqual(codesOf(exitOnly, "c1"), ["CLI_EXIT_ONLY"]);
  assert.equal(exitOnly.invariants[0].score, 55);
  assert.equal(exitOnly.invariants[0].risks[0].mutantScenario, "A no-op `exit 0` stub passes without producing any output.");

  const weak = single(inv("c2", "command", { exitCode: [0], stdoutContains: ["ok"] }));
  assert.deepEqual(codesOf(weak, "c2"), ["CLI_WEAK_MATCH"]);
  assert.equal(weak.invariants[0].score, 80);

  const longNeedle = single(inv("c3", "command", { exitCode: 0, stdoutContains: ["created user"] }));
  assert.deepEqual(codesOf(longNeedle, "c3"), []);

  const writes = single(inv("c4", "command", { exitCode: 0, stdoutExact: "done" }, { args: ["build", "--out", "x.json"] }));
  assert.deepEqual(codesOf(writes, "c4"), ["CLI_UNCHECKED_SIDE_EFFECT"]);
  const writesChecked = single(
    inv("c5", "command", { exitCode: 0, stdoutExact: "done", fsEffects: [{ path: "x.json", status: "created" }] }, { args: ["-o", "x.json"] })
  );
  assert.deepEqual(codesOf(writesChecked, "c5"), []);
});

test("command: contract-level missing error path with 3+ commands", () => {
  const cmds = [1, 2, 3].map((n) => inv(`c${n}`, "command", { exitCode: 0, stdoutExact: `out${n}` }));
  const report = auditContractStrength(contract(cmds), { holdoutCount: 1 });
  assert.deepEqual(report.contractRisks.map((r) => r.code), ["CLI_NO_ERROR_PATH"]);
  assert.equal(report.score, 95);
  const withErr = auditContractStrength(contract([...cmds, STRONG_CLI_ERR]), { holdoutCount: 1 });
  assert.deepEqual(withErr.contractRisks, []);
});

test("http: status-only, no schema, no content-type", () => {
  const statusOnly = single(inv("h1", "http", { status: 200 }));
  assert.deepEqual(codesOf(statusOnly, "h1"), ["HTTP_STATUS_ONLY"]);
  assert.equal(statusOnly.invariants[0].risks[0].severity, "high");
  assert.match(statusOnly.invariants[0].risks[0].mutantScenario, /empty `\{\}` 200 OK/);

  const noSchema = single(inv("h2", "http", { status: 200, jsonSubset: { a: 1 }, headers: { "content-type": "application/json" } }));
  assert.deepEqual(codesOf(noSchema, "h2"), ["HTTP_NO_SCHEMA"]);

  const noCt = single(inv("h3", "http", { status: 200, jsonSchema: { type: "object" } }));
  assert.deepEqual(codesOf(noCt, "h3"), ["HTTP_NO_CONTENT_TYPE"]);

  const both = single(inv("h4", "http", { status: 200, jsonSubset: { a: 1 } }));
  assert.deepEqual(codesOf(both, "h4"), ["HTTP_NO_CONTENT_TYPE", "HTTP_NO_SCHEMA"]);
  assert.equal(both.invariants[0].score, 75);

  const bodyOnly = single(inv("h5", "http", { status: 200, bodyContains: "hello" }));
  assert.deepEqual(codesOf(bodyOnly, "h5"), ["HTTP_NO_SCHEMA"]);
});

test("http_workflow: single step, no cleanup, weak steps", () => {
  const empty = single(inv("w0", "http_workflow", {}, { steps: [] }));
  assert.deepEqual(codesOf(empty, "w0"), ["WORKFLOW_SINGLE_STEP", "WORKFLOW_WEAK_STEPS"]);

  const dirty = single(
    inv("w1", "http_workflow", {}, {
      steps: [
        { id: "create", method: "POST", path: "/items", expected: { status: 201, jsonSchema: { type: "object" } }, extract: { id: "$.id" } },
        { id: "read", method: "GET", path: "/items/{{vars.id}}", expected: { status: 200 } }
      ]
    })
  );
  assert.deepEqual(codesOf(dirty, "w1"), ["WORKFLOW_NO_CLEANUP"]);
  assert.match(dirty.invariants[0].risks[0].mutantScenario, /Dirty state leaks/);

  const clean = single(
    inv("w2", "http_workflow", {}, {
      steps: [
        { method: "post", path: "/items", expected: { status: 201, jsonSubset: { ok: true } } },
        { method: "GET", path: "/items/1", expected: { status: 200, jsonSchema: { type: "object" } } }
      ],
      finallySteps: [{ method: "DELETE", path: "/items/1" }]
    })
  );
  assert.deepEqual(codesOf(clean, "w2"), []);

  const weak = single(
    inv("w3", "http_workflow", {}, {
      steps: [
        { method: "GET", path: "/a", expected: { status: 200 } },
        { method: "GET", path: "/b", expected: { status: 200 } },
        { method: "GET", path: "/c", expected: { status: 200, jsonSchema: { type: "object" } } }
      ]
    })
  );
  assert.deepEqual(codesOf(weak, "w3"), ["WORKFLOW_WEAK_STEPS"]);
});

test("http_stream and ws_protocol: no assertions", () => {
  const stream = single(inv("s1", "http_stream", { status: 200, minEvents: 0 }));
  assert.deepEqual(codesOf(stream, "s1"), ["STREAM_NO_ASSERTIONS"]);
  const streamOk = single(inv("s2", "http_stream", { minEvents: 3 }));
  assert.deepEqual(codesOf(streamOk, "s2"), []);
  const streamOrdered = single(inv("s3", "http_stream", { orderedEvents: [{ event: "done" }] }));
  assert.deepEqual(codesOf(streamOrdered, "s3"), []);

  const ws = single(inv("ws1", "ws_protocol", {}, { steps: [{ action: "send", text: "hi" }, { action: "close" }] }));
  assert.deepEqual(codesOf(ws, "ws1"), ["STREAM_NO_ASSERTIONS"]);
  assert.equal(ws.invariants[0].domain, "api");
  const wsOk = single(inv("ws2", "ws_protocol", {}, { steps: [{ action: "send", text: "hi" }, { action: "expect", textContains: "hi" }] }));
  assert.deepEqual(codesOf(wsOk, "ws2"), []);
  const wsMsgs = single(inv("ws3", "ws_protocol", { expectMessages: [{ textContains: "x" }] }));
  assert.deepEqual(codesOf(wsMsgs, "ws3"), []);
});

test("web_route and web_flow", () => {
  const statusOnly = single(inv("r1", "web_route", { status: 200 }));
  assert.deepEqual(codesOf(statusOnly, "r1"), ["WEB_NO_RESPONSIVE", "WEB_STATUS_ONLY"]);
  assert.equal(statusOnly.invariants[0].score, 45);
  const noResp = single(inv("r2", "web_route", { status: 200, titleContains: "Home" }));
  assert.deepEqual(codesOf(noResp, "r2"), ["WEB_NO_RESPONSIVE"]);

  const flow = single(inv("f1", "web_flow", { status: 200 }, { steps: [{ action: "click", selector: "#go" }] }));
  assert.deepEqual(codesOf(flow, "f1"), ["WEB_FLOW_NO_ASSERTIONS"]);
  const flowOk = single(inv("f2", "web_flow", { finalUrlIncludes: "/done" }, { steps: [{ action: "click", selector: "#go" }] }));
  assert.deepEqual(codesOf(flowOk, "f2"), []);
});

test("web_ui_states: empty is critical, missing a11y and edge states", () => {
  const empty = single(inv("u1", "web_ui_states", {}, { checks: [] }));
  assert.deepEqual(codesOf(empty, "u1"), ["UI_STATES_EMPTY"]);
  assert.equal(empty.invariants[0].score, 20);
  assert.equal(empty.ok, false);
  assert.equal(empty.exitCode, 1);

  const hoverOnly = single(inv("u2", "web_ui_states", {}, { checks: [{ kind: "hover", selector: "a" }] }));
  assert.deepEqual(codesOf(hoverOnly, "u2"), ["UI_STATES_NO_A11Y_FOCUS", "UI_STATES_NO_EDGE_STATE"]);
  assert.equal(hoverOnly.invariants[0].score, 75);

  const full = single(inv("u3", "web_ui_states", {}, { checks: [{ kind: "keyboard_tab" }, { kind: "error_state" }] }));
  assert.deepEqual(codesOf(full, "u3"), []);
});

test("image and video thresholds", () => {
  const ssim = single(inv("i1", "image_perceptual", {}, {}, { tolerance: { minSSIM: 0.5 } }));
  assert.deepEqual(codesOf(ssim, "i1"), ["VISUAL_PERMISSIVE_THRESHOLD"]);
  const iou = single(inv("i2", "image_layout", {}, {}, { tolerance: { minRegionIoU: 0.4 } }));
  assert.deepEqual(codesOf(iou, "i2"), ["VISUAL_PERMISSIVE_THRESHOLD"]);
  const diff = single(inv("i3", "image_layout", {}, {}, { tolerance: { maxDiffRatio: 0.5 } }));
  assert.deepEqual(codesOf(diff, "i3"), ["VISUAL_PERMISSIVE_THRESHOLD"]);
  const realKeys = single(inv("i4", "image_layout", {}, {}, { tolerance: { minLayoutIoU: 0.3, maxPixelDiffRatio: 0.9 } }));
  assert.deepEqual(codesOf(realKeys, "i4"), ["VISUAL_PERMISSIVE_THRESHOLD"]);
  const tight = single(inv("i5", "image_perceptual", {}, {}, { tolerance: { minSSIM: 0.95, maxPixelDiffRatio: 0.02 } }));
  assert.deepEqual(codesOf(tight, "i5"), []);
  assert.equal(tight.invariants[0].domain, "image");

  const states = [{ id: "a", keyframeArtifact: "a.png" }, { id: "b", keyframeArtifact: "b.png" }];
  const oneState = single(inv("v1", "video_timeline", { states: states.slice(0, 1) }));
  assert.deepEqual(codesOf(oneState, "v1"), ["VIDEO_WEAK_TIMELINE"]);
  const loose = single(inv("v2", "video_timeline", { states }, {}, { tolerance: { minSimilarity: 0.5 } }));
  assert.deepEqual(codesOf(loose, "v2"), ["VIDEO_WEAK_TIMELINE"]);
  const good = single(inv("v3", "video_timeline", { states }, {}, { tolerance: { stateMatchFloor: 0.85 } }));
  assert.deepEqual(codesOf(good, "v3"), []);
});

test("repo_exports, plugin_state_file, plugin_svg_a11y, unknown plugin", () => {
  const repo = single(inv("p1", "repo_exports", { exports: [], filesPresent: [] }));
  assert.deepEqual(codesOf(repo, "p1"), ["REPO_EMPTY_EXPORTS"]);
  assert.equal(repo.invariants[0].domain, "repo");
  const repoOk = single(inv("p2", "repo_exports", { exports: [{ name: "run", kind: "function" }] }));
  assert.deepEqual(codesOf(repoOk, "p2"), []);

  for (const mask of ["*", "$", ""]) {
    const st = single(inv("st1", "plugin_state_file", { jsonSchema: { type: "object" } }, { ignorePaths: [mask] }));
    assert.deepEqual(codesOf(st, "st1"), ["STATE_WILDCARD_MASK"], `mask ${JSON.stringify(mask)}`);
    assert.equal(st.ok, false);
  }
  const noAssert = single(inv("st2", "plugin_state_file", {}, { ignorePaths: ["$.updatedAt"] }));
  assert.deepEqual(codesOf(noAssert, "st2"), ["STATE_NO_ASSERTIONS"]);
  const both = single(inv("st3", "plugin_state_file", {}, { ignorePaths: ["$"] }));
  assert.equal(both.invariants[0].score, 0);
  const stOk = single(inv("st4", "plugin_state_file", { expectedJson: { a: 1 } }));
  assert.deepEqual(codesOf(stOk, "st4"), []);

  const svgScripts = single(inv("svg1", "plugin_svg_a11y", { allowScripts: true }));
  assert.deepEqual(codesOf(svgScripts, "svg1"), ["SVG_WEAK_GUARD"]);
  const svgName = single(inv("svg2", "plugin_svg_a11y", { requireAccessibleName: false }));
  assert.deepEqual(codesOf(svgName, "svg2"), ["SVG_WEAK_GUARD"]);
  const svgOk = single(inv("svg3", "plugin_svg_a11y", { requireViewBox: true }));
  assert.deepEqual(codesOf(svgOk, "svg3"), []);

  const custom = single(inv("x1", "plugin_custom", {}));
  assert.deepEqual(codesOf(custom, "x1"), ["NO_ASSERTIONS"]);
});

test("contract-level: EMPTY_CONTRACT, NO_HARD_GATE, ZERO_HOLDOUTS, SINGLE_PROBE_SURFACE", () => {
  const empty = auditContractStrength(contract([]));
  assert.equal(empty.score, 0);
  assert.equal(empty.grade, "F");
  assert.equal(empty.ok, false);
  assert.equal(empty.exitCode, 1);
  assert.deepEqual(empty.contractRisks.map((r) => r.code), ["EMPTY_CONTRACT"]);
  assert.equal(empty.contractRisks[0].severity, "critical");

  const softOnly = auditContractStrength(
    contract([{ ...STRONG_CLI, severity: "soft" }, { ...STRONG_HTTP, severity: "soft" }]),
    { holdoutCount: 1 }
  );
  assert.deepEqual(softOnly.contractRisks.map((r) => r.code), ["NO_HARD_GATE"]);
  assert.equal(softOnly.summary.soft, 2);
  assert.equal(softOnly.ok, false);
  assert.equal(softOnly.score, 70);

  const noHoldouts = auditContractStrength(contract([STRONG_CLI, STRONG_HTTP]));
  assert.deepEqual(noHoldouts.contractRisks.map((r) => r.code), ["ZERO_HOLDOUTS"]);
  assert.equal(noHoldouts.contractRisks[0].severity, "high");
  assert.equal(noHoldouts.score, 90);
  assert.equal(noHoldouts.ok, true);

  const explicitZero = auditContractStrength(contract([STRONG_CLI]), { holdoutCount: 0 });
  assert.deepEqual(explicitZero.contractRisks.map((r) => r.code).sort(), ["SINGLE_PROBE_SURFACE", "ZERO_HOLDOUTS"]);

  const singleNoOpt = auditContractStrength(contract([STRONG_CLI]));
  assert.deepEqual(singleNoOpt.contractRisks.map((r) => r.code), ["SINGLE_PROBE_SURFACE"]);
});

test("strict vs non-strict gate and minScore", () => {
  const weak = contract([inv("h1", "http", { status: 200 }), inv("c1", "command", { exitCode: 0 })]);
  const lenient = auditContractStrength(weak, { holdoutCount: 1 });
  assert.equal(lenient.score, 55);
  assert.equal(lenient.ok, true);
  assert.equal(lenient.exitCode, 0);
  assert.equal(lenient.strict, false);

  const strict = auditContractStrength(weak, { holdoutCount: 1, strict: true });
  assert.equal(strict.ok, false);
  assert.equal(strict.exitCode, 1);
  assert.equal(strict.strict, true);

  const strictLow = auditContractStrength(weak, { holdoutCount: 1, strict: true, minScore: 50 });
  assert.equal(strictLow.ok, true);
  assert.equal(strictLow.exitCode, 0);

  const critical = contract([STRONG_CLI, inv("st", "plugin_state_file", { jsonSchema: {} }, { ignorePaths: ["*"] })]);
  const critLenient = auditContractStrength(critical, { holdoutCount: 1 });
  assert.equal(critLenient.ok, false);
  assert.equal(critLenient.exitCode, 1);
  assert.equal(critLenient.summary.critical, 1);
});

test("topRisks are sorted deterministically and capped", () => {
  const build = (): ContractV02 =>
    contract([
      inv("b-web", "web_route", { status: 200 }),
      inv("a-http", "http", { status: 200 }),
      inv("z-ui", "web_ui_states", {}, { checks: [] }),
      inv("c-cli", "command", { exitCode: 0, stdoutContains: ["x"] }, { args: ["--out", "f"] }),
      ...Array.from({ length: 6 }, (_, n) => inv(`m${n}`, "http", { status: 200 }))
    ]);
  const report = auditContractStrength(build());
  const top = report.topRisks;
  assert.equal(top.length, 10);
  assert.equal(top[0].code, "UI_STATES_EMPTY");
  assert.equal(top[1].code, "HTTP_STATUS_ONLY");
  assert.equal(top[1].invariantId, "a-http");
  const rank = { critical: 4, high: 3, medium: 2, low: 1 } as const;
  for (let i = 1; i < top.length; i++) {
    const a = top[i - 1];
    const b = top[i];
    assert.ok(
      rank[a.severity] > rank[b.severity] ||
        (rank[a.severity] === rank[b.severity] &&
          (a.deduction > b.deduction ||
            (a.deduction === b.deduction && (a.invariantId ?? "") <= (b.invariantId ?? "")))),
      `order broken at ${i}`
    );
  }
  assert.deepEqual(auditContractStrength(build()), report);
});

test("hardeningBrief is bounded and redacted", () => {
  const many = Array.from({ length: 40 }, (_, n) => inv(`weak-${n}`, "http", { status: 200 }));
  const report = auditContractStrength(contract(many));
  assert.ok(report.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS);
  assert.match(report.hardeningBrief, /Hardening fixes:/);
  assert.match(report.hardeningBrief, /HTTP_STATUS_ONLY @weak-0/);

  for (const max of [1, 10, 80, 300]) {
    const capped = auditContractStrength(contract(many), { maxBriefChars: max });
    assert.ok(capped.hardeningBrief.length <= max, `max ${max} -> ${capped.hardeningBrief.length}`);
    assert.ok(capped.hardeningBrief.length > 0);
  }
  const bad = auditContractStrength(contract(many), { maxBriefChars: -5 });
  assert.ok(bad.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS);

  const fakeKey = ["sk", "live", "abcdefghijklmnopqrstuvwx1234"].join("_");
  const vaultId = "probe .vibecode-vault/holdouts/secret-01.json";
  const leaky = auditContractStrength(
    contract([inv(`token=${fakeKey}`, "http", { status: 200 }), inv(vaultId, "command", { exitCode: 0 })])
  );
  const blob = `${leaky.hardeningBrief}\n${formatPrettyMutationAudit(leaky)}`;
  assert.ok(!blob.includes(fakeKey), "secret leaked");
  assert.ok(!blob.includes(".vibecode-vault"), "vault path leaked");
});

test("malformed, null-prototype and polluted inputs never throw", () => {
  for (const bad of [null, undefined, 42, "x", [], {}, { invariants: "nope" }, { invariants: null }]) {
    const r = auditContractStrength(bad as unknown as ContractV02);
    assert.equal(r.score, 0);
    assert.equal(r.grade, "F");
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 1);
    assert.ok(r.hardeningBrief.length > 0);
  }

  const nullProto = Object.create(null) as Record<string, unknown>;
  const nullInv = Object.create(null) as Record<string, unknown>;
  Object.assign(nullInv, { id: "np", type: "http", severity: "hard", expected: Object.assign(Object.create(null), { status: 200 }) });
  nullProto.invariants = [nullInv, STRONG_CLI];
  const np = auditContractStrength(nullProto as unknown as ContractV02, { holdoutCount: 1 });
  assert.deepEqual(codesOf(np, "np"), ["HTTP_STATUS_ONLY"]);

  const throwing = { id: "boom", type: "http", severity: "hard" } as Record<string, unknown>;
  Object.defineProperty(throwing, "expected", { enumerable: true, get() { throw new Error("trap"); } });
  const mixed = auditContractStrength(contract([null, 7, throwing, { type: "", id: "blank" }, STRONG_CLI]), { holdoutCount: 1 });
  assert.equal(mixed.summary.invariants, 5);
  assert.deepEqual(codesOf(mixed, "invariant-1"), ["MALFORMED_INVARIANT"]);
  assert.deepEqual(codesOf(mixed, "invariant-2"), ["MALFORMED_INVARIANT"]);
  assert.deepEqual(codesOf(mixed, "boom"), ["HTTP_STATUS_ONLY"]);
  assert.deepEqual(codesOf(mixed, "blank"), ["MALFORMED_INVARIANT"]);

  const protoKey = JSON.parse('{"id":"__proto__","type":"http","severity":"hard","expected":{"status":200,"__proto__":{"jsonSchema":{"type":"object"}}}}');
  const polluted = auditContractStrength(contract([protoKey, STRONG_CLI]), { holdoutCount: 1 });
  assert.deepEqual(codesOf(polluted, "__proto__"), ["HTTP_STATUS_ONLY"]);
  assert.equal(({} as Record<string, unknown>).jsonSchema, undefined);

  const options = Object.create({ strict: true, minScore: 99 }) as Record<string, unknown>;
  const inherited = auditContractStrength(contract([STRONG_CLI, inv("h", "http", { status: 200 })]), options);
  assert.equal(inherited.strict, false, "inherited options must be ignored");
});

test("formatPrettyMutationAudit renders summary, domains and risks without ANSI", () => {
  const report = auditContractStrength(
    contract([STRONG_CLI, inv("api-health", "http", { status: 200 }), inv("ui", "web_ui_states", {}, { checks: [] })])
  );
  const out = formatPrettyMutationAudit(report);
  assert.ok(!out.includes("\x1b"), "no ANSI by default");
  assert.match(out, /Oracle strength audit: grade [A-F] \(\d+\/100\) FAIL/);
  assert.match(out, /Invariants: 3 \(hard 3, soft 0\), holdouts 0/);
  assert.match(out, /By domain:/);
  assert.match(out, /\n  api\s+1\s+55  D/);
  assert.match(out, /Top stub-bypass mutation risks:/);
  assert.match(out, /1\. \[CRITICAL\] UI_STATES_EMPTY \(ui\)/);
  assert.match(out, /mutant: An empty `\{\}` 200 OK handler false-passes\./);
  assert.match(out, /fix: /);

  const colored = formatPrettyMutationAudit(report, { color: true });
  assert.ok(colored.includes("\x1b["));

  const clean = formatPrettyMutationAudit(
    auditContractStrength(contract([STRONG_CLI, STRONG_CLI_ERR, STRONG_HTTP]), { holdoutCount: 1 })
  );
  assert.match(clean, /PASS/);
  assert.match(clean, /No stub-bypass mutation risks detected\./);

  const hostile = auditContractStrength(contract([inv("evil\x1b[31m\nid\u0007", "http", { status: 200 })]));
  const hostileOut = formatPrettyMutationAudit(hostile);
  assert.ok(!hostileOut.includes("\x1b"));
  assert.ok(!hostileOut.includes("\u0007"));
  assert.doesNotThrow(() => formatPrettyMutationAudit({} as unknown as MutationAuditReport));
});

test("Cycle 10 perf_budget mutation audit: PERF_NO_BUDGET (-45 high) and PERF_SINGLE_RUN (-10 low)", () => {
  const noBudget = single(inv("pf-no-budget", "perf_budget", { status: 200 }, { kind: "http", path: "/h", runs: 5 }));
  assert.deepEqual(codesOf(noBudget, "pf-no-budget"), ["PERF_NO_BUDGET"]);
  assert.equal(noBudget.invariants[0].score, 55);
  assert.equal(noBudget.invariants[0].risks[0].severity, "high");
  assert.equal(noBudget.invariants[0].risks[0].deduction, 45);
  assert.equal(noBudget.invariants[0].domain, "api");

  const singleRun = single(inv("pf-single-run", "perf_budget", { maxP95Ms: 100 }, { kind: "http", path: "/h", runs: 1 }));
  assert.deepEqual(codesOf(singleRun, "pf-single-run"), ["PERF_SINGLE_RUN"]);
  assert.equal(singleRun.invariants[0].score, 90);
  assert.equal(singleRun.invariants[0].risks[0].severity, "low");
  assert.equal(singleRun.invariants[0].risks[0].deduction, 10);

  const bothWeak = single(inv("pf-both", "perf_budget", {}, { kind: "command", args: ["--help"], runs: 1 }, { domain: "cli" }));
  assert.deepEqual(codesOf(bothWeak, "pf-both"), ["PERF_NO_BUDGET", "PERF_SINGLE_RUN"]);
  assert.equal(bothWeak.invariants[0].score, 45);
  assert.equal(bothWeak.invariants[0].domain, "cli");

  const strong = single(inv("pf-strong", "perf_budget", { maxP95Ms: 120, maxBytes: 4096 }, { kind: "http", path: "/h", runs: 5 }));
  assert.deepEqual(codesOf(strong, "pf-strong"), []);
  assert.equal(strong.invariants[0].score, 100);
  assert.equal(strong.invariants[0].grade, "A");
});

test("Cycle 11 fixtures mutation audit: FIXTURE_UNBALANCED_LIFECYCLE (-5 low) for setup without teardown", () => {
  const baseInvs = [STRONG_CLI, STRONG_CLI_ERR, STRONG_HTTP];

  const balanced = auditContractStrength(
    {
      ...contract(baseInvs),
      fixtures: {
        seedFiles: [{ path: "data/state.json", content: "{}" }],
        httpSetup: [{ method: "POST", path: "/__reset" }],
        httpTeardown: [{ method: "POST", path: "/__cleanup" }],
        commandSetup: [{ command: "node", args: ["seed.mjs"] }],
        commandTeardown: [{ command: "node", args: ["cleanup.mjs"] }]
      }
    },
    { holdoutCount: 2, strict: true }
  );
  assert.deepEqual(balanced.contractRisks, []);
  assert.equal(balanced.score, 100);
  assert.equal(balanced.grade, "A");

  const seedOnly = auditContractStrength(
    {
      ...contract(baseInvs),
      fixtures: { seedFiles: [{ path: "data/state.json", content: "{}" }] }
    },
    { holdoutCount: 2 }
  );
  assert.deepEqual(seedOnly.contractRisks, []);
  assert.equal(seedOnly.score, 100);

  const httpUnbalanced = auditContractStrength(
    {
      ...contract(baseInvs),
      fixtures: { httpSetup: [{ method: "POST", path: "/__reset" }] }
    },
    { holdoutCount: 2 }
  );
  assert.deepEqual(httpUnbalanced.contractRisks.map((r) => r.code), ["FIXTURE_UNBALANCED_LIFECYCLE"]);
  assert.equal(httpUnbalanced.contractRisks[0].severity, "low");
  assert.equal(httpUnbalanced.contractRisks[0].deduction, 5);
  assert.equal(httpUnbalanced.score, 95);

  const cmdUnbalanced = auditContractStrength(
    {
      ...contract(baseInvs),
      fixtures: { commandSetup: [{ command: "node", args: ["seed.mjs"] }] }
    },
    { holdoutCount: 2 }
  );
  assert.deepEqual(cmdUnbalanced.contractRisks.map((r) => r.code), ["FIXTURE_UNBALANCED_LIFECYCLE"]);
  assert.equal(cmdUnbalanced.score, 95);
});
