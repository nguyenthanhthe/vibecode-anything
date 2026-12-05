import test from "node:test";
import assert from "node:assert/strict";
import {
  mergeContracts,
  diffContracts,
  formatPrettyContractDiff,
  renderContractDiffMarkdown,
  type ContractDiffResult
} from "../dist/core/compose.js";
import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

function makeFixtureContract(overrides: Partial<ContractV02> = {}): ContractV02 {
  const base = makeDefaultContract({
    name: overrides.target?.name ?? "cli-fixture",
    domain: overrides.target?.domains?.[0] ?? "cli",
    source: "node ./ref-cli.mjs"
  });
  return {
    ...base,
    ...overrides,
    target: overrides.target ?? base.target,
    artifacts: overrides.artifacts ?? base.artifacts,
    thresholds: overrides.thresholds ?? base.thresholds,
    invariants: overrides.invariants ?? base.invariants
  };
}

function makeInv(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: [],
    sourceId: "src-1",
    input: { args: ["--version"] },
    expected: { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

test("mergeContracts composes multi-domain contracts (cli + web + api + image) without mutating inputs", () => {
  const cliContract = makeFixtureContract({
    target: {
      name: "fullstack-app",
      domains: ["cli"],
      sources: [{ id: "src-1", kind: "cli", ref: "node ./cli.mjs", meta: { bin: true } }]
    },
    artifacts: {
      root: ".vibecode/artifacts",
      files: { "golden-help": "cli/help.txt" }
    },
    thresholds: {
      hardBehavioralParity: 0.9,
      softPerceptualParity: 0.8,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.12,
        minLayoutIoU: 0.7,
        minPaletteSimilarity: 0.75,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      makeInv({ id: "smoke", domain: "cli", type: "command", sourceId: "src-1" })
    ],
    slices: [
      {
        id: "slice-core",
        title: "CLI Core",
        invariantIds: ["smoke"],
        status: "passed"
      }
    ]
  });

  const webContract = makeFixtureContract({
    target: {
      name: "web-ui",
      domains: ["web"],
      sources: [{ id: "src-1", kind: "web", ref: "http://localhost:3000", meta: {} }]
    },
    artifacts: {
      root: ".vibecode/artifacts",
      files: { "golden-help": "web/home.png", "web-shot": "web/shot.png" }
    },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.9,
      softGateMode: "fail",
      defaults: {
        minSSIM: 0.92,
        maxPixelDiffRatio: 0.05,
        colorDelta: 0.08,
        minLayoutIoU: 0.82,
        minPaletteSimilarity: 0.85,
        stateMatchFloor: 0.8,
        minMotionRegionIoU: 0.6
      }
    },
    invariants: [
      makeInv({
        id: "smoke",
        domain: "web",
        type: "web_route",
        sourceId: "src-1",
        input: { path: "/" },
        expected: { titleContains: "App", noConsoleErrors: true }
      }),
      makeInv({
        id: "web-flow-login",
        domain: "web",
        type: "web_flow",
        sourceId: "src-1",
        input: { startPath: "/login" },
        expected: { finalUrlIncludes: "/dashboard" }
      })
    ],
    slices: [
      {
        id: "slice-core",
        title: "Web Core",
        invariantIds: ["smoke"],
        status: "pending"
      },
      {
        id: "slice-auth",
        title: "Web Auth",
        invariantIds: ["web-flow-login"],
        dependsOn: ["slice-core"],
        status: "pending"
      }
    ]
  });

  const apiContract = makeFixtureContract({
    target: {
      name: "backend-api",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "api", ref: "http://localhost:8080/openapi.json", meta: {} }]
    },
    invariants: [
      makeInv({
        id: "health-check",
        domain: "api",
        type: "http",
        sourceId: "src-1",
        input: { method: "GET", path: "/health" },
        expected: { status: 200 }
      })
    ]
  });

  const imageContract = makeFixtureContract({
    target: {
      name: "brand-hero",
      domains: ["image"],
      sources: [{ id: "src-img", kind: "image", ref: "./hero.png", meta: {} }]
    },
    invariants: [
      makeInv({
        id: "hero-ssim",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        sourceId: "src-img",
        input: { referenceArtifact: "hero.png" },
        expected: { nonBlank: true },
        tolerance: { minSSIM: 0.9, maxPixelDiffRatio: 0.05 }
      })
    ]
  });

  const cliBeforeJson = JSON.stringify(cliContract);
  const webBeforeJson = JSON.stringify(webContract);

  const step1 = mergeContracts(cliContract, webContract, { name: "unified-platform" });
  assert.equal(validateContract(step1.contract).ok, true);
  assert.equal(step1.contract.target.name, "unified-platform");
  assert.deepEqual(step1.mergedDomains, ["cli", "web"]);
  assert.equal(step1.addedInvariants, 2);
  assert.equal(step1.skippedInvariants, 0);
  assert.equal(step1.excludedHoldouts, 0);
  assert.deepEqual(step1.renamedIds, [{ from: "smoke", to: "web-smoke" }]);

  // Inputs are never mutated
  assert.equal(JSON.stringify(cliContract), cliBeforeJson);
  assert.equal(JSON.stringify(webContract), webBeforeJson);

  // Source ID collision renamed and invariant sourceId remapped
  assert.equal(step1.contract.target.sources.length, 2);
  assert.equal(step1.contract.target.sources[0].id, "src-1");
  assert.equal(step1.contract.target.sources[1].id, "web-src-1");
  const renamedWebInv = step1.contract.invariants.find((i) => i.id === "web-smoke");
  assert.equal(renamedWebInv?.sourceId, "web-src-1");

  // Artifact keys preserve base and remap colliding key
  assert.equal(step1.contract.artifacts.files["golden-help"], "cli/help.txt");
  assert.equal(step1.contract.artifacts.files["web-golden-help"], "web/home.png");
  assert.equal(step1.contract.artifacts.files["web-shot"], "web/shot.png");

  // Stricter thresholds preserved
  assert.equal(step1.contract.thresholds.hardBehavioralParity, 1.0);
  assert.equal(step1.contract.thresholds.softPerceptualParity, 0.9);
  assert.equal(step1.contract.thresholds.softGateMode, "fail");
  assert.equal(step1.contract.thresholds.defaults.minSSIM, 0.92);
  assert.equal(step1.contract.thresholds.defaults.maxPixelDiffRatio, 0.05);

  // Slices merged with remapped slice IDs, invariantIds, and dependsOn
  assert.equal(step1.contract.slices?.length, 3);
  const baseSlice = step1.contract.slices?.find((s) => s.id === "slice-core");
  const renamedSlice = step1.contract.slices?.find((s) => s.id === "web-slice-core");
  const authSlice = step1.contract.slices?.find((s) => s.id === "slice-auth");
  assert.deepEqual(baseSlice?.invariantIds, ["smoke"]);
  assert.deepEqual(renamedSlice?.invariantIds, ["web-smoke"]);
  assert.deepEqual(authSlice?.dependsOn, ["web-slice-core"]);

  // Chain API + Image domains
  const step2 = mergeContracts(step1.contract, apiContract);
  const step3 = mergeContracts(step2.contract, imageContract);
  assert.equal(validateContract(step3.contract).ok, true);
  assert.deepEqual(step3.mergedDomains, ["cli", "web", "api", "image"]);
  assert.deepEqual(step3.contract.target.domains, ["cli", "web", "api", "image"]);
  assert.equal(step3.contract.invariants.length, 5);
});

test("mergeContracts supports prefix (with suffixing), overwrite, and skip conflict modes", () => {
  const base = makeFixtureContract({
    invariants: [
      makeInv({ id: "inv-1", description: "base-v1" }),
      makeInv({ id: "api-inv-1", description: "already-prefixed" })
    ]
  });
  const incoming = makeFixtureContract({
    target: {
      name: "incoming-api",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "cli", ref: "node ./ref-cli.mjs", meta: {} }]
    },
    invariants: [
      makeInv({ id: "inv-1", domain: "api", type: "http", description: "incoming-v2" }),
      makeInv({ id: "inv-2", domain: "api", type: "http", description: "incoming-new" })
    ]
  });

  // 1. Prefix mode (with numeric suffix when `${prefix}-${id}` already exists)
  const prefixed = mergeContracts(base, incoming, { prefix: "api", onConflict: "prefix" });
  assert.equal(validateContract(prefixed.contract).ok, true);
  assert.deepEqual(prefixed.renamedIds, [{ from: "inv-1", to: "api-inv-1-2" }]);
  assert.equal(prefixed.addedInvariants, 2);
  assert.equal(prefixed.skippedInvariants, 0);
  // Deduplicated identical source
  assert.equal(prefixed.contract.target.sources.length, 1);

  // 2. Overwrite mode replaces matching invariant in place
  const overwritten = mergeContracts(base, incoming, { onConflict: "overwrite" });
  assert.equal(validateContract(overwritten.contract).ok, true);
  assert.equal(overwritten.renamedIds.length, 0);
  assert.equal(overwritten.skippedInvariants, 0);
  assert.equal(overwritten.addedInvariants, 1);
  assert.equal(overwritten.contract.invariants[0].id, "inv-1");
  assert.equal(overwritten.contract.invariants[0].description, "incoming-v2");
  assert.equal(overwritten.contract.invariants.length, 3);

  // 3. Skip mode ignores colliding invariant and excludes it from incoming slices
  const incomingWithSlice = makeFixtureContract({
    ...incoming,
    slices: [
      {
        id: "s-api",
        title: "API Slice",
        invariantIds: ["inv-1", "inv-2"],
        status: "pending"
      }
    ]
  });
  const skipped = mergeContracts(base, incomingWithSlice, { onConflict: "skip" });
  assert.equal(validateContract(skipped.contract).ok, true);
  assert.equal(skipped.skippedInvariants, 1);
  assert.equal(skipped.addedInvariants, 1);
  assert.equal(skipped.contract.invariants[0].description, "base-v1");
  assert.deepEqual(skipped.contract.slices?.[0].invariantIds, ["inv-2"]);
});

test("mergeContracts strips incoming holdout invariants, counts excludedHoldouts, and removes them from slices", () => {
  const base = makeFixtureContract({
    invariants: [makeInv({ id: "public-1", description: "base public" })]
  });
  const incoming = makeFixtureContract({
    target: {
      name: "with-holdouts",
      domains: ["api"],
      sources: [{ id: "src-api", kind: "api", ref: "http://localhost:9000", meta: {} }]
    },
    invariants: [
      makeInv({ id: "public-1", domain: "api", type: "http", holdout: true, description: "secret overwrite attempt" }),
      makeInv({ id: "secret-holdout", domain: "api", type: "http", holdout: true, holdoutHint: "hidden" }),
      makeInv({ id: "api-visible", domain: "api", type: "http", description: "visible" })
    ],
    slices: [
      {
        id: "api-slice",
        title: "API",
        invariantIds: ["secret-holdout", "api-visible"],
        status: "pending"
      }
    ]
  });

  const merged = mergeContracts(base, incoming, { onConflict: "overwrite" });
  assert.equal(validateContract(merged.contract).ok, true);
  assert.equal(merged.excludedHoldouts, 2);
  assert.equal(merged.addedInvariants, 1);
  assert.deepEqual(
    merged.contract.invariants.map((i) => i.id),
    ["public-1", "api-visible"]
  );
  // Base public-1 was NOT overwritten by incoming holdout with the same ID
  assert.equal(merged.contract.invariants[0].description, "base public");
  // Holdout ID stripped from merged slice
  assert.deepEqual(merged.contract.slices?.[0].invariantIds, ["api-visible"]);
});

test("mergeContracts rejects invalid contracts and invalid onConflict with VibecodeError(CONTRACT_INVALID)", () => {
  const valid = makeFixtureContract();
  assert.throws(
    () => mergeContracts(null as unknown as ContractV02, valid),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => mergeContracts(valid, {} as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => mergeContracts(valid, valid, { onConflict: "merge-all" as "prefix" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("diffContracts handles identical contracts, additive changes, and non-breaking tightening", () => {
  const before = makeFixtureContract({
    invariants: [
      makeInv({
        id: "inv-cli",
        input: { args: ["--a", "1"], env: { B: "2", A: "1" } },
        expected: { exitCode: [0, 1], stdoutContains: ["ok"] },
        tolerance: { minSSIM: 0.8, maxPixelDiffRatio: 0.1 }
      })
    ]
  });

  // Identical except object key order in env and createdAt
  const identical = makeFixtureContract({
    createdAt: "2099-01-01T00:00:00.000Z",
    invariants: [
      makeInv({
        id: "inv-cli",
        input: { env: { A: "1", B: "2" }, args: ["--a", "1"] },
        expected: { stdoutContains: ["ok"], exitCode: [0, 1] },
        tolerance: { maxPixelDiffRatio: 0.1, minSSIM: 0.8 }
      })
    ]
  });

  const sameDiff = diffContracts(before, identical);
  assert.equal(sameDiff.changed, false);
  assert.equal(sameDiff.breaking, false);
  assert.deepEqual(sameDiff.modifiedInvariants, []);
  assert.match(sameDiff.summary, /No contract changes/);

  // Additive invariant + added domain + stricter tolerance + narrowed exitCode -> non-breaking
  const tightened = makeFixtureContract({
    target: { ...before.target, domains: ["cli", "api"] },
    invariants: [
      makeInv({
        id: "inv-cli",
        description: "Tightened invariant",
        input: { args: ["--a", "1"], env: { A: "1", B: "2" } },
        expected: { exitCode: 0, stdoutContains: ["ok", "done"] },
        tolerance: { minSSIM: 0.92, maxPixelDiffRatio: 0.04 }
      }),
      makeInv({ id: "inv-api-new", domain: "api", type: "http" })
    ]
  });

  const addDiff = diffContracts(before, tightened);
  assert.equal(addDiff.changed, true);
  assert.equal(addDiff.breaking, false);
  assert.deepEqual(addDiff.domainsAdded, ["api"]);
  assert.deepEqual(addDiff.domainsRemoved, []);
  assert.deepEqual(addDiff.addedInvariants, ["inv-api-new"]);
  assert.deepEqual(addDiff.removedInvariants, []);
  assert.deepEqual(addDiff.severityDowngrades, []);
  assert.deepEqual(addDiff.toleranceLoosened, []);
  assert.equal(addDiff.modifiedInvariants.length, 1);
  assert.equal(addDiff.modifiedInvariants[0].toleranceLoosened, false);
  assert.deepEqual(addDiff.modifiedInvariants[0].changedFields, ["description", "expected", "tolerance"]);
});

test("diffContracts flags removals, severity downgrades, and every tolerance/expectation loosening as breaking", () => {
  const before = makeFixtureContract({
    target: {
      name: "audit-target",
      domains: ["cli", "image", "api"],
      sources: [{ id: "src-1", kind: "cli", ref: "node ./app.mjs", meta: {} }]
    },
    invariants: [
      makeInv({ id: "removed-inv", severity: "hard" }),
      makeInv({ id: "downgraded-inv", severity: "hard" }),
      makeInv({
        id: "ssim-loosened",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { minSSIM: 0.9 }
      }),
      makeInv({
        id: "pixel-diff-loosened",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { maxPixelDiffRatio: 0.05 }
      }),
      makeInv({
        id: "exit-code-widened",
        domain: "cli",
        type: "command",
        expected: { exitCode: 0 }
      }),
      makeInv({
        id: "status-widened",
        domain: "api",
        type: "http",
        expected: { status: [200], maxLatencyMs: 250 }
      }),
      makeInv({
        id: "floor-deleted",
        domain: "image",
        type: "image_layout",
        tolerance: { minLayoutIoU: 0.9, ssimMin: 0.85 }
      }),
      makeInv({
        id: "default-loosened",
        domain: "image",
        type: "image_perceptual",
        tolerance: {}
      }),
      makeInv({
        id: "assertions-dropped",
        domain: "cli",
        type: "command",
        expected: { exitCode: 0, stdoutContains: ["alpha", "beta"], noConsoleErrors: true }
      })
    ]
  });

  const after = makeFixtureContract({
    target: {
      name: "audit-target",
      domains: ["cli", "image"], // removed "api"
      sources: [{ id: "src-1", kind: "cli", ref: "node ./app.mjs", meta: {} }]
    },
    invariants: [
      makeInv({ id: "downgraded-inv", severity: "soft" }),
      makeInv({
        id: "ssim-loosened",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { minSSIM: 0.5 }
      }),
      makeInv({
        id: "pixel-diff-loosened",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { maxPixelDiffRatio: 0.5 }
      }),
      makeInv({
        id: "exit-code-widened",
        domain: "cli",
        type: "command",
        expected: { exitCode: [0, 1] }
      }),
      makeInv({
        id: "status-widened",
        domain: "api",
        type: "http",
        expected: { status: [200, 500], maxLatencyMs: 250 }
      }),
      makeInv({
        id: "floor-deleted",
        domain: "image",
        type: "image_layout",
        tolerance: {}
      }),
      makeInv({
        id: "default-loosened",
        domain: "image",
        type: "image_perceptual",
        tolerance: { minSSIM: 0.5 }
      }),
      makeInv({
        id: "assertions-dropped",
        domain: "cli",
        type: "command",
        expected: { exitCode: 0, stdoutContains: ["alpha"], noConsoleErrors: true }
      })
    ]
  });

  const diff = diffContracts(before, after);
  assert.equal(diff.changed, true);
  assert.equal(diff.breaking, true);
  assert.deepEqual(diff.domainsRemoved, ["api"]);
  assert.deepEqual(diff.removedInvariants, ["removed-inv"]);
  assert.deepEqual(diff.severityDowngrades, ["downgraded-inv"]);
  assert.deepEqual(diff.toleranceLoosened, [
    "ssim-loosened",
    "pixel-diff-loosened",
    "exit-code-widened",
    "status-widened",
    "floor-deleted",
    "default-loosened",
    "assertions-dropped"
  ]);
});

test("mergeContracts and diffContracts are prototype-pollution immune for __proto__, constructor, and prototype IDs", () => {
  const protoBase = makeFixtureContract({
    invariants: [
      makeInv({ id: "__proto__", description: "proto-base" }),
      makeInv({ id: "constructor", description: "ctor-base" }),
      makeInv({ id: "prototype", description: "prototype-base" })
    ]
  });
  const protoIncoming = makeFixtureContract({
    target: {
      name: "proto-incoming",
      domains: ["api"],
      sources: [{ id: "__proto__", kind: "api", ref: "http://localhost:8080", meta: {} }]
    },
    invariants: [
      makeInv({ id: "__proto__", domain: "api", type: "http", description: "proto-overwritten", sourceId: "__proto__" }),
      makeInv({ id: "constructor", domain: "api", type: "http", description: "ctor-overwritten", severity: "soft" })
    ]
  });

  const prefixed = mergeContracts(protoBase, protoIncoming, { onConflict: "prefix" });
  assert.equal(validateContract(prefixed.contract).ok, true);
  assert.deepEqual(prefixed.renamedIds, [
    { from: "__proto__", to: "api-__proto__" },
    { from: "constructor", to: "api-constructor" }
  ]);

  const overwritten = mergeContracts(protoBase, protoIncoming, { onConflict: "overwrite" });
  assert.equal(validateContract(overwritten.contract).ok, true);
  assert.equal(overwritten.contract.invariants[0].id, "__proto__");
  assert.equal(overwritten.contract.invariants[0].description, "proto-overwritten");
  assert.equal(overwritten.contract.invariants[1].id, "constructor");
  assert.equal(overwritten.contract.invariants[1].severity, "soft");

  const diff = diffContracts(protoBase, overwritten.contract);
  assert.equal(diff.changed, true);
  assert.equal(diff.breaking, true);
  assert.deepEqual(diff.severityDowngrades, ["constructor"]);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.getPrototypeOf(overwritten.contract), Object.prototype);
});

test("formatPrettyContractDiff and renderContractDiffMarkdown sanitize XSS, Markdown injection, ANSI, and secrets", () => {
  const SECRET_BEARER = "tok_live_supersecret_998877";
  const SECRET_API_KEY = "sk-live-secretkey1234567890";
  const SECRET_PASS = "p4ssw0rd_secret";
  const SECRET_VAULT = "/home/user/.vibecode-vault/holdouts-deadbeef.json";
  const SECRET_COOKIE = "session_secret_abc123";

  const hostileDiff: ContractDiffResult = {
    changed: true,
    breaking: true,
    domainsAdded: ["api"],
    domainsRemoved: ["web"],
    addedInvariants: ["[x](javascript:alert(1))"],
    removedInvariants: [
      `\x1b[31m<script>alert(1)</script>\x1b[0m\n| injected | col |`,
      `fence\`\`\`break\u0007Bearer ${SECRET_BEARER}`
    ],
    modifiedInvariants: [
      {
        id: "inv`pipe|```<img src=x onerror=1>",
        severityBefore: "hard",
        severityAfter: "soft",
        severityDowngraded: true,
        toleranceLoosened: true,
        changedFields: ["severity", "tolerance"]
      }
    ],
    severityDowngrades: ["inv`pipe|```<img src=x onerror=1>"],
    toleranceLoosened: [
      `https://admin:${SECRET_PASS}@internal.example/v1?api_key=${SECRET_API_KEY}`,
      `vault ${SECRET_VAULT} Cookie: sid=${SECRET_COOKIE}`
    ],
    summary: `Breaking [click](javascript:alert(1)) <script>x</script> | Bearer ${SECRET_BEARER} at ${SECRET_VAULT}`
  };

  const prettyPlain = formatPrettyContractDiff(hostileDiff);
  const prettyNoColor = formatPrettyContractDiff(hostileDiff, { color: false });
  const prettyColor = formatPrettyContractDiff(hostileDiff, { color: true });
  const md = renderContractDiffMarkdown(hostileDiff);

  assert.equal(prettyPlain, prettyNoColor);
  assert.doesNotMatch(prettyPlain, /\x1b\[/);
  assert.doesNotMatch(prettyPlain, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
  assert.match(prettyPlain, /\[BREAKING\]/);

  assert.match(prettyColor, /\x1b\[/);
  assert.doesNotMatch(prettyColor, /\u0007/);

  // Markdown contains zero ANSI codes, zero control chars, and escapes HTML/links/pipes outside code spans
  assert.doesNotMatch(md, /\x1b\[/);
  assert.doesNotMatch(md, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
  assert.match(md, /^### Vibecode Contract Structural Diff/m);
  assert.match(md, /BREAKING DRIFT/);
  // Summary outside code spans has <script>, [click], and | escaped
  assert.match(md, /\\\[click\\\]\(javascript:alert\(1\)\)/);
  assert.match(md, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.match(md, /\\\|/);
  // Dynamic CommonMark backtick fence wraps triple-backtick IDs safely (4 backticks around ```)
  assert.match(md, /````inv`pipe\|```<img src=x onerror=1>````/);
  // Link payload in ID is safely wrapped in code span, never rendered as bare clickable Markdown link
  assert.match(md, /`\[x\]\(javascript:alert\(1\)\)`/);
  // Newlines inside hostile IDs are collapsed to single line
  assert.equal(md.includes("\n| injected | col |"), false);

  // Zero secret/vault leakage in any output
  const forbidden = [
    SECRET_BEARER,
    SECRET_API_KEY,
    SECRET_PASS,
    SECRET_VAULT,
    ".vibecode-vault",
    "holdouts-deadbeef.json",
    SECRET_COOKIE
  ];
  for (const output of [prettyPlain, prettyColor, md]) {
    for (const secret of forbidden) {
      assert.equal(output.includes(secret), false, `Secret leaked: ${secret}`);
    }
  }
});

test("diffContracts covers additional tolerance keys, latency/schema/header loosening, soft->hard upgrade, and malformed input rejection", () => {
  const before = makeFixtureContract({
    invariants: [
      makeInv({ id: "soft-upgrade", severity: "soft" }),
      makeInv({
        id: "video-bounds",
        domain: "video",
        type: "video_timeline",
        severity: "soft",
        tolerance: { minKeyframeSSIM: 0.85, minMotionRegionIoU: 0.6, maxHammingDistance: 4 }
      }),
      makeInv({
        id: "extra-keys",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { orderParityMin: 0.9, maxDiffRatio: 0.05, maxPixelDelta: 8, colorDelta: 0.1 }
      }),
      makeInv({
        id: "latency-and-schema",
        domain: "api",
        type: "http",
        expected: {
          status: 200,
          maxLatencyMs: 200,
          jsonSchema: { type: "object", required: ["id"] },
          headers: { "content-type": "application/json", "x-version": "1" }
        }
      })
    ]
  });

  const after = makeFixtureContract({
    invariants: [
      makeInv({ id: "soft-upgrade", severity: "hard" }),
      makeInv({
        id: "video-bounds",
        domain: "video",
        type: "video_timeline",
        severity: "soft",
        tolerance: { minKeyframeSSIM: 0.85, minMotionRegionIoU: 0.6, maxHammingDistance: 12 }
      }),
      makeInv({
        id: "extra-keys",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        tolerance: { orderParityMin: 0.7, maxDiffRatio: 0.05, maxPixelDelta: 8, colorDelta: 0.1 }
      }),
      makeInv({
        id: "latency-and-schema",
        domain: "api",
        type: "http",
        expected: {
          status: 200,
          maxLatencyMs: 1000,
          headers: { "content-type": "application/json" }
        }
      })
    ]
  });

  const diff = diffContracts(before, after);
  assert.equal(diff.changed, true);
  assert.equal(diff.breaking, true);
  assert.deepEqual(diff.severityDowngrades, []);
  assert.deepEqual(diff.toleranceLoosened, ["video-bounds", "extra-keys", "latency-and-schema"]);
  const upgradeMod = diff.modifiedInvariants.find((m) => m.id === "soft-upgrade");
  assert.equal(upgradeMod?.severityDowngraded, false);
  assert.equal(upgradeMod?.toleranceLoosened, false);

  assert.throws(
    () => diffContracts(null as unknown as ContractV02, after),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("formatPrettyContractDiff and renderContractDiffMarkdown cap long lists and handle incoming-only slices in mergeContracts", () => {
  const baseNoSlices = makeFixtureContract({
    invariants: [makeInv({ id: "base-1" })]
  });
  const incWithSlices = makeFixtureContract({
    target: {
      name: "sliced-api",
      domains: ["api"],
      sources: [{ id: "src-api", kind: "api", ref: "http://localhost:8081", meta: {} }]
    },
    invariants: [makeInv({ id: "api-1", domain: "api", type: "http", sourceId: "src-api" })],
    slices: [{ id: "s1", title: "API Slice", invariantIds: ["api-1"], status: "pending" }]
  });

  const merged = mergeContracts(baseNoSlices, incWithSlices);
  assert.equal(validateContract(merged.contract).ok, true);
  assert.equal(merged.contract.slices?.length, 1);
  assert.equal(merged.contract.thresholds.softGateMode, "warn");

  const manyMods = Array.from({ length: 30 }, (_, i) => ({
    id: `inv-${i + 1}`,
    severityBefore: "hard",
    severityAfter: "hard",
    severityDowngraded: false,
    toleranceLoosened: false,
    changedFields: ["description"]
  }));
  const largeDiff: ContractDiffResult = {
    changed: true,
    breaking: false,
    domainsAdded: [],
    domainsRemoved: [],
    addedInvariants: Array.from({ length: 30 }, (_, i) => `added-${i + 1}`),
    removedInvariants: [],
    modifiedInvariants: manyMods,
    severityDowngrades: [],
    toleranceLoosened: [],
    summary: "Contract updated (non-breaking): +30 added, 30 modified"
  };

  const pretty = formatPrettyContractDiff(largeDiff);
  const md = renderContractDiffMarkdown(largeDiff);
  assert.match(pretty, /\[CHANGED\]/);
  assert.match(pretty, /\.\.\. and 5 more/);
  assert.match(pretty, /\(\+5 more\)/);
  assert.match(md, /NON-BREAKING CHANGES/);
  assert.match(md, /\.\.\. and 5 more\./);
  assert.match(md, /\(\+5 more\)/);
});

test("mergeContracts preserves, deduplicates, and resolves conflicts across ContractFixtures without mutating inputs", () => {
  const baseWithFixtures = makeFixtureContract({
    invariants: [makeInv({ id: "base-cmd" })],
    fixtures: {
      seedFiles: [
        { path: "data/shared.json", content: '{"source":"base"}' },
        { path: "data/base-only.txt", content: "base-text" }
      ],
      snapshotPaths: ["data", "state/base.json"],
      httpSetup: [{ method: "POST", path: "/reset", expectStatus: 200 }],
      httpTeardown: [{ method: "POST", path: "/cleanup-base", expectStatus: 204 }],
      commandSetup: [{ command: "node", args: ["scripts/seed-base.mjs"] }],
      commandTeardown: [{ command: "node", args: ["scripts/clean-base.mjs"] }]
    }
  });
  const incomingWithFixtures = makeFixtureContract({
    target: {
      name: "incoming-api",
      domains: ["api"],
      sources: [{ id: "src-api", kind: "api", ref: "http://127.0.0.1:4010", meta: {} }]
    },
    invariants: [makeInv({ id: "api-1", domain: "api", type: "http", sourceId: "src-api" })],
    fixtures: {
      seedFiles: [
        { path: "data/shared.json", content: '{"source":"incoming"}' },
        { path: "data/incoming-only.txt", content: "inc-text" }
      ],
      snapshotPaths: ["data", "state/incoming.json"],
      httpSetup: [
        { method: "POST", path: "/reset", expectStatus: 200 },
        { method: "POST", path: "/seed-api", expectStatus: 201 }
      ],
      httpTeardown: [{ method: "POST", path: "/cleanup-api", expectStatus: 200 }],
      commandSetup: [{ command: "node", args: ["scripts/seed-api.mjs"] }],
      commandTeardown: [{ command: "node", args: ["scripts/clean-api.mjs"] }]
    }
  });

  const beforeBase = JSON.stringify(baseWithFixtures);
  const beforeInc = JSON.stringify(incomingWithFixtures);

  const mergedPrefix = mergeContracts(baseWithFixtures, incomingWithFixtures, { onConflict: "prefix" });
  assert.equal(validateContract(mergedPrefix.contract).ok, true);
  assert.equal(JSON.stringify(baseWithFixtures), beforeBase);
  assert.equal(JSON.stringify(incomingWithFixtures), beforeInc);
  assert.deepEqual(mergedPrefix.contract.fixtures?.seedFiles, [
    { path: "data/shared.json", content: '{"source":"base"}' },
    { path: "data/base-only.txt", content: "base-text" },
    { path: "data/incoming-only.txt", content: "inc-text" }
  ]);
  assert.deepEqual(mergedPrefix.contract.fixtures?.snapshotPaths, ["data", "state/base.json", "state/incoming.json"]);
  assert.equal(mergedPrefix.contract.fixtures?.httpSetup?.length, 2);
  assert.equal(mergedPrefix.contract.fixtures?.httpTeardown?.length, 2);
  assert.equal(mergedPrefix.contract.fixtures?.commandSetup?.length, 2);
  assert.equal(mergedPrefix.contract.fixtures?.commandTeardown?.length, 2);

  const mergedOverwrite = mergeContracts(baseWithFixtures, incomingWithFixtures, { onConflict: "overwrite" });
  assert.equal(validateContract(mergedOverwrite.contract).ok, true);
  assert.equal(
    mergedOverwrite.contract.fixtures?.seedFiles?.find((s) => s.path === "data/shared.json")?.content,
    '{"source":"incoming"}'
  );

  const baseNoFix = makeFixtureContract({ invariants: [makeInv({ id: "plain-1" })] });
  const mergedFromIncomingOnly = mergeContracts(baseNoFix, incomingWithFixtures);
  assert.equal(validateContract(mergedFromIncomingOnly.contract).ok, true);
  assert.equal(mergedFromIncomingOnly.contract.fixtures?.seedFiles?.length, 2);
  assert.equal(mergedFromIncomingOnly.contract.fixtures?.httpSetup?.length, 2);
});

