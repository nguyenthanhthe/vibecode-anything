import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHtmlReport, writeHtmlReport } from "../dist/core/html-report.js";
import type { RunHistoryEntry } from "../dist/core/html-report.js";
import { encodePng } from "../dist/core/png.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { saveArtifact } from "../dist/core/store.js";
import type { ContractV02, Invariant, InvariantResult } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return encodePng({ width, height, data });
}

function makeInvariant(
  id: string,
  domain: Invariant["domain"],
  type: Invariant["type"],
  severity: Invariant["severity"],
  partial: Partial<Invariant> = {}
): Invariant {
  return {
    id,
    domain,
    type,
    severity,
    description: partial.description ?? `${id} description`,
    tags: partial.tags ?? [],
    sourceId: partial.sourceId ?? "src-1",
    input: partial.input ?? {},
    expected: partial.expected ?? {},
    tolerance: partial.tolerance ?? {},
    ...(partial.holdout !== undefined ? { holdout: partial.holdout } : {}),
    ...(partial.holdoutHint !== undefined ? { holdoutHint: partial.holdoutHint } : {})
  };
}

function makeSampleContract(overrides: Partial<ContractV02> = {}): ContractV02 {
  const base = makeDefaultContract({
    name: "gron-clone",
    domain: "cli",
    source: "node ./ref.mjs"
  });
  return {
    ...base,
    ...overrides
  };
}

test("buildHtmlReport emits valid self-contained HTML5 with zero external assets, header KPIs, slices, diffs, and repro copy", () => {
  const invPass = makeInvariant("inv-cli-help", "cli", "command", "hard", {
    description: "CLI --help output matches reference",
    input: { args: ["--help"] },
    expected: { exitCode: 0 }
  });
  const invFail = makeInvariant("inv-cli-golden", "cli", "command", "hard", {
    description: "CLI JSON flatten matches golden output",
    input: { args: ["--json"] },
    expected: { exitCode: 0, goldenStdout: "json = {};\njson.a = 1;\n" }
  });

  const contract = makeSampleContract({
    target: {
      name: "gron-clone",
      domains: ["cli", "api"],
      sources: [{ id: "src-1", kind: "cli", ref: "node ./ref.mjs", meta: {} }]
    },
    invariants: [invPass, invFail],
    slices: [
      {
        id: "slice-1",
        title: "Core CLI flags",
        invariantIds: ["inv-cli-help"],
        status: "passed",
        lastScore: 1
      },
      {
        id: "slice-2",
        title: "JSON Flattening",
        invariantIds: ["inv-cli-golden"],
        status: "failed",
        lastScore: 0
      }
    ]
  });

  const results: InvariantResult[] = [
    {
      id: "inv-cli-help",
      type: "command",
      severity: "hard",
      status: "pass",
      score: 1,
      durationMs: 42,
      metrics: { exitCode: 0 }
    },
    {
      id: "inv-cli-golden",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      durationMs: 128,
      failures: ["stdout differs from golden (1 added, 1 removed)"],
      diff: {
        goldenStdout: {
          identical: false,
          added: 1,
          removed: 1,
          truncated: false,
          unified: "@@ -1,2 +1,2 @@\n json = {};\n-json.a = 1;\n+json.a = 2;"
        }
      },
      repro: "node ./candidate.mjs --json"
    }
  ];

  const report = scoreReport(contract, results, {
    antiCheat: { status: "clean", reasons: [] }
  });

  const html = buildHtmlReport({ contract, report });

  assert.match(html, /^<!DOCTYPE html>/i);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<\/html>\s*$/);
  // Zero external script/link/CSS assets
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\//i);
  assert.doesNotMatch(html, /@import\s+url\(/i);
  assert.doesNotMatch(html, /fonts\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com/i);

  // Header, badges, KPIs, anti-cheat, slices, theme toggle
  assert.match(html, /id="theme-toggle"/);
  assert.match(html, /gron-clone/);
  assert.match(html, /badge-fail">FAIL</);
  assert.match(html, /ANTI-CHEAT: CLEAN/);
  assert.match(html, /50\.0%/);
  assert.match(html, /170ms/);
  assert.match(html, /slice-1/);
  assert.match(html, /Core CLI flags/);
  assert.match(html, /slice-2/);

  // Filter bar, unified diff line colors, repro copy button
  assert.match(html, /data-filter="all">All \(2\)/);
  assert.match(html, /data-filter="failed">Failed \(1\)/);
  assert.match(html, /data-filter="passed">Passed \(1\)/);
  assert.match(html, /data-filter="holdout">Holdout \(0\)/);
  assert.match(html, /class="diff-line diff-hunk">@@ -1,2 \+1,2 @@/);
  assert.match(html, /class="diff-line diff-del">-json\.a = 1;/);
  assert.match(html, /class="diff-line diff-add">\+json\.a = 2;/);
  assert.match(html, /data-copy-repro/);
  assert.match(html, /node \.\/candidate\.mjs --json/);

  // Verify inline JSON metadata and inline JS script both parse cleanly
  const metaMatch = html.match(/<script id="vibecode-report-meta" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(metaMatch, "should contain inline JSON metadata");
  const meta = JSON.parse(metaMatch[1]) as { target: string; gate: string; failed: number; passed: number };
  assert.equal(meta.target, "gron-clone");
  assert.equal(meta.gate, "fail");
  assert.equal(meta.failed, 1);
  assert.equal(meta.passed, 1);

  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, "should contain exactly one inline logic script");
  assert.doesNotThrow(() => new Function(scriptMatches[0][1]), "inline JS must be syntactically valid");
});

test("buildHtmlReport renders INCOMPLETE gate and suspected Anti-Cheat verdict cleanly", () => {
  const contract = makeSampleContract({
    target: { name: "incomplete-app", domains: ["web"], sources: [] },
    invariants: [makeInvariant("inv-skip", "web", "web_route", "hard")]
  });
  const report = scoreReport(
    contract,
    [{ id: "inv-skip", type: "web_route", severity: "hard", status: "skipped", score: 0, reason: "Playwright missing" }],
    { antiCheat: { status: "suspected", reasons: ["Identical canned output across distinct probes"] } }
  );
  const html = buildHtmlReport({ contract, report });
  assert.match(html, /ANTI-CHEAT: SUSPECTED/);
  assert.match(html, /Identical canned output across distinct probes/);

  const incompleteReport = scoreReport(contract, [
    { id: "inv-skip", type: "web_route", severity: "hard", status: "skipped", score: 0, reason: "Playwright missing" }
  ]);
  const incompleteHtml = buildHtmlReport({ contract, report: incompleteReport });
  assert.match(incompleteHtml, /badge-skip">INCOMPLETE</);
});

test("buildHtmlReport renders Before/After base64 PNG slider and Diff Heatmap toggle using real PNGs", () => {
  const dir = makeTempDir("vibecode-html-visual-");
  try {
    const refPng = makeSolidPng(4, 4, 20, 120, 240);
    const candPng = makeSolidPng(4, 4, 240, 80, 40);
    const diffPng = makeSolidPng(4, 4, 255, 0, 128);

    const refRel = saveArtifact(refPng, "images/hero-ref.png", dir);
    const candPath = path.join(dir, ".vibecode", "cache", "captures", "hero-cand.png");
    const diffPath = path.join(dir, ".vibecode", "cache", "diffs", "hero-diff.png");
    fs.mkdirSync(path.dirname(candPath), { recursive: true });
    fs.mkdirSync(path.dirname(diffPath), { recursive: true });
    fs.writeFileSync(candPath, candPng);
    fs.writeFileSync(diffPath, diffPng);

    const inv = makeInvariant("inv-img-hero", "image", "image_perceptual", "soft", {
      description: "Hero banner visual parity",
      input: { referenceArtifact: "ref-hero" }
    });
    const contract = makeSampleContract({
      target: { name: "landing-page", domains: ["image"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: { "ref-hero": refRel } },
      invariants: [inv]
    });

    const results: InvariantResult[] = [
      {
        id: "inv-img-hero",
        type: "image_perceptual",
        severity: "soft",
        status: "fail",
        score: 0.72,
        durationMs: 95,
        failures: ["ssim 0.7200 < 0.85"],
        metrics: {
          ssim: 0.72,
          diffRatio: 0.28,
          candidatePath: path.relative(dir, candPath),
          diffPngPath: path.relative(dir, diffPath)
        },
        diff: {
          diffPath: path.relative(dir, diffPath)
        }
      }
    ];

    const report = scoreReport(contract, results);
    const html = buildHtmlReport({ contract, report, workspaceDir: dir });

    const refB64 = `data:image/png;base64,${refPng.toString("base64")}`;
    const candB64 = `data:image/png;base64,${candPng.toString("base64")}`;
    const diffB64 = `data:image/png;base64,${diffPng.toString("base64")}`;

    assert.ok(html.includes(refB64), "should embed reference PNG as base64 data URI");
    assert.ok(html.includes(candB64), "should embed candidate PNG as base64 data URI");
    assert.ok(html.includes(diffB64), "should embed diff heatmap PNG as base64 data URI");
    assert.match(html, /<input[\s\S]*?type="range"[\s\S]*?min="0"[\s\S]*?max="100"[\s\S]*?value="50"/);
    assert.match(html, /data-diff-toggle[^>]*>Diff Heatmap</);
    assert.match(
      html,
      /\.compare-diff-layer\[hidden\]\s*\{\s*display\s*:\s*none\s*;?\s*\}/,
      "should hide .compare-diff-layer when [hidden] is set so .compare-img display: block cannot occlude split slider"
    );
    assert.match(html, /badge-warn">PASS WITH WARNINGS</);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildHtmlReport skips oversized (>2 MB) PNG files safely without crashing", () => {
  const dir = makeTempDir("vibecode-html-bigpng-");
  try {
    const bigFile = path.join(dir, "huge.png");
    const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bigBuf = Buffer.concat([header, Buffer.alloc(2 * 1024 * 1024 + 64, 0)]);
    fs.writeFileSync(bigFile, bigBuf);

    const inv = makeInvariant("inv-big-img", "image", "image_perceptual", "soft", {
      input: { referenceArtifact: "huge.png" }
    });
    const contract = makeSampleContract({
      target: { name: "big-image-test", domains: ["image"], sources: [] },
      invariants: [inv]
    });
    const report = scoreReport(contract, [
      {
        id: "inv-big-img",
        type: "image_perceptual",
        severity: "soft",
        status: "pass",
        score: 1,
        metrics: { candidatePath: bigFile }
      }
    ]);

    const html = buildHtmlReport({ contract, report, workspaceDir: dir });
    assert.doesNotMatch(html, /data:image\/png;base64,/);
    assert.match(html, /Skipped PNG larger than 2 MB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildHtmlReport renders inline SVG convergence chart only when history has >= 2 entries", () => {
  const inv = makeInvariant("inv-1", "cli", "command", "hard");
  const contract = makeSampleContract({ invariants: [inv] });
  const report = scoreReport(contract, [
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 10 }
  ]);

  const singleHistory: RunHistoryEntry[] = [
    {
      iteration: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      durationMs: 100,
      parity: 0.5,
      compositeScore: 0.5,
      hardPassed: 1,
      hardTotal: 2,
      gateStatus: "fail",
      failingInvariantIds: ["inv-2"]
    }
  ];

  const htmlSingle = buildHtmlReport({ contract, report, history: singleHistory });
  assert.doesNotMatch(htmlSingle, /class="convergence-svg"/);

  const multiHistory: RunHistoryEntry[] = [
    ...singleHistory,
    {
      iteration: 2,
      sliceId: "slice-1",
      agent: "builder",
      timestamp: "2026-01-01T00:01:00.000Z",
      durationMs: 90,
      parity: 0.75,
      compositeScore: 0.8,
      hardPassed: 3,
      hardTotal: 4,
      gateStatus: "fail",
      failingInvariantIds: ["inv-4"]
    },
    {
      iteration: 3,
      sliceId: "slice-2",
      agent: "builder",
      timestamp: "2026-01-01T00:02:00.000Z",
      durationMs: 80,
      parity: 1,
      compositeScore: 0.96,
      hardPassed: 4,
      hardTotal: 4,
      gateStatus: "pass",
      failingInvariantIds: []
    }
  ];

  const htmlMulti = buildHtmlReport({ contract, report, history: multiHistory });
  assert.match(htmlMulti, /<svg[^>]+class="convergence-svg"/);
  assert.match(htmlMulti, /class="chart-line-parity"/);
  assert.match(htmlMulti, /class="chart-line-composite"/);
  assert.match(htmlMulti, /#1<\/text>/);
  assert.match(htmlMulti, /#2<\/text>/);
  assert.match(htmlMulti, /#3<\/text>/);
  assert.match(htmlMulti, /\+50\.0%/);
});

test("buildHtmlReport is immune to XSS payloads across target name, slices, failures, diffs, repro, and inline JSON", () => {
  const xssScript = "<script>alert(1)</script>";
  const xssBreakout = "</script><svg onload=alert(1)>";
  const xssImg = '<img src=x onerror="alert(2)">';

  const inv = makeInvariant("inv-xss", "cli", "command", "hard", {
    description: `Check ${xssImg}`,
    input: { args: [xssScript] }
  });
  const contract = makeSampleContract({
    target: { name: `App ${xssScript} ${xssBreakout}`, domains: ["cli"], sources: [] },
    invariants: [inv],
    slices: [
      {
        id: "s-xss",
        title: `Slice ${xssBreakout}`,
        invariantIds: ["inv-xss"],
        status: "failed"
      }
    ]
  });

  const report = scoreReport(contract, [
    {
      id: "inv-xss",
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [`Boom ${xssScript}`, `Also ${xssBreakout}`],
      diff: {
        goldenStdout: {
          unified: `@@ -1 +1 @@\n-${xssScript}\n+${xssBreakout}`
        },
        extra: { payload: xssImg }
      },
      repro: `node app.mjs "${xssBreakout}"`
    }
  ]);

  const html = buildHtmlReport({ contract, report });

  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<svg onload=alert\(1\)>/);
  assert.doesNotMatch(html, /<img src=x onerror=/);
  // Inline JSON script tag must escape `<` as `\u003c` so `</script>` cannot break out
  const metaMatch = html.match(/<script id="vibecode-report-meta" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(metaMatch, "should include inline JSON metadata script");
  assert.ok(!metaMatch[1].includes("<"), "inline JSON must escape all `<` characters");
  assert.ok(metaMatch[1].includes("\\u003c"), "inline JSON should encode `<` as \\u003c");
  // Escaped content should still be readable as HTML entities
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;/script&gt;&lt;svg onload=alert(1)&gt;"));
});

test("buildHtmlReport strictly redacts holdout invariants, vault paths, and sensitive auth headers/tokens", () => {
  const dir = makeTempDir("vibecode-html-redaction-");
  try {
    const holdoutPng = makeSolidPng(2, 2, 10, 20, 30);
    const holdoutRel = saveArtifact(holdoutPng, "holdout-ref.png", dir);
    const holdoutCandPath = path.join(dir, "holdout-cand.png");
    fs.writeFileSync(holdoutCandPath, holdoutPng);

    const secretHoldoutInput = "SECRET_HOLDOUT_ARG_98765";
    const secretHoldoutExpected = "SECRET_EXPECTED_GOLD_43210";
    const secretHoldoutDiff = "SECRET_DIFF_LINE_XYZ";
    const secretHoldoutRepro = "node app.mjs --secret-flag-holdout";
    const vaultPathUnix = "/home/user/.vibecode-vault/a1b2c3d4/holdouts.json";
    const vaultPathWin = "C:\\Users\\alice\\.vibecode-vault\\deadbeef\\holdouts.json";

    const holdoutInv = makeInvariant("inv-holdout-1", "cli", "command", "hard", {
      holdout: true,
      holdoutHint: "edge-case quoting probe #1",
      description: "NEVER_SHOW_HOLDOUT_DESCRIPTION",
      input: { args: [secretHoldoutInput], referenceArtifact: "ref-holdout" },
      expected: { stdoutExact: secretHoldoutExpected }
    });

    const holdoutPassInv = makeInvariant("inv-holdout-pass", "cli", "command", "hard", {
      holdout: true,
      holdoutHint: "passing holdout probe #2",
      description: "NEVER_SHOW_PASSING_HOLDOUT_DESC",
      input: { args: ["PASSING_HOLDOUT_SECRET_ARG"] },
      expected: { stdoutExact: "PASSING_HOLDOUT_SECRET_EXP" }
    });

    const visibleApiInv = makeInvariant("inv-api-auth", "api", "http", "hard", {
      description: "Protected endpoint returns 200",
      input: {
        method: "GET",
        path: "/v1/profile?api_key=url_secret_777&token=jwt_secret_888",
        headers: {
          Authorization: "Bearer supersecret123",
          Cookie: "session=topsecret_cookie; theme=dark",
          "X-API-Key": "key_secret_999",
          Accept: "application/json"
        }
      },
      expected: { status: 200 }
    });

    const contract = makeSampleContract({
      target: { name: "secure-app", domains: ["cli", "api"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: { "ref-holdout": holdoutRel } },
      invariants: [holdoutInv, holdoutPassInv, visibleApiInv]
    });

    const results: InvariantResult[] = [
      {
        id: "inv-holdout-1",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        durationMs: 25,
        failures: [`Raw leak: ${secretHoldoutExpected} from ${vaultPathUnix}`],
        diff: { goldenStdout: { unified: `-${secretHoldoutExpected}\n+${secretHoldoutDiff}` } },
        metrics: { candidatePath: holdoutCandPath },
        repro: secretHoldoutRepro
      },
      {
        id: "inv-holdout-pass",
        type: "command",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 12,
        repro: "PASSING_HOLDOUT_REPRO"
      },
      {
        id: "inv-holdout-orphan",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        durationMs: 15,
        failures: [`Holdout invariant failed at ${vaultPathWin}`],
        diff: { raw: "ORPHAN_HOLDOUT_SECRET_DIFF" },
        repro: "node orphan-secret-repro",
        metrics: { redacted: true }
      },
      {
        id: "inv-api-auth",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        durationMs: 60,
        failures: [
          "Request with Authorization: Bearer supersecret123 to https://admin:pass_secret@api.example.com/v1?access_token=tok_secret_555 failed",
          `Unexpected vault reference ${vaultPathUnix}`
        ],
        diff: {
          requestHeaders: {
            Authorization: "Bearer supersecret123",
            "Set-Cookie": "sid=setcookie_secret_444"
          }
        },
        repro: 'curl -H "Authorization: Bearer supersecret123" -H "X-API-Key: key_secret_999" https://api.example.com/v1?api_key=url_secret_777'
      }
    ];

    const report = scoreReport(contract, results);
    const html = buildHtmlReport({ contract, report, workspaceDir: dir });

    // Holdout safe labels are shown
    assert.ok(html.includes("edge-case quoting probe #1"), "should show safe holdoutHint");
    assert.ok(html.includes("passing holdout probe #2"), "should show safe holdoutHint for passing holdout");
    assert.match(html, /data-filter="holdout">Holdout \(3\)/);

    // Zero holdout leaks
    const forbidden = [
      secretHoldoutInput,
      secretHoldoutExpected,
      secretHoldoutDiff,
      secretHoldoutRepro,
      "NEVER_SHOW_HOLDOUT_DESCRIPTION",
      "NEVER_SHOW_PASSING_HOLDOUT_DESC",
      "PASSING_HOLDOUT_SECRET_ARG",
      "PASSING_HOLDOUT_SECRET_EXP",
      "PASSING_HOLDOUT_REPRO",
      "ORPHAN_HOLDOUT_SECRET_DIFF",
      "orphan-secret-repro",
      ".vibecode-vault",
      "supersecret123",
      "topsecret_cookie",
      "key_secret_999",
      "url_secret_777",
      "jwt_secret_888",
      "pass_secret",
      "tok_secret_555",
      "setcookie_secret_444"
    ];

    for (const secret of forbidden) {
      assert.ok(!html.includes(secret), `HTML report must NOT leak forbidden string: ${secret}`);
    }

    // Holdout PNGs must NOT be embedded
    assert.doesNotMatch(html, /data:image\/png;base64,/);
    // Safe header should still be visible while sensitive headers are redacted
    assert.ok(html.includes("application/json"));
    assert.ok(html.includes("[REDACTED]"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeHtmlReport writes atomically to default .vibecode/report.html and custom outPath", () => {
  const dir = makeTempDir("vibecode-html-write-");
  try {
    const inv = makeInvariant("inv-ok", "cli", "command", "hard");
    const contract = makeSampleContract({ invariants: [inv] });
    const report = scoreReport(contract, [
      { id: "inv-ok", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 12 }
    ]);

    const defaultOut = writeHtmlReport(dir, { contract, report });
    const expectedDefault = path.join(path.resolve(dir), ".vibecode", "report.html");
    assert.equal(defaultOut, expectedDefault);
    assert.equal(fs.existsSync(defaultOut), true);
    assert.equal(fs.existsSync(`${defaultOut}.tmp`), false);
    const defaultContent = fs.readFileSync(defaultOut, "utf8");
    assert.match(defaultContent, /^<!DOCTYPE html>/i);
    assert.match(defaultContent, /badge-pass">PASS</);

    const customTarget = path.join(dir, "custom", "nested", "my-report.html");
    const customOut = writeHtmlReport(dir, { contract, report, outPath: customTarget });
    assert.equal(customOut, path.resolve(customTarget));
    assert.equal(fs.existsSync(customOut), true);
    assert.equal(fs.existsSync(`${customOut}.tmp`), false);
    assert.equal(fs.readFileSync(customOut, "utf8"), defaultContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
