import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeDefaultContract } from "../dist/core/schema.js";
import { MAX_GOLDEN_CHARS, buildSpecMarkdown, writeSpecFile } from "../dist/core/spec-writer.js";
import { resolveWorkspace } from "../dist/core/store.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseContract(overrides: Partial<ContractV02> = {}): ContractV02 {
  const base = makeDefaultContract({
    name: "spec-demo",
    domain: "cli",
    source: "node ./ref.mjs"
  });
  return {
    ...base,
    ...overrides
  };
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

test("buildSpecMarkdown is byte-for-byte deterministic across repeated calls, createdAt, and key order", () => {
  const contractA = makeBaseContract({
    createdAt: "2025-01-01T00:00:00.000Z",
    invariants: [
      makeInvariant("inv-cmd", "cli", "command", "hard", {
        tags: ["cli", "json"],
        input: { args: ["inspect", "--json"], stdin: "hello\r\nworld" },
        expected: {
          exitCode: 0,
          jsonSchema: {
            type: "object",
            required: ["id", "ok"],
            properties: {
              ok: { type: "boolean" },
              id: { type: "string" }
            }
          }
        }
      }),
      makeInvariant("inv-api", "api", "http", "hard", {
        input: {
          method: "POST",
          path: "/items",
          query: { b: 2, a: 1 },
          headers: { "x-second": "2", "x-first": "1" }
        },
        expected: {
          status: 201,
          jsonSubset: { z: true, a: { second: 2, first: 1 } }
        }
      })
    ]
  });

  const contractB = makeBaseContract({
    createdAt: "2099-12-31T23:59:59.999Z",
    invariants: [
      makeInvariant("inv-cmd", "cli", "command", "hard", {
        tags: ["cli", "json"],
        input: { args: ["inspect", "--json"], stdin: "hello\nworld" },
        expected: {
          exitCode: 0,
          jsonSchema: {
            properties: {
              id: { type: "string" },
              ok: { type: "boolean" }
            },
            required: ["id", "ok"],
            type: "object"
          }
        }
      }),
      makeInvariant("inv-api", "api", "http", "hard", {
        input: {
          method: "POST",
          path: "/items",
          query: { a: 1, b: 2 },
          headers: { "x-first": "1", "x-second": "2" }
        },
        expected: {
          status: 201,
          jsonSubset: { a: { first: 1, second: 2 }, z: true }
        }
      })
    ]
  });

  const md1 = buildSpecMarkdown(contractA);
  const md2 = buildSpecMarkdown(contractA);
  const mdB = buildSpecMarkdown(contractB);

  assert.equal(md1, md2);
  assert.equal(md1, mdB);
  assert.equal(md1.includes("\r"), false);
  assert.equal(md1.includes("2025-01-01"), false);
  assert.equal(md1.includes("2099-12-31"), false);
});

test("buildSpecMarkdown renders metadata, sources, Zero-Assumption rules, and ordered slices", () => {
  const withSlices = makeBaseContract({
    target: {
      name: "multi-target",
      domains: ["cli", "web", "api"],
      sources: [
        { id: "src-1", kind: "cli", ref: "node ./bin/app.js", meta: {} },
        { id: "src-2", kind: "url", ref: "http://127.0.0.1:4173", meta: {} }
      ]
    },
    thresholds: {
      hardBehavioralParity: 1,
      softPerceptualParity: 0.9,
      softGateMode: "fail",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      makeInvariant("inv-1", "cli", "command", "hard"),
      makeInvariant("inv-2", "web", "web_route", "hard")
    ],
    slices: [
      {
        id: "slice-first",
        title: "CLI Core",
        invariantIds: ["inv-1"],
        status: "pending"
      },
      {
        id: "slice-second",
        title: "Web Entry",
        dependsOn: ["slice-first"],
        invariantIds: ["inv-2"],
        status: "pending"
      }
    ]
  });

  const md = buildSpecMarkdown(withSlices);
  assert.ok(md.includes("# multi-target — Re-Implementation Specification"));
  assert.ok(md.includes("| Domains | cli, web, api |"));
  assert.ok(md.includes("| Sources | cli: node ./bin/app.js; url: http://127.0.0.1:4173 |"));
  assert.ok(md.includes("| Hard Parity Threshold | 1 |"));
  assert.ok(md.includes("| Soft Parity Threshold | 0.9 |"));
  assert.ok(md.includes("| Soft Gate Mode | fail |"));
  assert.ok(md.includes("| Visible Invariants | 2 |"));
  assert.ok(md.includes("## Zero-Assumption Contract Rules"));
  assert.ok(md.includes("- Never edit `.vibecode/contract.json` or attempt to locate holdout tests outside the workspace."));
  assert.equal(md.includes(".vibecode/holdouts.json"), false);
  assert.equal(md.includes(".vibecode-vault"), false);

  const firstSliceIdx = md.indexOf("| slice-first | CLI Core | (none) | `inv-1` |");
  const secondSliceIdx = md.indexOf("| slice-second | Web Entry | `slice-first` | `inv-2` |");
  assert.ok(firstSliceIdx !== -1);
  assert.ok(secondSliceIdx > firstSliceIdx);

  const withoutSlices = makeBaseContract({
    target: {
      name: "empty-sources",
      domains: ["cli"],
      sources: []
    },
    invariants: []
  });
  const emptyMd = buildSpecMarkdown(withoutSlices);
  assert.ok(emptyMd.includes("| Sources | (none) |"));
  assert.ok(emptyMd.includes("No explicit slices defined (verify evaluates all visible invariants)."));
  assert.ok(emptyMd.includes("No visible invariants defined."));
});

test("buildSpecMarkdown renders all 9 InvariantTypes completely", () => {
  const invariants: Invariant[] = [
    makeInvariant("inv-command", "cli", "command", "hard", {
      description: "Convert CSV input to JSON",
      tags: ["cli", "csv"],
      input: {
        args: ["convert", "--fmt", "json"],
        stdin: "a,b\n1,2\n",
        env: { NO_COLOR: "1" },
        cwd: ".",
        timeoutMs: 3000
      },
      expected: {
        exitCode: [0, 2],
        normalize: ["crlf", "ansi"],
        stdoutExact: "{\"ok\":true}\n",
        stdoutContains: ["ok"],
        stdoutNotContains: ["FATAL"],
        stdoutRegex: ["^\\{\\\"ok\\\""],
        stderrExact: "",
        stderrContains: ["warn-tag"],
        jsonSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
        jsonPaths: [{ path: "$.ok", equals: true, matches: "^true$" }],
        goldenStdout: "{\"ok\":true}\n"
      }
    }),
    makeInvariant("inv-web-route", "web", "web_route", "hard", {
      description: "Dashboard route landmarks",
      input: { path: "/dashboard", viewport: { width: 1280, height: 720 }, waitUntil: "networkidle" },
      expected: {
        status: [200, 304],
        titleContains: "Dashboard",
        landmarks: [{ tag: "main", required: true, textContains: "Tasks" }],
        boundingBoxes: [{ selector: "header", bbox: { x: 0, y: 0, w: 1, h: 0.1 } }]
      },
      tolerance: { minLayoutIoU: 0.78 }
    }),
    makeInvariant("inv-web-flow", "web", "web_flow", "hard", {
      description: "Create task flow",
      input: {
        startPath: "/",
        viewport: { width: 1024, height: 768 },
        steps: [
          { action: "fill", selector: "#title", value: "Ship spec" },
          { action: "click", selector: "button[type='submit']" }
        ]
      },
      expected: {
        finalUrlIncludes: "/tasks",
        visibleText: ["Ship spec"],
        hiddenText: ["No tasks yet"],
        domAssertions: [{ selector: "li.task", minCount: 1, count: 1 }],
        networkCalls: [{ method: "POST", pathPattern: "^/api/tasks$", status: 201 }],
        noConsoleErrors: true,
        noUncaughtExceptions: true
      }
    }),
    makeInvariant("inv-web-network", "web", "web_network", "hard", {
      description: "Bootstrap API request",
      input: { triggerPath: "/app" },
      expected: {
        networkCalls: [
          {
            method: "GET",
            path: "/api/session",
            status: 200,
            contentType: "application/json",
            jsonSchema: { type: "object", required: ["user"] }
          }
        ]
      }
    }),
    makeInvariant("inv-http-str", "api", "http", "hard", {
      description: "Create record HTTP endpoint",
      input: {
        method: "POST",
        path: "/v1/records",
        query: { dryRun: false },
        headers: { authorization: "Bearer token" },
        body: { title: "alpha" }
      },
      expected: {
        status: 201,
        headers: { "content-type": "application/json" },
        maxLatencyMs: 250,
        jsonSubset: { created: true },
        jsonSchema: { type: "object", required: ["id", "created"] },
        jsonPaths: [{ path: "$.created", equals: true }],
        bodyContains: "created",
        bodyExact: "{\"id\":\"r1\",\"created\":true}"
      }
    }),
    makeInvariant("inv-http-arr", "api", "http", "hard", {
      description: "List records HTTP endpoint",
      input: { method: "GET", path: "/v1/records" },
      expected: {
        status: [200, 204],
        bodyContains: ["items", "nextCursor"]
      }
    }),
    makeInvariant("inv-image-layout", "image", "image_layout", "soft", {
      description: "Hero card layout",
      input: { referenceArtifact: "hero-ref", urlPath: "/hero" },
      expected: {
        dimensions: { width: 1200, height: 630, aspectRatio: 1.9, aspectRatioTolerance: 0.05 },
        nonBlank: true,
        palette: [{ hex: "#112233", weight: 0.65 }],
        regions: [{ id: "cta-btn", bbox: { x: 0.1, y: 0.7, w: 0.2, h: 0.1 } }],
        typographyHierarchy: [{ level: "display", estimatedHeightPx: 48, bandCount: 1 }]
      },
      tolerance: { minLayoutIoU: 0.75, minPaletteSimilarity: 0.8 }
    }),
    makeInvariant("inv-image-perceptual", "image", "image_perceptual", "soft", {
      description: "Hero perceptual fidelity",
      input: { referenceArtifact: "hero-ref", urlPath: "/hero" },
      expected: {
        dimensions: { width: 1200, height: 630 },
        nonBlank: true,
        palette: [{ hex: "#ffffff", weight: 0.4 }]
      },
      tolerance: { minSSIM: 0.88, maxPixelDiffRatio: 0.12, colorDelta: 0.08 }
    }),
    makeInvariant("inv-video-timeline", "video", "video_timeline", "hard", {
      description: "Intro animation timeline",
      expected: {
        durationMs: 4200,
        states: [
          {
            id: "state-0",
            timestampMs: 0,
            keyframeArtifact: "frames/state-0.png",
            dHash: "0f0f0f0f",
            subtitleCue: "Welcome",
            required: true
          }
        ],
        transitions: [
          {
            from: "state-0",
            to: "state-1",
            eventHint: "fade-in",
            subtitleCue: "Ready",
            minDeltaSSIM: 0.15
          }
        ]
      },
      tolerance: {
        stateMatchFloor: 0.7,
        minKeyframeSSIM: 0.82,
        minMotionRegionIoU: 0.6,
        maxHammingDistance: 10
      }
    }),
    makeInvariant("inv-repo-exports", "repo", "repo_exports", "hard", {
      description: "Public SDK module exports",
      input: { modulePath: "dist/index.js", language: "typescript" },
      expected: {
        filesPresent: ["dist/index.js", "dist/index.d.ts"],
        exports: [
          { name: "createClient", kind: "function" },
          { name: "VERSION", kind: "const" }
        ]
      }
    })
  ];

  const contract = makeBaseContract({
    target: {
      name: "all-modalities",
      domains: ["cli", "web", "api", "image", "video", "repo"],
      sources: [{ id: "src-1", kind: "repo", ref: "./ref", meta: {} }]
    },
    invariants
  });

  const md = buildSpecMarkdown(contract);

  for (const snippet of [
    "### inv-command (command, hard)",
    "- **Description:** Convert CSV input to JSON",
    "- **Tags:** `cli`, `csv`",
    "- **Args:** `convert` `--fmt` `json`",
    "- **Expected Exit Code:** `0` or `2`",
    "- **Stderr Exact:** `(empty)`",
    "- **Stderr Contains:** `warn-tag`",
    "- **Stdout Not Contains:** `FATAL`",
    "- **Stdout Regex:**",
    "- **Golden Stdout:**",
    "### inv-web-route (web_route, hard)",
    "- **Path:** `/dashboard`",
    "- **Viewport:** `1280x720`",
    "- **Title Contains:** `Dashboard`",
    "- **Landmarks:**",
    "- **Bounding Boxes:**",
    "### inv-web-flow (web_flow, hard)",
    "- **Start Path:** `/`",
    "- **Flow Steps:**",
    "- **Final URL Includes:** `/tasks`",
    "- **Visible Text:** `Ship spec`",
    "- **Hidden Text:** `No tasks yet`",
    "- **DOM Assertions:**",
    "- **No Console Errors:** `true`",
    "- **No Uncaught Exceptions:** `true`",
    "### inv-web-network (web_network, hard)",
    "- **Trigger Path:** `/app`",
    "- **Network JSON Schema:**",
    "### inv-http-str (http, hard)",
    "- **Method:** `POST`",
    "- **Request Headers:**",
    '"[REDACTED]"',
    "- **Max Latency (ms):** `250`",
    "- **JSON Subset:**",
    "- **Body Contains:** `created`",
    "- **Body Exact:**",
    "### inv-http-arr (http, hard)",
    "- **Body Contains:** `items`, `nextCursor`",
    "### inv-image-layout (image_layout, soft)",
    "- **Reference Artifact:** `hero-ref`",
    "- **URL Path:** `/hero`",
    "- **Dimensions:** `1200x630, aspectRatio=1.9, aspectRatioTolerance=0.05`",
    "- **Palette:** `#112233` (0.65)",
    "- **Layout Regions:**",
    "- **Typography Hierarchy:** `display` (height~48px, bands=1)",
    "- **Min Layout IoU:** `0.75`",
    "- **Min Palette Similarity:** `0.8`",
    "### inv-image-perceptual (image_perceptual, soft)",
    "- **Min SSIM:** `0.88`",
    "- **Max Pixel Diff Ratio:** `0.12`",
    "- **Color Delta:** `0.08`",
    "### inv-video-timeline (video_timeline, hard)",
    "- **Duration (ms):** `4200`",
    "- **States:**",
    "`state-0`: keyframe=`frames/state-0.png`, t=0ms, dHash=`0f0f0f0f`, subtitle=`Welcome`, required=true",
    "- **Transitions:**",
    "`state-0` -> `state-1` (eventHint=`fade-in`, subtitle=`Ready`, minDeltaSSIM=0.15)",
    "- **State Match Floor:** `0.7`",
    "- **Min Keyframe SSIM:** `0.82`",
    "- **Min Motion Region IoU:** `0.6`",
    "- **Max Hamming Distance:** `10`",
    "### inv-repo-exports (repo_exports, hard)",
    "- **Module Path:** `dist/index.js`",
    "- **Language:** `typescript`",
    "- **Files Present:** `dist/index.js`, `dist/index.d.ts`",
    "- **Exports:**",
    "`createClient` (`function`)"
  ]) {
    assert.ok(md.includes(snippet), `Expected rendered SPEC.md to include: ${snippet}`);
  }
  assert.equal(md.includes("Bearer token"), false);
});

test("buildSpecMarkdown never leaks holdout invariants and reports accurate holdout counts", () => {
  const secretId = "inv-holdout-secret-id";
  const secretArg = "--__holdout_secret_arg__";
  const secretStdin = "__SECRET_STDIN_PAYLOAD__";
  const secretExpected = "__SECRET_GOLDEN_OUTPUT__";
  const secretContains = "__SECRET_STDOUT_CONTAINS__";
  const secretStderr = "__SECRET_STDERR_TOKEN__";
  const secretHint = "SECRET_HOLDOUT_HINT_DO_NOT_LEAK";

  const contractWithInlineHoldout = makeBaseContract({
    invariants: [
      makeInvariant("inv-public-1", "cli", "command", "hard", {
        input: { args: ["--help"] },
        expected: { exitCode: 0, stdoutContains: ["Usage:"] }
      }),
      makeInvariant(secretId, "cli", "command", "hard", {
        holdout: true,
        holdoutHint: secretHint,
        input: { args: [secretArg], stdin: secretStdin },
        expected: {
          exitCode: 2,
          goldenStdout: secretExpected,
          stdoutContains: [secretContains],
          stderrContains: [secretStderr]
        }
      })
    ],
    slices: [
      {
        id: "slice-core",
        title: "Core",
        invariantIds: ["inv-public-1", secretId],
        status: "pending"
      }
    ]
  });

  const mdInline = buildSpecMarkdown(contractWithInlineHoldout);
  for (const secret of [secretId, secretArg, secretStdin, secretExpected, secretContains, secretStderr, secretHint]) {
    assert.equal(mdInline.includes(secret), false, `Holdout secret leaked into SPEC.md: ${secret}`);
  }
  assert.ok(mdInline.includes("| Visible Invariants | 1 |"));
  assert.ok(mdInline.includes("| slice-core | Core | (none) | `inv-public-1` |"));
  assert.equal(mdInline.includes(".vibecode/holdouts.json"), false);
  assert.equal(mdInline.includes(".vibecode-vault"), false);
  assert.ok(
    mdInline.includes(
      "> 1 unseen holdout invariants (negative inputs, boundary cases) are stored in an isolated external vault outside this workspace and verified during `vibecode-anything verify`."
    )
  );

  // Partitioned holdouts: contract has only visible invariants, holdoutCount provided externally
  const partitionedContract = makeBaseContract({
    invariants: [makeInvariant("inv-public-only", "cli", "command", "hard")]
  });
  const mdPartitioned = buildSpecMarkdown(partitionedContract, 5);
  assert.equal(mdPartitioned.includes(".vibecode/holdouts.json"), false);
  assert.equal(mdPartitioned.includes(".vibecode-vault"), false);
  assert.ok(
    mdPartitioned.includes(
      "> 5 unseen holdout invariants (negative inputs, boundary cases) are stored in an isolated external vault outside this workspace and verified during `vibecode-anything verify`."
    )
  );

  // Edge cases on holdoutCount vs inlineHoldouts
  assert.ok(buildSpecMarkdown(contractWithInlineHoldout, 4.9).includes("> 4 unseen holdout invariants"));
  assert.ok(buildSpecMarkdown(contractWithInlineHoldout, 0).includes("> 1 unseen holdout invariants"));
  assert.ok(buildSpecMarkdown(contractWithInlineHoldout, -3).includes("> 1 unseen holdout invariants"));
  assert.ok(buildSpecMarkdown(contractWithInlineHoldout, Number.NaN).includes("> 1 unseen holdout invariants"));
  assert.ok(buildSpecMarkdown(contractWithInlineHoldout, Number.POSITIVE_INFINITY).includes("> 1 unseen holdout invariants"));
});

test("buildSpecMarkdown escapes triple/longer backticks and truncates at 4096 chars", () => {
  const exactBoundary = "a".repeat(MAX_GOLDEN_CHARS);
  const overBoundary = "b".repeat(MAX_GOLDEN_CHARS) + "TAIL_MUST_BE_TRUNCATED";
  const overBody = "c".repeat(MAX_GOLDEN_CHARS) + "BODY_TAIL_REMOVED";

  const contract = makeBaseContract({
    invariants: [
      makeInvariant("inv-fence-exact", "cli", "command", "hard", {
        expected: {
          exitCode: 0,
          stdoutExact: "before\n```js\nconsole.log(1)\n```\nafter",
          stderrExact: "warn ````` five ticks",
          jsonSchema: {
            type: "string",
            description: "has ``` inner fence"
          },
          goldenStdout: exactBoundary
        }
      }),
      makeInvariant("inv-over-limit", "cli", "command", "hard", {
        expected: {
          exitCode: 0,
          goldenStdout: overBoundary
        }
      }),
      makeInvariant("inv-http-trunc", "api", "http", "hard", {
        input: { method: "GET", path: "/blob" },
        expected: {
          status: 200,
          bodyExact: overBody
        }
      })
    ]
  });

  const md = buildSpecMarkdown(contract);

  // 4 text blocks (stdoutExact, stderrExact, 2x goldenStdout, 1x bodyExact) + 1 json block = 6 blocks = 12 fence lines
  const fenceLines = md.match(/^```.*$/gm) ?? [];
  assert.equal(fenceLines.length, 12);
  assert.ok(md.includes("` ` `js"));
  assert.ok(md.includes("` ` ` ` ` five ticks"));
  assert.ok(md.includes("has ` ` ` inner fence"));
  assert.equal(md.includes("console.log(1)\n```"), false);

  // Exact 4096-char block is NOT truncated; over-4096 blocks ARE truncated cleanly
  const exactIndex = md.indexOf(exactBoundary);
  assert.ok(exactIndex !== -1);
  assert.equal(md.slice(exactIndex, exactIndex + MAX_GOLDEN_CHARS + 25).includes("... [truncated]"), false);

  assert.equal(md.includes("TAIL_MUST_BE_TRUNCATED"), false);
  assert.equal(md.includes("BODY_TAIL_REMOVED"), false);
  assert.ok(md.includes(`${"b".repeat(MAX_GOLDEN_CHARS)}\n... [truncated]`));
  assert.ok(md.includes(`${"c".repeat(MAX_GOLDEN_CHARS)}\n... [truncated]`));
});

test("writeSpecFile writes .vibecode/SPEC.md atomically and honors custom outPath", () => {
  const tmpDir = makeTempDir("vibecode-spec-writer-");
  try {
    const contract = makeBaseContract({
      invariants: [
        makeInvariant("inv-cli-1", "cli", "command", "hard", {
          input: { args: ["--version"] },
          expected: { exitCode: 0, stdoutContains: ["0.3.0"] }
        }),
        makeInvariant("inv-cli-holdout", "cli", "command", "hard", {
          holdout: true,
          holdoutHint: "hidden boundary case",
          input: { args: ["--bad"] },
          expected: { exitCode: 1, stderrContains: ["SECRET_ERR"] }
        })
      ]
    });

    const expectedDefaultPath = resolveWorkspace(tmpDir).specPath;
    const writtenDefaultPath = writeSpecFile(tmpDir, { contract, holdoutCount: 3 });
    assert.equal(writtenDefaultPath, expectedDefaultPath);
    assert.equal(fs.existsSync(writtenDefaultPath), true);
    assert.equal(fs.existsSync(`${writtenDefaultPath}.tmp`), false);

    const diskContent = fs.readFileSync(writtenDefaultPath, "utf8");
    assert.equal(diskContent, buildSpecMarkdown(contract, 3));
    assert.equal(diskContent.includes("SECRET_ERR"), false);
    assert.ok(diskContent.includes("> 3 unseen holdout invariants"));

    // Overwrite at custom relative outPath
    const customRel = path.join("nested", "output", "CUSTOM_SPEC.md");
    const customAbs = path.resolve(tmpDir, customRel);
    const writtenCustomPath = writeSpecFile(tmpDir, { contract, outPath: customRel });
    assert.equal(writtenCustomPath, customAbs);
    assert.equal(fs.existsSync(customAbs), true);
    assert.equal(fs.existsSync(`${customAbs}.tmp`), false);

    // Overwrite existing file cleanly
    const updatedContract = makeBaseContract({
      target: { name: "spec-demo-v2", domains: ["cli"], sources: [] },
      invariants: []
    });
    const overwrittenPath = writeSpecFile(tmpDir, { contract: updatedContract, outPath: customRel });
    assert.equal(overwrittenPath, customAbs);
    assert.ok(fs.readFileSync(customAbs, "utf8").includes("# spec-demo-v2 — Re-Implementation Specification"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildSpecMarkdown redacts sensitive headers across http/web_route and renders fsEffects + SPA runtime checks", () => {
  const secretValues = [
    "Bearer TOP_SECRET_JWT",
    "session=TOP_SECRET_COOKIE",
    "sid=TOP_SECRET_SET_COOKIE",
    "TOP_SECRET_API_KEY",
    "Basic TOP_SECRET_PROXY",
    "TOP_SECRET_X_AUTH"
  ];
  const contract = makeBaseContract({
    invariants: [
      makeInvariant("inv-cmd-fs", "cli", "command", "hard", {
        input: { args: ["generate"] },
        expected: {
          exitCode: 0,
          fsEffects: [
            {
              status: "created",
              path: "dist/out.txt",
              size: 18,
              sha256: "abc123def",
              preview: "hello\n```ts\nworld\n```"
            },
            {
              status: "deleted",
              path: "tmp/stale.log"
            }
          ]
        }
      }),
      makeInvariant("inv-http-redact", "api", "http", "hard", {
        input: {
          method: "GET",
          path: "/private",
          headers: {
            Authorization: secretValues[0],
            Cookie: secretValues[1],
            "X-Api-Key": secretValues[3],
            "Proxy-Authorization": secretValues[4],
            "X-Auth-Token": secretValues[5],
            "X-Safe-Header": "visible-http-value"
          }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": secretValues[2],
            "Content-Type": "application/json"
          }
        }
      }),
      makeInvariant("inv-web-redact", "web", "web_route", "hard", {
        input: {
          path: "/portal",
          headers: {
            Authorization: secretValues[0],
            "X-Client-Id": "portal-ui"
          }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": secretValues[2],
            "Cache-Control": "no-store"
          },
          interactiveLandmarks: [
            { role: "button", tag: "button", name: "Submit" },
            { role: "navigation", tag: "nav" }
          ],
          noPageErrors: true,
          noServerErrors: true
        }
      })
    ]
  });

  const md = buildSpecMarkdown(contract);
  for (const secret of secretValues) {
    assert.equal(md.includes(secret), false, `Sensitive header value leaked into SPEC.md: ${secret}`);
  }
  assert.ok(md.includes('"[REDACTED]"'));
  assert.ok(md.includes('"visible-http-value"'));
  assert.ok(md.includes('"portal-ui"'));
  assert.ok(md.includes('"application/json"'));
  assert.ok(md.includes('"no-store"'));
  assert.ok(md.includes("- **Filesystem Effects:**"));
  assert.ok(md.includes("- `created` `dist/out.txt` (size=18, sha256=`abc123def`)"));
  assert.ok(md.includes("- `deleted` `tmp/stale.log`"));
  assert.ok(md.includes("` ` `ts"));
  assert.ok(md.includes("- **Interactive Landmarks:**"));
  assert.ok(md.includes("- `button` `<button>` (name=`Submit`)"));
  assert.ok(md.includes("- `navigation` `<nav>`"));
  assert.ok(md.includes("- **No Page Errors:** `true`"));
  assert.ok(md.includes("- **No Server Errors:** `true`"));
});

test("buildSpecMarkdown redacts secrets across command (args/env/stdin/cwd), http (path/query/body), http_workflow (steps/vars), and ws_protocol (path/query/steps)", () => {
  const secrets = [
    "cmdArgSecretToken999",
    "cmdStdinSecretToken888",
    "cmdEnvSecretValue777",
    "cmdEnvCustomBearer666",
    "httpPathQuerySecret555",
    "httpQueryParamSecret444",
    "httpBodyStringSecret333",
    "httpBodyJsonSecret222",
    "wfVarPlainSecret111",
    "wfVarBearerSecret000",
    "wfStepQuerySecret123",
    "wfStepBodySecret456",
    "wfFinallyBodySecret789",
    "wsPathSecretToken321",
    "wsQuerySecret654",
    "wsStepPayloadSecret987"
  ];
  const vaultLeak = "/tmp/ws/.vibecode-vault/holdouts.json";

  const contract = makeBaseContract({
    target: {
      name: "redaction-symmetry",
      domains: ["cli", "api"],
      sources: [{ id: "src-1", kind: "cli", ref: "node ./app.js", meta: {} }]
    },
    invariants: [
      makeInvariant("inv-cmd-secrets", "cli", "command", "hard", {
        input: {
          args: ["--auth", `Bearer ${secrets[0]}`, vaultLeak],
          stdin: `token=${secrets[1]}\nAuthorization: Bearer ${secrets[1]}\npath=${vaultLeak}`,
          env: {
            API_TOKEN: secrets[2],
            CUSTOM_NOTE: `Bearer ${secrets[3]}`
          },
          cwd: `/work/.vibecode-vault/sub`
        },
        expected: { exitCode: 0 }
      }),
      makeInvariant("inv-http-secrets", "api", "http", "hard", {
        input: {
          method: "POST",
          path: `/v1/login?api_key=${secrets[4]}&page=2`,
          query: { token: secrets[5], note: `Bearer ${secrets[5]}`, page: 2 },
          body: `Bearer ${secrets[6]} ${vaultLeak}`
        },
        expected: { status: 200 }
      }),
      makeInvariant("inv-http-json-body-secrets", "api", "http", "hard", {
        input: {
          method: "POST",
          path: "/v1/payload",
          body: { password: secrets[7], nested: { note: `Authorization: Bearer ${secrets[7]}` } }
        },
        expected: { status: 200 }
      }),
      makeInvariant("inv-wf-secrets", "api", "http_workflow", "hard", {
        input: {
          vars: {
            ADMIN_TOKEN: secrets[8],
            BENIGN_KEY: `Bearer ${secrets[9]} ${vaultLeak}`
          },
          steps: [
            {
              id: "step-1",
              method: "POST",
              path: `/auth?access_token=${secrets[10]}`,
              query: { secret: secrets[10], ok: "yes" },
              body: { clientSecret: secrets[11], raw: `Bearer ${secrets[11]}` }
            }
          ],
          finallySteps: [
            {
              id: "fin-1",
              method: "POST",
              path: `/cleanup?token=${secrets[12]}`,
              body: `Bearer ${secrets[12]}`
            }
          ]
        } as unknown as Invariant["input"]
      }),
      makeInvariant("inv-ws-secrets", "api", "ws_protocol", "hard", {
        input: {
          path: `/ws?token=${secrets[13]}`,
          query: { api_key: secrets[14], channel: "public" },
          steps: [
            { action: "send", json: { authToken: secrets[15], message: `Bearer ${secrets[15]}` } },
            { action: "expect", textContains: "ok" }
          ]
        } as unknown as Invariant["input"],
        expected: { closeCode: 1000 }
      })
    ]
  });

  const md = buildSpecMarkdown(contract);
  for (const s of [...secrets, ".vibecode-vault", "holdouts.json"]) {
    assert.equal(md.includes(s), false, `buildSpecMarkdown leaked secret/vault: ${s}`);
  }
  assert.ok(md.includes("[REDACTED]"));
  assert.ok(md.includes("[REDACTED_VAULT]"));
  assert.ok(md.includes('"channel": "public"'));
  assert.ok(md.includes('"page": 2'));
});
