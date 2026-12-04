import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { parseYaml } from "../dist/core/yaml.js";
import {
  exportCiPipeline,
  writeCiPipeline,
  formatPrettyCiExport,
  type CiExportFormat,
  type ExportCiResult
} from "../dist/core/ci-export.js";
import type { ContractSlice, ContractV02, Invariant } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

function makeInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: ["api"],
    sourceId: "src-1",
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeSampleContract(extra?: {
  name?: string;
  invariants?: Invariant[];
  slices?: ContractSlice[];
}): ContractV02 {
  const base = makeDefaultContract({
    name: extra?.name ?? "Acme Billing API",
    domain: "api",
    source: "https://api.acme.test"
  });
  return {
    ...base,
    target: {
      name: extra?.name ?? "Acme Billing API",
      domains: ["api", "cli", "web"],
      sources: [
        { id: "src-api", kind: "api", ref: "https://api.acme.test", meta: {} }
      ]
    },
    invariants: extra?.invariants ?? [
      makeInvariant({ id: "inv-api-health", domain: "api", type: "http" }),
      makeInvariant({ id: "inv-cli-ver", domain: "cli", type: "command", input: { args: ["--version"] }, expected: { exitCode: 0 } }),
      makeInvariant({ id: "inv-web-home", domain: "web", type: "web_route", input: { path: "/" }, expected: { titleContains: "Acme" } })
    ],
    ...(extra?.slices ? { slices: extra.slices } : {})
  };
}

test("exportCiPipeline: github-actions default format roundtrips through parseYaml with full parity workflow", () => {
  const contract = makeSampleContract();
  const result = exportCiPipeline(contract);

  assert.equal(result.format, "github-actions");
  assert.equal(result.fileExtension, ".yml");
  assert.equal(result.defaultFileName, "vibecode-parity.yml");
  assert.equal(result.invariantCount, 3);
  assert.deepEqual(result.domainSummary, ["api", "cli", "web"]);
  assert.deepEqual(result.sliceIds, []);
  assert.deepEqual(result.warnings, []);

  const parsed = parseYaml(result.content) as Record<string, unknown>;
  assert.equal(parsed.name, "Acme Billing API Parity");
  assert.deepEqual(parsed.permissions, { contents: "read" });

  const jobs = parsed.jobs as Record<string, Record<string, unknown>>;
  assert.ok(jobs.parity, "parity job should exist");
  assert.equal(jobs["verify-slices"], undefined, "no slice matrix job when contract has no slices");

  const env = jobs.parity.env as Record<string, string>;
  assert.equal(env.VIBECODE_TARGET, "${{ vars.VIBECODE_TARGET }}");
  assert.equal(env.VIBECODE_AUTH_TOKEN, "${{ secrets.VIBECODE_AUTH_TOKEN }}");
  assert.equal(env.VIBECODE_API_KEY, "${{ secrets.VIBECODE_API_KEY }}");

  const steps = jobs.parity.steps as Array<Record<string, unknown>>;
  assert.ok(steps.some((s) => s.uses === "actions/checkout@v4"));
  const nodeStep = steps.find((s) => s.uses === "actions/setup-node@v4");
  assert.ok(nodeStep);
  assert.equal((nodeStep.with as Record<string, unknown>)["node-version"], "22");

  const verifyStep = steps.find(
    (s) => typeof s.run === "string" && s.run.includes("npx vibecode-anything verify")
  );
  assert.ok(verifyStep);
  assert.match(String(verifyStep.run), /--target "\$\{VIBECODE_TARGET\}"/);
  assert.doesNotMatch(String(verifyStep.run), /--strict/);
  assert.doesNotMatch(String(verifyStep.run), /--cache/);

  const reportStep = steps.find(
    (s) => typeof s.run === "string" && s.run.includes("npx vibecode-anything report")
  );
  assert.ok(reportStep);
  const reportRun = String(reportStep.run);
  assert.match(reportRun, /--out \.vibecode\/report\.html/);
  assert.match(reportRun, /--sarif \.vibecode\/results\.sarif/);
  assert.match(reportRun, /--junit \.vibecode\/junit\.xml/);
  assert.match(reportRun, /--badge \.vibecode\/parity-badge\.svg/);
  assert.match(reportRun, /--markdown \.vibecode\/pr-comment\.md/);

  const uploadStep = steps.find((s) => s.uses === "actions/upload-artifact@v4");
  assert.ok(uploadStep);
  assert.equal(uploadStep.if, "always()");
  const uploadPath = String((uploadStep.with as Record<string, unknown>).path);
  assert.match(uploadPath, /\.vibecode\/report\.html/);
  assert.match(uploadPath, /\.vibecode\/results\.sarif/);
  assert.match(uploadPath, /\.vibecode\/junit\.xml/);
  assert.match(uploadPath, /\.vibecode\/parity-badge\.svg/);
  assert.match(uploadPath, /\.vibecode\/pr-comment\.md/);
});

test("exportCiPipeline: gitlab-ci format roundtrips through parseYaml with node alpine image and junit artifacts", () => {
  const contract = makeSampleContract();
  const result = exportCiPipeline(contract, { format: "gitlab-ci" });

  assert.equal(result.format, "gitlab-ci");
  assert.equal(result.fileExtension, ".yml");
  assert.equal(result.defaultFileName, ".gitlab-ci.yml");
  assert.equal(result.invariantCount, 3);
  assert.deepEqual(result.domainSummary, ["api", "cli", "web"]);

  const parsed = parseYaml(result.content) as Record<string, unknown>;
  assert.equal(parsed.image, "node:22-alpine");
  assert.deepEqual(parsed.stages, ["lint", "verify"]);

  const parityJob = parsed["vibecode-parity"] as Record<string, unknown>;
  assert.ok(parityJob);
  const script = parityJob.script as string[];
  assert.ok(Array.isArray(script));
  assert.ok(script.some((line) => line.includes("npx vibecode-anything verify") && line.includes("${VIBECODE_TARGET}")));
  assert.ok(
    script.some(
      (line) =>
        line.includes("npx vibecode-anything report") &&
        line.includes("--junit .vibecode/junit.xml") &&
        line.includes("--sarif .vibecode/results.sarif") &&
        line.includes("--badge .vibecode/parity-badge.svg") &&
        line.includes("--markdown .vibecode/pr-comment.md")
    )
  );

  const artifacts = parityJob.artifacts as Record<string, unknown>;
  assert.equal(artifacts.when, "always");
  assert.deepEqual(artifacts.reports, { junit: ".vibecode/junit.xml" });
});

test("exportCiPipeline: makefile format emits .PHONY targets, genuine TAB recipes, $$ escaping, and POSIX quoting", () => {
  const contract = makeSampleContract();
  const result = exportCiPipeline(contract, {
    format: "makefile",
    title: "Acme's $Prod Suite",
    target: "http://127.0.0.1:8080/v1?env=it's$1"
  });

  assert.equal(result.format, "makefile");
  assert.equal(result.fileExtension, ".mk");
  assert.equal(result.defaultFileName, "Makefile.vibecode");
  assert.ok(result.content.includes(".PHONY: verify verify-strict report lint clean"));

  const lines = result.content.split("\n");
  const expectedTargets = ["verify:", "verify-strict:", "report:", "lint:", "clean:"];
  for (const targetHeader of expectedTargets) {
    const idx = lines.indexOf(targetHeader);
    assert.ok(idx >= 0, `Missing Makefile target ${targetHeader}`);
    const recipeLine = lines[idx + 1];
    assert.ok(recipeLine !== undefined && recipeLine.startsWith("\t"), `Recipe for ${targetHeader} must start with a literal TAB`);
  }

  // Ensure NO line in the Makefile uses space indentation for recipes.
  for (const line of lines) {
    assert.equal(/^ +/.test(line), false, `Makefile must not contain space-indented line: ${JSON.stringify(line)}`);
  }

  // Verify proper $$ escaping and POSIX single-quote escaping (' -> '\'')
  assert.ok(result.content.includes("$${VIBECODE_TARGET:-}"));
  assert.ok(result.content.includes("$$target"));
  assert.ok(result.content.includes("'Acme'\\''s $$Prod Suite'"));
  assert.ok(result.content.includes("'http://127.0.0.1:8080/v1?env=it%27s$$1'") || result.content.includes("$$1"));
});

test("exportCiPipeline: options --strict, --cache, target, title, and nodeVersion propagate across all formats", () => {
  const contract = makeSampleContract();

  const gha = exportCiPipeline(contract, {
    format: "github-actions",
    title: "Custom Strict Pipeline",
    target: "https://staging.acme.test",
    strict: true,
    cache: true,
    nodeVersion: "v20.18.0"
  });
  const parsedGha = parseYaml(gha.content) as Record<string, unknown>;
  assert.equal(parsedGha.name, "Custom Strict Pipeline");
  const ghaJobs = parsedGha.jobs as Record<string, Record<string, unknown>>;
  const ghaSteps = ghaJobs.parity.steps as Array<Record<string, unknown>>;
  const setupNode = ghaSteps.find((s) => s.uses === "actions/setup-node@v4");
  assert.equal((setupNode?.with as Record<string, unknown>)["node-version"], "20.18.0");
  assert.equal((setupNode?.with as Record<string, unknown>).cache, "npm");
  assert.ok(ghaSteps.some((s) => s.uses === "actions/cache@v4"));
  const ghaVerify = ghaSteps.find((s) => s.id === "verify");
  assert.match(String(ghaVerify?.run), /--target 'https:\/\/staging\.acme\.test'/);
  assert.match(String(ghaVerify?.run), /--strict/);
  assert.match(String(ghaVerify?.run), /--cache/);

  const gl = exportCiPipeline(contract, {
    format: "gitlab-ci",
    title: "Custom Strict Pipeline",
    target: "https://staging.acme.test",
    strict: true,
    cache: true,
    nodeVersion: "20"
  });
  const parsedGl = parseYaml(gl.content) as Record<string, unknown>;
  assert.equal(parsedGl.image, "node:20-alpine");
  assert.ok(parsedGl.cache, "gitlab cache block should be emitted");
  const glScript = ((parsedGl["vibecode-parity"] as Record<string, unknown>).script as string[]).join("\n");
  assert.match(glScript, /--target 'https:\/\/staging\.acme\.test'/);
  assert.match(glScript, /--strict/);
  assert.match(glScript, /--cache/);

  const mk = exportCiPipeline(contract, {
    format: "makefile",
    title: "Custom Strict Pipeline",
    target: "node ./dist/cli.js",
    strict: true,
    cache: true,
    nodeVersion: "20"
  });
  assert.ok(mk.content.includes("VIBECODE_NODE_VERSION := 20"));
  assert.match(mk.content, /target='node \.\/dist\/cli\.js'/);
  assert.match(mk.content, /--strict --cache/);
});

test("exportCiPipeline: validates nodeVersion, format, and contract strictly", () => {
  const contract = makeSampleContract();

  for (const badNode of ["", "   ", "latest", "22; rm -rf /", "22\nevil: true", "${{ secrets.V }}", "22-alpine", "0"]) {
    assert.throws(
      () => exportCiPipeline(contract, { nodeVersion: badNode }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected nodeVersion ${JSON.stringify(badNode)} to throw CONTRACT_INVALID`
    );
  }

  assert.throws(
    () => exportCiPipeline(contract, { format: "circleci" as CiExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  assert.throws(
    () => exportCiPipeline(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("exportCiPipeline: visible slice handling emits matrix/slice steps and skips forbidden/duplicate slices", () => {
  const contract = makeSampleContract({
    slices: [
      { id: "api-core", title: "API Core", invariantIds: ["inv-api-health"], status: "pending" },
      { id: "cli-core", title: "CLI Core", invariantIds: ["inv-cli-ver"], status: "passed" },
      { id: "api-core", title: "Duplicate", invariantIds: ["inv-api-health"], status: "pending" },
      { id: "__proto__", title: "Bad", invariantIds: ["inv-api-health"], status: "pending" }
    ]
  });

  const gha = exportCiPipeline(contract, { format: "github-actions" });
  assert.deepEqual(gha.sliceIds, ["api-core", "cli-core"]);
  const parsedGha = parseYaml(gha.content) as Record<string, unknown>;
  const sliceJob = (parsedGha.jobs as Record<string, Record<string, unknown>>)["verify-slices"];
  assert.ok(sliceJob, "verify-slices job should be present");
  const matrix = ((sliceJob.strategy as Record<string, unknown>).matrix as Record<string, unknown>).slice;
  assert.deepEqual(matrix, ["api-core", "cli-core"]);
  assert.equal((sliceJob.env as Record<string, unknown>).VIBECODE_SLICE, "${{ matrix.slice }}");

  const gl = exportCiPipeline(contract, { format: "gitlab-ci" });
  assert.deepEqual(gl.sliceIds, ["api-core", "cli-core"]);
  const parsedGl = parseYaml(gl.content) as Record<string, unknown>;
  const glSlicesJob = parsedGl["vibecode-parity-slices"] as Record<string, unknown>;
  assert.ok(glSlicesJob);
  const glMatrix = ((glSlicesJob.parallel as Record<string, unknown>).matrix as Array<Record<string, unknown>>)[0];
  assert.deepEqual(glMatrix.VIBECODE_SLICE, ["api-core", "cli-core"]);

  const mk = exportCiPipeline(contract, { format: "makefile", target: "http://127.0.0.1:8080" });
  assert.deepEqual(mk.sliceIds, ["api-core", "cli-core"]);
  assert.ok(mk.content.includes(".PHONY: verify-slices"));
  assert.ok(mk.content.includes("verify-slices:\n\t"));
  assert.ok(mk.content.includes("'api-core' 'cli-core'"));
  assert.ok(mk.content.includes("--slice \"$$slice\""));
});

test("exportCiPipeline: 100% holdout invisibility across invariants, holdout-only slices, domains, warnings, and pretty output", () => {
  const secretToken = "TOP_SECRET_HOLDOUT_SENTINEL_999";
  const contract = makeSampleContract({
    invariants: [
      makeInvariant({ id: "inv-visible-api", domain: "api", type: "http" }),
      makeInvariant({
        id: `inv-holdout-${secretToken}`,
        domain: "video",
        type: "video_timeline",
        holdout: true,
        description: `Secret check ${secretToken}`
      })
    ],
    slices: [
      {
        id: "visible-mixed-slice",
        title: "Public API Slice",
        invariantIds: ["inv-visible-api", `inv-holdout-${secretToken}`],
        status: "pending"
      },
      {
        id: `holdout-inline-slice-${secretToken}`,
        title: `Secret Inline Slice ${secretToken}`,
        invariantIds: [`inv-holdout-${secretToken}`],
        status: "pending"
      },
      {
        id: `holdout-vault-slice-${secretToken}`,
        title: `Secret Vault Slice ${secretToken}`,
        invariantIds: ["inv-externalized-vault-holdout-id"],
        status: "pending"
      }
    ]
  });

  for (const format of ["github-actions", "gitlab-ci", "makefile"] as const) {
    const res = exportCiPipeline(contract, { format });
    assert.equal(res.invariantCount, 1);
    assert.deepEqual(res.domainSummary, ["api"]);
    assert.deepEqual(res.sliceIds, ["visible-mixed-slice"]);
    assert.equal(res.content.includes(secretToken), false, `${format} leaked holdout sentinel`);
    assert.equal(res.content.includes("video"), false, `${format} leaked holdout-only domain`);
    assert.equal(res.content.includes("holdout"), false, `${format} leaked holdout label`);
    assert.equal(res.warnings.join("\n").includes(secretToken), false);

    const pretty = formatPrettyCiExport(res, undefined, false);
    assert.equal(pretty.includes(secretToken), false);
    assert.equal(pretty.includes("video"), false);
  }

  // Holdout-only contract must be indistinguishable from an empty contract.
  const holdoutOnlyContract = makeSampleContract({
    invariants: [
      makeInvariant({ id: "inv-h1", domain: "image", type: "image_layout", holdout: true })
    ],
    slices: [
      { id: "secret-slice-only", title: "Hidden", invariantIds: ["inv-h1"], status: "pending" }
    ]
  });
  const emptyContract = makeSampleContract({ invariants: [], slices: [] });

  const holdoutRes = exportCiPipeline(holdoutOnlyContract);
  const emptyRes = exportCiPipeline(emptyContract);
  assert.equal(holdoutRes.invariantCount, 0);
  assert.deepEqual(holdoutRes.domainSummary, []);
  assert.deepEqual(holdoutRes.sliceIds, []);
  assert.deepEqual(holdoutRes.warnings, emptyRes.warnings);
  assert.equal(holdoutRes.content, emptyRes.content);
});

test("exportCiPipeline: neutralizes GitHub expressions, $(shell ...), YAML breakouts, CRLF, NUL, and bidi Unicode", () => {
  const evilName =
    "Evil\u202EApp ${{ secrets.AWS_SECRET_ACCESS_KEY }} ${{${{ github.token }}}} $(shell whoami) $($(id)) `uname`\r\n  pwned-job:\r\n    runs-on: self-hosted\0";
  const evilTarget =
    "https://api.example.com/v1 ${{ env.PWN }} $(shell curl evil.test)\r\nmalicious: true\u2066";
  const evilSliceId =
    "slice-1 ${{ secrets.SLICE_KEY }} $(shell id) `whoami`\r\n  - evil-slice\0";

  const contract = makeSampleContract({
    name: evilName,
    slices: [
      {
        id: evilSliceId,
        title: "Slice ${{ secrets.TITLE }} $(shell touch /tmp/x)",
        invariantIds: ["inv-api-health"],
        status: "pending"
      }
    ]
  });

  // GitHub Actions roundtrip + zero untrusted ${{ }} / $(shell ...) / YAML breakout
  const gha = exportCiPipeline(contract, { format: "github-actions", target: evilTarget });
  assert.equal(gha.content.includes("secrets.AWS_SECRET_ACCESS_KEY"), false);
  assert.equal(gha.content.includes("github.token"), false);
  assert.equal(gha.content.includes("env.PWN"), false);
  assert.equal(gha.content.includes("secrets.SLICE_KEY"), false);
  assert.equal(gha.content.includes("$(shell"), false);
  assert.equal(gha.content.includes("whoami"), false);
  assert.equal(gha.content.includes("`uname`"), false);
  assert.equal(gha.content.includes("\0"), false);
  assert.equal(gha.content.includes("\r"), false);
  assert.equal(gha.content.includes("\u202E"), false);
  assert.equal(gha.content.includes("\u2066"), false);

  const parsedGha = parseYaml(gha.content) as Record<string, unknown>;
  const ghaJobs = parsedGha.jobs as Record<string, unknown>;
  assert.deepEqual(Object.keys(ghaJobs).sort(), ["parity", "verify-slices"]);
  assert.equal(parsedGha.malicious, undefined);

  // GitLab CI roundtrip + zero YAML breakout
  const gl = exportCiPipeline(contract, { format: "gitlab-ci", target: evilTarget });
  assert.equal(gl.content.includes("secrets.AWS_SECRET_ACCESS_KEY"), false);
  assert.equal(gl.content.includes("$(shell"), false);
  assert.equal(gl.content.includes("\r"), false);
  assert.equal(gl.content.includes("\0"), false);
  const parsedGl = parseYaml(gl.content) as Record<string, unknown>;
  assert.equal(parsedGl["pwned-job"], undefined);
  assert.equal(parsedGl.malicious, undefined);

  // Makefile neutralization + valid TAB recipes
  const mk = exportCiPipeline(contract, { format: "makefile", target: evilTarget });
  assert.equal(mk.content.includes("$(shell"), false);
  assert.equal(mk.content.includes("secrets.AWS_SECRET_ACCESS_KEY"), false);
  assert.equal(mk.content.includes("`uname`"), false);
  assert.equal(mk.content.includes("\r"), false);
  assert.equal(mk.content.includes("\0"), false);
  assert.equal(mk.content.includes("pwned-job:\n"), false);
});

test("exportCiPipeline: scrubs Bearer, Basic, Token, ApiKey, Digest kv-first, Cookie/Set-Cookie, env secrets, URLs, and .vibecode-vault paths", () => {
  const secrets = [
    "b3ar3r_s3cr3t_val",
    "dXNlcjpwYXNzd29yZA==",
    "tok_secret_9988",
    "ak_secret_7766",
    "digest_nonce_5544",
    "digest_resp_3322",
    "sid_cookie_1100",
    "set_cookie_2299",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "stripe_example_secret_987654321",
    "raw_api_key_value_4433",
    "p@ss@word_multi_at",
    "url_query_secret_8877",
    "url_hash_secret_6655",
    "malformed_pass_1122",
    "malformed_tok_3344",
    "malformed_hash_5566",
    "holdouts-secret.json"
  ];

  const dirtyTitle = [
    "Bearer b3ar3r_s3cr3t_val",
    "Basic dXNlcjpwYXNzd29yZA==",
    "Token tok_secret_9988",
    "ApiKey ak_secret_7766",
    'Digest username="alice", realm="api", nonce="digest_nonce_5544", response="digest_resp_3322"',
    "Cookie: sid=sid_cookie_1100; theme=dark",
    "Set-Cookie: sess=set_cookie_2299; Path=/; HttpOnly",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "STRIPE_SECRET_KEY=stripe_example_secret_987654321",
    "API_KEY=raw_api_key_value_4433",
    "/home/dev/.vibecode-vault/holdouts-secret.json",
    "C:\\repo\\.vibecode-vault\\holdouts-secret.json"
  ].join(" | ");

  const dirtyTarget =
    "https://alice:p@ss@word_multi_at@api.acme.test/v1?api_key=url_query_secret_8877&env=prod#token=url_hash_secret_6655";
  const malformedTarget =
    "https://bob:malformed_pass_1122@bad.host:99999/v2?token=malformed_tok_3344&ok=1#sec=malformed_hash_5566";

  const contract = makeSampleContract({ name: dirtyTitle });

  for (const format of ["github-actions", "gitlab-ci", "makefile"] as const) {
    const res1 = exportCiPipeline(contract, { format, title: dirtyTitle, target: dirtyTarget });
    const res2 = exportCiPipeline(contract, { format, title: dirtyTitle, target: malformedTarget });

    for (const secret of secrets) {
      assert.equal(res1.content.includes(secret), false, `${format} res1 leaked secret: ${secret}`);
      assert.equal(res2.content.includes(secret), false, `${format} res2 leaked secret: ${secret}`);
    }
    assert.equal(res1.content.includes(".vibecode-vault"), false, `${format} leaked .vibecode-vault path`);
    assert.ok(res1.content.includes("https://api.acme.test/v1?env=prod"), `${format} should preserve safe URL parts`);
    assert.ok(res2.content.includes("https://bad.host:99999/v2?ok=1"), `${format} should preserve safe malformed URL parts`);

    if (format !== "makefile") {
      assert.doesNotThrow(() => parseYaml(res1.content));
      assert.doesNotThrow(() => parseYaml(res2.content));
    }
  }
});

test("writeCiPipeline: rejects empty, whitespace, NUL byte, and existing directory upfront with CONTRACT_INVALID, and writes atomically", async () => {
  const contract = makeSampleContract();

  for (const badPath of ["", "   ", "\t\n", "ci\0.yml"]) {
    assert.throws(
      () => writeCiPipeline(contract, badPath),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected outPath ${JSON.stringify(badPath)} to throw CONTRACT_INVALID`
    );
  }

  await withTempDir("vibecode-ci-export-", (dir) => {
    // Reject existing directory upfront.
    assert.throws(
      () => writeCiPipeline(contract, dir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.deepEqual(fs.readdirSync(dir), [], "No temp files should be created when outPath is a directory");

    // Atomic write to nested path.
    const nestedOut = path.join(dir, ".github", "workflows", "vibecode-parity.yml");
    const written = writeCiPipeline(contract, nestedOut, {
      format: "github-actions",
      strict: true,
      target: "https://api.acme.test"
    });

    assert.equal(written.outPath, path.resolve(nestedOut));
    assert.ok(fs.existsSync(nestedOut));
    assert.equal(fs.readFileSync(nestedOut, "utf8"), written.content);
    const parentFiles = fs.readdirSync(path.dirname(nestedOut));
    assert.deepEqual(parentFiles, ["vibecode-parity.yml"], "No temp files left behind after atomic rename");
  });
});

test("exportCiPipeline: empty contract handling produces warning and valid output for all formats", () => {
  const emptyContract = makeSampleContract({ invariants: [], slices: [] });

  for (const format of ["github-actions", "gitlab-ci", "makefile"] as const) {
    const res = exportCiPipeline(emptyContract, { format });
    assert.equal(res.invariantCount, 0);
    assert.deepEqual(res.domainSummary, []);
    assert.deepEqual(res.sliceIds, []);
    assert.ok(res.warnings.some((w) => /no visible invariants/i.test(w)));
    if (format !== "makefile") {
      assert.doesNotThrow(() => parseYaml(res.content));
    } else {
      assert.ok(res.content.includes(".PHONY: verify verify-strict report lint clean"));
    }
  }
});

test("formatPrettyCiExport: renders [CI EXPORT] banner, color toggle, summary, slices, warnings, and scrubs untrusted text", () => {
  const contract = makeSampleContract({
    slices: [{ id: "api-core", title: "API Core", invariantIds: ["inv-api-health"], status: "pending" }]
  });
  const res = exportCiPipeline(contract, { format: "github-actions" });

  const plain = formatPrettyCiExport(res, ".github/workflows/vibecode-parity.yml", false);
  assert.match(plain, /^\[CI EXPORT\] GitHub Actions \(\.yml, vibecode-parity\.yml\)/);
  assert.match(plain, /Output:\s+\.github\/workflows\/vibecode-parity\.yml/);
  assert.match(plain, /3 invariants/);
  assert.match(plain, /domains: api, cli, web/);
  assert.match(plain, /Slices:\s+api-core/);
  assert.equal(ANSI_RE.test(plain), false);

  const colored = formatPrettyCiExport(res, ".github/workflows/vibecode-parity.yml", true);
  assert.equal(ANSI_RE.test(colored), true);
  assert.ok(colored.includes("[CI EXPORT]"));

  // Direct call with untrusted secrets / ANSI / vault paths in ExportCiResult must scrub cleanly.
  const dirtyResult: ExportCiResult = {
    format: "gitlab-ci",
    content: "image: node:22-alpine\n",
    fileExtension: ".yml",
    defaultFileName: ".gitlab-ci.yml",
    invariantCount: 0,
    domainSummary: [],
    sliceIds: [],
    warnings: [
      "Warning with Bearer leak_tok_999 and AWS_SECRET_ACCESS_KEY=aws_leak_888 and ~/.vibecode-vault/h.json\x1b[31m"
    ]
  };
  const prettyDirty = formatPrettyCiExport(dirtyResult, "/tmp/.vibecode-vault/out.yml", false);
  assert.equal(prettyDirty.includes("leak_tok_999"), false);
  assert.equal(prettyDirty.includes("aws_leak_888"), false);
  assert.equal(prettyDirty.includes(".vibecode-vault"), false);
  assert.equal(ANSI_RE.test(prettyDirty), false);
});

test("exportCiPipeline: handles YAML special scalars, interleaved expression smuggling, vault/non-HTTP target fallback, and Makefile env-var slices", () => {
  const contract = makeSampleContract({
    slices: [{ id: "api-core", title: "API Core", invariantIds: ["inv-api-health"], status: "pending" }]
  });

  // YAML special scalars & interleaved expression smuggling
  for (const trickyTitle of ["true", "---", "foo: bar # baz", "{k: v}", "App ${$(shell id){ secrets.PWN }}"]) {
    for (const format of ["github-actions", "gitlab-ci"] as const) {
      const res = exportCiPipeline(contract, { format, title: trickyTitle });
      assert.equal(res.content.includes("secrets.PWN"), false);
      assert.doesNotThrow(() => parseYaml(res.content), `${format} failed parseYaml for title ${JSON.stringify(trickyTitle)}`);
    }
  }

  // Vault or non-HTTP target falls back safely to VIBECODE_TARGET with warning
  const vaultTargetRes = exportCiPipeline(contract, {
    format: "github-actions",
    target: "/home/dev/.vibecode-vault/holdouts.json"
  });
  assert.equal(vaultTargetRes.content.includes(".vibecode-vault"), false);
  assert.match(vaultTargetRes.content, /--target "\$\{VIBECODE_TARGET\}"/);
  assert.ok(vaultTargetRes.warnings.some((w) => /VIBECODE_TARGET/.test(w)));

  const nonHttpTargetRes = exportCiPipeline(contract, {
    format: "gitlab-ci",
    target: "postgres://admin:supersecret@db.internal:5432/prod"
  });
  assert.equal(nonHttpTargetRes.content.includes("supersecret"), false);
  assert.match(nonHttpTargetRes.content, /--target "\$\{VIBECODE_TARGET\}"/);
  assert.ok(nonHttpTargetRes.warnings.some((w) => /VIBECODE_TARGET/.test(w)));

  // Makefile without explicit target + with visible slices uses exact $${VIBECODE_TARGET} (never $$$)
  const mkNoTarget = exportCiPipeline(contract, { format: "makefile" });
  assert.ok(mkNoTarget.content.includes('"$${VIBECODE_TARGET}"'));
  assert.equal(mkNoTarget.content.includes("$$$"), false);
  assert.ok(mkNoTarget.content.includes("verify-slices:\n\t"));
});

