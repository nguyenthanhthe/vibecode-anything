import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildRepairBrief,
  classifyFailure,
  diagnoseReport,
  formatPrettyDiagnosis
} from "../dist/diagnostics/diagnose.js";
import {
  computeBBoxShiftVectors,
  computeSpatialHeatmapFromFiles,
  computeSpatialQuadrantHeatmap
} from "../dist/diagnostics/spatial.js";
import {
  analyzeFlakes,
  detectNondeterminismKinds,
  formatPrettyFlake,
  synthesizeNormalizeRules,
  type FlakeAnalysisReport,
  type NondeterminismKind
} from "../dist/diagnostics/flake.js";
import { VibecodeError } from "../dist/core/errors.js";
import { PNG_SIG, crc32, encodePng } from "../dist/core/png.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type {
  ContractV02,
  Invariant,
  InvariantResult,
  LayoutRegion,
  MatchedRegion,
  ParityReport,
  RgbaImage
} from "../dist/core/types.js";

async function withIsolatedWorkspace<T>(
  prefix: string,
  fn: (ctx: { cwd: string; outsideDir: string; vaultDir: string }) => T | Promise<T>,
  options: { vaultSubdirName?: string } = {}
): Promise<T> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}ws-`));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}out-`));
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}vault-`));
  const vaultDir = options.vaultSubdirName ? path.join(vaultRoot, options.vaultSubdirName) : vaultRoot;
  fs.mkdirSync(vaultDir, { recursive: true });
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn({ cwd, outsideDir, vaultDir });
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(vaultRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

function createDirLink(target: string, linkPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(target, linkPath, linkType);
}

function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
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

function makeContract(invariants: Invariant[] = [], name = "adv-diagnostics"): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api", source: "https://api.example.test" });
  return { ...base, invariants };
}

function makeInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: [],
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function buildReport(results: InvariantResult[], contract?: ContractV02): ParityReport {
  return scoreReport(contract || makeContract(), results);
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  const crc = crc32(Buffer.concat([typeBuf, data]));
  out.writeUInt32BE(crc >>> 0, 8 + data.length);
  return out;
}

function makeHugeDimensionPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width >>> 0, 0);
  ihdr.writeUInt32BE(height >>> 0, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIG,
    buildPngChunk("IHDR", ihdr),
    buildPngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    buildPngChunk("IEND", Buffer.alloc(0))
  ]);
}

// =============================================================================
// 1. Cross-Platform Path Traversal & Vault Image Reads
// =============================================================================

test("adversarial 1: blocks cross-platform traversal, UNC, drive paths, symlinks, vault reads, null bytes, and directories", async () => {
  await withIsolatedWorkspace("vibecode-adv-diag-path-", async ({ cwd, outsideDir, vaultDir }) => {
    const refPng = encodePng(makeSolidImage(30, 30, 240, 240, 240, 255));
    const diffPng = encodePng(makeSolidImage(30, 30, 20, 20, 220, 255));

    const safeRef = path.join(cwd, "safe-ref.png");
    const safeCand = path.join(cwd, "safe-cand.png");
    const subDir = path.join(cwd, "subdir");
    const inCwdVault = path.join(cwd, ".vibecode-vault");
    const holdoutNamedPng = path.join(cwd, "holdout-deadbeef.json");
    const outsidePng = path.join(outsideDir, "secret.png");
    const vaultPng = path.join(vaultDir, "vault-secret.png");

    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(inCwdVault, { recursive: true });
    fs.writeFileSync(safeRef, refPng);
    fs.writeFileSync(safeCand, diffPng);
    fs.writeFileSync(path.join(inCwdVault, "hidden.png"), diffPng);
    fs.writeFileSync(holdoutNamedPng, diffPng);
    fs.writeFileSync(outsidePng, diffPng);
    fs.writeFileSync(vaultPng, diffPng);

    // Create directory junctions/symlinks inside cwd escaping to outsideDir, vaultDir, and inCwdVault
    createDirLink(outsideDir, path.join(cwd, "escape-dir"));
    createDirLink(vaultDir, path.join(cwd, "vault-dir-link"));
    createDirLink(inCwdVault, path.join(cwd, "dotvault-alias"));
    const createdFileLinkOutside = tryFileSymlink(outsidePng, path.join(cwd, "file-link-outside.png"));
    const createdFileLinkVault = tryFileSymlink(vaultPng, path.join(cwd, "file-link-vault.png"));
    const createdFileLinkHoldout = tryFileSymlink(holdoutNamedPng, path.join(cwd, "innocent-alias.png"));

    // On POSIX, even a literal filename containing backslash traversal must be blocked!
    if (process.platform !== "win32") {
      fs.writeFileSync(path.join(cwd, "..\\..\\secret.png"), diffPng);
    }

    const hostilePaths: Array<{ id: string; candidatePath: string }> = [
      { id: "trav-posix", candidatePath: "../../secret.png" },
      { id: "trav-win-bs", candidatePath: "..\\..\\secret.png" },
      { id: "trav-mixed-bs", candidatePath: "subdir\\..\\..\\secret.png" },
      { id: "unc-win", candidatePath: "\\\\server\\share\\x.png" },
      { id: "unc-posix", candidatePath: "//server/share/x.png" },
      { id: "unc-device", candidatePath: "\\\\?\\C:\\Windows\\x.png" },
      { id: "win-abs-ext", candidatePath: "C:\\Windows\\x.png" },
      { id: "win-drive-rel", candidatePath: "C:safe-cand.png" },
      { id: "outside-abs", candidatePath: outsidePng },
      { id: "vault-abs", candidatePath: vaultPng },
      { id: "dotvault-rel", candidatePath: ".vibecode-vault/hidden.png" },
      { id: "dotvault-alias", candidatePath: "dotvault-alias/hidden.png" },
      { id: "holdout-file-name", candidatePath: "holdout-deadbeef.json" },
      { id: "symlink-dir-outside", candidatePath: "escape-dir/secret.png" },
      { id: "symlink-dir-vault", candidatePath: "vault-dir-link/vault-secret.png" },
      { id: "null-byte", candidatePath: "safe-cand.png\0.png" },
      { id: "control-char", candidatePath: "safe-cand.png\n" },
      { id: "dir-cwd", candidatePath: cwd },
      { id: "dir-sub", candidatePath: "subdir" }
    ];
    if (createdFileLinkOutside) hostilePaths.push({ id: "file-link-outside", candidatePath: "file-link-outside.png" });
    if (createdFileLinkVault) hostilePaths.push({ id: "file-link-vault", candidatePath: "file-link-vault.png" });
    if (createdFileLinkHoldout) hostilePaths.push({ id: "file-link-holdout", candidatePath: "innocent-alias.png" });

    const results: InvariantResult[] = [
      {
        id: "legit-control",
        type: "image_perceptual",
        severity: "soft",
        status: "fail",
        score: 0.4,
        failures: ["ssim 0.4000 < 0.85"],
        metrics: { referencePath: "safe-ref.png", candidatePath: "safe-cand.png" }
      },
      ...hostilePaths.map(
        ({ id, candidatePath }): InvariantResult => ({
          id,
          type: "image_perceptual",
          severity: "soft",
          status: "fail",
          score: 0.4,
          failures: ["ssim 0.4000 < 0.85"],
          metrics: { referencePath: safeRef, candidatePath }
        })
      )
    ];

    const diag = await diagnoseReport(buildReport(results), { cwd });
    const control = diag.items.find((i) => i.invariantId === "legit-control");
    assert.ok(control?.spatialHeatmap, "legitimate in-cwd PNGs should still produce spatialHeatmap");
    assert.equal(control.spatialHeatmap.overallDiffRatio, 1);

    for (const { id } of hostilePaths) {
      const item = diag.items.find((i) => i.invariantId === id);
      assert.ok(item, `expected diagnosed item for ${id}`);
      assert.equal(item.spatialHeatmap, undefined, `hostile path ${id} MUST NOT produce spatialHeatmap`);
    }

    // Direct computeSpatialHeatmapFromFiles checks (null bytes, UNC, drive-relative, vault, dir, empty)
    const emptyPng = path.join(cwd, "empty.png");
    fs.writeFileSync(emptyPng, Buffer.alloc(0));
    for (const bad of [
      "safe-cand.png\0",
      "\\\\server\\share\\x.png",
      "//server/share/x.png",
      "C:secret.png",
      "..\\..\\secret.png",
      vaultPng,
      path.join(cwd, "vault-dir-link", "vault-secret.png"),
      path.join(cwd, ".vibecode-vault", "hidden.png"),
      holdoutNamedPng,
      subDir,
      emptyPng
    ]) {
      assert.equal(
        await computeSpatialHeatmapFromFiles(safeRef, bad),
        null,
        `computeSpatialHeatmapFromFiles must reject ${JSON.stringify(bad)}`
      );
    }
  });
});

// =============================================================================
// 2. Image / BBox Numerical & Corrupt Input Attacks
// =============================================================================

test("adversarial 2: spatial heatmap & bbox shifts survive zero/NaN/Infinity/truncated/corrupt images and malformed boxes", async () => {
  await withIsolatedWorkspace("vibecode-adv-spatial-", async ({ cwd }) => {
    const valid = makeSolidImage(12, 12, 100, 100, 100, 255);
    const validDiff = makeSolidImage(12, 12, 200, 100, 100, 255);

    const badImages: RgbaImage[] = [
      { width: 0, height: 10, data: new Uint8Array(0) },
      { width: 10, height: 0, data: new Uint8Array(0) },
      { width: -5, height: 10, data: new Uint8Array(400) },
      { width: Number.NaN, height: 10, data: new Uint8Array(400) },
      { width: 10, height: Number.POSITIVE_INFINITY, data: new Uint8Array(400) },
      { width: 1.5, height: 1.5, data: new Uint8Array(100) },
      { width: 10, height: 10, data: new Uint8Array(16) }, // truncated buffer
      { width: 100_000, height: 100_000, data: new Uint8Array(4) },
      { width: 10, height: 10, data: [1, 2, 3] as unknown as Uint8Array },
      null as unknown as RgbaImage
    ];

    for (const bad of badImages) {
      const r1 = computeSpatialQuadrantHeatmap(bad, valid);
      assert.equal(r1.width, 0);
      assert.equal(r1.height, 0);
      assert.equal(r1.overallDiffRatio, 0);
      assert.equal(r1.cells.length, 9);
      assert.ok(Number.isFinite(r1.overallDiffRatio));

      const r2 = computeSpatialQuadrantHeatmap(valid, bad);
      assert.equal(r2.width, 0);
      assert.equal(r2.height, 0);
    }

    // Hostile heatmap options (maxEdge: 0, -1, Infinity, NaN; channelDeltaThreshold: NaN, -1, Infinity; null options)
    for (const opts of [
      { maxEdge: 0 },
      { maxEdge: -1 },
      { maxEdge: 2 },
      { maxEdge: Number.POSITIVE_INFINITY },
      { maxEdge: Number.NaN },
      { maxEdge: 1e9 },
      { channelDeltaThreshold: Number.NaN },
      { channelDeltaThreshold: -10 },
      { channelDeltaThreshold: Number.POSITIVE_INFINITY },
      null as unknown as { maxEdge?: number }
    ]) {
      const res = computeSpatialQuadrantHeatmap(valid, validDiff, opts);
      assert.equal(res.width, 12);
      assert.equal(res.height, 12);
      assert.equal(res.overallDiffRatio, 1);
    }

    // Corrupt / huge-dimension PNG files must return null without throwing or OOM
    const goodPngPath = path.join(cwd, "good.png");
    const hugePngPath = path.join(cwd, "huge-ihdr.png");
    const truncPngPath = path.join(cwd, "truncated.png");
    const garbagePngPath = path.join(cwd, "garbage.png");
    fs.writeFileSync(goodPngPath, encodePng(valid));
    fs.writeFileSync(hugePngPath, makeHugeDimensionPng(100_000, 100_000));
    fs.writeFileSync(truncPngPath, encodePng(valid).subarray(0, 24));
    fs.writeFileSync(garbagePngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff]));

    for (const corrupt of [hugePngPath, truncPngPath, garbagePngPath]) {
      assert.equal(await computeSpatialHeatmapFromFiles(goodPngPath, corrupt), null);
      assert.equal(await computeSpatialHeatmapFromFiles(corrupt, goodPngPath), null);
    }

    // BBox shift vectors with NaN / Infinity / negative w or h / malformed matches
    const badRefRegions: LayoutRegion[] = [
      { id: "nan-x", bbox: { x: Number.NaN, y: 0, w: 10, h: 10 } },
      { id: "inf-y", bbox: { x: 0, y: Number.POSITIVE_INFINITY, w: 10, h: 10 } },
      { id: "neg-w", bbox: { x: 0, y: 0, w: -20, h: 10 } },
      { id: "neg-h", bbox: { x: 0, y: 0, w: 10, h: -5 } },
      { id: "ok", bbox: { x: 10, y: 10, w: 40, h: 20 } },
      { id: "constructor", bbox: { x: 50, y: 50, w: 20, h: 20 } }
    ];
    const badCandRegions: LayoutRegion[] = [
      { id: "nan-x", bbox: { x: 0, y: 0, w: 10, h: 10 } },
      { id: "inf-y", bbox: { x: 0, y: 0, w: 10, h: 10 } },
      { id: "neg-w", bbox: { x: 0, y: 0, w: -10, h: 10 } },
      { id: "neg-h", bbox: { x: 0, y: 0, w: 10, h: -5 } },
      { id: "ok", bbox: { x: 20, y: 10, w: 40, h: 20 } },
      { id: "constructor", bbox: { x: 55, y: 50, w: 20, h: 20 } }
    ];

    const autoVectors = computeBBoxShiftVectors(badRefRegions, badCandRegions);
    assert.deepEqual(
      autoVectors.map((v) => v.refId).sort(),
      ["constructor", "ok"],
      "negative/NaN/Infinity bboxes must be rejected"
    );

    const malformedMatches = [
      null,
      undefined,
      { refId: "ok" }, // missing candId
      { candId: "ok" }, // missing refId
      { refId: "ok", candId: "ok", iou: Number.NaN },
      { refId: "constructor", candId: "constructor", iou: 999 },
      { refId: "ok", candId: "nonexistent", iou: -5 }
    ] as unknown as MatchedRegion[];

    const matchVectors = computeBBoxShiftVectors(badRefRegions, badCandRegions, malformedMatches);
    assert.equal(matchVectors.length, 2);
    for (const v of matchVectors) {
      assert.ok(v.iou >= 0 && v.iou <= 1, `IoU must be clamped to [0, 1], got ${v.iou}`);
    }
  });
});

// =============================================================================
// 3. Holdout Leakage Attacks (diagnose.ts & flake.ts)
// =============================================================================

test("adversarial 3: strict holdout isolation in diagnoseReport and analyzeFlakes even when result.redacted is omitted/false", async () => {
  await withIsolatedWorkspace("vibecode-adv-holdout-", async ({ cwd, vaultDir }) => {
    const imgPath = path.join(cwd, "in-cwd.png");
    fs.writeFileSync(imgPath, encodePng(makeSolidImage(20, 20, 10, 20, 30, 255)));

    const secrets = {
      expectedVal: "HOLDOUT_SUPER_SECRET_EXPECTED_42",
      cmdArg: "--secret-holdout-arg-777",
      stdoutSnip: "CANDIDATE_SECRET_STDOUT_888",
      outputHash: "deadbeefcafebabe0123456789abcdef",
      bearerTok: "eyJhbGciOiJIUzI1NiJ9.holdoutSecretToken.sig",
      hintSecret: "jwt_hint_secret_999",
      adapterLeak: "SECRET_ADAPTER_INTERNAL_LEAK",
      holdoutFile: "holdout-9f8e7d6c.json"
    };

    const holdoutInv1 = makeInvariant({
      id: "holdout-unredacted-flag-false",
      holdout: true,
      holdoutHint: `Check edge case JWT_SECRET=${secrets.hintSecret} ${vaultDir}/${secrets.holdoutFile}`,
      input: { method: "GET", path: "/hidden-route", args: [secrets.cmdArg] },
      expected: { status: 200, bodyExact: secrets.expectedVal }
    });
    const holdoutInv2 = makeInvariant({
      id: "holdout-adapter-poison",
      holdout: true,
      input: { method: "GET", path: "/hidden-adapter" },
      expected: { status: 200, bodyExact: secrets.expectedVal }
    });
    const contract = makeContract([holdoutInv1, holdoutInv2], "holdout-security");

    // Deliberately omit redacted or set redacted: false on the ParityReport results!
    const rawReport = buildReport(
      [
        {
          id: "holdout-unredacted-flag-false",
          type: "command",
          severity: "hard",
          status: "fail",
          score: 0,
          failures: [
            `expected ${secrets.expectedVal}, got ${secrets.stdoutSnip} Authorization: Bearer ${secrets.bearerTok} ${vaultDir}/${secrets.holdoutFile}`
          ],
          diff: {
            unified: `-${secrets.expectedVal}\n+${secrets.stdoutSnip}`,
            candRegions: [{ id: secrets.expectedVal, bbox: { x: 1, y: 1, w: 10, h: 10 } }]
          },
          metrics: {
            redacted: false,
            candidateOutputHash: secrets.outputHash,
            referencePath: imgPath,
            candidatePath: imgPath
          },
          repro: `node app.js ${secrets.cmdArg}`
        },
        {
          id: "holdout-adapter-poison",
          type: "web_flow",
          severity: "hard",
          status: "skipped",
          score: 0,
          reason: `missing ${secrets.expectedVal}`,
          diagnostic: {
            code: "ADAPTER_MISSING",
            adapter: secrets.adapterLeak,
            message: secrets.expectedVal,
            installHint: `npm i ${secrets.adapterLeak}`,
            fallbackHint: secrets.stdoutSnip
          }
        }
      ],
      contract
    );

    const diag = await diagnoseReport(rawReport, { contract, cwd });
    assert.equal(diag.totalDiagnosed, 2);
    for (const item of diag.items) {
      assert.equal(item.redacted, true);
      assert.equal(item.repro, undefined);
      assert.equal(item.spatialHeatmap, undefined);
      assert.equal(item.bboxShifts, undefined);
    }

    const diagAllOutputs = [
      JSON.stringify(diag),
      diag.repairBrief,
      formatPrettyDiagnosis(diag, { color: false }),
      formatPrettyDiagnosis(diag, { color: true })
    ].join("\n");

    for (const [label, forbidden] of Object.entries({ ...secrets, vaultDir })) {
      assert.equal(diagAllOutputs.includes(forbidden), false, `diagnoseReport leaked ${label} (${forbidden})`);
    }

    // Now test analyzeFlakes with revealHoldouts: false against BOTH real fetchWithTimeout AND raw unredacted verifyContract
    let runCounter = 0;
    const flakeViaDeps = await analyzeFlakes(
      contract,
      { target: "https://api.example.test", runs: 3, revealHoldouts: false },
      {
        fetchWithTimeout: async () => {
          runCounter++;
          throw new Error(
            `Raw holdout error #${runCounter}: ${secrets.expectedVal} ${secrets.stdoutSnip} Bearer ${secrets.bearerTok} ${vaultDir}/${secrets.holdoutFile}`
          );
        }
      }
    );

    const flakeViaRawRun = await analyzeFlakes(
      contract,
      { target: "https://api.example.test", runs: 3, revealHoldouts: false },
      {
        verifyContract: async () =>
          buildReport(
            [
              {
                id: "holdout-unredacted-flag-false",
                type: "http",
                severity: "hard",
                status: "fail",
                score: 0,
                failures: [`${secrets.expectedVal} ${secrets.stdoutSnip} ${vaultDir}/${secrets.holdoutFile}`],
                diff: { unified: `-${secrets.expectedVal}\n+${secrets.stdoutSnip}` },
                metrics: { redacted: false, candidateOutputHash: secrets.outputHash }
              },
              {
                id: "holdout-adapter-poison",
                type: "http",
                severity: "soft",
                status: "warn",
                score: 0.5,
                failures: [`warn ${secrets.expectedVal} ${vaultDir}`],
                metrics: { redacted: false, candidateOutputHash: secrets.outputHash }
              }
            ],
            contract
          )
      }
    );

    for (const flakeReport of [flakeViaDeps, flakeViaRawRun]) {
      for (const inv of flakeReport.invariants) {
        assert.equal(inv.redacted, true);
        assert.equal(inv.distinctOutputHashes, 0);
        assert.equal(inv.distinctFailureSignatures, 0);
        assert.deepEqual(inv.nondeterminismKinds, []);
        assert.deepEqual(inv.suggestedRules, []);
        assert.deepEqual(inv.sampleFailures, []);
      }
      const flakeAllOutputs = [
        JSON.stringify(flakeReport),
        formatPrettyFlake(flakeReport, { color: false }),
        formatPrettyFlake(flakeReport, { color: true })
      ].join("\n");
      for (const [label, forbidden] of Object.entries({ ...secrets, vaultDir })) {
        assert.equal(flakeAllOutputs.includes(forbidden), false, `analyzeFlakes leaked ${label} (${forbidden})`);
      }
    }
  });
});

// =============================================================================
// 4. Secret Redaction & ReDoS Attacks (200KB Pathological Inputs < 150ms)
// =============================================================================

test("adversarial 4a: redacts all secret types, JWT_SECRET, quoted Cookies, VIBECODE_VAULT_DIR (with spaces), and holdout files everywhere", async () => {
  await withIsolatedWorkspace(
    "vibecode-adv-secrets-",
    async ({ vaultDir }) => {
      const secrets = {
        bearer: "eyJhbGciOiJIUzI1NiJ9.payloadSec987.sig654",
        basic: "YWRtaW46c3VwZXJTZWNyZXRQYXNz",
        xApiKey: "xak_live_secret_key_9911",
        cookieQuoted: "quoted_cookie_secret_4422",
        setCookieVal: "set_cookie_session_5533",
        urlPass: "urlSecretPass6644",
        accessToken: "acc_tok_secret_7755",
        apiKeyQuery: "q_apikey_secret_8866",
        jwtSecret: "super_secret_jwt_signing_key_1234",
        envVaultVal: "/opt/private-vault-assignment-9900",
        vaultFile: path.join(vaultDir, "ws1234", "secret-artifact.json"),
        dotVaultPath: "/home/ci/.vibecode-vault/abcdef01/holdouts.json",
        holdoutHashFile: "holdout-9f8e7d6c5b.json"
      };

      const failurePayloads = [
        `Authorization: Bearer ${secrets.bearer}`,
        `Basic ${secrets.basic}`,
        `X-Api-Key: ${secrets.xApiKey}`,
        `Cookie: sid="${secrets.cookieQuoted}"; theme=dark`,
        `Set-Cookie: session=${secrets.setCookieVal}; HttpOnly; Secure`,
        `https://svc:${secrets.urlPass}@api.example.test/?access_token=${secrets.accessToken}&api_key=${secrets.apiKeyQuery}`,
        `JWT_SECRET=${secrets.jwtSecret}`,
        `VIBECODE_VAULT_DIR=${secrets.envVaultVal}`,
        `vault file ${secrets.vaultFile}`,
        `dotvault ${secrets.dotVaultPath} and holdouts.json and ${secrets.holdoutHashFile}`
      ];

      const contract = makeContract([makeInvariant({ id: "sec-1" })], "secret-check");
      const diag = await diagnoseReport(
        buildReport(
          failurePayloads.map((msg, i) => ({
            id: `sec-${i}`,
            type: "http",
            severity: "hard",
            status: "fail",
            score: 0,
            failures: [msg],
            repro: `curl -H "Authorization: Bearer ${secrets.bearer}" "${msg}"`,
            diff: {
              refRegions: [{ id: `JWT_SECRET=${secrets.jwtSecret}`, bbox: { x: 0, y: 0, w: 10, h: 10 } }],
              candRegions: [{ id: `JWT_SECRET=${secrets.jwtSecret}`, bbox: { x: 5, y: 0, w: 10, h: 10 } }]
            }
          })),
          contract
        ),
        { contract, maxEvidencePerItem: 10 }
      );

      const diagCombined = [
        JSON.stringify(diag),
        diag.repairBrief,
        formatPrettyDiagnosis(diag, { color: false }),
        formatPrettyDiagnosis(diag, { color: true })
      ].join("\n");

      const flake = await analyzeFlakes(
        makeContract([makeInvariant({ id: "flake-sec" })], "flake-secret-check"),
        { target: "https://api.example.test", runs: 2 },
        {
          verifyContract: async () =>
            buildReport([
              {
                id: "flake-sec",
                type: "http",
                severity: "hard",
                status: "fail",
                score: 0,
                failures: [
                  failurePayloads.slice(0, 4).join(" | "),
                  failurePayloads.slice(4, 7).join(" | "),
                  failurePayloads.slice(7).join(" | ")
                ]
              }
            ])
        }
      );

      const flakeCombined = [
        JSON.stringify(flake),
        formatPrettyFlake(flake, { color: false }),
        formatPrettyFlake(flake, { color: true })
      ].join("\n");

      const forbiddenTokens = [
        secrets.bearer,
        secrets.basic,
        secrets.xApiKey,
        secrets.cookieQuoted,
        secrets.setCookieVal,
        secrets.urlPass,
        secrets.accessToken,
        secrets.apiKeyQuery,
        secrets.jwtSecret,
        secrets.envVaultVal,
        vaultDir,
        "secret-artifact.json",
        ".vibecode-vault",
        "holdouts.json",
        secrets.holdoutHashFile
      ];

      for (const token of forbiddenTokens) {
        assert.equal(diagCombined.includes(token), false, `diagnose output leaked secret/vault token: ${token}`);
        assert.equal(flakeCombined.includes(token), false, `flake output leaked secret/vault token: ${token}`);
      }
    },
    { vaultSubdirName: "my secret vault dir" }
  );
});

test("adversarial 4b: 200KB pathological ReDoS payloads execute in < 150ms across diagnose, classify, detect, and flake", async () => {
  const payloads: Record<string, string> = {
    bearerRepeat: "Bearer ".repeat(28_600),
    httpRepeat: "http://".repeat(28_600),
    queryTokenRepeat: "?token=".repeat(28_600),
    cookieRepeat: "Cookie:".repeat(28_600),
    jsonPathRepeat: "jsonPath ".repeat(22_300),
    bareCredParens: "(a:b".repeat(50_000),
    alphaOnly200k: "a".repeat(200_000),
    hex200k: "0123456789abcdef".repeat(12_500),
    digits200k: "1234567890 ".repeat(18_200),
    newlines200k: "line\n".repeat(40_000),
    parens200k: "(".repeat(200_000)
  };

  const contract = makeContract([makeInvariant({ id: "redos-inv" })], "redos-test");

  for (const [name, payload] of Object.entries(payloads)) {
    assert.ok(payload.length >= 195_000, `${name} should be ~200KB`);

    const t0 = performance.now();
    const cls = classifyFailure({
      id: "redos-inv",
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [payload],
      diff: { unified: `-${payload}\n+${payload}` }
    });
    const classifyMs = performance.now() - t0;
    assert.ok(cls.category.length > 0);
    assert.ok(classifyMs < 150, `classifyFailure[${name}] took ${classifyMs.toFixed(1)}ms (>= 150ms)`);

    const t1 = performance.now();
    const diag = await diagnoseReport(
      buildReport([
        {
          id: "redos-inv",
          type: "http",
          severity: "hard",
          status: "fail",
          score: 0,
          failures: [payload],
          diff: { unified: `-${payload}\n+${payload}` }
        }
      ]),
      { contract }
    );
    const diagMs = performance.now() - t1;
    assert.equal(diag.totalDiagnosed, 1);
    assert.ok(diagMs < 150, `diagnoseReport[${name}] took ${diagMs.toFixed(1)}ms (>= 150ms)`);

    const t2 = performance.now();
    detectNondeterminismKinds([payload, payload]);
    const detectMs = performance.now() - t2;
    assert.ok(detectMs < 150, `detectNondeterminismKinds[${name}] took ${detectMs.toFixed(1)}ms (>= 150ms)`);

    const t3 = performance.now();
    const flake = await analyzeFlakes(
      contract,
      { target: "https://api.example.test", runs: 2 },
      {
        verifyContract: async () =>
          buildReport([
            {
              id: "redos-inv",
              type: "http",
              severity: "hard",
              status: "fail",
              score: 0,
              failures: [payload]
            }
          ])
      }
    );
    formatPrettyFlake(flake);
    const flakeMs = performance.now() - t3;
    assert.ok(flakeMs < 150, `analyzeFlakes+formatPrettyFlake[${name}] took ${flakeMs.toFixed(1)}ms (>= 150ms)`);
  }
});

// =============================================================================
// 5. Prototype Pollution & Malformed Reports (diagnose.ts & flake.ts)
// =============================================================================

test("adversarial 5: resists prototype pollution, non-array failures, circular & 20k-deep diffs, and invalid bounds", async () => {
  const pollutedDiff = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true}}'
  ) as Record<string, unknown>;
  const pollutedMetrics = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}'
  ) as Record<string, unknown>;

  // Circular object & 20,000-level deeply nested object
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  let deep: Record<string, unknown> = { leaf: "bottom" };
  for (let i = 0; i < 20_000; i++) {
    deep = { next: deep };
  }

  // Prototype lookup check on result.type = "toString" / "constructor" / "__proto__"
  for (const protoType of ["toString", "constructor", "__proto__", "prototype"]) {
    const cls = classifyFailure({
      id: protoType,
      type: protoType as InvariantResult["type"],
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["generic failure"]
    });
    assert.ok(!cls.suggestedFix.includes("native code"), `prototype leak in suggestedFix for type=${protoType}`);
    assert.ok(!cls.suggestedFix.includes("[object Object]"), `prototype leak in suggestedFix for type=${protoType}`);
  }

  const hostileReport = {
    gate: { passed: false, status: "fail", exitCode: 1, reasons: [] },
    results: [
      null,
      42,
      {
        id: "__proto__",
        type: "constructor",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: "non-array-string-failure",
        diff: pollutedDiff,
        metrics: pollutedMetrics
      },
      {
        id: "constructor",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: 12345,
        diff: { jsonPaths: [{ path: "$.c", expected: [circular, 1], actual: [1, circular] }] }
      },
      {
        id: "prototype",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: { notAnArray: true },
        diff: { jsonPaths: [{ path: "$.d", expected: [deep, 1], actual: [1, deep] }] }
      }
    ]
  } as unknown as ParityReport;

  // Test invalid maxBriefChars and maxEvidencePerItem values
  for (const opts of [
    { maxBriefChars: 0, maxEvidencePerItem: 0 },
    { maxBriefChars: -5, maxEvidencePerItem: -1 },
    { maxBriefChars: Number.NaN, maxEvidencePerItem: Number.NaN },
    { maxBriefChars: Number.POSITIVE_INFINITY, maxEvidencePerItem: Number.POSITIVE_INFINITY },
    { maxBriefChars: 12, maxEvidencePerItem: 1 }
  ]) {
    const diag = await diagnoseReport(hostileReport, opts);
    assert.equal(diag.totalDiagnosed, 3);
    if (Number.isFinite(opts.maxBriefChars) && opts.maxBriefChars > 0) {
      assert.ok(diag.repairBrief.length <= opts.maxBriefChars);
    } else {
      assert.ok(diag.repairBrief.length > 0 && diag.repairBrief.length <= 2400);
    }
    const pretty = formatPrettyDiagnosis(diag);
    assert.ok(pretty.includes("[DIAGNOSE]"));
  }

  // Malformed completely empty/null report must not throw
  const nullDiag = await diagnoseReport(null as unknown as ParityReport, null as unknown as { cwd?: string });
  assert.equal(nullDiag.totalDiagnosed, 0);
  assert.equal(nullDiag.ok, false);
  assert.ok(buildRepairBrief([], null as unknown as ParityReport, -5).length > 0);

  // Flake engine against circular/deep diff + non-array failures + prototype kinds
  assert.deepEqual(
    synthesizeNormalizeRules(["__proto__", "constructor", "toString", "prototype"] as unknown as NondeterminismKind[]),
    []
  );
  assert.deepEqual(detectNondeterminismKinds(null as unknown as string[]), []);

  const flakeRes = await analyzeFlakes(
    makeContract([makeInvariant({ id: "circ-flake" }), makeInvariant({ id: "deep-flake" })]),
    { runs: 2 },
    {
      verifyContract: async () =>
        ({
          results: [
            null,
            {
              id: "circ-flake",
              type: "http",
              severity: "hard",
              status: "fail",
              score: 0,
              failures: 999,
              diff: { jsonPaths: [{ path: "$.x", expected: circular, actual: circular }], ...pollutedDiff }
            },
            {
              id: "deep-flake",
              type: "http",
              severity: "hard",
              status: "fail",
              score: 0,
              failures: "string-not-array",
              diff: { jsonPaths: [{ path: "$.y", expected: deep, actual: deep }] }
            }
          ]
        }) as unknown as ParityReport
    }
  );
  assert.equal(flakeRes.invariants.length, 2);
  assert.ok(formatPrettyFlake(flakeRes).includes("circ-flake"));

  // Verify Object.prototype was NEVER polluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

// =============================================================================
// 6. Flake Engine Edge Cases
// =============================================================================

test("adversarial 6: flake engine handles prototype invariant IDs, mixed statuses, invalid runs, and empty/filtered contracts", async () => {
  // 6a. Prototype-named invariant IDs through real verifyContract + fetchWithTimeout
  const protoIds = ["constructor", "toString", "__proto__"];
  const protoContract = makeContract(
    protoIds.map((id) => makeInvariant({ id, input: { method: "GET", path: `/${id}` } })),
    "proto-ids-contract"
  );
  let toggle = 0;
  const protoFlake = await analyzeFlakes(
    protoContract,
    { target: "https://api.example.test", runs: 2 },
    {
      fetchWithTimeout: async (url) => {
        if (url.endsWith("/toString")) {
          toggle++;
          return { status: toggle === 1 ? 200 : 500, headers: {}, text: "x", json: null };
        }
        return { status: 200, headers: {}, text: "ok", json: null };
      }
    }
  );
  assert.equal(protoFlake.invariants.length, 3);
  assert.equal(protoFlake.invariants.find((i) => i.id === "constructor")?.classification, "deterministic_pass");
  assert.equal(protoFlake.invariants.find((i) => i.id === "toString")?.classification, "flaky_intermittent");
  assert.equal(protoFlake.invariants.find((i) => i.id === "__proto__")?.classification, "deterministic_pass");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // 6b. Mixed warn / error / fail / pass / skipped statuses across runs
  const mixedIds = [
    "pass-skip",
    "fail-skip",
    "pass-warn",
    "warn-fail",
    "fail-error",
    "all-warn",
    "partial-missing"
  ];
  const mixedContract = makeContract(
    mixedIds.map((id) => makeInvariant({ id, severity: "soft" })),
    "mixed-statuses"
  );

  const runMatrix: Array<Array<InvariantResult>> = [
    [
      { id: "pass-skip", type: "http", severity: "soft", status: "pass", score: 1 },
      { id: "fail-skip", type: "http", severity: "soft", status: "fail", score: 0, failures: ["err"] },
      { id: "pass-warn", type: "http", severity: "soft", status: "pass", score: 1 },
      { id: "warn-fail", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["soft warn"] },
      { id: "fail-error", type: "http", severity: "soft", status: "fail", score: 0, failures: ["boom"] },
      { id: "all-warn", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["steady warn"] },
      { id: "partial-missing", type: "http", severity: "soft", status: "pass", score: 1 }
    ],
    [
      { id: "pass-skip", type: "http", severity: "soft", status: "skipped", score: 0, reason: "adapter missing" },
      { id: "fail-skip", type: "http", severity: "soft", status: "skipped", score: 0, reason: "adapter missing" },
      { id: "pass-warn", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["intermittent warn"] },
      { id: "warn-fail", type: "http", severity: "soft", status: "fail", score: 0, failures: ["hard fail"] },
      { id: "fail-error", type: "http", severity: "soft", status: "error", score: 0, failures: ["boom"] },
      { id: "all-warn", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["steady warn"] }
    ],
    [
      { id: "pass-skip", type: "http", severity: "soft", status: "pass", score: 1 },
      { id: "fail-skip", type: "http", severity: "soft", status: "fail", score: 0, failures: ["err"] },
      { id: "pass-warn", type: "http", severity: "soft", status: "pass", score: 1 },
      { id: "warn-fail", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["soft warn"] },
      { id: "fail-error", type: "http", severity: "soft", status: "fail", score: 0, failures: ["boom"] },
      { id: "all-warn", type: "http", severity: "soft", status: "warn", score: 0.7, failures: ["steady warn"] },
      { id: "partial-missing", type: "http", severity: "soft", status: "pass", score: 1 }
    ]
  ];

  let idxNonStrict = 0;
  const nonStrict = await analyzeFlakes(
    mixedContract,
    { runs: 3, strict: false },
    { verifyContract: async () => buildReport(runMatrix[idxNonStrict++], mixedContract) }
  );
  const byId = new Map(nonStrict.invariants.map((i) => [i.id, i]));
  assert.equal(byId.get("pass-skip")?.classification, "flaky_intermittent", "pass+skipped must be flaky_intermittent, not deterministic_fail");
  assert.equal(byId.get("fail-skip")?.classification, "flaky_intermittent");
  assert.equal(byId.get("pass-warn")?.classification, "nondeterministic_output", "pass+warn oscillation must be flagged as nondeterministic_output");
  assert.equal(byId.get("warn-fail")?.classification, "flaky_intermittent");
  assert.equal(byId.get("fail-error")?.classification, "nondeterministic_output", "fail+error status drift must be nondeterministic_output");
  assert.equal(byId.get("all-warn")?.classification, "deterministic_pass");
  assert.equal(byId.get("partial-missing")?.classification, "flaky_intermittent");

  let idxStrict = 0;
  const strictRes = await analyzeFlakes(
    mixedContract,
    { runs: 3, strict: true },
    { verifyContract: async () => buildReport(runMatrix[idxStrict++], mixedContract) }
  );
  const byIdStrict = new Map(strictRes.invariants.map((i) => [i.id, i]));
  assert.equal(byIdStrict.get("pass-warn")?.classification, "flaky_intermittent");
  assert.equal(byIdStrict.get("warn-fail")?.classification, "nondeterministic_output");
  assert.equal(byIdStrict.get("all-warn")?.classification, "deterministic_fail");

  // 6c. Invalid runs values
  for (const badRuns of [0, 1, 11, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, "3" as unknown as number]) {
    await assert.rejects(
      () => analyzeFlakes(protoContract, { runs: badRuns }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `runs=${String(badRuns)} must throw CONFIG_INVALID`
    );
  }

  // 6d. Empty contract.invariants & invariantIds filtering to 0 invariants
  const emptyReport = await analyzeFlakes(makeContract([], "empty-contract"), { runs: 2 });
  assert.equal(emptyReport.ok, true);
  assert.equal(emptyReport.hasFlakes, false);
  assert.equal(emptyReport.evaluated, 0);
  assert.deepEqual(emptyReport.invariants, []);
  assert.match(formatPrettyFlake(emptyReport), /\[STABLE\]/);

  const zeroFiltered = await analyzeFlakes(protoContract, {
    target: "https://api.example.test",
    runs: 2,
    invariantIds: ["does-not-exist-anywhere"]
  });
  assert.equal(zeroFiltered.ok, true);
  assert.equal(zeroFiltered.evaluated, 0);
  assert.deepEqual(zeroFiltered.invariants, []);
  assert.equal(formatPrettyFlake(zeroFiltered).includes("constructor"), false);

  // Format guard against malformed FlakeAnalysisReport
  const malformedPretty = formatPrettyFlake({} as unknown as FlakeAnalysisReport);
  assert.ok(malformedPretty.length > 0);
});
