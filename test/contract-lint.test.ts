import test from "node:test";
import assert from "node:assert/strict";
import { lintContract, formatPrettyLint } from "../dist/core/lint.js";
import type { ContractLintReport } from "../dist/core/lint.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { ContractV02 } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeCleanContract(): ContractV02 {
  const base = makeDefaultContract({
    name: "sample-api",
    domain: "api",
    source: "https://api.example.com"
  });
  return {
    ...base,
    target: {
      name: "sample-api",
      domains: ["api", "cli"],
      sources: [
        { id: "src-1", kind: "api", ref: "https://api.example.com/v1?api_key=[REDACTED]&token={{API_TOKEN}}", meta: {} }
      ]
    },
    invariants: [
      {
        id: "inv-health",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Health endpoint returns 200 with redacted auth placeholders",
        tags: ["api"],
        sourceId: "src-1",
        input: {
          method: "GET",
          path: "/health",
          headers: {
            Authorization: "Bearer [REDACTED]",
            "X-API-Key": "{{API_KEY}}",
            "X-CSRF-Token": "[REDACTED_CSRF]",
            "X-XSRF-Token": "",
            Cookie: "[REDACTED]"
          },
          query: {
            token: "[REDACTED]",
            api_key: "{{API_KEY}}",
            page: 1
          }
        },
        expected: {
          status: 200,
          jsonSubset: { ok: true }
        },
        tolerance: {}
      },
      {
        id: "inv-help",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI help flag succeeds cleanly (Cookie: [REDACTED])",
        tags: ["cli"],
        sourceId: "src-1",
        input: { args: ["--help"] },
        expected: { exitCode: 0, stdoutContains: ["Usage"] },
        tolerance: {}
      }
    ],
    slices: [
      {
        id: "slice-api",
        title: "API health",
        invariantIds: ["inv-health"],
        status: "pending"
      },
      {
        id: "slice-cli",
        title: "CLI help",
        invariantIds: ["inv-help"],
        dependsOn: ["slice-api"],
        status: "pending"
      }
    ]
  };
}

test("lintContract passes a clean contract with redacted placeholders and valid slices", () => {
  const contract = makeCleanContract();
  const report = lintContract(contract);

  assert.equal(report.ok, true);
  assert.equal(report.strict, false);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.summary, {
    invariants: 2,
    hard: 2,
    soft: 0,
    errors: 0,
    warnings: 0
  });
  assert.deepEqual(report.issues, []);
});

test("lintContract handles non-object and schema-invalid contracts without throwing", () => {
  for (const invalid of [null, undefined, "not-an-object", 42, []]) {
    const report = lintContract(invalid);
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 1);
    assert.equal(report.summary.invariants, 0);
    assert.ok(report.summary.errors >= 1);
    assert.ok(report.issues.some((i) => i.code === "SCHEMA_INVALID" && i.severity === "error"));
  }

  const badSchema = {
    schemaVersion: 123,
    target: { name: 99, domains: ["bogus-domain"], sources: [] },
    thresholds: { hardBehavioralParity: 2.5, softPerceptualParity: -1 },
    invariants: [
      {
        id: "inv-bad",
        domain: "unknown",
        type: "invalid_type",
        severity: "critical",
        description: "bad",
        tags: [],
        input: {},
        expected: { exitCode: 0 },
        tolerance: {}
      }
    ]
  };
  const report = lintContract(badSchema);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const schemaIssues = report.issues.filter((i) => i.code === "SCHEMA_INVALID");
  assert.ok(schemaIssues.length >= 6);
  assert.ok(schemaIssues.every((i) => i.severity === "error"));
});

test("lintContract catches every secret and vault leak vector without echoing raw secret literals", () => {
  const secrets = {
    authBearer: "eyJhbGciOiJIUzI1NiJ9.SuperSecretPayloadToken999.SigXYZ",
    apiKeyHeader: "sk_live_header_secret_442211",
    proxyAuth: "Basic cHJveHlVc2VyOnByb3h5UGFzczk5",
    authTokenHeader: "xauth_secret_token_7788",
    csrfHeader: "csrf_secret_val_5566",
    xsrfHeader: "xsrf_secret_val_3344",
    cookieHeader: "session_id=cookie_header_secret_1122",
    setCookieHeader: "sid=set_cookie_resp_secret_9988; HttpOnly",
    basicAuthPass: "Hunter2BasicAuthPass77",
    urlQueryApiKey: "sk_url_query_secret_6655",
    structQueryToken: "tok_structured_query_secret_2233",
    descBearer: "rawDescBearerToken_ABC123456789",
    sliceBearer: "sliceNotesBearerTok_XYZ987654",
    rawCookieText: "raw_cookie_desc_secret_8899",
    vaultDirPath: "/home/dev/.vibecode-vault/a1b2c3d4e5f6/secret-store",
    holdoutsFilePath: ".vibecode/holdouts.json",
    holdoutShardPath: "/tmp/holdout-deadbeef99.json"
  };

  const contract = makeCleanContract();
  contract.target.sources = [
    {
      id: "src-1",
      kind: "api",
      ref: `https://alice:${secrets.basicAuthPass}@api.example.com/v1?api_key=${secrets.urlQueryApiKey}`,
      meta: { vault: secrets.vaultDirPath }
    }
  ];
  contract.invariants = [
    {
      id: "inv-leaks-1",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `Uses Bearer ${secrets.descBearer} and Cookie: ${secrets.rawCookieText}`,
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: `/items?access_token=${secrets.structQueryToken}`,
        headers: {
          Authorization: `Bearer ${secrets.authBearer}`,
          "X-API-Key": secrets.apiKeyHeader,
          "Proxy-Authorization": secrets.proxyAuth,
          "X-Auth-Token": secrets.authTokenHeader,
          "X-CSRF-Token": secrets.csrfHeader,
          "X-XSRF-Token": secrets.xsrfHeader,
          Cookie: secrets.cookieHeader
        },
        query: {
          refresh_token: secrets.structQueryToken
        }
      },
      expected: {
        status: 200,
        headers: {
          "Set-Cookie": secrets.setCookieHeader
        },
        bodyContains: `see ${secrets.holdoutsFilePath}`
      },
      tolerance: {}
    }
  ];
  contract.slices = [
    {
      id: "slice-1",
      title: "Leaked slice",
      invariantIds: ["inv-leaks-1"],
      notes: `Bearer ${secrets.sliceBearer} loaded from ${secrets.holdoutShardPath}`,
      status: "pending"
    }
  ];

  const report = lintContract(contract);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);

  const secretIssues = report.issues.filter((i) => i.code === "SECRET_EXPOSED");
  assert.ok(secretIssues.length >= 14, `Expected >= 14 SECRET_EXPOSED issues, got ${secretIssues.length}`);
  assert.ok(secretIssues.every((i) => i.severity === "error"));

  // Check specific paths were caught
  const paths = new Set(secretIssues.map((i) => i.path));
  assert.ok(paths.has("$.target.sources[0].ref"));
  assert.ok(paths.has("$.target.sources[0].meta.vault"));
  assert.ok(paths.has("$.invariants[0].description"));
  assert.ok(paths.has("$.invariants[0].input.headers.Authorization"));
  assert.ok(paths.has("$.invariants[0].input.headers.X-API-Key"));
  assert.ok(paths.has("$.invariants[0].input.headers.Proxy-Authorization"));
  assert.ok(paths.has("$.invariants[0].input.headers.X-Auth-Token"));
  assert.ok(paths.has("$.invariants[0].input.headers.X-CSRF-Token"));
  assert.ok(paths.has("$.invariants[0].input.headers.X-XSRF-Token"));
  assert.ok(paths.has("$.invariants[0].input.headers.Cookie"));
  assert.ok(paths.has("$.invariants[0].input.query.refresh_token"));
  assert.ok(paths.has("$.invariants[0].expected.headers.Set-Cookie"));
  assert.ok(paths.has("$.invariants[0].expected.bodyContains"));
  assert.ok(paths.has("$.slices[0].notes"));

  // CRITICAL: ZERO secret token strings may appear in serialized report or pretty output
  const serialized = JSON.stringify(report);
  const prettyPlain = formatPrettyLint(report, { color: false });
  const prettyColor = formatPrettyLint(report, { color: true });
  for (const [label, secretVal] of Object.entries(secrets)) {
    assert.equal(serialized.includes(secretVal), false, `Secret "${label}" leaked into JSON.stringify(report)`);
    assert.equal(prettyPlain.includes(secretVal), false, `Secret "${label}" leaked into plain formatPrettyLint`);
    assert.equal(prettyColor.includes(secretVal), false, `Secret "${label}" leaked into colored formatPrettyLint`);
  }
});

test("lintContract flags INLINE_HOLDOUT warnings", () => {
  const contract = makeCleanContract();
  contract.invariants.push({
    id: "inv-hidden",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "Holdout check left inline",
    tags: ["holdout"],
    holdout: true,
    input: { args: ["--version"] },
    expected: { exitCode: 0 },
    tolerance: {}
  });

  const report = lintContract(contract);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  const holdoutIssues = report.issues.filter((i) => i.code === "INLINE_HOLDOUT");
  assert.equal(holdoutIssues.length, 1);
  assert.equal(holdoutIssues[0].severity, "warn");
  assert.equal(holdoutIssues[0].path, "$.invariants[2].holdout");
  // Holdouts are not required to be covered by slices
  assert.equal(report.issues.some((i) => i.code === "SLICE_ORPHAN_INVARIANT"), false);
});

test("lintContract flags DUPLICATE_ID errors without duplicating SCHEMA_INVALID", () => {
  const contract = makeCleanContract();
  contract.invariants[1].id = "inv-health";
  contract.slices = undefined;

  const report = lintContract(contract);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const dupIdIssues = report.issues.filter((i) => i.code === "DUPLICATE_ID");
  assert.equal(dupIdIssues.length, 1);
  assert.equal(dupIdIssues[0].severity, "error");
  assert.equal(dupIdIssues[0].path, "$.invariants[1].id");
  assert.equal(report.issues.some((i) => i.code === "SCHEMA_INVALID"), false);
});

test("lintContract flags DUPLICATE_PROBE warnings using canonical stableInput", () => {
  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.invariants = [
    {
      id: "inv-1",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "First probe",
      tags: [],
      input: { method: "GET", path: "/users", query: { b: 2, a: 1 } },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-2",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Duplicate probe with reordered input keys",
      tags: [],
      input: { query: { a: 1, b: 2 }, path: "/users", method: "GET" },
      expected: { status: 200, bodyContains: "users" },
      tolerance: {}
    },
    {
      id: "inv-3",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Different domain/type should not be treated as duplicate",
      tags: [],
      input: { query: { a: 1, b: 2 }, path: "/users", method: "GET" },
      expected: { status: 200 },
      tolerance: {}
    }
  ];

  const report = lintContract(contract);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  const dupProbes = report.issues.filter((i) => i.code === "DUPLICATE_PROBE");
  assert.equal(dupProbes.length, 1);
  assert.equal(dupProbes[0].severity, "warn");
  assert.equal(dupProbes[0].path, "$.invariants[1].input");
});

test("lintContract flags WEAK_INVARIANT across command, http, web_route, and repo_exports", () => {
  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.target.domains = ["cli", "api", "web", "repo"];
  contract.invariants = [
    {
      id: "inv-weak-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Weak CLI invariant",
      tags: [],
      input: { args: ["--noop"] },
      expected: { stdoutContains: [] },
      tolerance: {}
    },
    {
      id: "inv-weak-http",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Weak HTTP invariant",
      tags: [],
      input: { method: "GET", path: "/ping" },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-weak-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Weak web_route invariant",
      tags: [],
      input: { path: "/" },
      expected: { landmarks: [] },
      tolerance: {}
    },
    {
      id: "inv-weak-repo",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Weak repo_exports invariant",
      tags: [],
      input: { modulePath: "src/index.ts" },
      expected: { exports: [] },
      tolerance: {}
    },
    {
      id: "inv-strong-repo",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Strong repo_exports with exportCount",
      tags: [],
      input: { modulePath: "src/other.ts" },
      expected: { exportCount: 3 },
      tolerance: {}
    },
    {
      id: "inv-strong-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Strong web_route with maxConsoleErrors",
      tags: [],
      input: { path: "/app" },
      expected: { maxConsoleErrors: 0 },
      tolerance: {}
    }
  ];

  const report = lintContract(contract);
  const weakIssues = report.issues.filter((i) => i.code === "WEAK_INVARIANT");
  assert.equal(weakIssues.length, 4);
  assert.deepEqual(
    weakIssues.map((i) => i.path),
    [
      "$.invariants[0].expected",
      "$.invariants[1].expected",
      "$.invariants[2].expected",
      "$.invariants[3].expected"
    ]
  );
  assert.ok(weakIssues.every((i) => i.severity === "warn"));
});

test("lintContract flags NO_HARD_INVARIANTS for soft-only and empty contracts", () => {
  const softOnly = makeCleanContract();
  softOnly.slices = undefined;
  softOnly.invariants = [
    {
      id: "inv-soft",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      description: "Soft visual check",
      tags: [],
      input: { referenceArtifact: "ref.png" },
      expected: { referenceHash: "abcd1234" },
      tolerance: { minSSIM: 0.9 }
    }
  ];
  softOnly.target.domains = ["image"];

  const softReport = lintContract(softOnly);
  assert.equal(softReport.summary.hard, 0);
  assert.equal(softReport.summary.soft, 1);
  assert.equal(softReport.issues.filter((i) => i.code === "NO_HARD_INVARIANTS").length, 1);
  assert.equal(softReport.exitCode, 0);

  const emptyContract = makeCleanContract();
  emptyContract.slices = undefined;
  emptyContract.invariants = [];
  const emptyReport = lintContract(emptyContract);
  assert.equal(emptyReport.summary.invariants, 0);
  assert.equal(emptyReport.summary.hard, 0);
  assert.equal(emptyReport.issues.filter((i) => i.code === "NO_HARD_INVARIANTS").length, 1);
});

test("lintContract validates SLICE_UNKNOWN_INVARIANT, SLICE_CYCLE, and SLICE_ORPHAN_INVARIANT", () => {
  const contract = makeCleanContract();
  contract.invariants.push({
    id: "inv-orphan",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "Not listed in any slice",
    tags: [],
    input: { args: ["--status"] },
    expected: { exitCode: 0 },
    tolerance: {}
  });
  contract.slices = [
    {
      id: "slice-a",
      title: "Slice A",
      invariantIds: ["inv-health", "inv-does-not-exist"],
      dependsOn: ["slice-b"],
      status: "pending"
    },
    {
      id: "slice-b",
      title: "Slice B",
      invariantIds: ["inv-help"],
      dependsOn: ["slice-a"],
      status: "pending"
    }
  ];

  const report = lintContract(contract);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);

  const unknownInv = report.issues.filter((i) => i.code === "SLICE_UNKNOWN_INVARIANT");
  assert.equal(unknownInv.length, 1);
  assert.equal(unknownInv[0].severity, "error");
  assert.equal(unknownInv[0].path, "$.slices[0].invariantIds[1]");

  const cycles = report.issues.filter((i) => i.code === "SLICE_CYCLE");
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].severity, "error");
  assert.match(cycles[0].message, /slice-a -> slice-b -> slice-a/);

  const orphans = report.issues.filter((i) => i.code === "SLICE_ORPHAN_INVARIANT");
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].severity, "warn");
  assert.equal(orphans[0].path, "$.invariants[2]");

  // Ensure dedicated slice rules are not duplicated as SCHEMA_INVALID
  assert.equal(report.issues.some((i) => i.code === "SCHEMA_INVALID"), false);
});

test("lintContract promotes warnings to exitCode 1 when strict: true", () => {
  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.invariants = [
    {
      id: "inv-weak",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Weak command invariant",
      tags: [],
      input: { args: ["--ping"] },
      expected: {},
      tolerance: {}
    }
  ];

  const defaultReport = lintContract(contract);
  assert.equal(defaultReport.ok, true);
  assert.equal(defaultReport.strict, false);
  assert.equal(defaultReport.exitCode, 0);
  assert.equal(defaultReport.summary.errors, 0);
  assert.equal(defaultReport.summary.warnings, 1);

  const strictReport = lintContract(contract, { strict: true });
  assert.equal(strictReport.ok, false);
  assert.equal(strictReport.strict, true);
  assert.equal(strictReport.exitCode, 1);
  assert.equal(strictReport.summary.errors, 0);
  assert.equal(strictReport.summary.warnings, 1);
});

test("formatPrettyLint renders PASS, WARN, and FAIL with zero ANSI when color is false/omitted and ANSI when color is true", () => {
  // PASS
  const passReport = lintContract(makeCleanContract());
  const passDefault = formatPrettyLint(passReport);
  const passNoColor = formatPrettyLint(passReport, { color: false });
  const passColor = formatPrettyLint(passReport, { color: true });

  assert.equal(ANSI_RE.test(passDefault), false);
  assert.equal(ANSI_RE.test(passNoColor), false);
  assert.equal(ANSI_RE.test(passColor), true);
  assert.match(passNoColor, /vibecode-anything lint \[PASS\]/);
  assert.match(passNoColor, /Invariants: 2 total \(2 hard, 0 soft\)/);
  assert.match(passNoColor, /0 errors, 0 warnings \(exit 0\)/);

  // WARN
  const warnContract = makeCleanContract();
  warnContract.slices = undefined;
  warnContract.invariants[0].expected = {};
  const warnReport = lintContract(warnContract);
  const warnPlain = formatPrettyLint(warnReport, { color: false });
  const warnColored = formatPrettyLint(warnReport, { color: true });

  assert.equal(ANSI_RE.test(warnPlain), false);
  assert.equal(ANSI_RE.test(warnColored), true);
  assert.match(warnPlain, /vibecode-anything lint \[WARN\]/);
  assert.match(warnPlain, /Warnings \(1\):/);
  assert.match(warnPlain, /\[WARN\]\s+WEAK_INVARIANT\s+\$\.invariants\[0\]\.expected/);
  assert.match(warnPlain, /suggestion:/);

  // FAIL (with both error and warning grouped separately)
  const failReport: ContractLintReport = {
    ok: false,
    strict: false,
    exitCode: 1,
    summary: { invariants: 2, hard: 1, soft: 1, errors: 1, warnings: 1 },
    issues: [
      {
        code: "WEAK_INVARIANT",
        severity: "warn",
        path: "$.invariants[1].expected",
        message: "No assertions",
        suggestion: "Add exitCode"
      },
      {
        code: "DUPLICATE_ID",
        severity: "error",
        path: "$.invariants[1].id",
        message: 'Duplicate invariant id "inv-1"',
        suggestion: "Use unique IDs"
      }
    ]
  };
  const failPlain = formatPrettyLint(failReport, { color: false });
  const failColored = formatPrettyLint(failReport, { color: true });

  assert.equal(ANSI_RE.test(failPlain), false);
  assert.equal(ANSI_RE.test(failColored), true);
  assert.match(failPlain, /vibecode-anything lint \[FAIL\]/);
  assert.match(failPlain, /Errors \(1\):/);
  assert.match(failPlain, /Warnings \(1\):/);
  assert.match(failPlain, /\[ERROR\] DUPLICATE_ID \$\.invariants\[1\]\.id/);
  assert.match(failPlain, /\[WARN\]\s+WEAK_INVARIANT \$\.invariants\[1\]\.expected/);
  assert.ok(failPlain.indexOf("Errors (1):") < failPlain.indexOf("Warnings (1):"));
});

test("lintContract recognizes strong http_workflow, http_stream, and ws_protocol invariants without false WEAK_INVARIANT", () => {
  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.target.domains = ["api"];
  contract.invariants = [
    {
      id: "inv-wf-strong",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Stateful workflow with step assertions and template auth",
      tags: [],
      input: {
        vars: { username: "alice", apiKey: "{{API_KEY}}", password: "[REDACTED]" },
        steps: [
          { id: "login", method: "POST", path: "/login", extract: { token: "$.token" }, expected: { status: 200 } },
          {
            id: "orders",
            method: "GET",
            path: "/orders",
            headers: { Authorization: "Bearer {{steps.login.extracted.token}}" },
            expected: { status: 200, jsonSubset: { ok: true } }
          }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-stream-status",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Stream checking status",
      tags: [],
      input: { path: "/sse-1", format: "sse" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-stream-headers",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Stream checking headers",
      tags: [],
      input: { path: "/sse-2", format: "sse" },
      expected: { headers: { "content-type": "text/event-stream" } },
      tolerance: {}
    },
    {
      id: "inv-stream-bounds",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Stream checking minEvents/maxEvents/forbidMalformedEvents",
      tags: [],
      input: { path: "/ndjson-1", format: "ndjson" },
      expected: { minEvents: 2, maxEvents: 10, forbidMalformedEvents: true },
      tolerance: {}
    },
    {
      id: "inv-stream-terminal",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Stream checking terminalEvent",
      tags: [],
      input: { path: "/sse-3", format: "sse" },
      expected: { terminalEvent: { event: "done" } },
      tolerance: {}
    },
    {
      id: "inv-stream-ordered",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Stream checking orderedEvents",
      tags: [],
      input: { path: "/sse-4", format: "sse" },
      expected: { orderedEvents: [{ dataContains: "chunk" }] },
      tolerance: {}
    },
    {
      id: "inv-ws-expect",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "WS with expect step",
      tags: [],
      input: {
        path: "/ws-1",
        steps: [
          { action: "send", text: "ping" },
          { action: "expect", textExact: "pong" }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-ws-close",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "WS with closeCode expectation",
      tags: [],
      input: {
        path: "/ws-2",
        steps: [{ action: "close", code: 1000 }]
      },
      expected: { closeCode: 1000 },
      tolerance: {}
    }
  ];

  const report = lintContract(contract);
  assert.equal(report.ok, true, `Unexpected lint issues: ${JSON.stringify(report.issues)}`);
  assert.deepEqual(report.issues, []);
});

test("lintContract flags assertion-less http_workflow/http_stream/ws_protocol checks and catches secrets in steps[].headers & vars", () => {
  const secrets = {
    stepBearer: "wf_secret_bearer_token_998877",
    stepApiKey: "sk_live_step_api_key_665544",
    finallyCookie: "sid=finally_cookie_secret_332211",
    varPassword: "workflow_var_password_112233",
    varApiKey: "sk_live_var_secret_445566",
    varAuthToken: "var_auth_token_778899"
  };

  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.target.domains = ["api"];
  contract.invariants = [
    {
      id: "inv-wf-weak-and-leaky",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Workflow with no step assertions and leaked secrets",
      tags: [],
      input: {
        vars: {
          username: "alice",
          password: secrets.varPassword,
          apiKey: secrets.varApiKey,
          authToken: secrets.varAuthToken
        },
        steps: [
          {
            id: "s1",
            method: "POST",
            path: "/login",
            headers: {
              Authorization: `Bearer ${secrets.stepBearer}`,
              "X-API-Key": secrets.stepApiKey
            }
          }
        ],
        finallySteps: [
          {
            id: "cleanup",
            method: "POST",
            path: "/logout",
            headers: { Cookie: secrets.finallyCookie }
          }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-stream-weak",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Assertion-less stream check",
      tags: [],
      input: { path: "/events", format: "sse" },
      expected: { minEvents: 0, forbidMalformedEvents: false, orderedEvents: [] },
      tolerance: {}
    },
    {
      id: "inv-ws-weak",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "Assertion-less ws check",
      tags: [],
      input: {
        path: "/ws",
        steps: [
          { action: "send", text: "fire-and-forget" },
          { action: "close", code: 1000 }
        ]
      },
      expected: {},
      tolerance: {}
    }
  ];

  const report = lintContract(contract);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);

  const weakIssues = report.issues.filter((i) => i.code === "WEAK_INVARIANT");
  assert.deepEqual(
    weakIssues.map((i) => i.path),
    ["$.invariants[0].expected", "$.invariants[1].expected", "$.invariants[2].expected"]
  );

  const secretPaths = new Set(report.issues.filter((i) => i.code === "SECRET_EXPOSED").map((i) => i.path));
  assert.ok(secretPaths.has("$.invariants[0].input.vars.password"));
  assert.ok(secretPaths.has("$.invariants[0].input.vars.apiKey"));
  assert.ok(secretPaths.has("$.invariants[0].input.vars.authToken"));
  assert.ok(secretPaths.has("$.invariants[0].input.steps[0].headers.Authorization"));
  assert.ok(secretPaths.has("$.invariants[0].input.steps[0].headers.X-API-Key"));
  assert.ok(secretPaths.has("$.invariants[0].input.finallySteps[0].headers.Cookie"));

  // Never echo raw secrets into report JSON or pretty output
  const serialized = JSON.stringify(report);
  const pretty = formatPrettyLint(report, { color: false });
  for (const [label, secretVal] of Object.entries(secrets)) {
    assert.equal(serialized.includes(secretVal), false, `Secret "${label}" leaked in lint JSON`);
    assert.equal(pretty.includes(secretVal), false, `Secret "${label}" leaked in pretty lint`);
  }
});

test("lintContract accepts plugin_svg_a11y, plugin_state_file, and plugin_* with non-empty input/expected while still auditing secrets & vault paths", () => {
  const contract = makeCleanContract();
  contract.slices = undefined;
  contract.target.domains = ["repo", "image"];
  contract.invariants = [
    {
      id: "inv-plugin-svg-input-only",
      domain: "image",
      type: "plugin_svg_a11y",
      severity: "hard",
      description: "SVG a11y with default expected checks",
      tags: ["plugin"],
      input: { path: "assets/badge.svg" },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-plugin-state",
      domain: "repo",
      type: "plugin_state_file",
      severity: "hard",
      description: "State JSON diff plugin",
      tags: ["plugin"],
      input: { path: "state.json", ignorePaths: ["$.ts"] },
      expected: { jsonSubset: { ok: true } },
      tolerance: {}
    },
    {
      id: "inv-plugin-custom-expected-only",
      domain: "repo",
      type: "plugin_custom_validator",
      severity: "hard",
      description: "Custom plugin using target fallback",
      tags: ["plugin"],
      input: {},
      expected: { mode: "strict" },
      tolerance: {}
    }
  ];

  const cleanReport = lintContract(contract);
  assert.equal(cleanReport.ok, true, `Unexpected lint issues: ${JSON.stringify(cleanReport.issues)}`);
  assert.deepEqual(cleanReport.issues, []);

  // Empty plugin invariant (both input and expected empty) still flags WEAK_INVARIANT,
  // and nested secrets/vault paths inside plugin_* invariants are still caught as SECRET_EXPOSED.
  const leakedBearer = ["bearer", "plugin", "secret", "884422"].join("_");
  const leakedCookie = "sid=plugin_cookie_secret_773311";
  const dirtyContract = makeCleanContract();
  dirtyContract.slices = undefined;
  dirtyContract.target.domains = ["repo"];
  dirtyContract.invariants = [
    {
      id: "inv-plugin-empty",
      domain: "repo",
      type: "plugin_empty_check",
      severity: "hard",
      description: "Plugin with empty input and empty expected",
      tags: [],
      input: {},
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-plugin-leaky",
      domain: "repo",
      type: "plugin_state_file",
      severity: "hard",
      description: "Plugin leaking secrets and vault path",
      tags: [],
      input: {
        path: "/home/dev/.vibecode-vault/abc123/holdouts.json",
        nested: {
          headers: { Authorization: `Bearer ${leakedBearer}`, Cookie: leakedCookie }
        }
      },
      expected: {
        jsonSubset: { note: `Bearer ${leakedBearer}` }
      },
      tolerance: {
        vaultHint: ".vibecode/holdouts.json"
      }
    }
  ];

  const dirtyReport = lintContract(dirtyContract);
  assert.equal(dirtyReport.ok, false);
  assert.equal(dirtyReport.exitCode, 1);

  const weakIssues = dirtyReport.issues.filter((i) => i.code === "WEAK_INVARIANT");
  assert.deepEqual(weakIssues.map((i) => i.path), ["$.invariants[0].expected"]);

  const secretPaths = new Set(dirtyReport.issues.filter((i) => i.code === "SECRET_EXPOSED").map((i) => i.path));
  assert.ok(secretPaths.has("$.invariants[1].input.path"));
  assert.ok(secretPaths.has("$.invariants[1].input.nested.headers.Authorization"));
  assert.ok(secretPaths.has("$.invariants[1].input.nested.headers.Cookie"));
  assert.ok(secretPaths.has("$.invariants[1].expected.jsonSubset.note"));
  assert.ok(secretPaths.has("$.invariants[1].tolerance.vaultHint"));

  const serialized = JSON.stringify(dirtyReport);
  assert.equal(serialized.includes(leakedBearer), false);
  assert.equal(serialized.includes(leakedCookie), false);
});

test("Cycle 7 lint: web_ui_states flags empty checks and literal secrets in trigger.value / storage expectations, allows {{vars.*}}", () => {
  const typed = ["hunter", "two", "c7", "pw"].join("-");
  const stored = ["jwt", "literal", "c7", "value"].join(".");
  const base = makeCleanContract();
  const contract: ContractV02 = {
    ...base,
    target: { ...base.target, domains: ["api", "cli", "web"] },
    invariants: [
      ...base.invariants,
      {
        id: "inv-ui", domain: "web", type: "web_ui_states", severity: "hard", description: "UI states", tags: [],
        input: {
          checks: [
            { id: "pw", kind: "error_state", selector: "#err", trigger: { action: "fill", selector: "input[type=password]", value: typed } },
            { id: "safe", kind: "error_state", selector: "#err2", trigger: { action: "fill", selector: "#password", value: "{{vars.PASSWORD}}" } },
            { id: "name", kind: "error_state", selector: "#err3", trigger: { action: "fill", selector: "#name", value: "Ada Lovelace" } },
            { id: "store", kind: "storage", key: "auth_token", expectEquals: stored },
            { id: "store-ok", kind: "storage", key: "theme", expectEquals: "dark" }
          ]
        },
        expected: {}, tolerance: {}
      },
      { id: "inv-ui-empty", domain: "web", type: "web_ui_states", severity: "hard", description: "", tags: [], input: { checks: [] }, expected: {}, tolerance: {} }
    ]
  };
  const report = lintContract(contract);
  const secretPaths = report.issues.filter((i) => i.code === "SECRET_EXPOSED").map((i) => i.path).sort();
  assert.deepEqual(secretPaths, ["$.invariants[2].input.checks[0].trigger.value", "$.invariants[2].input.checks[3].expectEquals"].sort());
  assert.ok(report.issues.some((i) => i.code === "SCHEMA_INVALID" && i.path === "$.invariants[3].input.checks"));
  assert.equal(report.issues.some((i) => i.code === "WEAK_INVARIANT" && i.path.startsWith("$.invariants[2]")), false, "non-empty checks are meaningful");
  const serialized = JSON.stringify(report) + formatPrettyLint(report, { color: false });
  assert.equal(serialized.includes(typed), false);
  assert.equal(serialized.includes(stored), false);
  assert.equal(report.ok, false);
});

test("Cycle 8 lint --strength: combines contract lint with oracle strength audit in JSON & --pretty and enforces combined exit code", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { writeContract } = await import("../dist/core/store.js");

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cliPath = path.join(root, "dist", "cli.js");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-lint-strength-"));
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(vaultDir, { recursive: true });
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

  try {
    // 1. Weak contract: lint passes (no errors), but lint --strength --strict fails due to low oracle strength
    const weakDir = path.join(tmpDir, "weak");
    fs.mkdirSync(weakDir, { recursive: true });
    const weakContract = makeCleanContract();
    weakContract.slices = undefined;
    weakContract.target.domains = ["cli"];
    weakContract.invariants = [
      {
        id: "inv-exit-only",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Only checks exit code",
        tags: [],
        input: { args: ["--run"] },
        expected: { exitCode: 0 },
        tolerance: {}
      }
    ];
    writeContract(weakContract, weakDir, { force: true });

    const lintOnly = spawnSync(process.execPath, [cliPath, "lint"], { cwd: weakDir, env, encoding: "utf8" });
    assert.equal(lintOnly.status, 0, lintOnly.stdout + lintOnly.stderr);

    const weakStrengthStrict = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--strict"], {
      cwd: weakDir,
      env,
      encoding: "utf8"
    });
    assert.equal(weakStrengthStrict.status, 1, weakStrengthStrict.stdout + weakStrengthStrict.stderr);
    const weakJson = JSON.parse(weakStrengthStrict.stdout) as {
      ok: boolean;
      exitCode: number;
      strength?: { ok: boolean; score: number; grade: string; topRisks: Array<{ code: string }>; hardeningBrief: string };
    };
    assert.equal(weakJson.ok, false);
    assert.equal(weakJson.exitCode, 1);
    assert.ok(weakJson.strength);
    assert.equal(weakJson.strength.ok, false);
    assert.ok(weakJson.strength.topRisks.some((r) => r.code === "CLI_EXIT_ONLY"));
    assert.ok(weakJson.strength.hardeningBrief.length > 0);

    const weakPretty = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--strict", "--pretty"], {
      cwd: weakDir,
      env,
      encoding: "utf8"
    });
    assert.equal(weakPretty.status, 1);
    assert.equal(ANSI_RE.test(weakPretty.stdout), false, "piped --pretty must emit zero ANSI");
    assert.match(weakPretty.stdout, /vibecode-anything lint \[PASS\]/);
    assert.match(weakPretty.stdout, /Oracle strength audit:/);
    assert.match(weakPretty.stdout, /CLI_EXIT_ONLY/);
    assert.match(
      weakPretty.stdout,
      /Combined Gate: FAIL \(lint passed, strength audit failed; exit 1\)/,
      "lint --strength --strict --pretty must emit an unmistakable combined verdict banner when lint passes but strength fails"
    );

    // 2. Strong contract with vault holdout passes lint --strength --strict with exit 0
    const strongDir = path.join(tmpDir, "strong");
    fs.mkdirSync(strongDir, { recursive: true });
    const strongContract = makeCleanContract();
    strongContract.invariants = [
      {
        id: "inv-health",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Health endpoint with schema and content-type",
        tags: ["api"],
        input: { method: "GET", path: "/health" },
        expected: {
          status: 200,
          headers: { "content-type": "application/json" },
          jsonSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
          jsonSubset: { ok: true }
        },
        tolerance: {}
      },
      {
        id: "inv-help",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI exact output",
        tags: ["cli"],
        input: { args: ["--help"] },
        expected: { exitCode: 0, stdoutExact: "Usage: demo [options]\n" },
        tolerance: {}
      },
      {
        id: "inv-holdout-1",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Vault holdout",
        tags: ["holdout"],
        holdout: true,
        input: { args: ["--bad"] },
        expected: { exitCode: 2, stderrContains: ["Unknown option"] },
        tolerance: {}
      }
    ];
    writeContract(strongContract, strongDir, { force: true, replaceHoldouts: true });

    const strongRes = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--strict"], {
      cwd: strongDir,
      env,
      encoding: "utf8"
    });
    assert.equal(strongRes.status, 0, strongRes.stdout + strongRes.stderr);
    const strongJson = JSON.parse(strongRes.stdout) as {
      ok: boolean;
      exitCode: number;
      strength?: { ok: boolean; score: number; grade: string; summary: { holdouts: number } };
    };
    assert.equal(strongJson.ok, true);
    assert.equal(strongJson.exitCode, 0);
    assert.equal(strongJson.strength?.ok, true);
    assert.equal(strongJson.strength?.summary.holdouts, 1);
    assert.ok((strongJson.strength?.score ?? 0) >= 80);

    const strongPretty = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--strict", "--pretty"], {
      cwd: strongDir,
      env,
      encoding: "utf8"
    });
    assert.equal(strongPretty.status, 0, strongPretty.stdout + strongPretty.stderr);
    assert.equal(ANSI_RE.test(strongPretty.stdout), false);
    assert.match(strongPretty.stdout, /vibecode-anything lint \[PASS\]/);
    assert.match(strongPretty.stdout, /Oracle strength audit:/);
    assert.match(strongPretty.stdout, /Combined Gate: PASS \(exit 0\)/);

    // 3. Structural lint failure with passing strength audit emits combined FAIL banner
    const lintFailDir = path.join(tmpDir, "lint-fail");
    fs.mkdirSync(path.join(lintFailDir, ".vibecode"), { recursive: true });
    const lintFailContract = makeCleanContract();
    lintFailContract.invariants = [
      ...strongContract.invariants.filter((i) => i.holdout !== true),
      { ...strongContract.invariants[0] }
    ];
    fs.writeFileSync(
      path.join(lintFailDir, ".vibecode", "contract.json"),
      JSON.stringify(lintFailContract, null, 2) + "\n",
      "utf8"
    );
    const lintFailPretty = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--pretty"], {
      cwd: lintFailDir,
      env,
      encoding: "utf8"
    });
    assert.equal(lintFailPretty.status, 1, lintFailPretty.stdout + lintFailPretty.stderr);
    assert.equal(ANSI_RE.test(lintFailPretty.stdout), false);
    assert.match(lintFailPretty.stdout, /vibecode-anything lint \[FAIL\]/);
    assert.match(lintFailPretty.stdout, /Combined Gate: FAIL \(lint failed, strength audit passed; exit 1\)/);

    // 4. Both structural lint and strict strength failing emits combined FAIL banner
    const bothFailDir = path.join(tmpDir, "both-fail");
    fs.mkdirSync(path.join(bothFailDir, ".vibecode"), { recursive: true });
    const bothFailContract = makeCleanContract();
    bothFailContract.slices = undefined;
    bothFailContract.target.domains = ["cli"];
    bothFailContract.invariants = [
      { ...weakContract.invariants[0] },
      { ...weakContract.invariants[0] }
    ];
    fs.writeFileSync(
      path.join(bothFailDir, ".vibecode", "contract.json"),
      JSON.stringify(bothFailContract, null, 2) + "\n",
      "utf8"
    );
    const bothFailPretty = spawnSync(process.execPath, [cliPath, "lint", "--strength", "--strict", "--pretty"], {
      cwd: bothFailDir,
      env,
      encoding: "utf8"
    });
    assert.equal(bothFailPretty.status, 1, bothFailPretty.stdout + bothFailPretty.stderr);
    assert.equal(ANSI_RE.test(bothFailPretty.stdout), false);
    assert.match(bothFailPretty.stdout, /vibecode-anything lint \[FAIL\]/);
    assert.match(bothFailPretty.stdout, /Combined Gate: FAIL \(lint and strength audit failed; exit 1\)/);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cycle 10 lint: perf_budget flags weak expectations and literal secrets in headers/env/query without leaking values", () => {
  const dynStripe = ["sk", "live", "LintPerfBudgetSecret9911"].join("_");
  const dynGhp = ["ghp", "LintPerfBudgetToken1234567890abcdef123456"].join("_");
  const dynEnvSecret = ["vc", "env", "secret", "887766"].join("_");

  // 1. Clean perf_budget invariants with placeholders and latency/byte/status/exitCode expectations pass with 0 issues
  const clean = makeCleanContract();
  clean.slices = undefined;
  clean.target.domains = ["api", "cli"];
  clean.invariants = [
    {
      id: "perf-http-clean",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "Latency + bytes budget with safe template",
      tags: ["perf"],
      input: {
        kind: "http",
        method: "GET",
        path: "/items",
        runs: 5,
        headers: { Authorization: "Bearer {{vars.API_TOKEN}}" },
        query: { api_key: "{{vars.API_KEY}}" }
      },
      expected: { maxP95Ms: 120, maxBytes: 4096 },
      tolerance: {}
    },
    {
      id: "perf-cli-clean",
      domain: "cli",
      type: "perf_budget",
      severity: "hard",
      description: "CLI exitCode + latency budget with safe env placeholder",
      tags: ["perf"],
      input: {
        kind: "command",
        args: ["--help"],
        runs: 3,
        env: { API_TOKEN: "{{vars.API_TOKEN}}", MODE: "fast" }
      },
      expected: { exitCode: 0, maxP50Ms: 250 },
      tolerance: {}
    }
  ];
  const cleanReport = lintContract(clean);
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.issues));
  assert.deepEqual(cleanReport.issues, []);

  // 2. Weak perf_budget (no latency/byte/status/exitCode) + secret literals in headers/env/query
  const bad = makeCleanContract();
  bad.slices = undefined;
  bad.target.domains = ["api", "cli"];
  bad.invariants = [
    {
      id: "perf-weak-leaky",
      domain: "api",
      type: "perf_budget",
      severity: "hard",
      description: "Empty expectations + leaked header/query secrets",
      tags: [],
      input: {
        kind: "http",
        method: "GET",
        path: "/leaky",
        runs: 3,
        headers: { Authorization: `Bearer ${dynGhp}`, "X-Custom-Header": dynStripe },
        query: { api_key: dynEnvSecret, custom: dynStripe }
      },
      expected: { maxErrorRate: 0 },
      tolerance: {}
    },
    {
      id: "perf-cli-leaky-env",
      domain: "cli",
      type: "perf_budget",
      severity: "hard",
      description: "Leaked env secrets",
      tags: [],
      input: {
        kind: "command",
        args: ["--run"],
        runs: 3,
        env: { API_TOKEN: dynEnvSecret, CUSTOM_FLAG: dynStripe }
      },
      expected: { maxBytes: 1024 },
      tolerance: {}
    }
  ];
  const badReport = lintContract(bad);
  assert.equal(badReport.ok, false);
  const weakIssues = badReport.issues.filter((i) => i.code === "WEAK_INVARIANT");
  assert.equal(weakIssues.length, 1);
  assert.equal(weakIssues[0].path, "$.invariants[0].expected");

  const secretPaths = badReport.issues.filter((i) => i.code === "SECRET_EXPOSED").map((i) => i.path);
  assert.ok(secretPaths.includes("$.invariants[0].input.headers.Authorization"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.invariants[0].input.headers.X-Custom-Header"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.invariants[0].input.query.api_key"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.invariants[0].input.query.custom"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.invariants[1].input.env.API_TOKEN"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.invariants[1].input.env.CUSTOM_FLAG"), JSON.stringify(secretPaths));

  // Lint output must never echo raw secret values
  const serialized = JSON.stringify(badReport) + "\n" + formatPrettyLint(badReport);
  for (const s of [dynStripe, dynGhp, dynEnvSecret]) {
    assert.equal(serialized.includes(s), false, `Lint report leaked secret ${s}`);
  }
});

test("Cycle 11 lint: fixtures validation (FIXTURE_INVALID), secret redaction (SECRET_EXPOSED), and teardown warning (FIXTURE_NO_TEARDOWN)", () => {
  const dynHeaderSecret = ["webhook", "secret", "fixture", "991122"].join("_");
  const dynStripeSeed = ["sk", "live", "FixtureSeedSecret88776655"].join("_");
  const dynB64Secret = ["ghp", "FixtureB64Token1234567890abcdef123456"].join("_");
  const dynCmdSecret = ["cmd", "env", "secret", "554433"].join("_");

  // 1. Clean balanced fixtures with {{vars.*}} placeholders produce zero lint issues
  const clean = makeCleanContract();
  clean.slices = undefined;
  clean.fixtures = {
    seedFiles: [{ path: "data/seed.json", content: '{"ready":true}' }],
    snapshotPaths: ["data"],
    httpSetup: [
      {
        method: "POST",
        path: "/__test/reset",
        headers: { Authorization: "Bearer {{vars.ADMIN_TOKEN}}", "X-Webhook-Secret": "{{vars.HOOK_SECRET}}" },
        expectStatus: 200
      }
    ],
    httpTeardown: [{ method: "POST", path: "/__test/cleanup", expectStatus: 200 }],
    commandSetup: [{ command: "node", args: ["scripts/seed.mjs"], env: { API_TOKEN: "{{vars.API_TOKEN}}" } }],
    commandTeardown: [{ command: "node", args: ["scripts/cleanup.mjs"] }]
  };
  const cleanReport = lintContract(clean);
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.issues));
  assert.deepEqual(cleanReport.issues, []);

  // 2. Invalid paths/URLs produce FIXTURE_INVALID (without duplicate SCHEMA_INVALID)
  const invalid = makeCleanContract();
  invalid.slices = undefined;
  invalid.fixtures = {
    seedFiles: [
      { path: "../escape.txt", content: "bad" },
      { path: ".env", content: "SECRET=1" }
    ],
    httpSetup: [{ method: "POST", path: "http://evil.example/ssrf" }],
    httpTeardown: [{ method: "POST", path: "/__ok" }]
  };
  const invalidReport = lintContract(invalid);
  assert.equal(invalidReport.ok, false);
  const invalidFixtureIssues = invalidReport.issues.filter((i) => i.code === "FIXTURE_INVALID");
  assert.ok(invalidFixtureIssues.length >= 3, JSON.stringify(invalidReport.issues));
  assert.equal(
    invalidReport.issues.some((i) => i.code === "SCHEMA_INVALID" && i.path.startsWith("$.fixtures")),
    false,
    "fixtures errors must be reported as FIXTURE_INVALID rather than duplicated as SCHEMA_INVALID"
  );

  // 3. Literal secrets in fixtures headers, seedFiles (utf8 & base64), and commandSetup env emit SECRET_EXPOSED without leaking
  const leaky = makeCleanContract();
  leaky.slices = undefined;
  leaky.fixtures = {
    seedFiles: [
      { path: "data/utf8.json", content: JSON.stringify({ key: dynStripeSeed }) },
      { path: "data/b64.txt", content: Buffer.from(`token=${dynB64Secret}`, "utf8").toString("base64"), encoding: "base64" }
    ],
    httpSetup: [
      {
        method: "POST",
        path: "/__seed",
        headers: { "X-Webhook-Secret": dynHeaderSecret }
      }
    ],
    httpTeardown: [{ method: "POST", path: "/__cleanup" }],
    commandSetup: [{ command: "node", args: ["seed.mjs"], env: { API_SECRET: dynCmdSecret } }],
    commandTeardown: [{ command: "node", args: ["cleanup.mjs"] }]
  };
  const leakyReport = lintContract(leaky);
  assert.equal(leakyReport.ok, false);
  const secretPaths = leakyReport.issues.filter((i) => i.code === "SECRET_EXPOSED").map((i) => i.path);
  assert.ok(secretPaths.includes("$.fixtures.seedFiles[0].content"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.fixtures.seedFiles[1].content"), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes('$.fixtures.httpSetup[0].headers.X-Webhook-Secret'), JSON.stringify(secretPaths));
  assert.ok(secretPaths.includes("$.fixtures.commandSetup[0].env.API_SECRET"), JSON.stringify(secretPaths));

  const blob = JSON.stringify(leakyReport) + "\n" + formatPrettyLint(leakyReport, { color: false });
  for (const s of [dynHeaderSecret, dynStripeSeed, dynB64Secret, dynCmdSecret]) {
    assert.equal(blob.includes(s), false, `Lint output leaked fixture secret ${s}`);
  }

  // 4. Setup hooks without teardown emit FIXTURE_NO_TEARDOWN warnings (exit 0 default, exit 1 --strict)
  const unbalanced = makeCleanContract();
  unbalanced.slices = undefined;
  unbalanced.fixtures = {
    httpSetup: [{ method: "POST", path: "/__seed" }],
    commandSetup: [{ command: "node", args: ["seed.mjs"] }]
  };
  const warnReport = lintContract(unbalanced);
  assert.equal(warnReport.ok, true, JSON.stringify(warnReport.issues));
  assert.equal(warnReport.exitCode, 0);
  const noTeardown = warnReport.issues.filter((i) => i.code === "FIXTURE_NO_TEARDOWN");
  assert.equal(noTeardown.length, 2, JSON.stringify(warnReport.issues));
  assert.deepEqual(
    noTeardown.map((i) => i.path).sort(),
    ["$.fixtures.commandSetup", "$.fixtures.httpSetup"]
  );
  const strictWarnReport = lintContract(unbalanced, { strict: true });
  assert.equal(strictWarnReport.ok, false);
  assert.equal(strictWarnReport.exitCode, 1);
});
