import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  normalizeContract,
  validateContract,
  validateJsonSchema,
  queryJsonPath,
  makeDefaultContract,
  VALID_TYPES
} from "../dist/core/schema.js";
import { scoreReport } from "../dist/core/parity.js";
import { normalizeText, diffLines, diffJsonSubset } from "../dist/core/diff.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { getOracle, verifyContract } from "../dist/oracles/index.js";
import { VibecodeError } from "../dist/core/errors.js";
import { createDefaultPluginRegistry } from "../dist/plugins/builtins.js";
import { PluginRegistry } from "../dist/plugins/registry.js";
import type { ContractV02, Invariant, InvariantResult, InvariantStatus } from "../dist/core/types.js";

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

test("Cycle 4 schema: validates http_workflow, http_stream, and ws_protocol invariants and rejects invalid shapes", () => {
  assert.equal(VALID_TYPES.has("http_workflow"), true);
  assert.equal(VALID_TYPES.has("http_stream"), true);
  assert.equal(VALID_TYPES.has("ws_protocol"), true);

  const valid = makeDefaultContract({ name: "proto-suite", domain: "api", source: "http://127.0.0.1:8080" });
  valid.invariants = [
    {
      id: "inv-wf",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Stateful workflow",
      tags: ["api", "workflow"],
      input: {
        cookieJar: true,
        vars: { user: "alice" },
        steps: [
          { id: "login", method: "POST", path: "/login", extract: { token: "$.token" }, expected: { status: 200 } },
          { id: "me", method: "GET", path: "/me", headers: { Authorization: "Bearer {{steps.login.extracted.token}}" }, expected: { status: 200 } }
        ],
        finallySteps: [{ id: "logout", method: "POST", path: "/logout", expected: { status: 204 } }]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-sse",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "SSE stream",
      tags: ["api", "stream"],
      input: { path: "/events", format: "sse", maxBytes: 65536, maxEvents: 50 },
      expected: {
        status: 200,
        minEvents: 2,
        maxEvents: 10,
        maxDurationMs: 5000,
        forbidMalformedEvents: true,
        orderedEvents: [{ event: "start" }],
        terminalEvent: { event: "done", dataExact: "[DONE]" }
      },
      tolerance: {}
    },
    {
      id: "inv-ndjson",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "NDJSON stream",
      tags: ["api", "stream"],
      input: { path: "/ndjson", format: "ndjson" },
      expected: { status: 200, minEvents: 1 },
      tolerance: {}
    },
    {
      id: "inv-auto-stream",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Auto-detected stream",
      tags: ["api", "stream"],
      input: { path: "/auto", format: "auto" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-ws",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "WebSocket echo",
      tags: ["api", "ws"],
      input: {
        path: "/ws",
        maxMessageBytes: 65536,
        steps: [
          { action: "send", text: "ping" },
          { action: "expect", textExact: "pong" },
          { action: "close", code: 1000 }
        ]
      },
      expected: { closeCode: 1000, maxDurationMs: 5000 },
      tolerance: {}
    }
  ];

  const validRes = validateContract(valid);
  assert.deepEqual(validRes.errors, []);
  assert.equal(validRes.ok, true);

  // Spec writer deterministically renders all 3 types while redacting sensitive vars/headers
  const specContract: ContractV02 = {
    ...valid,
    invariants: [
      {
        ...valid.invariants[0],
        input: {
          ...valid.invariants[0].input,
          vars: { user: "alice", apiKey: "sk_live_never_render_this" }
        }
      },
      valid.invariants[1],
      valid.invariants[4]
    ]
  };
  const specMd = buildSpecMarkdown(specContract);
  assert.match(specMd, /inv-wf \(http_workflow, hard\)/);
  assert.match(specMd, /inv-sse \(http_stream, hard\)/);
  assert.match(specMd, /inv-ws \(ws_protocol, hard\)/);
  assert.equal(specMd.includes("sk_live_never_render_this"), false);

  // Invalid shapes must fail with exact error paths
  const invalid = makeDefaultContract({ name: "proto-bad", domain: "api", source: "http://127.0.0.1:8080" });
  invalid.invariants = [
    {
      id: "bad-wf-empty",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Missing workflow steps",
      tags: [],
      input: { steps: [] },
      expected: {},
      tolerance: {}
    },
    {
      id: "bad-wf-step",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Malformed workflow step",
      tags: [],
      input: { steps: [{ id: "", method: "GET" }] as unknown as Invariant["input"]["steps"], finallySteps: "nope" as unknown as Invariant["input"]["finallySteps"] },
      expected: {},
      tolerance: {}
    },
    {
      id: "bad-ws-empty",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "Missing ws steps",
      tags: [],
      input: {},
      expected: { closeCode: 1000 },
      tolerance: {}
    },
    {
      id: "bad-ws-action",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "Invalid ws action",
      tags: [],
      input: { steps: [{ action: "bogus" }] as unknown as Invariant["input"]["steps"] },
      expected: {},
      tolerance: {}
    },
    {
      id: "bad-stream-format",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Invalid stream format",
      tags: [],
      input: { path: "/s", format: "xml" as unknown as "sse" },
      expected: { status: 200 },
      tolerance: {}
    }
  ];

  const badRes = validateContract(invalid);
  assert.equal(badRes.ok, false);
  const paths = badRes.errors.map((e) => e.path);
  assert.ok(paths.includes("$.invariants[0].input.steps"));
  assert.ok(paths.includes("$.invariants[1].input.steps[0].id"));
  assert.ok(paths.includes("$.invariants[1].input.steps[0].path"));
  assert.ok(paths.includes("$.invariants[1].input.finallySteps"));
  assert.ok(paths.includes("$.invariants[2].input.steps"));
  assert.ok(paths.includes("$.invariants[3].input.steps[0].action"));
  assert.ok(paths.includes("$.invariants[4].input.format"));
});

test("Cycle 4 wiring: verifyContract executes http_workflow, http_stream, and ws_protocol end-to-end with cache, holdout redaction, and anti-cheat", async () => {
  assert.equal(typeof (await getOracle("http_workflow")), "function");
  assert.equal(typeof (await getOracle("http_stream")), "function");
  assert.equal(typeof (await getOracle("ws_protocol")), "function");

  const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  let cleanedUp = false;
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && reqPath === "/login") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "sid=sess_e2e_ok; Path=/; HttpOnly"
      });
      res.end(JSON.stringify({ token: "tok_e2e_ok" }));
      return;
    }
    if (req.method === "GET" && reqPath === "/profile") {
      const ok = req.headers.authorization === "Bearer tok_e2e_ok" && String(req.headers.cookie || "").includes("sid=sess_e2e_ok");
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { user: "alice" } : { error: "unauthorized" }));
      return;
    }
    if (req.method === "DELETE" && reqPath === "/session") {
      cleanedUp = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && reqPath === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("event: delta\ndata: {\"chunk\":\"hi\"}\n\nevent: done\ndata: [DONE]\n\n");
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  server.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] || "");
    const accept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on("data", (buf: Buffer) => {
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x1) {
        const reply = Buffer.from(JSON.stringify({ ok: true, echo: "hello" }), "utf8");
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      } else if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
      }
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c4-wiring-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const contract = makeDefaultContract({ name: "c4-e2e", domain: "api", source: baseUrl });
    contract.invariants = [
      {
        id: "inv-wf-e2e",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "Login, fetch profile, and clean up session",
        tags: ["api"],
        input: {
          cookieJar: true,
          steps: [
            { id: "login", method: "POST", path: "/login", extract: { token: "$.token" }, expected: { status: 200 } },
            {
              id: "profile",
              method: "GET",
              path: "/profile",
              headers: { Authorization: "Bearer {{steps.login.extracted.token}}" },
              expected: { status: 200, jsonSubset: { user: "alice" } }
            }
          ],
          finallySteps: [{ id: "cleanup", method: "DELETE", path: "/session", expected: { status: 204 } }]
        },
        expected: {},
        tolerance: {}
      },
      {
        id: "inv-sse-e2e",
        domain: "api",
        type: "http_stream",
        severity: "hard",
        description: "SSE stream emits delta and done",
        tags: ["api"],
        input: { path: "/sse", format: "sse" },
        expected: {
          status: 200,
          minEvents: 2,
          orderedEvents: [{ event: "delta", jsonSubset: { chunk: "hi" } }],
          terminalEvent: { event: "done", dataExact: "[DONE]" }
        },
        tolerance: {}
      },
      {
        id: "inv-ws-e2e",
        domain: "api",
        type: "ws_protocol",
        severity: "hard",
        description: "WebSocket sends JSON and closes cleanly",
        tags: ["api"],
        input: {
          path: "/ws",
          steps: [
            { action: "send", text: "hello" },
            { action: "expect", jsonSubset: { ok: true, echo: "hello" } },
            { action: "close", code: 1000 }
          ]
        },
        expected: { closeCode: 1000 },
        tolerance: {}
      }
    ];

    const passReport = await verifyContract(contract, { target: baseUrl, cwd: tmpDir, useCache: true });
    assert.equal(passReport.gate.passed, true, `Expected pass: ${JSON.stringify(passReport)}`);
    assert.equal(passReport.hard.passed, 3);
    assert.equal(passReport.hard.total, 3);
    assert.equal(passReport.antiCheat?.status, "clean");
    assert.equal(cleanedUp, true);

    // Holdout failure in http_workflow must be redacted when revealHoldouts is false
    const holdoutContract: ContractV02 = {
      ...contract,
      invariants: [
        ...contract.invariants,
        {
          id: "inv-wf-holdout",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "Hidden workflow check",
          tags: ["holdout"],
          holdout: true,
          holdoutHint: "Verify admin workflow access control",
          input: {
            steps: [{ id: "admin", method: "GET", path: "/missing-secret-route", expected: { status: 200 } }]
          },
          expected: {},
          tolerance: {}
        }
      ]
    };
    const holdoutReport = await verifyContract(holdoutContract, { target: baseUrl, cwd: tmpDir, useCache: true });
    assert.equal(holdoutReport.gate.passed, false);
    const hiddenRes = holdoutReport.results.find((r) => r.id === "inv-wf-holdout");
    assert.ok(hiddenRes);
    assert.equal(hiddenRes.status, "fail");
    assert.equal(hiddenRes.metrics?.redacted, true);
    assert.deepEqual(hiddenRes.failures, ["Verify admin workflow access control"]);
    assert.equal(JSON.stringify(hiddenRes).includes("missing-secret-route"), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Cycle 6 schema & spec-writer: validates plugin_* invariant types, preserves plugin fields, rejects malformed names, and redacts spec secrets", () => {
  const secretToken = ["tok", "spec", "plugin", "secret9911"].join("_");
  const rawContract = {
    schemaVersion: "0.2.0",
    target: { name: "plugin-demo", domains: ["repo", "image"], sources: [{ id: "src-1", kind: "repo", ref: "." }] },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn" },
    invariants: [
      {
        id: "inv-svg-1",
        domain: "image",
        type: "plugin_svg_a11y",
        severity: "hard",
        description: "Audit accessible SVG icon",
        tags: ["svg", "a11y"],
        input: { path: "assets/logo.svg" },
        expected: { requireViewBox: true, requireAccessibleName: true, minElements: 2, requiredIds: ["root"] },
        tolerance: {}
      },
      {
        id: "inv-state-1",
        domain: "repo",
        type: "plugin_state_file",
        severity: "hard",
        description: "Verify normalized state JSON",
        tags: ["state"],
        input: { path: "state.json", ignorePaths: ["$.updatedAt"] },
        expected: { jsonSubset: { version: 2 }, jsonPaths: [{ path: "$.status", equals: "ready" }] },
        tolerance: {}
      },
      {
        id: "inv-custom-1",
        domain: "repo",
        type: "plugin_custom-check_2",
        severity: "hard",
        description: "Custom plugin invariant",
        tags: ["custom"],
        input: {
          path: "data.txt",
          customParam: "kept",
          apiKey: secretToken,
          headers: { Authorization: `Bearer ${secretToken}` },
          vaultNote: "/home/dev/.vibecode-vault/abc123/holdouts.json"
        },
        expected: { customRule: "strict", secret: secretToken },
        tolerance: { maxDrift: 0 }
      }
    ]
  };

  const normalized = normalizeContract(rawContract);
  const val = validateContract(normalized);
  assert.deepEqual(val.errors, []);
  assert.equal(val.ok, true);
  assert.deepEqual(normalized.invariants[0].expected.requiredIds, ["root"]);
  assert.deepEqual(normalized.invariants[1].input.ignorePaths, ["$.updatedAt"]);
  assert.equal(normalized.invariants[2].input.customParam, "kept");
  assert.equal(normalized.invariants[2].expected.customRule, "strict");

  const specMd = buildSpecMarkdown(normalized);
  assert.match(specMd, /inv-svg-1 \(plugin_svg_a11y, hard\)/);
  assert.match(specMd, /inv-state-1 \(plugin_state_file, hard\)/);
  assert.match(specMd, /inv-custom-1 \(plugin_custom-check_2, hard\)/);
  assert.match(specMd, /assets\/logo\.svg/);
  assert.match(specMd, /\$\.updatedAt/);
  assert.equal(specMd.includes(secretToken), false, "spec-writer must redact plugin secrets");
  assert.equal(specMd.includes(".vibecode-vault"), false, "spec-writer must redact vault paths in plugin inputs");

  for (const badType of ["plugin_", "plugin_1bad", "plugin_Upper", "plugin_a/b", `plugin_${"a".repeat(49)}`]) {
    const bad = makeDefaultContract({ name: "bad-plugin-type", domain: "repo", source: "." });
    bad.invariants = [
      {
        id: "inv-bad",
        domain: "repo",
        type: badType as Invariant["type"],
        severity: "hard",
        description: "invalid plugin type",
        tags: [],
        input: { path: "x" },
        expected: { ok: true },
        tolerance: {}
      }
    ];
    const res = validateContract(bad);
    assert.equal(res.ok, false, `Expected invalid plugin type "${badType}" to fail validation`);
    assert.ok(res.errors.some((e) => e.path === "$.invariants[0].type"));
  }
});

test("Cycle 6 wiring: verifyContract runs built-in plugins, custom pluginRegistry, unregistered skip, and deterministic parallel concurrency with replay cache", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c6-wiring-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Logo</title><rect id="bg" width="24" height="24"/><circle cx="12" cy="12" r="6"/></svg>',
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "state.json"),
      JSON.stringify({ version: 2, status: "ready", updatedAt: "2026-12-04T00:00:00Z" }),
      "utf8"
    );

    const builtinContract = makeDefaultContract({ name: "c6-builtins", domain: "repo", source: "." });
    builtinContract.invariants = [
      {
        id: "inv-svg",
        domain: "repo",
        type: "plugin_svg_a11y",
        severity: "hard",
        description: "Built-in SVG a11y plugin",
        tags: ["plugin"],
        input: { path: "logo.svg" },
        expected: { minElements: 2, requiredIds: ["bg"] },
        tolerance: {}
      },
      {
        id: "inv-state",
        domain: "repo",
        type: "plugin_state_file",
        severity: "hard",
        description: "Built-in state JSON plugin",
        tags: ["plugin"],
        input: { path: "state.json", ignorePaths: ["$.updatedAt"] },
        expected: { jsonSubset: { version: 2, status: "ready" } },
        tolerance: {}
      },
      {
        id: "inv-unregistered",
        domain: "repo",
        type: "plugin_not_installed",
        severity: "soft",
        description: "Missing plugin skips cleanly",
        tags: ["plugin"],
        input: { path: "state.json" },
        expected: {},
        tolerance: {}
      }
    ];

    const builtinReport = await verifyContract(builtinContract, {
      target: ".",
      cwd: tmpDir,
      concurrency: 3,
      useCache: true
    });
    assert.equal(builtinReport.gate.passed, true, JSON.stringify(builtinReport));
    assert.deepEqual(
      builtinReport.results.map((r) => [r.id, r.status]),
      [
        ["inv-svg", "pass"],
        ["inv-state", "pass"],
        ["inv-unregistered", "skipped"]
      ]
    );
    assert.match(builtinReport.results[2].reason ?? "", /No plugin registered for invariant type: plugin_not_installed/);

    // Replay cache second run under concurrency=3 hits cached passing invariants cleanly
    const cachedReport = await verifyContract(builtinContract, {
      target: ".",
      cwd: tmpDir,
      concurrency: 3,
      useCache: true
    });
    assert.equal(cachedReport.results[0].metrics?.cached, true);
    assert.equal(cachedReport.results[1].metrics?.cached, true);

    // Parallel custom plugin execution with reverse-skewed delays keeps 100% deterministic order + holdout redaction
    const reg = createDefaultPluginRegistry();
    const completionOrder: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    reg.register({
      kind: "oracle",
      name: "skewed-delay-plugin",
      invariantTypes: ["plugin_skew"],
      async verify(inv) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const delayMs = typeof inv.input.delayMs === "number" ? inv.input.delayMs : 10;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        completionOrder.push(inv.id);
        inFlight--;
        if (inv.expected.shouldFail === true) {
          return { status: "fail", score: 0, failures: [`secret detail ${inv.id}`] };
        }
        return { status: "pass", score: 1, metrics: { candidateOutputHash: `hash-${inv.id}` } };
      }
    });

    const parallelContract = makeDefaultContract({ name: "c6-parallel", domain: "repo", source: "." });
    parallelContract.invariants = [
      { id: "p-0", domain: "repo", type: "plugin_skew", severity: "hard", description: "0", tags: [], input: { delayMs: 80 }, expected: { ok: true }, tolerance: {} },
      { id: "p-1", domain: "repo", type: "plugin_skew", severity: "hard", description: "1", tags: [], input: { delayMs: 55 }, expected: { ok: true }, tolerance: {} },
      { id: "p-2", domain: "repo", type: "plugin_skew", severity: "hard", description: "2", tags: [], input: { delayMs: 25 }, expected: { ok: true }, tolerance: {} },
      { id: "p-3", domain: "repo", type: "plugin_skew", severity: "hard", description: "3", tags: [], input: { delayMs: 5 }, expected: { ok: true }, tolerance: {} },
      {
        id: "p-4-holdout",
        domain: "repo",
        type: "plugin_skew",
        severity: "hard",
        description: "4",
        tags: ["holdout"],
        holdout: true,
        holdoutHint: "Holdout plugin hint",
        input: { delayMs: 10 },
        expected: { shouldFail: true },
        tolerance: {}
      }
    ];

    const parReport = await verifyContract(parallelContract, {
      target: ".",
      cwd: tmpDir,
      concurrency: 4,
      pluginRegistry: reg
    });
    assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `Expected 2 <= maxInFlight <= 4, got ${maxInFlight}`);
    assert.deepEqual(
      parReport.results.map((r) => r.id),
      ["p-0", "p-1", "p-2", "p-3", "p-4-holdout"],
      "verifyContract must preserve exact deterministic invariant ordering under parallel execution"
    );
    assert.notDeepEqual(completionOrder, ["p-0", "p-1", "p-2", "p-3", "p-4-holdout"]);
    const holdoutRes = parReport.results[4];
    assert.equal(holdoutRes.status, "fail");
    assert.equal(holdoutRes.metrics?.redacted, true);
    assert.deepEqual(holdoutRes.failures, ["Holdout plugin hint"]);
    assert.equal(JSON.stringify(holdoutRes).includes("secret detail"), false);

    // Custom empty PluginRegistry returns skipped for built-in types if explicitly isolated
    const emptyReg = new PluginRegistry();
    const isolatedReport = await verifyContract(
      { ...builtinContract, invariants: [builtinContract.invariants[0]] },
      { target: ".", cwd: tmpDir, pluginRegistry: emptyReg }
    );
    assert.equal(isolatedReport.results[0].status, "skipped");

    // Invalid concurrency rejects with CONFIG_INVALID
    for (const badConcurrency of [0, 9, 1.5, -1]) {
      await assert.rejects(
        () => verifyContract(builtinContract, { target: ".", cwd: tmpDir, concurrency: badConcurrency }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Cycle 7 schema/spec/diagnose: web_ui_states is a valid type, renders without leaking literals, and classifies state vs behavioral failures", async () => {
  const { classifyFailure } = await import("../dist/diagnostics/diagnose.js");
  assert.equal(VALID_TYPES.has("web_ui_states"), true);
  assert.equal(typeof (await getOracle("web_ui_states")), "function");

  const typedSecret = ["typed", "password", "value", "c7"].join("-");
  const storageSecret = ["stored", "jwt", "value", "c7"].join("-");
  const contract = makeDefaultContract({ name: "ui", domain: "web", source: "http://ref.test" });
  contract.invariants = [
    {
      id: "inv-ui", domain: "web", type: "web_ui_states", severity: "hard", description: "UI states", tags: [],
      input: {
        path: "/login",
        checks: [
          { id: "tab", kind: "keyboard_tab", expectedFocusOrder: ["#email", "#password", "#submit"] },
          { id: "err", kind: "error_state", selector: "#form-error", trigger: { action: "fill", selector: "#password", value: typedSecret }, expectRoleAlert: true },
          { id: "tmpl", kind: "error_state", selector: "#e2", trigger: { action: "fill", selector: "#otp", value: "{{vars.OTP}}" } },
          { id: "store", kind: "storage", area: "localStorage", key: "auth_jwt", expectEquals: storageSecret }
        ]
      },
      expected: {}, tolerance: {}
    }
  ];
  assert.equal(validateContract(contract).ok, true, JSON.stringify(validateContract(contract).errors));
  const spec = buildSpecMarkdown(contract);
  assert.match(spec, /inv-ui \(web_ui_states, hard\)/);
  assert.match(spec, /UI State Checks \(4\)/);
  assert.match(spec, /focus order `#email` → `#password` → `#submit`/);
  assert.match(spec, /`\{\{vars\.OTP\}\}`/);
  assert.equal(spec.includes(typedSecret), false, "typed trigger value leaked into SPEC.md");
  assert.equal(spec.includes(storageSecret), false, "storage expectEquals leaked into SPEC.md");

  const empty = structuredClone(contract);
  empty.invariants[0].input = { checks: [] };
  assert.ok(validateContract(empty).errors.some((e) => /non-empty checks array/.test(e.message)));
  const badKind = structuredClone(contract);
  badKind.invariants[0].input = { checks: [{ kind: "teleport" }] };
  assert.ok(validateContract(badKind).errors.some((e) => e.path.endsWith("checks[0].kind")));

  const base = { id: "inv-ui", type: "web_ui_states", severity: "hard" as const, status: "fail" as const, score: 0 };
  const tabFail = classifyFailure({
    ...base,
    failures: ["[tab] focus trap detected: keyboard Tab stuck on #email"],
    diff: { url: "http://x/", checks: { tab: { kind: "keyboard_tab", failures: ["trap"] }, tab2: { kind: "keyboard_tab", failures: ["x"] } } },
    metrics: { checks: [{ id: "tab", kind: "keyboard_tab", status: "fail" }, { id: "tab2", kind: "keyboard_tab", status: "fail" }] }
  } as InvariantResult);
  assert.equal(tabFail.category, "STATE_ORDER_BROKEN");
  assert.equal((tabFail.headline.match(/keyboard_tab/g) || []).length, 1, `duplicate kind tags in: ${tabFail.headline}`);
  for (const kind of ["disabled", "error_state"]) {
    const cls = classifyFailure({ ...base, failures: [`[${kind}] mismatch`], metrics: { checks: [{ id: kind, kind, status: "fail" }] } } as InvariantResult);
    assert.equal(cls.category, "STATE_ORDER_BROKEN", kind);
  }
  const hoverFail = classifyFailure({
    ...base,
    failures: ["[hover] expected .btn to have class \"hovered\""],
    metrics: { checks: [{ id: "hover", kind: "hover", status: "fail" }, { id: "tab", kind: "keyboard_tab", status: "pass" }] }
  } as InvariantResult);
  assert.equal(hoverFail.category, "BEHAVIORAL_MISMATCH");
});

test("Cycle 7 oracles: per-invariant target resolution (incl. plugins), runtime-var cache bypass, and deep scrubbing of every oracle/plugin string", async () => {
  const secret = ["vc", "oracle", "c7", String(process.pid), String(Date.now())].join("_");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-oracles-"));
  try {
    const seenTargets: Record<string, string> = {};
    const registry = new PluginRegistry();
    registry.register({
      kind: "oracle",
      name: "c7-echo",
      invariantTypes: ["plugin_echo"],
      verify: (inv: Invariant, ctx: { target: string }) => {
        seenTargets[inv.id] = ctx.target;
        const nested: Record<string, unknown> = { note: `leak ${secret}`, [secret]: "key-leak" };
        nested.self = nested;
        return {
          status: "fail" as InvariantStatus, score: 0,
          failures: [`plugin saw ${secret}`],
          reason: `reason ${encodeURIComponent(secret + "/x")}`,
          diff: { nested },
          metrics: { list: [secret, { deep: secret }] }
        };
      }
    });
    const contract = makeDefaultContract({ name: "c7", domain: "repo", source: "." });
    contract.target.domains = ["repo", "cli"];
    contract.invariants = [
      { id: "p-repo", domain: "repo", type: "plugin_echo", severity: "hard", description: "", tags: [], input: {}, expected: {}, tolerance: {} },
      { id: "p-cli", domain: "cli", type: "plugin_echo", severity: "hard", description: "", tags: [], input: {}, expected: {}, tolerance: {} }
    ];
    const report = await verifyContract(contract, {
      target: "fallback-target",
      targets: { repo: "repo-target" },
      vars: { TOKEN: secret },
      cwd: tmp,
      useCache: true,
      pluginRegistry: registry
    });
    assert.deepEqual(seenTargets, { "p-repo": "repo-target", "p-cli": "fallback-target" });
    const text = JSON.stringify(report);
    assert.equal(text.includes(secret), false, "runtime secret leaked from plugin result");
    assert.equal(text.includes(encodeURIComponent(secret + "/x").slice(0, secret.length)), false);
    assert.match(text, /\[Circular\]/);
    assert.equal(fs.existsSync(path.join(tmp, ".vibecode", "cache.json")), false, "runtime vars must bypass the replay cache");

    await assert.rejects(() => verifyContract(contract, { target: "", targets: { desktop: "x" } as never, cwd: tmp }), /Invalid target domain/);
    await assert.rejects(() => verifyContract(contract, { target: ".", vars: { TOKEN: 7 } as never, cwd: tmp }), /must be a string/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Cycle 7 stream: http_stream interpolates {{vars.*}} in headers/body/path and scrubs runtime values from outcomes", async () => {
  const { verifyHttpStream } = await import("../dist/oracles/stream.js");
  const secret = ["vc", "stream", "c7", String(Date.now())].join("_");
  let seen: { auth?: string; body?: string; url?: string } = {};
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = { auth: String(req.headers.authorization), body, url: req.url };
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ echo: secret }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as { port: number }).port;
    const out = await verifyHttpStream(
      {
        id: "s", domain: "api", type: "http_stream", severity: "hard", description: "", tags: [],
        input: { method: "POST", path: "/s/{{vars.TOKEN}}", headers: { Authorization: "Bearer {{vars.TOKEN}}" }, body: { token: "{{vars.TOKEN}}" }, format: "ndjson" },
        expected: { orderedEvents: [{ dataContains: "never-there" }] },
        tolerance: {}
      } as Invariant,
      { target: `http://127.0.0.1:${port}`, vars: { TOKEN: secret } }
    );
    assert.equal(seen.auth, `Bearer ${secret}`);
    assert.equal(JSON.parse(String(seen.body)).token, secret);
    assert.equal(seen.url, `/s/${secret}`);
    assert.equal(out.status, "fail");
    assert.equal(JSON.stringify(out).includes(secret), false, "runtime secret leaked from http_stream outcome");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Cycle 10 schema/registry/target-map/impact/spec: perf_budget validation, domain inference, trends ephemeral filter, and secret-safe SPEC.md", async () => {
  const { VALID_INVARIANT_TYPES } = await import("../dist/core/schema.js");
  const { RESERVED_CORE_INVARIANT_TYPES } = await import("../dist/plugins/registry.js");
  const { inferDomainForInvariant } = await import("../dist/core/target-map.js");
  const { analyzeImpact } = await import("../dist/core/impact.js");

  assert.equal(VALID_TYPES.has("perf_budget"), true);
  assert.equal(VALID_INVARIANT_TYPES.has("perf_budget"), true);
  assert.equal(RESERVED_CORE_INVARIANT_TYPES.has("perf_budget"), true);

  // Domain inference: defaults to "api" when omitted, explicit domain still wins
  assert.equal(inferDomainForInvariant({ type: "perf_budget" }), "api");
  assert.equal(inferDomainForInvariant({ type: "perf_budget", domain: "cli" }), "cli");
  assert.equal(inferDomainForInvariant({ type: "perf_budget", domain: "web" }), "web");

  // Ephemeral trends files never trigger unmapped_code_change in analyzeImpact
  const impactContract = makeDefaultContract({ name: "impact-trends", domain: "api", source: "http://127.0.0.1:3000" });
  impactContract.invariants = [
    {
      id: "inv-health",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "Health latency",
      tags: ["perf"],
      input: { kind: "http", method: "GET", path: "/health", runs: 3, warmupRuns: 1 },
      expected: { status: 200, maxP95Ms: 100, maxBytes: 1024 },
      tolerance: {}
    }
  ];
  const trendsImpact = analyzeImpact(
    impactContract,
    [
      ".vibecode/trends.ndjson",
      ".vibecode/trends.ndjson.tmp",
      ".vibecode/trends.ndjson.tmp1234",
      ".vibecode/trends.ndjson.9999.abcdef012345.tmp"
    ],
    { graph: new Map() }
  );
  assert.equal(trendsImpact.fallbackToFull, false);
  assert.equal(trendsImpact.fallbackReason, "none");
  assert.deepEqual(trendsImpact.changedFiles, []);
  assert.deepEqual(trendsImpact.selectedInvariantIds, []);

  // Schema validation: valid HTTP & CLI perf_budget pass
  const dynSecret = ["sk", "live", "Cycle10SpecSecret9988"].join("_");
  const validContract = makeDefaultContract({ name: "perf-suite", domain: "api", source: "http://127.0.0.1:3000" });
  validContract.target.domains = ["api", "cli"];
  validContract.invariants = [
    {
      id: "inv-perf-http",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "Fast health endpoint",
      tags: ["perf"],
      input: {
        kind: "http",
        method: "GET",
        path: "/health",
        runs: 5,
        warmupRuns: 1,
        timeoutMs: 5000,
        query: { format: "json", api_key: dynSecret },
        headers: { Authorization: `Bearer ${dynSecret}`, Accept: "application/json" }
      },
      expected: { status: 200, maxP50Ms: 50, maxP95Ms: 120, maxP99Ms: 200, maxMeanMs: 60, maxDurationMs: 250, minBytes: 2, maxBytes: 4096, maxErrorRate: 0 },
      tolerance: {}
    },
    {
      id: "inv-perf-cli",
      domain: "cli",
      type: "perf_budget",
      severity: "hard",
      description: "Fast CLI startup",
      tags: ["perf"],
      input: {
        kind: "command",
        args: ["--version"],
        runs: 3,
        warmupRuns: 0,
        env: { NODE_ENV: "production", API_TOKEN: dynSecret }
      },
      expected: { exitCode: 0, maxP95Ms: 500, maxBytes: 512 },
      tolerance: {}
    }
  ];
  const validRes = validateContract(validContract);
  assert.deepEqual(validRes.errors, []);
  assert.equal(validRes.ok, true);

  // SPEC.md renders perf_budget cleanly without leaking secrets
  const specMd = buildSpecMarkdown(validContract);
  assert.match(specMd, /inv-perf-http \(perf_budget, hard\)/);
  assert.match(specMd, /inv-perf-cli \(perf_budget, hard\)/);
  assert.match(specMd, /\*\*Kind:\*\* `http`/);
  assert.match(specMd, /\*\*Kind:\*\* `command`/);
  assert.match(specMd, /\*\*Runs:\*\* `5`/);
  assert.match(specMd, /\*\*Max P95 Latency \(ms\):\*\* `120`/);
  assert.match(specMd, /\*\*Max Payload Bytes:\*\* `4096`/);
  assert.equal(specMd.includes(dynSecret), false, "perf_budget SPEC.md must never leak secrets");

  // Schema validation rejects invalid budgets and runs < 1
  const invalidContract = makeDefaultContract({ name: "perf-bad", domain: "api", source: "http://127.0.0.1:3000" });
  invalidContract.invariants = [
    {
      id: "bad-perf-1",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "Invalid budgets",
      tags: [],
      input: { kind: "graphql" as unknown as "http", runs: 0, warmupRuns: -1, timeoutMs: 0 },
      expected: {
        maxP50Ms: -5,
        maxP95Ms: "fast" as unknown as number,
        maxP99Ms: Number.NaN,
        maxMeanMs: -1,
        maxDurationMs: Number.POSITIVE_INFINITY,
        maxBytes: -10,
        minBytes: "none" as unknown as number,
        maxErrorRate: 1.5
      },
      tolerance: {}
    },
    {
      id: "bad-perf-range",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "minBytes > maxBytes",
      tags: [],
      input: { runs: 1.5 },
      expected: { minBytes: 500, maxBytes: 100 },
      tolerance: {}
    }
  ];
  const badRes = validateContract(invalidContract);
  assert.equal(badRes.ok, false);
  const paths = badRes.errors.map((e) => e.path);
  for (const expectedPath of [
    "$.invariants[0].input.kind",
    "$.invariants[0].input.runs",
    "$.invariants[0].input.warmupRuns",
    "$.invariants[0].input.timeoutMs",
    "$.invariants[0].expected.maxP50Ms",
    "$.invariants[0].expected.maxP95Ms",
    "$.invariants[0].expected.maxP99Ms",
    "$.invariants[0].expected.maxMeanMs",
    "$.invariants[0].expected.maxDurationMs",
    "$.invariants[0].expected.maxBytes",
    "$.invariants[0].expected.minBytes",
    "$.invariants[0].expected.maxErrorRate",
    "$.invariants[1].input.runs",
    "$.invariants[1].expected.minBytes"
  ]) {
    assert.ok(paths.includes(expectedPath), `Missing expected validation error path ${expectedPath}; got ${JSON.stringify(paths)}`);
  }
});

test("Cycle 10 oracle dispatch: perf_budget executes live via verifyContract, always bypasses replay cache, and redacts holdouts", async () => {
  assert.equal(typeof (await getOracle("perf_budget")), "function");

  let perfHits = 0;
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (reqPath === "/fast") {
      perfHits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, n: perfHits }));
      return;
    }
    if (reqPath === "/secret-slow-holdout") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("x".repeat(512));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c10-oracle-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(tmpDir, "ok.mjs"), 'process.stdout.write("hi\\n");\n', "utf8");

    const contract = makeDefaultContract({ name: "c10-live", domain: "api", source: baseUrl });
    contract.target.domains = ["api", "cli"];
    contract.invariants = [
      {
        id: "inv-perf-live",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "Fast endpoint budget",
        tags: ["perf"],
        input: { kind: "http", method: "GET", path: "/fast", runs: 2, warmupRuns: 0 },
        expected: { status: 200, maxP95Ms: 2000, maxBytes: 256 },
        tolerance: {}
      },
      {
        id: "inv-cli-cacheable",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Normal CLI check",
        tags: [],
        input: { args: [] },
        expected: { exitCode: 0, stdoutExact: "hi\n" },
        tolerance: {}
      }
    ];

    const cliTarget = `"${process.execPath}" "${path.join(tmpDir, "ok.mjs")}"`;
    const run1 = await verifyContract(contract, {
      target: baseUrl,
      targets: { api: baseUrl, cli: cliTarget },
      cwd: tmpDir,
      useCache: true
    });
    assert.equal(run1.gate.passed, true, JSON.stringify(run1));
    assert.equal(perfHits, 2, "run1 executes 2 measured HTTP requests");

    // Second run with useCache: true must cache CLI check but STILL execute perf_budget live
    const run2 = await verifyContract(contract, {
      target: baseUrl,
      targets: { api: baseUrl, cli: cliTarget },
      cwd: tmpDir,
      useCache: true
    });
    assert.equal(run2.gate.passed, true, JSON.stringify(run2));
    assert.equal(perfHits, 4, "perf_budget must NEVER be served from replay cache");
    assert.notEqual(run2.results[0].metrics?.cached, true);
    assert.equal(run2.results[1].metrics?.cached, true);

    // Holdout perf_budget failure stays strictly redacted
    const holdoutContract: ContractV02 = {
      ...contract,
      invariants: [
        {
          id: "inv-perf-holdout",
          domain: "api",
          type: "perf_budget",
          severity: "hard",
          description: "Hidden perf check",
          tags: ["holdout"],
          holdout: true,
          holdoutHint: "Reduce hidden endpoint response size",
          input: { kind: "http", method: "GET", path: "/secret-slow-holdout", runs: 2, warmupRuns: 0 },
          expected: { status: 200, maxBytes: 10 },
          tolerance: {}
        }
      ]
    };
    const holdoutReport = await verifyContract(holdoutContract, { target: baseUrl, cwd: tmpDir });
    assert.equal(holdoutReport.gate.passed, false);
    const hidden = holdoutReport.results[0];
    assert.equal(hidden.metrics?.redacted, true);
    assert.deepEqual(hidden.failures, ["Reduce hidden endpoint response size"]);
    assert.equal(JSON.stringify(hidden).includes("secret-slow-holdout"), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
