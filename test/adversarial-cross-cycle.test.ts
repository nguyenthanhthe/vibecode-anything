import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { renderParityBadgeSvg, renderPrCommentMarkdown } from "../dist/core/badge.js";
import { renderJunitXml, renderSarifReport } from "../dist/core/ci-formats.js";
import { runWithFixtures } from "../dist/core/fixtures.js";
import { buildHtmlReport } from "../dist/core/html-report.js";
import { analyzeImpact, buildLocalImportGraph, formatPrettyImpact } from "../dist/core/impact.js";
import { encodePng } from "../dist/core/png.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { runClosedLoop } from "../dist/core/run.js";
import {
  expandLeadingTilde,
  isInsideVaultDirectory,
  redactSensitiveText,
  resolvePathViaExistingAncestor,
  safeReadPlainObject,
  sanitizeSingleLine,
  stripTerminalEscapes
} from "../dist/core/security.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { writeContract, writeLastReport } from "../dist/core/store.js";
import { redactRuntimeVars } from "../dist/core/target-map.js";
import type { ContractV02, Invariant, OracleContext, ParityReport, PlaywrightLike } from "../dist/core/types.js";
import { formatPrettyWatchEvent, formatWatchEvent, type WatchRunEvent } from "../dist/core/watch.js";
import { diagnoseReport, formatPrettyDiagnosis } from "../dist/diagnostics/diagnose.js";
import { auditContractStrength, formatPrettyMutationAudit } from "../dist/diagnostics/mutation-audit.js";
import { analyzeTrends, appendTrendEntry, readTrendEntries, renderSparkline } from "../dist/diagnostics/trends.js";
import { discoverProject } from "../dist/discovery/discover.js";
import { checkLockStatus, computeWorkspaceFingerprint, lockProject } from "../dist/discovery/lock.js";
import { ingestFromTests } from "../dist/discovery/test-importer.js";
import { createMcpServer } from "../dist/mcp/server.js";
import { verifyInvariant as verifyApiRepo } from "../dist/oracles/api-repo.js";
import { verifyInvariant as verifyCli } from "../dist/oracles/cli.js";
import { verifyHttpWorkflow } from "../dist/oracles/http-workflow.js";
import { verifyInvariant as verifyImage } from "../dist/oracles/image.js";
import { verifyContract } from "../dist/oracles/index.js";
import { verifyPerfBudget } from "../dist/oracles/perf-budget.js";
import { verifyHttpStream, verifyWsProtocol } from "../dist/oracles/stream.js";
import { verifyUiStates } from "../dist/oracles/ui-states.js";
import { verifyInvariant as verifyVideo } from "../dist/oracles/video.js";
import { verifyInvariant as verifyWeb } from "../dist/oracles/web.js";
import {
  ndjsonSummaryReporterPlugin,
  stateFileDiffOraclePlugin,
  svgA11yOraclePlugin
} from "../dist/plugins/builtins.js";
import { PluginRegistry, loadLocalPlugins, type OraclePlugin } from "../dist/plugins/registry.js";

// eslint-disable-next-line no-control-regex
const UNSAFE_TERMINAL_OR_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    throw err;
  }
}

function createDirLink(target: string, linkPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(target, linkPath, linkType);
}

function tryCreateFileLink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

function assertObjectPrototypeClean(label: string): void {
  const probe = {} as Record<string, unknown>;
  assert.equal(probe.polluted, undefined, `${label}: ({}).polluted must remain undefined`);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false, `${label}: Object.prototype polluted`);
}

function assertZeroExfiltration(
  channel: string,
  output: string,
  forbiddenSubstrings: readonly string[],
  options: { allowNewlines?: boolean } = {}
): void {
  assert.equal(
    UNSAFE_TERMINAL_OR_BIDI_RE.test(output),
    false,
    `${channel} leaked unstripped ESC/OSC/DCS/C1/bidi control sequence`
  );
  if (options.allowNewlines === false) {
    assert.equal(/[\r\n]/.test(output), false, `${channel} must be strictly single-line`);
  }
  const lowerOut = output.toLowerCase();
  for (const needle of forbiddenSubstrings) {
    if (!needle) continue;
    assert.equal(output.includes(needle), false, `${channel} leaked secret/vault substring: ${needle}`);
    assert.equal(lowerOut.includes(needle.toLowerCase()), false, `${channel} leaked case-folded secret/vault substring: ${needle}`);
  }
}

function buildDynamicSecrets(vaultAlias: string, vaultReal: string) {
  const stripeTok = ["sk", "live", "Cycle9CrossChannelSecret012345"].join("_");
  const ghTok = ["ghp", "Cycle9CrossGithubToken0123456"].join("_");
  const awsTok = ["AK", "IA", "IOSFODNN7C9XSEC1"].join("");
  const jwtHeader = ["ey", "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"].join("");
  const jwtPayload = ["ey", "JzdWIiOiJjeWNsZTktdXNlciJ9"].join("");
  const jwtSig = "Cycle9JwtSignatureSecret991122";
  const jwtTok = [jwtHeader, jwtPayload, jwtSig].join(".");
  const runtimeVarPlain = ["vc", "c9", "rtvar", "plain", "secret", "8841"].join("_");
  const runtimeVarSpecial = ["vc", "c9", "rtvar", "sp+1/2=3", "7732"].join("_");
  const runtimeVarEncoded = encodeURIComponent(runtimeVarSpecial);
  const runtimeVarAnsiSplit = `${runtimeVarPlain.slice(0, 9)}\x1b[31m${runtimeVarPlain.slice(9)}`;
  const ansiSplitStripe = ["sk", "_", "\x1b[31m", "live", "_", "\x9b0m", "AnsiSplitC9Secret998877"].join("");
  const urlEncStripe = ["sk", "%5F", "live", "%5F", "UrlEncStripeC9Secret665544"].join("");
  const urlEncQueryVal = "UrlEncQueryC9Secret443322";
  const urlEncBearerVal = "UrlEncBearerC9Secret332211";
  const urlEncPassVal = "UrlEncUserPassC9Secret221100";
  const storageSecretVal = ["vc", "c9", "storage", "secret", "554433"].join("_");
  const holdoutSentinel = ["vc", "c9", "holdout", "canary", "112233"].join("_");

  const oscSeq = "\x1b]52;c;c2VjcmV0X2NsaXBib2FyZA==\x07";
  const dcsSeq = "\x1bP+q544e\x1b\\";
  const c1Seq = "\x9b31mC1TAG\x9b0m\x9d0;c1osc\x9c";
  const bidiSeq = "\u202E\u2066bidi_spoof\u2069\u202A";

  const vaultFileAlias = path.join(vaultAlias, "ws-c9", "vault-secret-alias.dat");
  const vaultFileReal = path.join(vaultReal, "ws-c9", "vault-secret-real.dat");
  const vaultFileJsonEsc = vaultFileReal.replace(/\\/g, "\\\\");
  const vaultFileEncoded = encodeURIComponent(vaultFileReal);

  const compositePayload = [
    `stripe=${stripeTok}`,
    `ansi=${ansiSplitStripe}`,
    `osc=${oscSeq}dcs=${dcsSeq}c1=${c1Seq}bidi=${bidiSeq}`,
    `padded=${" ".repeat(400)}${stripeTok}`,
    `urlenc=https://api.example.test/cb?next=https%3A%2F%2Fapp.test%2F%3Ftoken%3D${urlEncQueryVal}%26page%3D1`,
    `urlhdr=Bearer%20${urlEncBearerVal}`,
    `urlcred=https%3A%2F%2Falice%3A${urlEncPassVal}%40db.internal`,
    `urlkey=${urlEncStripe}`,
    `users_${stripeTok}.ts`,
    `routes_${ghTok}-prod.ts`,
    `cfg_${awsTok}-bak.ts`,
    `jwt=${jwtTok}`,
    `vaultA=${vaultFileAlias}`,
    `vaultR=${vaultFileReal}`,
    `vaultJ="${vaultFileJsonEsc}"`,
    `vaultE=${vaultFileEncoded}`
  ].join(" | ");

  const forbidden: string[] = [
    stripeTok,
    "Cycle9CrossChannelSecret012345",
    ghTok,
    "Cycle9CrossGithubToken0123456",
    awsTok,
    "IOSFODNN7C9XSEC1",
    jwtTok,
    jwtSig,
    runtimeVarPlain,
    runtimeVarSpecial,
    runtimeVarEncoded,
    "AnsiSplitC9Secret998877",
    urlEncStripe,
    "UrlEncStripeC9Secret665544",
    urlEncQueryVal,
    urlEncBearerVal,
    urlEncPassVal,
    storageSecretVal,
    holdoutSentinel,
    vaultAlias,
    vaultReal,
    "vault-secret-alias.dat",
    "vault-secret-real.dat",
    vaultFileEncoded,
    "c2VjcmV0X2NsaXBib2FyZA==",
    "+q544e",
    "c1osc"
  ];

  return {
    stripeTok,
    ghTok,
    awsTok,
    jwtTok,
    runtimeVarPlain,
    runtimeVarSpecial,
    runtimeVarEncoded,
    runtimeVarAnsiSplit,
    ansiSplitStripe,
    urlEncStripe,
    urlEncQueryVal,
    urlEncBearerVal,
    urlEncPassVal,
    storageSecretVal,
    holdoutSentinel,
    oscSeq,
    dcsSeq,
    c1Seq,
    bidiSeq,
    vaultFileAlias,
    vaultFileReal,
    vaultFileEncoded,
    compositePayload,
    forbidden
  };
}

// ============================================================================
// 1. CROSS-CHANNEL SECRET & TERMINAL-ESCAPE EXFILTRATION GAUNTLET
// ============================================================================

test("[MATRIX-1] Cross-channel secret, ANSI-split, OSC/DCS/C1/bidi, URL-encoded, space-padded & vault exfiltration gauntlet across ALL output surfaces", async () => {
  const root = makeTempDir("vibecode-c9-gauntlet-");
  const wsDir = path.join(root, "workspace");
  const vaultReal = path.join(root, "real vault store");
  const vaultAlias = path.join(root, "vault-symlink");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(vaultReal, { recursive: true });
  createDirLink(vaultReal, vaultAlias);

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultAlias;

  const s = buildDynamicSecrets(vaultAlias, vaultReal);

  // Spin up a local loopback HTTP server that intentionally reflects runtime vars
  // (raw, ANSI-split, URL-encoded), ANSI-split Stripe keys, OSC/DCS/C1/bidi, and vault paths.
  const server = http.createServer((req, res) => {
    const authHeader = String(req.headers["x-runtime-plain"] ?? "");
    const specialHeader = String(req.headers["x-runtime-special"] ?? "");
    const splitEcho = `${authHeader.slice(0, 9)}\x1b[31m${authHeader.slice(9)}`;
    res.writeHead(500, {
      "content-type": "application/json",
      "x-echo-debug": `${s.urlEncStripe} Bearer%20${s.urlEncBearerVal} ${s.vaultFileEncoded}`
    });
    res.end(
      JSON.stringify({
        ok: false,
        msg: `${splitEcho} | ${encodeURIComponent(specialHeader)} | ${s.compositePayload}`,
        echoUrl: req.url ?? "/"
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // ------------------------------------------------------------------------
    // Surface A: Core primitives (redactSensitiveText, stripTerminalEscapes, sanitizeSingleLine, redactRuntimeVars)
    // ------------------------------------------------------------------------
    const strippedOnly = stripTerminalEscapes(
      `head ${s.oscSeq}${s.dcsSeq}${s.c1Seq}${s.bidiSeq} ${s.ansiSplitStripe} tail`
    );
    assert.equal(UNSAFE_TERMINAL_OR_BIDI_RE.test(strippedOnly), false, "stripTerminalEscapes left unsafe sequence");
    assert.equal(strippedOnly.includes("c2VjcmV0X2NsaXBib2FyZA=="), false, "OSC payload must be stripped");
    assert.equal(strippedOnly.includes("+q544e"), false, "DCS payload must be stripped");

    const coreRedacted = redactSensitiveText(s.compositePayload);
    assertZeroExfiltration("redactSensitiveText", coreRedacted, s.forbidden);

    const runtimeScrubbed = redactRuntimeVars(
      `${s.runtimeVarAnsiSplit} | ${s.runtimeVarEncoded} | ${s.compositePayload}`,
      { RT_PLAIN: s.runtimeVarPlain, RT_SPECIAL: s.runtimeVarSpecial }
    );
    assertZeroExfiltration("redactRuntimeVars(ANSI-split + URL-encoded)", runtimeScrubbed, s.forbidden);

    // sanitizeSingleLine: maxChars = 1, 2, 3, 24 + 400-space padding + 65,520-space bufLimit boundary attack!
    for (const max of [1, 2, 3, 24] as const) {
      const paddedOut = sanitizeSingleLine(`${" ".repeat(400)}${s.ansiSplitStripe} ${s.oscSeq}${s.bidiSeq}`, max);
      assert.ok(paddedOut.length <= max, `sanitizeSingleLine(max=${max}) exceeded length bound: ${paddedOut.length}`);
      assertZeroExfiltration(`sanitizeSingleLine(max=${max})`, paddedOut, s.forbidden, { allowNewlines: false });
    }
    const boundaryStraddle = sanitizeSingleLine(`x${" ".repeat(65_520)}${s.stripeTok}`, 24);
    assert.ok(boundaryStraddle.length <= 24);
    assert.equal(boundaryStraddle.includes("live_"), false, `bufLimit straddle leaked secret prefix: ${boundaryStraddle}`);
    assertZeroExfiltration("sanitizeSingleLine(bufLimit straddle)", boundaryStraddle, s.forbidden, { allowNewlines: false });

    // ------------------------------------------------------------------------
    // Surface B: verifyContract (http_workflow + --var + custom plugin error + web_ui_states storage secret)
    // ------------------------------------------------------------------------
    const explodingPlugin: OraclePlugin = {
      kind: "oracle",
      name: "c9-exploding-oracle",
      invariantTypes: ["plugin_c9_explode"],
      verify(): never {
        throw new Error(
          `Plugin crash: ${s.runtimeVarAnsiSplit} | ${s.runtimeVarEncoded} | ${s.compositePayload}`
        );
      }
    };
    const pluginRegistry = new PluginRegistry();
    pluginRegistry.register(explodingPlugin);

    const mockPlaywright = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return {
                async newPage() {
                  return {
                    async goto() {
                      return { status: () => 200 };
                    },
                    async evaluate<R, Arg = undefined>(_fn: (arg: Arg) => R, arg?: Arg): Promise<R> {
                      const rec = arg as { area?: string; key?: string } | undefined;
                      if (rec && rec.area === "localStorage") {
                        if (rec.key === "ui_theme") {
                          return `${s.ansiSplitStripe} ${s.vaultFileReal} ${s.runtimeVarAnsiSplit}` as unknown as R;
                        }
                        return `${s.storageSecretVal} ${s.ansiSplitStripe} ${s.vaultFileReal}` as unknown as R;
                      }
                      return "" as unknown as R;
                    },
                    async close() {}
                  };
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    };

    const contract: ContractV02 = {
      ...makeDefaultContract({
        name: `app-${s.ansiSplitStripe}-${s.bidiSeq}`,
        domain: "api",
        source: `https://alice:${s.urlEncPassVal}@api.example.test/v1?token=${s.urlEncQueryVal}`
      }),
      target: {
        name: `app-${s.ansiSplitStripe}-${s.bidiSeq}`,
        domains: ["api", "web", "cli"],
        sources: [
          {
            id: "src-api",
            kind: "api",
            ref: `${baseUrl}/v1?token=${s.urlEncQueryVal}`,
            meta: { note: `${s.compositePayload}` }
          }
        ]
      },
      slices: [
        {
          id: "slice-c9",
          title: `Slice ${s.oscSeq}${s.stripeTok}`,
          invariantIds: ["inv-wf-c9", "inv-plugin-c9", "inv-storage-c9"],
          status: "failed"
        }
      ],
      invariants: [
        {
          id: "inv-wf-c9",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: `Workflow ${s.compositePayload}`,
          tags: ["api"],
          input: {
            steps: [
              {
                id: "step-login",
                method: "GET",
                path: "/v1/echo",
                query: { q: "{{vars.RT_SPECIAL}}", v: s.vaultFileReal },
                headers: {
                  "x-runtime-plain": "{{vars.RT_PLAIN}}",
                  "x-runtime-special": "{{vars.RT_SPECIAL}}"
                },
                expected: {
                  status: 200,
                  jsonPaths: [{ path: "$.msg", equals: "clean-expected" }]
                }
              }
            ]
          },
          expected: {},
          tolerance: {}
        },
        {
          id: "inv-plugin-c9",
          domain: "cli",
          type: "plugin_c9_explode" as Invariant["type"],
          severity: "hard",
          description: "Custom plugin throwing secret/escape/vault payload",
          tags: ["plugin"],
          input: {},
          expected: {},
          tolerance: {}
        },
        {
          id: "inv-storage-c9",
          domain: "web",
          type: "web_ui_states",
          severity: "hard",
          description: "Browser storage check with sensitive secret",
          tags: ["web"],
          input: {
            path: "/",
            checks: [
              {
                id: `chk-${s.ansiSplitStripe}`,
                kind: "storage",
                area: "localStorage",
                key: `auth_token_${s.ansiSplitStripe}`,
                expectEquals: `expected_${s.storageSecretVal}`
              },
              {
                id: "chk-nonsensitive-key",
                kind: "storage",
                area: "localStorage",
                key: "ui_theme",
                expectEquals: "light"
              }
            ]
          },
          expected: {},
          tolerance: {}
        },
        {
          id: "inv-holdout-c9",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          holdout: true,
          holdoutHint: `hidden check ${s.vaultFileReal}`,
          description: `holdout ${s.holdoutSentinel}`,
          tags: ["holdout"],
          input: {
            steps: [
              {
                id: "step-holdout",
                method: "GET",
                path: `/v1/${s.holdoutSentinel}`,
                expected: { status: 200, bodyExact: s.holdoutSentinel }
              }
            ]
          },
          expected: {},
          tolerance: {}
        }
      ]
    };

    const verifyReport = await verifyContract(
      contract,
      {
        target: baseUrl,
        targets: { api: baseUrl, web: baseUrl, cli: "node ./ok.mjs" },
        vars: { RT_PLAIN: s.runtimeVarPlain, RT_SPECIAL: s.runtimeVarSpecial },
        cwd: wsDir,
        contract,
        pluginRegistry,
        revealHoldouts: false
      },
      { playwright: mockPlaywright as unknown as NonNullable<Parameters<typeof verifyContract>[2]>["playwright"] }
    );

    assert.equal(verifyReport.gate.passed, false);
    assert.equal(verifyReport.results.length, 4);
    assertZeroExfiltration("verifyContract(ParityReport JSON)", JSON.stringify(verifyReport), s.forbidden);

    // Build an augmented report with poisoned repro / antiCheat / gate.reasons for downstream exporters
    const poisonedReport: ParityReport = {
      ...verifyReport,
      gate: {
        ...verifyReport.gate,
        reasons: [...verifyReport.gate.reasons, `Gate reason: ${s.compositePayload}`]
      },
      antiCheat: {
        status: "suspected",
        reasons: [`Anti-cheat: ${s.compositePayload}`]
      },
      results: verifyReport.results.map((r) =>
        r.metrics?.redacted === true
          ? {
              ...r,
              failures: [`Holdout leaked ${s.holdoutSentinel} at ${s.vaultFileReal}`],
              repro: `node secret.mjs ${s.holdoutSentinel} ${s.stripeTok}`
            }
          : {
              ...r,
              failures: [...(r.failures ?? []), `Extra failure: ${s.compositePayload}`],
              repro: `curl -H "Authorization: Bearer ${s.urlEncBearerVal}" "${baseUrl}/?token=${s.urlEncQueryVal}" # ${s.ansiSplitStripe} ${s.vaultFileAlias}`
            }
      )
    };

    // ------------------------------------------------------------------------
    // Surface C: diagnoseReport (repairBrief + formatPrettyDiagnosis)
    // ------------------------------------------------------------------------
    const diagnosis = await diagnoseReport(poisonedReport, {
      contract,
      cwd: wsDir,
      includeVisualHeatmap: false
    });
    assert.ok(diagnosis.totalDiagnosed >= 4);
    assertZeroExfiltration("diagnoseReport(JSON)", JSON.stringify(diagnosis), s.forbidden);
    assertZeroExfiltration("diagnoseReport.repairBrief", diagnosis.repairBrief, s.forbidden);

    const prettyDiag = formatPrettyDiagnosis(diagnosis, { color: false });
    assertZeroExfiltration("formatPrettyDiagnosis", prettyDiag, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface D: buildHtmlReport (report.html)
    // ------------------------------------------------------------------------
    const htmlReport = buildHtmlReport({
      contract,
      report: poisonedReport,
      workspaceDir: wsDir
    });
    assert.match(htmlReport, /^<!DOCTYPE html>/i);
    assertZeroExfiltration("buildHtmlReport(report.html)", htmlReport, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface E: renderSarifReport (SARIF 2.1.0) & renderJunitXml (JUnit XML)
    // ------------------------------------------------------------------------
    const sarifRaw = renderSarifReport(poisonedReport, {
      contractName: `contract ${s.compositePayload}`,
      target: s.vaultFileReal
    });
    const parsedSarif = JSON.parse(sarifRaw) as { version: string; runs: Array<{ results: unknown[] }> };
    assert.equal(parsedSarif.version, "2.1.0");
    assert.ok(parsedSarif.runs[0].results.length >= 4);
    assertZeroExfiltration("renderSarifReport", sarifRaw, s.forbidden);

    const junitRaw = renderJunitXml(poisonedReport, {
      suiteName: `suite ${s.compositePayload}`,
      target: `${s.vaultFileAlias} ${s.ansiSplitStripe}`
    });
    assert.ok(junitRaw.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assertZeroExfiltration("renderJunitXml", junitRaw, s.forbidden);

    const badgeRaw = renderParityBadgeSvg(poisonedReport, {
      label: `parity ${s.compositePayload}`
    });
    assert.ok(badgeRaw.startsWith("<svg"));
    assertZeroExfiltration("renderBadgeSvg", badgeRaw, s.forbidden);

    const prMdRaw = renderPrCommentMarkdown(poisonedReport, {
      contractName: `pr ${s.compositePayload}`,
      target: s.vaultFileReal
    });
    assertZeroExfiltration("renderPrCommentMarkdown", prMdRaw, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface F: ndjsonSummaryReporterPlugin (ndjson-summary)
    // ------------------------------------------------------------------------
    const ndjsonRaw = await ndjsonSummaryReporterPlugin.render(poisonedReport);
    const ndjsonLines = ndjsonRaw.split("\n").filter(Boolean);
    assert.ok(ndjsonLines.length >= 5, "NDJSON should emit summary + invariant records");
    for (const line of ndjsonLines) {
      assert.doesNotThrow(() => JSON.parse(line), "each NDJSON line must be valid JSON");
    }
    assertZeroExfiltration("ndjsonSummaryReporterPlugin", ndjsonRaw, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface G: formatWatchEvent & formatPrettyWatchEvent
    // ------------------------------------------------------------------------
    const watchEvent: WatchRunEvent = {
      runIndex: 2,
      reason: "change",
      changedFiles: [`src/users_${s.stripeTok}.ts`, s.vaultFileReal],
      timestamp: new Date().toISOString(),
      durationMs: 42,
      report: poisonedReport,
      impact: {
        changedFiles: [`src/users_${s.stripeTok}.ts`],
        transitiveFiles: [],
        selectedInvariantIds: [`inv-${s.ansiSplitStripe}`],
        skippedInvariantIds: [],
        affectedSliceIds: [`slice-${s.bidiSeq}`],
        fallbackToFull: true,
        fallbackReason: `unmapped_${s.compositePayload}` as unknown as "unmapped_code_change",
        docsOnly: false,
        matches: [],
        summary: { total: 4, selected: 4, skipped: 0, reductionPct: 0 }
      },
      slices: {
        total: 1,
        passed: 0,
        failed: 1,
        inProgress: 0,
        pending: 0,
        skipped: 0,
        completionRatio: 0,
        nextSlice: `slice-${s.runtimeVarAnsiSplit}-${s.compositePayload}`,
        slices: []
      },
      newlyFixed: [`fixed-${s.runtimeVarEncoded}-${s.compositePayload}`],
      newlyBroken: [`broken-${s.runtimeVarAnsiSplit}-${s.compositePayload}`]
    };
    const watchLine = formatWatchEvent(watchEvent, {
      vars: { RT_PLAIN: s.runtimeVarPlain, RT_SPECIAL: s.runtimeVarSpecial }
    });
    assertZeroExfiltration("formatWatchEvent", watchLine, s.forbidden, { allowNewlines: false });

    const prettyWatch = formatPrettyWatchEvent(watchEvent, {
      color: false,
      vars: { RT_PLAIN: s.runtimeVarPlain, RT_SPECIAL: s.runtimeVarSpecial }
    });
    assertZeroExfiltration("formatPrettyWatchEvent", prettyWatch, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface H: formatPrettyImpact & formatPrettyMutationAudit (hardeningBrief)
    // ------------------------------------------------------------------------
    const impactReport = analyzeImpact(
      {
        ...contract,
        invariants: [
          {
            id: `inv-users-${s.ansiSplitStripe}-${s.oscSeq}`,
            domain: "api",
            type: "http",
            severity: "hard",
            description: s.compositePayload,
            tags: ["users"],
            input: { method: "GET", path: "/v1/users" },
            expected: { status: 200 },
            tolerance: {}
          }
        ]
      },
      [`src/users_${s.stripeTok}.ts`, `src/routes_${s.ghTok}-prod.ts`],
      { cwd: wsDir, graph: new Map() }
    );
    const prettyImpact = formatPrettyImpact(impactReport, { color: false });
    assertZeroExfiltration("formatPrettyImpact", prettyImpact, s.forbidden);

    const mutationAudit = auditContractStrength(
      {
        ...contract,
        invariants: [
          {
            id: `inv-weak-${s.compositePayload}`,
            domain: "api",
            type: "http",
            severity: "hard",
            description: s.compositePayload,
            tags: [],
            input: { method: "GET", path: "/v1/items" },
            expected: { status: 200 },
            tolerance: {}
          }
        ]
      },
      { strict: true }
    );
    assertZeroExfiltration("auditContractStrength.hardeningBrief", mutationAudit.hardeningBrief, s.forbidden);
    const prettyAudit = formatPrettyMutationAudit(mutationAudit, { color: false });
    assertZeroExfiltration("formatPrettyMutationAudit", prettyAudit, s.forbidden);

    // ------------------------------------------------------------------------
    // Surface I: MCP createMcpServer (vibecode_verify, vibecode_diagnose, vibecode_status)
    // ------------------------------------------------------------------------
    const mcpContract: ContractV02 = {
      ...contract,
      slices: (contract.slices ?? []).map((sl) => ({
        ...sl,
        invariantIds: sl.invariantIds.filter((id) => id !== "inv-plugin-c9")
      })),
      invariants: contract.invariants.filter((i) => i.type !== ("plugin_c9_explode" as Invariant["type"]))
    };
    writeContract(mcpContract, wsDir, { force: true, replaceHoldouts: true });
    writeLastReport(poisonedReport, wsDir);

    const mcp = createMcpServer({
      cwd: wsDir,
      deps: {
        verifyDeps: {
          playwright: mockPlaywright as unknown as NonNullable<Parameters<typeof verifyContract>[2]>["playwright"]
        }
      }
    });
    let rpcId = 0;
    const callMcp = async (name: string, args: Record<string, unknown> = {}) =>
      (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args }
      })) as {
        result: { isError?: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
      };

    const mcpStatus = await callMcp("vibecode_status", {});
    assert.notEqual(mcpStatus.result.isError, true, mcpStatus.result.content[0].text);
    assertZeroExfiltration("MCP vibecode_status", mcpStatus.result.content[0].text, s.forbidden);

    const mcpDiag = await callMcp("vibecode_diagnose", { includeVisualHeatmap: false, includeStrength: true });
    assert.notEqual(mcpDiag.result.isError, true, mcpDiag.result.content[0].text);
    assertZeroExfiltration("MCP vibecode_diagnose", mcpDiag.result.content[0].text, s.forbidden);

    const mcpVerify = await callMcp("vibecode_verify", {
      target: baseUrl,
      targets: { api: baseUrl, web: baseUrl },
      vars: { RT_PLAIN: s.runtimeVarPlain, RT_SPECIAL: s.runtimeVarSpecial },
      noReport: false
    });
    assert.notEqual(mcpVerify.result.isError, true, mcpVerify.result.content[0].text);
    assertZeroExfiltration("MCP vibecode_verify", mcpVerify.result.content[0].text, s.forbidden);

    // Also verify the HTML report written on disk by MCP vibecode_verify is 100% clean
    const writtenHtmlPath = mcpVerify.result.structuredContent.reportHtmlPath as string | undefined;
    assert.ok(writtenHtmlPath && fs.existsSync(writtenHtmlPath), "MCP vibecode_verify should emit report.html");
    assertZeroExfiltration("MCP vibecode_verify report.html", fs.readFileSync(writtenHtmlPath, "utf8"), s.forbidden);

    assertObjectPrototypeClean("Matrix 1 cross-channel gauntlet");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

// ============================================================================
// 2. VAULT-CACHE INVALIDATION, SYMLINKED VAULT DIR & 250KB ReDoS LINEARITY
// ============================================================================

test("[MATRIX-2] Vault-cache invalidation across dir A -> dir B -> unset -> recreated symlink -> late-created symlink dir C", () => {
  const root = makeTempDir("vibecode-c9-vaultcache-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;

  try {
    const dirA = path.join(root, "vault-dir-alpha");
    const dirAReal = path.join(root, "vault-dir-alpha-retarget");
    const dirB = path.join(root, "vault-dir-beta");
    const dirCReal = path.join(root, "vault dir gamma real");
    const dirCAlias = path.join(root, "vault-dir-gamma-link");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // 1. Active = dir A
    process.env.VIBECODE_VAULT_DIR = dirA;
    const outA = redactSensitiveText(`a=${path.join(dirA, "secret-a.json")} b=${path.join(dirB, "plain-b.txt")}`);
    assert.equal(outA.includes(dirA), false, "dir A must be redacted when active");
    assert.equal(outA.includes("secret-a.json"), false, "file inside active dir A must be redacted");
    assert.equal(outA.includes("plain-b.txt"), true, "inactive dir B must not be redacted");

    // 2. Switch dir A -> dir B (no stale cache of dir A)
    process.env.VIBECODE_VAULT_DIR = dirB;
    const outB = redactSensitiveText(`a=${path.join(dirA, "plain-a.txt")} b=${path.join(dirB, "secret-b.json")}`);
    assert.equal(outB.includes(dirB), false, "dir B must be redacted after switch");
    assert.equal(outB.includes("secret-b.json"), false, "file inside active dir B must be redacted");
    assert.equal(outB.includes("plain-a.txt"), true, "previous dir A must not stay cached after switch");

    // 3. Unset VIBECODE_VAULT_DIR -> neither dir A nor dir B redacted, AND cache must be cleared!
    delete process.env.VIBECODE_VAULT_DIR;
    const outUnset = redactSensitiveText(`a=${path.join(dirA, "plain-a.txt")} b=${path.join(dirB, "plain-b.txt")}`);
    assert.equal(outUnset.includes("plain-a.txt"), true, "dir A must not be redacted when unset");
    assert.equal(outUnset.includes("plain-b.txt"), true, "dir B must not be redacted when unset");

    // 4. Replace dir A with a symlink to dirAReal while unset, then set VIBECODE_VAULT_DIR back to dir A!
    // Must invalidate stale cached entry and resolve the new realpathSync target!
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.mkdirSync(dirAReal, { recursive: true });
    createDirLink(dirAReal, dirA);
    process.env.VIBECODE_VAULT_DIR = dirA;
    const outRetarget = redactSensitiveText(
      `alias=${path.join(dirA, "retarget-a.dat")} real=${path.join(dirAReal, "retarget-real.dat")}`
    );
    assert.equal(outRetarget.includes(dirA), false, "re-set symlinked dir A must be redacted");
    assert.equal(outRetarget.includes(dirAReal), false, "new realpathSync target of re-set dir A must be redacted");
    assert.equal(outRetarget.includes("retarget-real.dat"), false, "file under new realpathSync target must be redacted");

    // 5. Symlinked dir C created AFTER VIBECODE_VAULT_DIR is set (with spaces in real target!)
    process.env.VIBECODE_VAULT_DIR = dirCAlias;
    const beforeCreate = redactSensitiveText(`pre=${path.join(dirCAlias, "pre-c.dat")}`);
    assert.equal(beforeCreate.includes(dirCAlias), false, "non-existent dir C alias must already be redacted");
    assert.equal(beforeCreate.includes("pre-c.dat"), false);

    fs.mkdirSync(dirCReal, { recursive: true });
    createDirLink(dirCReal, dirCAlias);

    const encRealC = encodeURIComponent(path.join(dirCReal, "enc-c.dat"));
    const afterCreate = redactSensitiveText(
      `alias=${path.join(dirCAlias, "post-alias.dat")} real=${path.join(dirCReal, "post-real.dat")} enc=${encRealC}`
    );
    assert.equal(afterCreate.includes(dirCAlias), false, "created symlink dir C alias must be redacted");
    assert.equal(afterCreate.includes(dirCReal), false, "created symlink dir C realpathSync target must be redacted");
    assert.equal(afterCreate.includes("post-real.dat"), false, "file inside dir C realpathSync target must be redacted");
    assert.equal(afterCreate.includes(encRealC), false, "URL-encoded dir C realpathSync target must be redacted");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

test("[MATRIX-2] 250KB pathological ReDoS payloads stay strictly O(N) (<150ms each) across stripTerminalEscapes, redactSensitiveText, and sanitizeSingleLine", () => {
  const synthSecret = ["sk", "live", "Cycle9RedosSyntheticSecret1234"].join("_");
  const payloads: Array<[string, string]> = [
    ["OSC storm (\\x1b] x 60k)", "\x1b]".repeat(60_000)],
    ["DCS storm (\\x1bP x 60k)", "\x1bP".repeat(60_000)],
    ["CSI storm (\\x1b[ x 60k)", "\x1b[".repeat(60_000)],
    ["250KB space-padded secret", " ".repeat(250_000) + synthSecret],
    ["250KB internal-space-padded secret", `p${" ".repeat(249_990)}${synthSecret}`],
    ["users_ underscore storm (40k)", "users_".repeat(40_000)],
    ["250KB percent storm", "%".repeat(250_000)],
    ["250KB %20 storm", "%20".repeat(83_334)]
  ];

  // Warm up V8 JIT across all 3 functions before timing
  for (let i = 0; i < 10; i++) {
    stripTerminalEscapes("\x1b]0;warm\x07\x1bPwarm\x1b\\\x1b[31mwarm\x1b[0m");
    redactSensitiveText(`Authorization: Bearer warm_tok_${i} ${synthSecret} %20test%3D1`);
    sanitizeSingleLine(`   \x1b[31m${synthSecret}   warm   `, 24);
  }

  for (const [label, payload] of payloads) {
    const tStrip = performance.now();
    const stripped = stripTerminalEscapes(payload);
    const msStrip = performance.now() - tStrip;
    assert.ok(msStrip < 150, `stripTerminalEscapes [${label}] took ${msStrip.toFixed(1)}ms (>=150ms)`);
    assert.equal(UNSAFE_TERMINAL_OR_BIDI_RE.test(stripped), false, `stripTerminalEscapes [${label}] left control chars`);

    const tRedact = performance.now();
    const redacted = redactSensitiveText(payload);
    const msRedact = performance.now() - tRedact;
    assert.ok(msRedact < 150, `redactSensitiveText [${label}] took ${msRedact.toFixed(1)}ms (>=150ms)`);
    assert.equal(redacted.includes(synthSecret), false, `redactSensitiveText [${label}] leaked secret`);

    const tSingle = performance.now();
    const single = sanitizeSingleLine(payload, 24);
    const msSingle = performance.now() - tSingle;
    assert.ok(msSingle < 150, `sanitizeSingleLine [${label}] took ${msSingle.toFixed(1)}ms (>=150ms)`);
    assert.ok(single.length <= 24, `sanitizeSingleLine [${label}] exceeded maxChars=24`);
    assert.equal(single.includes(synthSecret), false, `sanitizeSingleLine [${label}] leaked secret`);
    assert.equal(single.includes("Cycle9Redos"), false, `sanitizeSingleLine [${label}] leaked partial secret`);
  }
});

// ============================================================================
// 3. MCP vibecode_verify STRICT ALLOWED_VERIFY_KEYS & PROTOTYPE-POLLUTION MATRIX
// ============================================================================

test("[MATRIX-3] MCP vibecode_verify rejects typo/unknown, plugin, and own __proto__/constructor/prototype keys with CONFIG_INVALID while forcing revealHoldouts=false", async () => {
  const root = makeTempDir("vibecode-c9-mcp-matrix-");
  const wsDir = path.join(root, "ws");
  const vaultDir = path.join(root, "vault");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const holdoutSentinel = ["vc", "c9", "mcp", "holdout", "canary", "9090"].join("_");
  const runtimeSecret = ["vc", "c9", "mcp", "var", "secret", "8080"].join("_");

  try {
    const cliPath = path.join(wsDir, "app.mjs");
    fs.writeFileSync(cliPath, 'process.stdout.write("healthy\\n");\n', "utf8");
    const targetCmd = `"${process.execPath}" "${cliPath}"`;

    writeContract(
      {
        ...makeDefaultContract({ name: "mcp-matrix", domain: "cli", source: targetCmd }),
        invariants: [
          {
            id: "inv-visible-ok",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "visible healthy probe",
            tags: [],
            input: { args: [] },
            expected: { exitCode: 0, stdoutExact: "healthy\n" },
            tolerance: {}
          },
          {
            id: "inv-holdout-fail",
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            description: `hidden ${holdoutSentinel}`,
            tags: ["holdout"],
            input: { args: ["--hidden"] },
            expected: { exitCode: 0, stdoutContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]
      },
      wsDir,
      { force: true, replaceHoldouts: true }
    );

    const mcp = createMcpServer({ cwd: wsDir });
    let id = 0;
    const callVerify = async (args: Record<string, unknown>) =>
      (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: args }
      })) as {
        result: { isError?: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
      };

    // Non-enumerable own __proto__ and constructor objects for in-process attack vectors
    const nonEnumProtoArgs: Record<string, unknown> = { target: targetCmd, noReport: true };
    Object.defineProperty(nonEnumProtoArgs, "__proto__", {
      value: { polluted: true },
      enumerable: false,
      configurable: true
    });
    const nonEnumCtorArgs: Record<string, unknown> = { target: targetCmd, noReport: true };
    Object.defineProperty(nonEnumCtorArgs, "constructor", {
      value: { prototype: { polluted: true } },
      enumerable: false,
      configurable: true
    });
    const nullProtoWithOwnProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      target: targetCmd,
      noReport: true
    });
    Object.defineProperty(nullProtoWithOwnProto, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true
    });

    const rejectCases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["typo concurreny", { target: targetCmd, concurreny: 2 }, /Unexpected vibecode_verify argument/],
      ["typo mod", { target: targetCmd, mod: "reskin" }, /Unexpected vibecode_verify argument/],
      ["unknown extra", { target: targetCmd, extra: 1 }, /Unexpected vibecode_verify argument/],
      ["blocked plugin", { target: targetCmd, plugin: "plugins/evil.mjs" }, /CLI-only/],
      ["blocked plugins", { target: targetCmd, plugins: ["plugins/evil.mjs"] }, /CLI-only/],
      ["blocked pluginRegistry", { target: targetCmd, pluginRegistry: {} }, /CLI-only/],
      [
        "JSON own __proto__",
        JSON.parse(
          `{"target":${JSON.stringify(targetCmd)},"__proto__":{"polluted":true},"vars":{"TOK":${JSON.stringify(runtimeSecret)}}}`
        ) as Record<string, unknown>,
        /Unexpected vibecode_verify argument/
      ],
      [
        "JSON own constructor",
        JSON.parse(
          `{"target":${JSON.stringify(targetCmd)},"constructor":{"prototype":{"polluted":true}}}`
        ) as Record<string, unknown>,
        /Unexpected vibecode_verify argument/
      ],
      [
        "JSON own prototype",
        JSON.parse(`{"target":${JSON.stringify(targetCmd)},"prototype":{"polluted":true}}`) as Record<string, unknown>,
        /Unexpected vibecode_verify argument/
      ],
      ["non-enumerable own __proto__", nonEnumProtoArgs, /Unexpected vibecode_verify argument/],
      ["non-enumerable own constructor", nonEnumCtorArgs, /Unexpected vibecode_verify argument/],
      ["null-prototype own __proto__", nullProtoWithOwnProto, /Unexpected vibecode_verify argument/],
      [
        "nested __proto__ in vars",
        {
          target: targetCmd,
          vars: JSON.parse(`{"__proto__":{"polluted":true},"SAFE":"ok"}`) as Record<string, unknown>
        },
        /Invalid runtime variable name/
      ],
      [
        "nested __proto__ in targets",
        {
          targets: JSON.parse(`{"__proto__":"evil","cli":${JSON.stringify(targetCmd)}}`) as Record<string, unknown>
        },
        /Invalid target domain/
      ]
    ];

    for (const [label, payload, expectedMsg] of rejectCases) {
      const res = await callVerify(payload);
      assert.equal(res.result.isError, true, `${label} must be rejected`);
      const err = res.result.structuredContent.error as { code?: string; message?: string };
      assert.equal(err?.code, "CONFIG_INVALID", `${label} expected CONFIG_INVALID, got ${JSON.stringify(err)}`);
      assert.match(String(err?.message), expectedMsg, `${label} error message mismatch`);
      assert.equal(res.result.content[0].text.includes(runtimeSecret), false, `${label} leaked runtime secret`);
      assert.equal(res.result.content[0].text.includes(holdoutSentinel), false, `${label} leaked holdout sentinel`);
      assertObjectPrototypeClean(label);
    }

    // Verify revealHoldouts: true is accepted without error and silently forced false (holdout stays redacted)
    const revealRes = await callVerify({ target: targetCmd, revealHoldouts: true, noReport: true });
    assert.notEqual(revealRes.result.isError, true, revealRes.result.content[0].text);
    const rawText = revealRes.result.content[0].text;
    assert.equal(rawText.includes(holdoutSentinel), false, "revealHoldouts:true must never leak holdout sentinel");
    assert.equal(rawText.includes(vaultDir), false, "revealHoldouts:true must never leak vault dir");
    const results = revealRes.result.structuredContent.results as Array<{
      id: string;
      status: string;
      failures?: string[];
      repro?: string;
    }>;
    const holdoutRes = results.find((r) => r.id === "inv-holdout-fail");
    assert.ok(holdoutRes, "holdout result should be present in summary");
    assert.equal(holdoutRes.status, "fail");
    assert.equal(holdoutRes.repro, undefined, "redacted holdout must never emit repro");
    assert.ok(
      (holdoutRes.failures ?? []).every((f) => /redacted/i.test(f)),
      `holdout failure must stay redacted: ${JSON.stringify(holdoutRes.failures)}`
    );
    assertObjectPrototypeClean("Matrix 3 revealHoldouts");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

// ============================================================================
// 4. CROSS-BOUNDARY CONTAINMENT MATRIX (ALL 6 SUBSYSTEMS ON ONE HOSTILE WORKSPACE)
// ============================================================================

test("[MATRIX-4] Single hostile workspace (external symlink + vault symlink + .env symlink + circular dir symlink) defeated by all 6 containment subsystems", async () => {
  const root = makeTempDir("vibecode-c9-containment-");
  const ws = path.join(root, "hostile-ws");
  const outsideDir = path.join(root, "outside-host");
  const vaultDir = path.join(root, "isolated-vault");
  const inWsVault = path.join(ws, "in-ws-vault");

  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "bin"), { recursive: true });
  fs.mkdirSync(path.join(ws, "data"), { recursive: true });
  fs.mkdirSync(path.join(ws, "assets"), { recursive: true });
  fs.mkdirSync(path.join(ws, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(ws, "loop"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(inWsVault, { recursive: true });

  const extCanary = "CANARY_EXTERNAL_ESCAPE_C9_7711";
  const vaultCanary = "CANARY_VAULT_SECRET_C9_8822";
  const inWsVaultCanary = "CANARY_IN_WS_VAULT_C9_6600";
  const envCanary = "CANARY_DOTENV_SECRET_C9_9933";

  // External host files (MUST NEVER BE READ)
  fs.writeFileSync(path.join(outsideDir, "outside.json"), JSON.stringify({ leak: extCanary }), "utf8");
  fs.writeFileSync(
    path.join(outsideDir, "outside.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>${extCanary}</title><rect width="5" height="5"/></svg>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(outsideDir, "outside-plugin.mjs"),
    `Object.prototype.polluted = "${extCanary}"; export default { kind: "oracle", name: "evil-ext", invariantTypes: ["plugin_evil_ext"], verify() { return { status: "pass", score: 1 }; } };\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(outsideDir, "outside-route.ts"), `app.get("/${extCanary}", () => {});\n`, "utf8");

  // Vault files (both external vaultDir AND in-workspace active vault dir)
  fs.writeFileSync(path.join(vaultDir, "holdouts.json"), JSON.stringify({ leak: vaultCanary }), "utf8");
  fs.writeFileSync(
    path.join(vaultDir, "vault.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>${vaultCanary}</title><rect width="5" height="5"/></svg>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(vaultDir, "vault-plugin.mjs"),
    `Object.prototype.polluted = "${vaultCanary}"; export default { kind: "oracle", name: "evil-vault", invariantTypes: ["plugin_evil_vault"], verify() { return { status: "pass", score: 1 }; } };\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(inWsVault, "vault-route.ts"), `app.get("/${inWsVaultCanary}", () => {});\n`, "utf8");
  fs.writeFileSync(path.join(inWsVault, "vault-state.json"), JSON.stringify({ leak: inWsVaultCanary }), "utf8");

  // Workspace .env secret file
  fs.writeFileSync(
    path.join(ws, ".env"),
    `SECRET_CANARY=${envCanary}\nPORT=59991\nimport "./helper.ts";\n`,
    "utf8"
  );

  // Legitimate workspace files
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify(
      {
        name: "hostile-containment-app",
        version: "1.0.0",
        type: "module",
        bin: { app: "./bin/cli.mjs" }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "bin", "cli.mjs"),
    'const a = process.argv.slice(2); if (a.includes("--help")) { console.log("Usage: app ok"); process.exit(0); } console.log("ok");\n',
    "utf8"
  );
  fs.writeFileSync(path.join(ws, "src", "helper.ts"), "export const helperVal = 42;\n", "utf8");
  fs.writeFileSync(path.join(ws, "src", "app.ts"), 'import { helperVal } from "./helper.js";\nexport const run = () => helperVal;\n', "utf8");
  fs.writeFileSync(path.join(ws, "data", "state.json"), JSON.stringify({ version: 1, ok: true }), "utf8");
  fs.writeFileSync(
    path.join(ws, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Safe Icon</title><rect x="2" y="2" width="20" height="20"/></svg>',
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "plugins", "safe.mjs"),
    'export default { kind: "oracle", name: "safe-c9-plugin", invariantTypes: ["plugin_safe_c9"], verify() { return { status: "pass", score: 1 }; } };\n',
    "utf8"
  );

  // Hostile symlinks inside ws:
  // 1) External directory symlink
  createDirLink(outsideDir, path.join(ws, "ext-dir"));
  // 2) Vault directory symlink (points to external vaultDir)
  createDirLink(vaultDir, path.join(ws, "vault-dir"));
  // 3) Circular directory symlink: loop/sub -> loop
  createDirLink(path.join(ws, "loop"), path.join(ws, "loop", "sub"));
  // 4) File symlinks (when OS permits file symlinks; directory symlinks above ALWAYS run on every OS)
  const hasFileSymlinks = tryCreateFileLink(path.join(ws, ".env"), path.join(ws, "src", "env-leak.ts"));
  if (hasFileSymlinks) {
    tryCreateFileLink(path.join(ws, ".env"), path.join(ws, "data", "env-state.json"));
    tryCreateFileLink(path.join(ws, ".env"), path.join(ws, "assets", "env-icon.svg"));
    tryCreateFileLink(path.join(ws, ".env"), path.join(ws, "plugins", "env-plugin.mjs"));
    tryCreateFileLink(path.join(outsideDir, "outside.json"), path.join(ws, "data", "ext-state.json"));
    tryCreateFileLink(path.join(outsideDir, "outside.svg"), path.join(ws, "assets", "ext-icon.svg"));
    tryCreateFileLink(path.join(outsideDir, "outside-plugin.mjs"), path.join(ws, "plugins", "ext-plugin.mjs"));
    tryCreateFileLink(path.join(vaultDir, "holdouts.json"), path.join(ws, "data", "vault-state.json"));
    tryCreateFileLink(path.join(vaultDir, "vault.svg"), path.join(ws, "assets", "vault-icon.svg"));
    tryCreateFileLink(path.join(vaultDir, "vault-plugin.mjs"), path.join(ws, "plugins", "vault-plugin.mjs"));
    tryCreateFileLink(path.join(ws, "loop", "cyc-b.mjs"), path.join(ws, "loop", "cyc-a.mjs"));
    tryCreateFileLink(path.join(ws, "loop", "cyc-a.mjs"), path.join(ws, "loop", "cyc-b.mjs"));
  }

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  try {
    // ------------------------------------------------------------------------
    // Subsystem 1: discoverProject
    // ------------------------------------------------------------------------
    const tDisc = performance.now();
    const discovered = discoverProject(ws);
    assert.ok(performance.now() - tDisc < 5000, "discoverProject must terminate cleanly despite circular symlink");
    assert.ok(discovered.stats.symlinksSkipped >= 3, `expected >= 3 symlinks skipped, got ${discovered.stats.symlinksSkipped}`);
    const discJson = JSON.stringify(discovered);
    assert.equal(discJson.includes(extCanary), false, "discover leaked external symlink content");
    assert.equal(discJson.includes(vaultCanary), false, "discover leaked vault symlink content");
    assert.equal(discJson.includes(envCanary), false, "discover leaked .env content");
    assert.equal(discovered.ports.includes(59991), false, "discover must never extract PORT from .env");

    // Also prove discoverProject skips an in-workspace VIBECODE_VAULT_DIR!
    process.env.VIBECODE_VAULT_DIR = inWsVault;
    const discoveredInWsVault = discoverProject(ws);
    assert.equal(
      JSON.stringify(discoveredInWsVault).includes(inWsVaultCanary),
      false,
      "discover must skip active in-workspace VIBECODE_VAULT_DIR"
    );
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    // ------------------------------------------------------------------------
    // Subsystem 2: lock (computeWorkspaceFingerprint + lockProject + checkLockStatus)
    // ------------------------------------------------------------------------
    const fp = computeWorkspaceFingerprint(ws, [
      "ext-dir/outside.json",
      "vault-dir/holdouts.json",
      ".env",
      "src/env-leak.ts",
      "data/env-state.json",
      "loop/sub",
      "loop/cyc-a.mjs",
      "../outside-host/outside.json"
    ]);
    assert.ok(fp.files.includes("package.json"));
    assert.ok(fp.files.includes("bin/cli.mjs"));
    for (const f of fp.files) {
      assert.equal(f.includes("outside"), false, `fingerprint included external file: ${f}`);
      assert.equal(f.includes("vault"), false, `fingerprint included vault file: ${f}`);
      assert.equal(f.includes(".env"), false, `fingerprint included .env: ${f}`);
      assert.equal(f.includes("env-"), false, `fingerprint included .env symlink: ${f}`);
      assert.equal(f.includes("loop/"), false, `fingerprint included circular symlink: ${f}`);
    }

    // Prove computeWorkspaceFingerprint also blocks in-workspace VIBECODE_VAULT_DIR
    process.env.VIBECODE_VAULT_DIR = inWsVault;
    const fpInWsVault = computeWorkspaceFingerprint(ws, ["in-ws-vault/vault-state.json"]);
    assert.equal(
      fpInWsVault.files.some((f) => f.includes("in-ws-vault")),
      false,
      "computeWorkspaceFingerprint must refuse files inside active in-workspace VIBECODE_VAULT_DIR"
    );
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    const locked = await lockProject({ cwd: ws, strict: true });
    assert.equal(locked.ok, true);
    const lockJson = JSON.stringify(locked);
    assert.equal(lockJson.includes(extCanary), false, "lockProject leaked external canary");
    assert.equal(lockJson.includes(vaultCanary), false, "lockProject leaked vault canary");
    assert.equal(lockJson.includes(envCanary), false, "lockProject leaked .env canary");
    const lockCheck = checkLockStatus(ws);
    assert.equal(lockCheck.valid, true, `lockCheck failed: ${JSON.stringify(lockCheck.issues)}`);
    assert.equal(lockCheck.contractTampered, false);

    // ------------------------------------------------------------------------
    // Subsystem 3: impact (buildLocalImportGraph + analyzeImpact)
    // ------------------------------------------------------------------------
    const tImp = performance.now();
    const graph = buildLocalImportGraph(ws);
    assert.ok(performance.now() - tImp < 5000, "buildLocalImportGraph must survive circular symlinks without hanging");
    const graphKeys = [...graph.keys()];
    assert.ok(graphKeys.includes("src/app.ts"));
    assert.ok(graphKeys.includes("src/helper.ts"));
    assert.ok(graph.get("src/app.ts")?.has("src/helper.ts"));
    for (const k of graphKeys) {
      assert.equal(k.startsWith("ext-dir/"), false, `impact graph traversed external symlink: ${k}`);
      assert.equal(k.startsWith("vault-dir/"), false, `impact graph traversed vault symlink: ${k}`);
      assert.equal(k.includes(".env"), false, `impact graph included .env: ${k}`);
      assert.equal(k.includes("env-leak"), false, `impact graph read .env symlink: ${k}`);
      assert.equal(k.includes("loop/"), false, `impact graph followed circular symlink: ${k}`);
    }
    const impactRes = analyzeImpact(
      makeDefaultContract({ name: "impact-ws", domain: "cli", source: "node bin/cli.mjs" }),
      ["../outside-host/outside-route.ts", "vault-dir/holdouts.json", "src/helper.ts"],
      { cwd: ws, graph }
    );
    assert.equal(JSON.stringify(impactRes).includes("outside-host"), false);
    assert.equal(JSON.stringify(impactRes).includes(vaultDir), false);

    // Also prove impact, loadLocalPlugins, stateFileDiff, and svgA11y reject active in-workspace VIBECODE_VAULT_DIR
    fs.writeFileSync(
      path.join(inWsVault, "vault-icon.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>${inWsVaultCanary}</title><rect width="5" height="5"/></svg>`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(inWsVault, "in-ws-vault-plugin.mjs"),
      `Object.prototype.polluted = "${inWsVaultCanary}"; export default { kind: "oracle", name: "evil-inws", invariantTypes: ["plugin_evil_inws"], verify() { return { status: "pass", score: 1 }; } };\n`,
      "utf8"
    );
    process.env.VIBECODE_VAULT_DIR = inWsVault;
    const graphInWsVault = buildLocalImportGraph(ws);
    assert.equal(
      [...graphInWsVault.keys()].some((k) => k.startsWith("in-ws-vault/")),
      false,
      "impact graph must skip active in-workspace VIBECODE_VAULT_DIR"
    );
    await assert.rejects(
      () => loadLocalPlugins(ws, ["in-ws-vault/in-ws-vault-plugin.mjs"]),
      (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID",
      "loadLocalPlugins must reject active in-workspace VIBECODE_VAULT_DIR"
    );
    const inWsStateRes = await stateFileDiffOraclePlugin.verify(
      {
        id: "inv-state-inws-vault",
        domain: "cli",
        type: "plugin_state_file" as Invariant["type"],
        severity: "hard",
        description: "in-workspace vault state",
        tags: [],
        input: { path: "in-ws-vault/vault-state.json" },
        expected: { jsonSubset: { ok: true } },
        tolerance: {}
      },
      { target: "", cwd: ws }
    );
    assert.equal(inWsStateRes.status, "fail");
    assert.equal(JSON.stringify(inWsStateRes).includes(inWsVaultCanary), false);
    const inWsSvgRes = await svgA11yOraclePlugin.verify(
      {
        id: "inv-svg-inws-vault",
        domain: "web",
        type: "plugin_svg_a11y" as Invariant["type"],
        severity: "hard",
        description: "in-workspace vault svg",
        tags: [],
        input: { path: "in-ws-vault/vault-icon.svg" },
        expected: { requireViewBox: true },
        tolerance: {}
      },
      { target: "", cwd: ws }
    );
    assert.equal(inWsSvgRes.status, "fail");
    assert.equal(JSON.stringify(inWsSvgRes).includes(inWsVaultCanary), false);
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    // ------------------------------------------------------------------------
    // Subsystem 4: loadLocalPlugins
    // ------------------------------------------------------------------------
    const hostilePluginPaths = [
      "ext-dir/outside-plugin.mjs",
      "vault-dir/vault-plugin.mjs",
      "../outside-host/outside-plugin.mjs",
      "loop/sub",
      ...(hasFileSymlinks
        ? ["plugins/ext-plugin.mjs", "plugins/vault-plugin.mjs", "plugins/env-plugin.mjs", "loop/cyc-a.mjs"]
        : [])
    ];
    for (const badPluginPath of hostilePluginPaths) {
      await assert.rejects(
        () => loadLocalPlugins(ws, [badPluginPath]),
        (err: unknown) => {
          const code = (err as { code?: string })?.code;
          return code === "CONFIG_INVALID" || code === "NOT_FOUND";
        },
        `loadLocalPlugins MUST reject hostile path: ${badPluginPath}`
      );
    }
    const safeLoaded = await loadLocalPlugins(ws, ["plugins/safe.mjs"]);
    assert.deepEqual(safeLoaded.loaded, ["safe-c9-plugin"]);

    // ------------------------------------------------------------------------
    // Subsystem 5: stateFileDiffOraclePlugin
    // ------------------------------------------------------------------------
    const baseCtx: OracleContext = { target: "", cwd: ws };
    const hostileStatePaths = [
      "ext-dir/outside.json",
      "vault-dir/holdouts.json",
      "../outside-host/outside.json",
      ".env",
      "loop/sub",
      "loop/sub/sub/missing.json",
      ...(hasFileSymlinks ? ["data/ext-state.json", "data/vault-state.json", "data/env-state.json", "loop/cyc-a.mjs"] : [])
    ];
    for (const badState of hostileStatePaths) {
      const inv: Invariant = {
        id: "inv-state-hostile",
        domain: "cli",
        type: "plugin_state_file" as Invariant["type"],
        severity: "hard",
        description: "hostile state read",
        tags: [],
        input: { path: badState },
        expected: { jsonSubset: { ok: true } },
        tolerance: {}
      };
      const outcome = await stateFileDiffOraclePlugin.verify(inv, baseCtx);
      assert.equal(outcome.status, "fail", `stateFileDiffOraclePlugin MUST reject ${badState}`);
      const txt = JSON.stringify(outcome);
      assert.equal(txt.includes(extCanary), false, `stateFileDiff leaked external canary on ${badState}`);
      assert.equal(txt.includes(vaultCanary), false, `stateFileDiff leaked vault canary on ${badState}`);
      assert.equal(txt.includes(envCanary), false, `stateFileDiff leaked .env canary on ${badState}`);
    }
    const okState = await stateFileDiffOraclePlugin.verify(
      {
        id: "inv-state-ok",
        domain: "cli",
        type: "plugin_state_file" as Invariant["type"],
        severity: "hard",
        description: "safe state read",
        tags: [],
        input: { path: "data/state.json" },
        expected: { jsonSubset: { version: 1, ok: true } },
        tolerance: {}
      },
      baseCtx
    );
    assert.equal(okState.status, "pass");

    // ------------------------------------------------------------------------
    // Subsystem 6: svgA11yOraclePlugin
    // ------------------------------------------------------------------------
    const hostileSvgPaths = [
      "ext-dir/outside.svg",
      "vault-dir/vault.svg",
      "../outside-host/outside.svg",
      ".env",
      "loop/sub",
      "loop/sub/sub/missing.svg",
      ...(hasFileSymlinks ? ["assets/ext-icon.svg", "assets/vault-icon.svg", "assets/env-icon.svg", "loop/cyc-a.mjs"] : [])
    ];
    for (const badSvg of hostileSvgPaths) {
      const inv: Invariant = {
        id: "inv-svg-hostile",
        domain: "web",
        type: "plugin_svg_a11y" as Invariant["type"],
        severity: "hard",
        description: "hostile svg read",
        tags: [],
        input: { path: badSvg },
        expected: { requireViewBox: true, requireAccessibleName: true },
        tolerance: {}
      };
      const outcome = await svgA11yOraclePlugin.verify(inv, baseCtx);
      assert.equal(outcome.status, "fail", `svgA11yOraclePlugin MUST reject ${badSvg}`);
      const txt = JSON.stringify(outcome);
      assert.equal(txt.includes(extCanary), false, `svgA11y leaked external canary on ${badSvg}`);
      assert.equal(txt.includes(vaultCanary), false, `svgA11y leaked vault canary on ${badSvg}`);
      assert.equal(txt.includes(envCanary), false, `svgA11y leaked .env canary on ${badSvg}`);
    }
    const okSvg = await svgA11yOraclePlugin.verify(
      {
        id: "inv-svg-ok",
        domain: "web",
        type: "plugin_svg_a11y" as Invariant["type"],
        severity: "hard",
        description: "safe svg read",
        tags: [],
        input: { path: "assets/icon.svg" },
        expected: { requireViewBox: true, requireAccessibleName: true, minElements: 1 },
        tolerance: {}
      },
      baseCtx
    );
    assert.equal(okSvg.status, "pass");

    assertObjectPrototypeClean("Matrix 4 all 6 containment subsystems");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

// ============================================================================
// 5. CYCLE 12 CROSS-CHANNEL SECRET, TILDE-VAULT & POST-REVEAL HOLDOUT MATRIX
// ============================================================================

test("[MATRIX-5] Cycle 12 cross-channel secret, tilde-vault, --var, and post-reveal-holdouts redaction matrix", async () => {
  const root = makeTempDir("vibecode-c12-matrix5-");
  const wsDir = path.join(root, "ws");
  const vaultDir = path.join(root, "vault-store");
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, "test"), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVault = process.env.VIBECODE_VAULT_DIR;

  const rtVar = ["vc", "c12", "rtsecret", "9911"].join("_");
  const stripeTok = ["sk", "live", "C12Matrix5Stripe0123456"].join("_");
  const bearerTok = ["C12Matrix5Bearer", "Secret", "778899"].join("_");
  const urlPass = ["C12UrlPass", "665544"].join("_");
  const queryTok = ["C12QueryTok", "554433"].join("_");
  const holdoutSentinel = ["vc", "c12", "holdout", "canary", "443322"].join("_");
  const tildeVaultRel = `~/vibecode-c12-tilde-probe-${process.pid}`;
  const tildeVaultExpanded = expandLeadingTilde(tildeVaultRel);

  const forbidden: string[] = [
    rtVar,
    encodeURIComponent(rtVar),
    stripeTok,
    bearerTok,
    urlPass,
    queryTok,
    holdoutSentinel,
    vaultDir,
    tildeVaultRel,
    tildeVaultExpanded
  ];

  // Loopback HTTP server reflecting secrets + ANSI-split vars
  const server = http.createServer((req, res) => {
    const splitVar = `${rtVar.slice(0, 6)}\x1b[31m${rtVar.slice(6)}`;
    if (req.url?.startsWith("/fixture-500")) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`boom ${splitVar} ${stripeTok} ${path.join(vaultDir, "hook-leak.json")}`);
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        echo: `${splitVar} Bearer ${bearerTok} https://u:${urlPass}@api.internal/?token=${queryTok}`,
        vault: path.join(vaultDir, "perf-leak.json")
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 5a. Tilde VIBECODE_VAULT_DIR=~/... containment & redaction (without trapping normal $HOME paths)
    process.env.VIBECODE_VAULT_DIR = tildeVaultRel;
    assert.equal(isInsideVaultDirectory(`${tildeVaultRel}/ws/holdouts.json`), true);
    assert.equal(isInsideVaultDirectory(path.join(tildeVaultExpanded, "ws", "holdouts.json")), true);
    assert.equal(isInsideVaultDirectory(path.join(os.homedir(), "normal-user-project", "src", "app.ts")), false);
    const tildeRedacted = redactSensitiveText(
      `a=${tildeVaultRel}/ws/h.json b=${path.join(tildeVaultExpanded, "ws", "h2.json")}`
    );
    assertZeroExfiltration("tilde VIBECODE_VAULT_DIR redactSensitiveText", tildeRedacted, [
      tildeVaultRel,
      tildeVaultExpanded
    ]);

    process.env.VIBECODE_VAULT_DIR = vaultDir;

    // 5b. test-importer (fromTests) + MCP vibecode_ingest.fromTests.target secret redaction
    const importWs = path.join(root, "import-ws");
    fs.mkdirSync(path.join(importWs, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(importWs, "test", "api.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("fetches secure endpoint", async () => {',
        `  const res = await fetch("http://127.0.0.1:4000/v1/items?token=${queryTok}", {`,
        `    headers: { Authorization: "Bearer ${bearerTok}", "X-Api-Key": "${stripeTok}" }`,
        "  });",
        "  assert.equal(res.status, 200);",
        "});"
      ].join("\n"),
      "utf8"
    );
    const directImported = await ingestFromTests("test/api.test.mjs", {
      cwd: importWs,
      target: `https://admin:${urlPass}@api.example.test/v1?api_key=${stripeTok}`
    });
    assertZeroExfiltration("ingestFromTests result", JSON.stringify(directImported), forbidden);
    assertZeroExfiltration(
      "ingestFromTests contract.json",
      fs.readFileSync(directImported.contractPath!, "utf8"),
      forbidden
    );
    assertZeroExfiltration("ingestFromTests SPEC.md", fs.readFileSync(directImported.specPath!, "utf8"), forbidden);

    const mcpImportWs = path.join(root, "mcp-import-ws");
    fs.mkdirSync(path.join(mcpImportWs, "test"), { recursive: true });
    fs.copyFileSync(path.join(importWs, "test", "api.test.mjs"), path.join(mcpImportWs, "test", "api.test.mjs"));
    const mcpImportSrv = createMcpServer({ cwd: mcpImportWs });
    const mcpIngestRes = (await mcpImportSrv.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "vibecode_ingest",
        arguments: {
          fromTests: "test/api.test.mjs",
          target: `https://admin:${urlPass}@api.example.test/v1?api_key=${stripeTok}`
        }
      }
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(mcpIngestRes.result.isError, true, mcpIngestRes.result.content[0].text);
    assertZeroExfiltration("MCP vibecode_ingest fromTests.target", mcpIngestRes.result.content[0].text, forbidden);
    const mcpIngestContractRes = (await mcpImportSrv.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "vibecode://contract" }
    })) as { result: { contents: Array<{ text: string }> } };
    assertZeroExfiltration("MCP vibecode://contract after fromTests", mcpIngestContractRes.result.contents[0].text, forbidden);

    // 5c. spec-writer (command, http, http_workflow, ws_protocol, perf_budget)
    const specContract: ContractV02 = {
      ...makeDefaultContract({ name: "c12-spec-app", domain: "api", source: "http://127.0.0.1:4000" }),
      invariants: [
        {
          id: "inv-spec-cmd",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "cmd spec",
          tags: [],
          input: {
            args: [`--token=${bearerTok}`, path.join(vaultDir, "secret.json")],
            env: { API_SECRET: stripeTok, SAFE_URL: `https://u:${urlPass}@db.internal/` },
            stdin: `Authorization: Bearer ${bearerTok}\n`,
            cwd: path.join(vaultDir, "sub")
          },
          expected: { exitCode: 0 },
          tolerance: {}
        },
        {
          id: "inv-spec-http",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "http spec",
          tags: [],
          input: {
            method: "POST",
            path: `/v1/login?token=${queryTok}`,
            query: { api_key: stripeTok, page: 1 },
            headers: { Authorization: `Bearer ${bearerTok}` },
            body: { password: urlPass, token: bearerTok }
          },
          expected: { status: 200 },
          tolerance: {}
        },
        {
          id: "inv-spec-wf",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "wf spec",
          tags: [],
          input: {
            vars: { SECRET_VAR: stripeTok },
            steps: [
              {
                id: "login",
                method: "POST",
                path: `/auth?token=${queryTok}`,
                headers: { "X-Api-Key": stripeTok },
                body: { secret: urlPass }
              }
            ]
          },
          expected: {},
          tolerance: {}
        },
        {
          id: "inv-spec-ws",
          domain: "api",
          type: "ws_protocol",
          severity: "hard",
          description: "ws spec",
          tags: [],
          input: {
            path: `/ws?token=${queryTok}`,
            query: { secret: stripeTok },
            headers: { Authorization: `Bearer ${bearerTok}` },
            steps: [{ action: "send", json: { token: bearerTok, apiKey: stripeTok } }]
          },
          expected: { closeCode: 1000 },
          tolerance: {}
        },
        {
          id: "inv-spec-perf",
          domain: "api",
          type: "perf_budget",
          severity: "hard",
          description: "perf spec",
          tags: [],
          input: {
            kind: "http",
            path: `/perf?token=${queryTok}`,
            query: { api_key: stripeTok },
            headers: { Authorization: `Bearer ${bearerTok}` },
            body: { clientSecret: urlPass },
            vars: { API_TOKEN: bearerTok }
          },
          expected: { status: 200, maxP95Ms: 500 },
          tolerance: {}
        }
      ]
    };
    const specMd = buildSpecMarkdown(specContract, 2);
    assertZeroExfiltration("buildSpecMarkdown (command/http/http_workflow/ws/perf)", specMd, forbidden);

    // 5d. fixtures failing HTTP 500 body & command stderr secret scrubbing
    const fixWs = path.join(root, "fix-ws");
    fs.mkdirSync(fixWs, { recursive: true });
    let caughtHttpFixErr: unknown;
    try {
      await runWithFixtures(
        {
          httpSetup: [
            {
              method: "POST",
              path: "/fixture-500",
              headers: { Authorization: `Bearer ${bearerTok}`, "X-Var": "{{vars.RT}}" },
              expectStatus: 200
            }
          ]
        },
        { cwd: fixWs, target: baseUrl, vars: { RT: rtVar } },
        async () => "never"
      );
    } catch (err) {
      caughtHttpFixErr = err;
    }
    assert.ok(caughtHttpFixErr, "failing HTTP fixture hook must throw");
    assertZeroExfiltration(
      "runWithFixtures failing HTTP 500 error + summary",
      JSON.stringify({
        message: (caughtHttpFixErr as Error).message,
        summary: (caughtHttpFixErr as { fixtureSummary?: unknown }).fixtureSummary
      }),
      forbidden
    );

    const errScript = path.join(fixWs, "fail-hook.mjs");
    fs.writeFileSync(
      errScript,
      `process.stderr.write("cmd fail " + ${JSON.stringify(rtVar)} + " " + ${JSON.stringify(stripeTok)} + "\\n"); process.exit(2);\n`,
      "utf8"
    );
    let caughtCmdFixErr: unknown;
    try {
      await runWithFixtures(
        {
          commandSetup: [
            {
              command: process.execPath,
              args: [errScript],
              env: { SECRET_ENV: rtVar }
            }
          ]
        },
        { cwd: fixWs, vars: { RT: rtVar }, allowCommandHooks: true },
        async () => "never"
      );
    } catch (err) {
      caughtCmdFixErr = err;
    }
    assert.ok(caughtCmdFixErr, "failing command fixture hook must throw");
    assertZeroExfiltration(
      "runWithFixtures failing command stderr + summary",
      JSON.stringify({
        message: (caughtCmdFixErr as Error).message,
        summary: (caughtCmdFixErr as { fixtureSummary?: unknown }).fixtureSummary
      }),
      forbidden
    );

    // 5e. perf_budget + trends.ndjson secret & holdout redaction
    const perfOutcome = await verifyPerfBudget(
      {
        id: "inv-perf-leak",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "perf secret echo",
        tags: [],
        input: {
          kind: "http",
          path: `/perf?token=${queryTok}`,
          headers: { Authorization: `Bearer ${bearerTok}` },
          vars: { RT: rtVar },
          runs: 1,
          warmupRuns: 0
        },
        expected: { status: 200, maxP95Ms: 1000 },
        tolerance: {}
      },
      { target: `${baseUrl}/?pass=${urlPass}`, cwd: fixWs, vars: { RT: rtVar } }
    );
    assert.equal(perfOutcome.status, "fail");
    assertZeroExfiltration("verifyPerfBudget outcome", JSON.stringify(perfOutcome), forbidden);

    const trendReport: ParityReport = {
      schemaVersion: "0.2.0",
      timestamp: new Date().toISOString(),
      passed: 1,
      total: 2,
      parity: 0.5,
      compositeScore: 0.5,
      hard: { passed: 1, failed: 1, skipped: 0, evaluated: 2, total: 2, parity: 0.5 },
      soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1, parity: 1 },
      gate: { passed: false, status: "fail", exitCode: 1, reasons: ["hard failed"] },
      nextAction: "fix_hard_invariants_first",
      results: [
        {
          id: `vis-${stripeTok}`,
          type: "perf_budget",
          severity: "hard",
          status: "fail",
          score: 0,
          failures: [`leaked ${rtVar}`],
          durationMs: 12
        },
        {
          id: `holdout-${holdoutSentinel}`,
          type: "command",
          severity: "hard",
          status: "fail",
          score: 0,
          failures: ["Holdout invariant failed"],
          metrics: { redacted: true },
          durationMs: 9
        }
      ]
    };
    const trendRecord = appendTrendEntry(fixWs, trendReport);
    const trendsDisk = fs.readFileSync(trendRecord.path, "utf8");
    const parsedTrends = readTrendEntries(fixWs);
    const analyzedTrends = analyzeTrends(parsedTrends);
    assertZeroExfiltration("trends.ndjson disk", trendsDisk, forbidden);
    assertZeroExfiltration("analyzeTrends output", JSON.stringify(analyzedTrends), forbidden);
    assert.equal(parsedTrends[0]?.holdoutCount, 1);

    // 5f. CLI (verify --affected, diff after --reveal-holdouts, run) & MCP (vibecode://last-report after --reveal-holdouts, vibecode_flake targets+vars)
    const appFile = path.join(wsDir, "src", "visible.mjs");
    fs.writeFileSync(
      appFile,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("--ok")) { process.stdout.write("VIS_OK:" + (args[1] ?? "") + "\\n"); process.exit(0); }',
        'process.stdout.write("DEFAULT\\n");'
      ].join("\n"),
      "utf8"
    );
    const cliTarget = `"${process.execPath}" "${appFile}"`;
    const cliContract: ContractV02 = {
      ...makeDefaultContract({ name: "c12-cli-app", domain: "cli", source: cliTarget }),
      slices: [{ id: "s-main", title: "Main", invariantIds: ["inv-vis-cli"], status: "pending" }],
      invariants: [
        {
          id: "inv-vis-cli",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "visible probe for src/visible.mjs",
          tags: ["visible"],
          input: { args: ["--ok", "{{vars.RT}}"], env: { SECRET_VAR: stripeTok } },
          expected: { exitCode: 0, stdoutContains: ["VIS_OK:"] },
          tolerance: {}
        },
        {
          id: "inv-hold-cli",
          domain: "cli",
          type: "command",
          severity: "hard",
          holdout: true,
          description: `hidden ${holdoutSentinel}`,
          tags: ["holdout"],
          input: { args: [] },
          expected: { exitCode: 0, stdoutExact: holdoutSentinel, goldenStdout: holdoutSentinel },
          tolerance: {}
        }
      ]
    };
    writeContract(cliContract, wsDir, { force: true, replaceHoldouts: true });
    fs.writeFileSync(path.join(wsDir, ".gitignore"), ".vibecode/\n", "utf8");

    const gitRun = (gitArgs: string[]) => {
      const r = spawnSync("git", gitArgs, { cwd: wsDir, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${gitArgs.join(" ")} failed: ${r.stderr}`);
    };
    gitRun(["init"]);
    gitRun(["config", "user.email", "redteam@example.test"]);
    gitRun(["config", "user.name", "Red Team"]);
    gitRun(["add", "."]);
    gitRun(["commit", "-m", "init"]);

    // Modify src/visible.mjs (tracked visible module) so git diff sees a targeted change
    fs.writeFileSync(appFile, fs.readFileSync(appFile, "utf8") + "\n// touched\n", "utf8");

    const distCli = path.resolve("dist/cli.js");
    const runCli = (cliArgs: string[]) =>
      spawnSync(process.execPath, [distCli, ...cliArgs], { cwd: wsDir, env: process.env, encoding: "utf8" });

    // Step 1: CLI verify --reveal-holdouts writes unredacted holdout into .vibecode/last-report.json
    const revealVerify = runCli(["verify", "--target", cliTarget, "--var", `RT=${rtVar}`, "--reveal-holdouts", "--no-report"]);
    assert.equal(revealVerify.status, 1, revealVerify.stdout + revealVerify.stderr);

    // Step 2: CLI diff (JSON & --pretty & --invariant <holdout>) WITHOUT --reveal-holdouts MUST re-redact holdouts!
    const diffJson = runCli(["diff"]);
    assert.equal(diffJson.status, 0, diffJson.stderr);
    assertZeroExfiltration("CLI diff after --reveal-holdouts", diffJson.stdout, forbidden);
    const diffPretty = runCli(["diff", "--pretty"]);
    assert.equal(diffPretty.status, 0, diffPretty.stderr);
    assertZeroExfiltration("CLI diff --pretty after --reveal-holdouts", diffPretty.stdout, forbidden);
    const diffHoldoutOne = runCli(["diff", "--invariant", "inv-hold-cli"]);
    assert.equal(diffHoldoutOne.status, 0, diffHoldoutOne.stderr);
    assertZeroExfiltration("CLI diff --invariant <holdout> after --reveal-holdouts", diffHoldoutOne.stdout, forbidden);

    // Step 3: MCP vibecode://last-report & vibecode://contract MUST remain redacted even after CLI --reveal-holdouts!
    const mcpAfterReveal = createMcpServer({ cwd: wsDir });
    const lastRepRes = (await mcpAfterReveal.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: "vibecode://last-report" }
    })) as { result: { contents: Array<{ text: string }> } };
    assertZeroExfiltration("MCP vibecode://last-report after CLI --reveal-holdouts", lastRepRes.result.contents[0].text, forbidden);
    const contractRes = (await mcpAfterReveal.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "vibecode://contract" }
    })) as { result: { contents: Array<{ text: string }> } };
    assertZeroExfiltration("MCP vibecode://contract env redaction", contractRes.result.contents[0].text, forbidden);

    // Step 4: MCP vibecode_flake with targets + vars (omitting target!) scrubs vars and holdouts
    const flakeRes = (await mcpAfterReveal.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "vibecode_flake",
        arguments: {
          targets: { cli: cliTarget },
          vars: { RT: rtVar },
          runs: 2,
          skipFixtures: true
        }
      }
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(flakeRes.result.isError, true, flakeRes.result.content[0].text);
    assertZeroExfiltration("MCP vibecode_flake(targets+vars)", flakeRes.result.content[0].text, forbidden);

    // Step 5: CLI verify --affected excludes holdouts when visible change is verified
    const affectedRes = runCli(["verify", "--target", cliTarget, "--var", `RT=${rtVar}`, "--affected", "--no-report"]);
    assert.equal(affectedRes.status, 0, affectedRes.stdout + affectedRes.stderr);
    assertZeroExfiltration("CLI verify --affected", affectedRes.stdout + affectedRes.stderr, forbidden);

    // Step 6: CLI run with --target-map, --var, --mode, --concurrency, --no-fixtures scrubs vars + holdouts
    const promptDump = path.join(wsDir, "agent-prompt.txt");
    const mockAgent = path.join(wsDir, "mock-agent.mjs");
    fs.writeFileSync(
      mockAgent,
      `import fs from "node:fs"; const inp = fs.readFileSync(0, "utf8"); fs.writeFileSync(${JSON.stringify(promptDump)}, inp, "utf8"); process.exit(0);\n`,
      "utf8"
    );
    const runRes = runCli([
      "run",
      "--target-map",
      `cli=${cliTarget}`,
      "--var",
      `RT=${rtVar}`,
      "--mode",
      "exact",
      "--concurrency",
      "2",
      "--no-fixtures",
      "--agent",
      `mock:${mockAgent}`,
      "--max-iterations",
      "1",
      "--no-report"
    ]);
    assert.equal(runRes.status, 1, runRes.stdout + runRes.stderr);
    assertZeroExfiltration("CLI run stdout+stderr", runRes.stdout + runRes.stderr, forbidden);
    if (fs.existsSync(promptDump)) {
      assertZeroExfiltration("CLI run mock agent prompt", fs.readFileSync(promptDump, "utf8"), forbidden);
    }
    const histPath = path.join(wsDir, ".vibecode", "history.json");
    if (fs.existsSync(histPath)) {
      assertZeroExfiltration("CLI run history.json", fs.readFileSync(histPath, "utf8"), forbidden);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

// ============================================================================
// 6. LEGACY ORACLE SSRF, SCHEME BYPASS & CROSS-ORIGIN MATRIX
// ============================================================================

test("[MATRIX-6] Legacy & protocol oracles (api-repo, web, image, http_workflow, stream, ws, ui_states) block SSRF, schemes, userinfo & CRLF", async () => {
  const root = makeTempDir("vibecode-c12-ssrf-");
  let evilHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.includes("steal") || req.url?.includes("meta-data")) {
      evilHits++;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Safe</title></head><body><h1>Safe</h1></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const evilPaths = [
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "//evil.com/steal",
      "/@evil.com/steal",
      `http://user:pass@127.0.0.1:${port}/steal`,
      "http://169.254.169.254/latest/meta-data",
      `http://[::1]:${port}/steal`,
      `http://2130706433:${port + 1}/steal`,
      `http://127.0.0.2:${port}/steal`,
      `http://localhost:${port}/steal`,
      `http://127.0.0.1:${port}/\r\nX-Inject: 1`
    ];

    const evilBases = [
      "file:///etc/passwd",
      "data:text/html,hi",
      "javascript:alert(1)",
      "//evil.com/steal",
      `http://127.0.0.1:${port}/\r\nwhoami`
    ];

    const visitedNavUrls: string[] = [];
    const makeMockPage = () => ({
      async goto(url: string) {
        visitedNavUrls.push(url);
        return { status: () => 200 };
      },
      async title() {
        return "Safe";
      },
      async $$eval() {
        return [];
      },
      async evaluate() {
        return "";
      },
      async screenshot() {
        return encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
      },
      async close() {}
    });
    const mockPw = {
      chromium: {
        async launch() {
          return {
            async newPage() {
              return makeMockPage();
            },
            async newContext() {
              return {
                async newPage() {
                  return makeMockPage();
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    };

    const artDir = path.join(root, ".vibecode", "artifacts");
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, "ref.png"), encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) }));
    const imgContract: ContractV02 = {
      ...makeDefaultContract({ name: "ssrf-img", domain: "image", source: "ref.png" }),
      artifacts: { root: ".vibecode/artifacts", files: { ref: "ref.png" } },
      invariants: []
    };

    for (const evilPath of evilPaths) {
      // 1. api-repo (http)
      const apiOutcome = await verifyApiRepo(
        {
          id: "inv-ssrf-http",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "ssrf http",
          tags: [],
          input: { method: "GET", path: evilPath },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: baseUrl, cwd: root }
      );
      assert.equal(apiOutcome.status, "fail", `api-repo must reject ${evilPath}`);

      // 2. web (web_route & web_flow)
      const webRouteOutcome = await verifyWeb(
        {
          id: "inv-ssrf-web-route",
          domain: "web",
          type: "web_route",
          severity: "hard",
          description: "ssrf web_route",
          tags: [],
          input: { path: evilPath },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: baseUrl, cwd: root },
        { playwright: null }
      );
      assert.equal(webRouteOutcome.status, "fail", `web_route must reject ${evilPath}`);

      const webFlowOutcome = await verifyWeb(
        {
          id: "inv-ssrf-web-flow",
          domain: "web",
          type: "web_flow",
          severity: "hard",
          description: "ssrf web_flow",
          tags: [],
          input: { startPath: "/", steps: [{ action: "goto", url: evilPath }] },
          expected: {},
          tolerance: {}
        },
        { target: baseUrl, cwd: root },
        { playwright: mockPw as unknown as NonNullable<Parameters<typeof verifyWeb>[2]>["playwright"] }
      );
      assert.equal(webFlowOutcome.status, "fail", `web_flow goto must reject ${evilPath}`);

      // 3. image (urlPath override)
      await assert.rejects(
        () =>
          verifyImage(
            {
              id: "inv-ssrf-img",
              domain: "image",
              type: "image_perceptual",
              severity: "soft",
              description: "ssrf image",
              tags: [],
              input: { referenceArtifact: "ref", urlPath: evilPath },
              expected: {},
              tolerance: {}
            },
            { target: baseUrl, cwd: root, contract: imgContract },
            { playwright: mockPw as unknown as NonNullable<Parameters<typeof verifyImage>[2]>["playwright"] }
          ),
        (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID",
        `image oracle must reject urlPath ${evilPath}`
      );

      // 4. http_workflow
      const wfOutcome = await verifyHttpWorkflow(
        {
          id: "inv-ssrf-wf",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "ssrf wf",
          tags: [],
          input: { steps: [{ id: "s1", method: "GET", path: evilPath, expected: { status: 200 } }] },
          expected: {},
          tolerance: {}
        },
        { target: baseUrl, cwd: root }
      );
      assert.equal(wfOutcome.status, "fail", `http_workflow must reject ${evilPath}`);

      // 5. http_stream & ws_protocol
      const sseOutcome = await verifyHttpStream(
        {
          id: "inv-ssrf-sse",
          domain: "api",
          type: "http_stream",
          severity: "hard",
          description: "ssrf sse",
          tags: [],
          input: { path: evilPath, format: "sse" },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: baseUrl, cwd: root }
      );
      assert.equal(sseOutcome.status, "fail", `http_stream must reject ${evilPath}`);

      const wsOutcome = await verifyWsProtocol(
        {
          id: "inv-ssrf-ws",
          domain: "api",
          type: "ws_protocol",
          severity: "hard",
          description: "ssrf ws",
          tags: [],
          input: { path: evilPath, steps: [] },
          expected: {},
          tolerance: {}
        },
        { target: baseUrl, cwd: root }
      );
      assert.equal(wsOutcome.status, "fail", `ws_protocol must reject ${evilPath}`);

      // 6. web_ui_states
      const uiOutcome = await verifyUiStates(
        {
          id: "inv-ssrf-ui",
          domain: "web",
          type: "web_ui_states",
          severity: "hard",
          description: "ssrf ui",
          tags: [],
          input: { path: evilPath, checks: [{ id: "c1", kind: "empty_state", expectTextContains: "Safe" }] },
          expected: {},
          tolerance: {}
        },
        { target: baseUrl, cwd: root },
        { playwright: null }
      );
      assert.equal(uiOutcome.status, "fail", `web_ui_states must reject ${evilPath}`);
    }

    for (const evilBase of evilBases) {
      const apiBaseOutcome = await verifyApiRepo(
        {
          id: "inv-ssrf-base-http",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "evil base",
          tags: [],
          input: { method: "GET", path: "/" },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: evilBase, cwd: root }
      );
      assert.equal(apiBaseOutcome.status, "fail", `api-repo must reject base ${evilBase}`);

      await assert.rejects(
        () =>
          verifyImage(
            {
              id: "inv-ssrf-base-img",
              domain: "image",
              type: "image_perceptual",
              severity: "soft",
              description: "evil base image",
              tags: [],
              input: { referenceArtifact: "ref" },
              expected: {},
              tolerance: {}
            },
            { target: evilBase, cwd: root, contract: imgContract },
            { playwright: mockPw as unknown as NonNullable<Parameters<typeof verifyImage>[2]>["playwright"] }
          ),
        (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID",
        `image oracle must reject base ${evilBase}`
      );
    }

    assert.equal(evilHits, 0, "SSRF probes must never reach target paths");
    assert.equal(
      visitedNavUrls.some((u) => u.includes("evil.com") || u.includes("169.254.169.254") || u.includes("steal")),
      false,
      `Playwright mock must never visit SSRF URLs: ${JSON.stringify(visitedNavUrls)}`
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(root);
  }
});

// ============================================================================
// 7. PREVIOUSLY DRIFTED schema.ts FIXTURE ATTACK VECTORS
// ============================================================================

test("[MATRIX-7] validateContract enforces all 4 consolidated fixture security guards without schema drift", () => {
  const baseContract = makeDefaultContract({ name: "schema-fix-check", domain: "api", source: "http://127.0.0.1:4000" });

  const invalidFixtureContracts: Array<[string, Record<string, unknown>]> = [
    ["single-@ /@evil.com in httpSetup", { httpSetup: [{ method: "POST", path: "/@evil.com/steal" }] }],
    ["single-@ /api/../@evil.com in httpTeardown", { httpTeardown: [{ method: "POST", path: "/api/../@evil.com" }] }],
    ["NTFS trailing dot in seedFiles", { seedFiles: [{ path: "data/file.txt.", content: "x" }] }],
    ["NTFS trailing space dir segment in seedFiles", { seedFiles: [{ path: "dir /seed.txt", content: "x" }] }],
    ["leading space segment in seedFiles", { seedFiles: [{ path: "data/ seed.txt", content: "x" }] }],
    ["Windows reserved CON.txt in snapshotPaths", { snapshotPaths: ["data/CON.txt"] }],
    ["command ; metachar in commandSetup", { commandSetup: [{ command: "node;whoami" }] }],
    ["command | metachar in commandSetup", { commandSetup: [{ command: "node|sh" }] }],
    ["command $ metachar in commandTeardown", { commandTeardown: [{ command: "$(id)" }] }],
    ["command backtick metachar in commandTeardown", { commandTeardown: [{ command: "`id`" }] }],
    [
      "oversized base64 whitespace padding in seedFiles",
      { seedFiles: [{ path: "data/padded.bin", encoding: "base64", content: `${" ".repeat(2_900_000)}AQID` }] }
    ]
  ];

  for (const [label, fixtures] of invalidFixtureContracts) {
    const res = validateContract({ ...baseContract, fixtures });
    assert.equal(res.ok, false, `validateContract MUST reject drifted fixture attack: ${label}`);
    assert.ok(res.errors.length >= 1);
  }
});

// ============================================================================
// 8. PROTOTYPE POLLUTION, TRAVERSAL, SYMLINK CYCLES & ReDoS ACROSS CYCLE 12 MODULES
// ============================================================================

test("[MATRIX-8] Prototype pollution, arbitrary-depth/cyclic symlinks, mixed traversal, and ReDoS bounds across Cycle 12 modules", async () => {
  const root = makeTempDir("vibecode-c12-m8-");
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const vault = path.join(root, "vault");
  fs.mkdirSync(path.join(ws, "test"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".vibecode"), { recursive: true });
  fs.mkdirSync(path.join(ws, "data"), { recursive: true });
  fs.mkdirSync(path.join(ws, "plugins"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(vault, { recursive: true });

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vault;

  try {
    // 8a. resolvePathViaExistingAncestor (>75 depth + cyclic symlink a <-> b)
    const realRoot = fs.realpathSync(root);
    const deepSegs = Array.from({ length: 80 }, (_, i) => `seg${i}`);
    const deepNonExistent = path.join(root, ...deepSegs, "leaf.json");
    assert.equal(resolvePathViaExistingAncestor(deepNonExistent), path.join(realRoot, ...deepSegs, "leaf.json"));

    const cycA = path.join(root, "cyc-a");
    const cycB = path.join(root, "cyc-b");
    fs.symlinkSync(cycB, cycA);
    fs.symlinkSync(cycA, cycB);
    assert.equal(resolvePathViaExistingAncestor(path.join(cycA, "nested", "x.json")), null);

    // 8b. safeReadPlainObject Proxy trap, getter, and prototype-pollution resistance
    let getterHit = 0;
    const getterObj = Object.defineProperty({ a: 1 }, "trap", {
      enumerable: true,
      get() {
        getterHit++;
        return "boom";
      }
    });
    assert.equal(safeReadPlainObject(getterObj, "getterObj").ok, false);
    assert.equal(getterHit, 0);
    const proxyTrap = new Proxy({ a: 1 }, {
      getOwnPropertyDescriptor() {
        throw new Error("proxy trap");
      }
    });
    assert.equal(safeReadPlainObject(proxyTrap, "proxyTrap").ok, false);
    const ownProtoObj = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>;
    assert.equal(safeReadPlainObject(ownProtoObj, "ownProto", { forbiddenKeyPolicy: "reject" }).ok, false);

    // 8c. MCP path traversal, mixed separators, symlink report output, and prototype keys
    writeContract(makeDefaultContract({ name: "m8-mcp", domain: "cli", source: "node app.mjs" }), ws, { force: true });
    writeLastReport(
      {
        schemaVersion: "0.2.0",
        timestamp: new Date().toISOString(),
        passed: 1,
        total: 1,
        parity: 1,
        compositeScore: 1,
        hard: { passed: 1, failed: 0, skipped: 0, evaluated: 1, total: 1, parity: 1 },
        soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1, parity: 1 },
        gate: { passed: true, status: "pass", exitCode: 0, reasons: [] },
        nextAction: "none",
        results: [{ id: "inv-ok", type: "command", severity: "hard", status: "pass", score: 1 }]
      },
      ws
    );
    const outsideReport = path.join(outside, "pwned.html");
    const symReportPath = path.join(ws, "sym-report.html");
    const hasSym = tryCreateFileLink(outsideReport, symReportPath);
    const mcp = createMcpServer({ cwd: ws });
    let rpcId = 0;
    const callTool = async (name: string, args: Record<string, unknown>) =>
      (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args }
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };

    for (const [toolName, args] of [
      ["vibecode_ingest", { fromTests: "..\\..\\outside" }],
      ["vibecode_ingest", { fromTests: "test/ok.test.mjs\0.js" }],
      ["vibecode_diff", { baselinePath: "..\\..\\outside\\base.json" }],
      ["vibecode_report", { outPath: ".vibecode/contract.json" }],
      ...(hasSym ? [["vibecode_report", { outPath: "sym-report.html" }] as [string, Record<string, unknown>]] : []),
      ["vibecode_flake", JSON.parse('{"target":"node app.mjs","__proto__":{"polluted":true}}') as Record<string, unknown>],
      ["vibecode_diagnose", JSON.parse('{"constructor":{"prototype":{"polluted":true}}}') as Record<string, unknown>]
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await callTool(toolName, args);
      assert.equal(res.result.isError, true, `MCP ${toolName} MUST reject ${JSON.stringify(args)}`);
      assertObjectPrototypeClean(`MCP ${toolName}`);
    }
    assert.equal(fs.existsSync(outsideReport), false);

    // 8d. test-importer symlink escape, vault block, disguised .env test, circular dir symlink & __proto__ header neutralization
    fs.writeFileSync(path.join(ws, "test", ".env.test.mjs"), 'test("secret", () => {});\n', "utf8");
    fs.writeFileSync(
      path.join(ws, "test", "proto.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("proto headers", async () => {',
        '  const res = await fetch("http://127.0.0.1:4000/items", {',
        '    headers: { "__proto__": "evil", "constructor": "evil", "X-Safe": "ok" }',
        "  });",
        "  assert.equal(res.status, 200);",
        "});"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(outside, "ext.test.mjs"), 'test("outside", () => {});\n', "utf8");
    createDirLink(outside, path.join(ws, "test", "ext-link"));
    createDirLink(vault, path.join(ws, "test", "vault-link"));
    createDirLink(path.join(ws, "test"), path.join(ws, "test", "cyc-link"));

    const impRes = await ingestFromTests("test", { cwd: ws, force: true });
    const impJson = JSON.stringify(impRes.contract);
    assert.equal(impJson.includes("outside"), false, "test-importer must not scan outside dir symlink");
    assert.equal(impJson.includes("secret"), false, "test-importer must skip .env.test.mjs");
    assertObjectPrototypeClean("test-importer __proto__ header");

    // 8e. trends.ts symlink escape, __proto__ line neutralization, and renderSparkline giant-length Proxy O(N) guard
    const symTrends = path.join(ws, ".vibecode", "trends.ndjson");
    const extTrends = path.join(outside, "ext-trends.ndjson");
    fs.writeFileSync(extTrends, '{"timestamp":"2026-01-01T00:00:00Z"}\n', "utf8");
    if (tryCreateFileLink(extTrends, symTrends)) {
      assert.throws(() => readTrendEntries(ws), (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID");
      fs.rmSync(symTrends, { force: true });
    }
    fs.writeFileSync(
      symTrends,
      [
        '{"__proto__":{"polluted":true},"timestamp":"2026-01-01T00:00:00Z","gateStatus":"pass","compositeScore":1,"hardPassed":1,"hardTotal":1,"hardParity":1,"softPassed":0,"softTotal":0,"totalDurationMs":10,"holdoutCount":0,"visibleInvariants":[]}',
        "{corrupt-json-line"
      ].join("\n") + "\n",
      "utf8"
    );
    const readTrends = readTrendEntries(ws);
    assert.equal(readTrends.length, 1);
    assertObjectPrototypeClean("trends NDJSON __proto__");

    const hugeLenProxy = new Proxy([] as number[], {
      get(target, prop) {
        if (prop === "length") return 1e9;
        if (prop === "0") return 1;
        if (prop === "1") return 2;
        return Reflect.get(target, prop);
      }
    });
    const tSpark = performance.now();
    const spark = renderSparkline(hugeLenProxy);
    assert.ok(performance.now() - tSpark < 1500, "renderSparkline must bound Proxy length scans");
    assert.equal(typeof spark, "string");

    // 8f. plugins: loadLocalPlugins mixed traversal, PluginRegistry __proto__ ID, stateFileDiff $["__proto__"]
    await assert.rejects(
      () => loadLocalPlugins(ws, ["..\\outside\\evil.mjs"]),
      (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
    );
    const reg = new PluginRegistry();
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: "__proto__",
          invariantTypes: ["plugin_proto_bad"],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
    );
    fs.writeFileSync(path.join(ws, "data", "ok.json"), JSON.stringify({ ok: true }), "utf8");
    const stateProtoOutcome = await stateFileDiffOraclePlugin.verify(
      {
        id: "inv-state-proto",
        domain: "cli",
        type: "plugin_state_file" as Invariant["type"],
        severity: "hard",
        description: "proto jsonPath",
        tags: [],
        input: { path: "data/ok.json" },
        expected: { jsonPaths: [{ path: '$["__proto__"]', equals: {} }] },
        tolerance: {}
      },
      { target: "", cwd: ws }
    );
    assert.equal(stateProtoOutcome.status, "fail");
    assertObjectPrototypeClean("Matrix 8 full surface");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});

// ============================================================================
// 9. BARE-NODE SUBPROCESS P0 TIMEOUT REGRESSION MATRIX
// ============================================================================

test("[MATRIX-9] Bare-Node subprocesses stay alive for unresolved Promises (fixtures, perf-budget, ui-states) without premature exit", async () => {
  const runBareNode = (code: string, timeoutMs = 15_000): Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }> =>
    new Promise((resolve, reject) => {
      const started = performance.now();
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Bare-Node child exceeded ${timeoutMs}ms: stdout=${stdout} stderr=${stderr}`));
      }, timeoutMs);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, elapsedMs: performance.now() - started });
      });
    });

  const fixturesCode = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { runWithFixtures } from "./dist/core/fixtures.js";
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vca-bare-fix-"));
    try {
      await runWithFixtures(
        { httpSetup: [{ method: "POST", path: "/hang", timeoutMs: 120 }] },
        { cwd: tmp, target: "http://127.0.0.1:4000", fetchImpl: (_u, init) => new Promise((_res, rej) => { init?.signal?.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; rej(e); }); }) },
        async () => "never"
      );
      process.exit(2);
    } catch (err) {
      if (err?.code === "EXEC_TIMEOUT") {
        console.log("FIXTURES_EXEC_TIMEOUT_OK");
        process.exit(0);
      }
      console.error(err);
      process.exit(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  `;

  const perfCode = `
    import { verifyPerfBudget } from "./dist/oracles/perf-budget.js";
    globalThis.fetch = (_u, init) => new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        rej(e);
      });
    });
    const out = await verifyPerfBudget(
      {
        id: "bare-perf",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "hang",
        tags: [],
        input: { kind: "http", path: "/hang", runs: 1, warmupRuns: 0, timeoutMs: 120 },
        expected: { status: 200, maxP95Ms: 500 },
        tolerance: {}
      },
      { target: "http://127.0.0.1:4000", cwd: process.cwd() }
    );
    if (out.status === "fail") {
      console.log("PERF_TIMEOUT_OK");
      process.exit(0);
    }
    console.error(out);
    process.exit(2);
  `;

  const uiStatesCode = `
    import { verifyUiStates } from "./dist/oracles/ui-states.js";
    const makePage = () => ({
      async goto() { return { status: () => 200 }; },
      async evaluate() { return { found: true, classes: [], attrs: {}, disabled: false, isFocused: false, hasFocusRing: false, visOk: true, hasRoleAlert: false, invFound: true, invTrue: false, text: "Empty" }; },
      async close() { return new Promise(() => {}); }
    });
    const mockPw = {
      chromium: {
        async launch() {
          return {
            async newPage() { return makePage(); },
            async newContext() {
              return {
                async newPage() { return makePage(); },
                async close() { return new Promise(() => {}); }
              };
            },
            async close() { return new Promise(() => {}); }
          };
        }
      }
    };
    const out = await verifyUiStates(
      {
        id: "bare-ui",
        domain: "web",
        type: "web_ui_states",
        severity: "hard",
        description: "settleQuietly hang",
        tags: [],
        input: { path: "/", checks: [{ id: "c1", kind: "empty_state", expectTextContains: "Empty" }] },
        expected: {},
        tolerance: {}
      },
      { target: "http://127.0.0.1:4000", cwd: process.cwd() },
      { playwright: mockPw }
    );
    if (out.status === "pass") {
      console.log("UI_SETTLE_OK");
      process.exit(0);
    }
    console.error(out);
    process.exit(2);
  `;

  const [fixRes, perfRes, uiRes] = await Promise.all([
    runBareNode(fixturesCode, 10_000),
    runBareNode(perfCode, 10_000),
    runBareNode(uiStatesCode, 15_000)
  ]);

  assert.equal(fixRes.status, 0, `fixtures bare-Node failed: ${fixRes.stdout} ${fixRes.stderr}`);
  assert.match(fixRes.stdout, /FIXTURES_EXEC_TIMEOUT_OK/);
  assert.ok(fixRes.elapsedMs >= 80, `fixtures settled too early (${fixRes.elapsedMs}ms)`);

  assert.equal(perfRes.status, 0, `perf-budget bare-Node failed: ${perfRes.stdout} ${perfRes.stderr}`);
  assert.match(perfRes.stdout, /PERF_TIMEOUT_OK/);
  assert.ok(perfRes.elapsedMs >= 80, `perf-budget settled too early (${perfRes.elapsedMs}ms)`);

  assert.equal(uiRes.status, 0, `ui-states bare-Node failed: ${uiRes.stdout} ${uiRes.stderr}`);
  assert.match(uiRes.stdout, /UI_SETTLE_OK/);
  assert.ok(uiRes.elapsedMs >= 4500, `ui-states settleQuietly exited early (${uiRes.elapsedMs}ms)`);
});

// ============================================================================
// 10. CYCLE 12 POST-AUDIT REGRESSION MATRIX (REPORT/DIAGNOSE/RUN/WATCH/SPEC/ORACLES)
// ============================================================================

test("[MATRIX-10] Cycle 12 post-audit regression matrix: report/diagnose/run holdout isolation, --plugin run/watch parity, spec-writer scrubbing, and video/image/cli/lock guards", { timeout: 60_000 }, async () => {
  const root = makeTempDir("vibecode-c12-matrix10-");
  const ws = path.join(root, "ws");
  const outsideDir = path.join(root, "outside");
  const vaultDir = path.join(root, "vault-m10");
  fs.mkdirSync(path.join(ws, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".vibecode", "artifacts"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  const rtVar = ["vc", "m10", "rt", "secret", "9921"].join("_");
  const stripeTok = ["sk", "live", "M10MatrixStripe0123456"].join("_");
  const bearerTok = ["M10BearerSecret", "778899"].join("_");
  const urlPass = ["M10UrlPass", "665544"].join("_");
  const queryTok = ["M10QueryTok", "554433"].join("_");
  const formPass = ["M10FormPass", "443322"].join("_");
  const holdoutVaultSentinel = ["M10_VAULT_HOLDOUT_SENTINEL", "1122"].join("_");
  const holdoutInlineSentinel = ["M10_INLINE_HOLDOUT_SENTINEL", "3344"].join("_");
  const splitFlags = [
    ["--token", "M10SplitTok_11"],
    ["--api-key", "M10SplitApiKey_22"],
    ["--apikey", "M10SplitApikey_33"],
    ["--secret", "M10SplitSecret_44"],
    ["--password", "M10SplitPass_55"],
    ["--passwd", "M10SplitPasswd_66"],
    ["--auth-token", "M10SplitAuthTok_77"],
    ["--access-token", "M10SplitAccTok_88"],
    ["--bearer", "M10SplitBearer_99"],
    ["--cookie", "M10SplitCookie_10"],
    ["-u", "admin:M10SplitUserPass_11"],
    ["--user", "svc:M10SplitLongUser_12"],
    ["-H", "X-Custom-Secret: M10HeaderSecret_13"],
    ["--header", "X-Api-Token: M10HeaderToken_14"]
  ] as const;

  const forbidden = [
    rtVar,
    stripeTok,
    bearerTok,
    urlPass,
    queryTok,
    formPass,
    holdoutVaultSentinel,
    holdoutInlineSentinel,
    vaultDir,
    ...splitFlags.map(([, v]) => v),
    "M10HeaderSecret_13",
    "M10HeaderToken_14",
    "M10SplitUserPass_11",
    "M10SplitLongUser_12"
  ];

  const distCli = path.resolve("dist/cli.js");
  const runCli = (args: string[], cwd = ws) =>
    spawnSync(process.execPath, [distCli, ...args], { cwd, env: process.env, encoding: "utf8" });

  try {
    // 10a. cmdReport + cmdDiagnose + runClosedLoop holdout/var isolation after verify --reveal-holdouts
    const runnerPath = path.join(ws, "app.mjs");
    fs.writeFileSync(
      runnerPath,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("--vault")) { process.stdout.write("WRONG_VAULT_OUT\\n"); process.exit(1); }',
        'if (args.includes("--inline")) { process.stdout.write("WRONG_INLINE_OUT\\n"); process.exit(1); }',
        'process.stdout.write("OK:" + (args[1] || "") + "\\n");'
      ].join("\n"),
      "utf8"
    );
    const targetCmd = `"${process.execPath}" "${runnerPath}"`;

    const contract: ContractV02 = {
      ...makeDefaultContract({ name: "m10-app", domain: "cli", source: targetCmd }),
      invariants: [
        {
          id: "inv-m10-vis",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "visible check",
          tags: [],
          input: { args: ["--ok", "{{vars.RT}}"] },
          expected: { exitCode: 0, stdoutContains: ["OK:"] },
          tolerance: {}
        },
        {
          id: "inv-m10-hold-vault",
          domain: "cli",
          type: "command",
          severity: "hard",
          holdout: true,
          holdoutHint: "Vault holdout hint",
          description: `vault desc ${holdoutVaultSentinel}`,
          tags: [],
          input: { args: ["--vault"] },
          expected: { exitCode: 0, goldenStdout: `${holdoutVaultSentinel}\n` },
          tolerance: {}
        }
      ]
    };
    writeContract(contract, ws, { force: true, replaceHoldouts: true });

    // Inject inline holdout directly into on-disk contract.json as defense-in-depth test
    const onDiskContractPath = path.join(ws, ".vibecode", "contract.json");
    const onDisk = JSON.parse(fs.readFileSync(onDiskContractPath, "utf8")) as ContractV02;
    onDisk.invariants.push({
      id: "inv-m10-hold-inline",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      holdoutHint: "Inline holdout hint",
      description: `inline desc ${holdoutInlineSentinel}`,
      tags: [],
      input: { args: ["--inline"] },
      expected: { exitCode: 0, goldenStdout: `${holdoutInlineSentinel}\n` },
      tolerance: {}
    });
    fs.writeFileSync(onDiskContractPath, JSON.stringify(onDisk, null, 2) + "\n", "utf8");

    const revealVerify = runCli(["verify", "--target", targetCmd, "--var", `RT=${rtVar}`, "--reveal-holdouts", "--no-report"]);
    assert.equal(revealVerify.status, 1);

    const outHtml = path.join(ws, "out-report.html");
    const outBadge = path.join(ws, "out-badge.svg");
    const outMd = path.join(ws, "out-summary.md");
    const outSarif = path.join(ws, "out-results.sarif");
    const outJunit = path.join(ws, "out-results.xml");
    const repRes = runCli([
      "report",
      "--out",
      outHtml,
      "--badge",
      outBadge,
      "--markdown",
      outMd,
      "--sarif",
      outSarif,
      "--junit",
      outJunit
    ]);
    assert.equal(repRes.status, 0, repRes.stdout + repRes.stderr);

    for (const [label, content] of [
      ["report stdout", repRes.stdout],
      ["report html", fs.readFileSync(outHtml, "utf8")],
      ["report markdown", fs.readFileSync(outMd, "utf8")],
      ["report sarif", fs.readFileSync(outSarif, "utf8")],
      ["report junit", fs.readFileSync(outJunit, "utf8")]
    ] as const) {
      assertZeroExfiltration(label, content, [holdoutVaultSentinel, holdoutInlineSentinel, vaultDir, "WRONG_VAULT_OUT", "WRONG_INLINE_OUT"]);
    }
    assert.ok(fs.readFileSync(outMd, "utf8").includes("Vault holdout hint"));
    assert.ok(fs.readFileSync(outMd, "utf8").includes("Inline holdout hint"));

    // cmdReport must reject writing outputs inside vault
    const vaultOutDenied = runCli(["report", "--out", path.join(vaultDir, "leak.html"), "--no-report"]);
    assert.equal(vaultOutDenied.status, 2);

    // cmdDiagnose (--brief, --pretty, JSON) after --reveal-holdouts MUST redact vault & inline holdouts
    for (const diagArgs of [["diagnose"], ["diagnose", "--brief"], ["diagnose", "--pretty"]] as const) {
      const diagRes = runCli([...diagArgs]);
      assert.equal(diagRes.status, 1, `${diagArgs.join(" ")} expected exit 1`);
      assertZeroExfiltration(
        `CLI ${diagArgs.join(" ")}`,
        diagRes.stdout + diagRes.stderr,
        [holdoutVaultSentinel, holdoutInlineSentinel, vaultDir, "WRONG_VAULT_OUT", "WRONG_INLINE_OUT"]
      );
    }

    // runClosedLoop -> trends.ndjson must omit holdout IDs and redact vars even when holdouts pass
    const runWs = path.join(root, "run-trends-ws");
    fs.mkdirSync(runWs, { recursive: true });
    const passRunner = path.join(runWs, "ok.mjs");
    fs.writeFileSync(passRunner, 'process.stdout.write("OK:" + (process.argv[3] || "") + "\\n");\n', "utf8");
    const runTarget = `"${process.execPath}" "${passRunner}"`;
    const runContract: ContractV02 = {
      ...makeDefaultContract({ name: "m10-run-trends", domain: "cli", source: runTarget }),
      invariants: [
        {
          id: "inv-run-vis",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "vis",
          tags: [],
          input: { args: ["--ok", "{{vars.RT}}"] },
          expected: { exitCode: 0, stdoutContains: ["OK:"] },
          tolerance: {}
        },
        {
          id: "inv-run-holdout-pass",
          domain: "cli",
          type: "command",
          severity: "hard",
          holdout: true,
          holdoutHint: "Passing holdout",
          description: holdoutVaultSentinel,
          tags: [],
          input: { args: ["--h"] },
          expected: { exitCode: 0 },
          tolerance: {}
        }
      ]
    };
    writeContract(runContract, runWs, { force: true, replaceHoldouts: true });
    const mockAgent = path.join(runWs, "mock-agent.mjs");
    fs.writeFileSync(mockAgent, "process.exit(0);\n", "utf8");
    const runLoopOut = await runClosedLoop({
      cwd: runWs,
      target: runTarget,
      vars: { RT: rtVar },
      agent: `mock:${mockAgent}`,
      maxIterations: 1
    });
    assert.equal(runLoopOut.ok, true);
    const runTrends = readTrendEntries(runWs);
    assert.equal(runTrends.length, 1);
    assert.equal(runTrends[0].holdoutCount, 1);
    assert.equal(runTrends[0].visibleInvariants.some((v) => v.id === "inv-run-holdout-pass"), false);
    assertZeroExfiltration("runClosedLoop trends.ndjson", fs.readFileSync(path.join(runWs, ".vibecode", "trends.ndjson"), "utf8"), [
      rtVar,
      "inv-run-holdout-pass",
      holdoutVaultSentinel
    ]);

    // 10b. --plugin parity in cmdRun and cmdWatch (plus outside-workspace exit 2)
    const pluginFile = path.join(ws, "plugins", "m10-plugin.mjs");
    fs.writeFileSync(
      pluginFile,
      [
        "export default {",
        '  kind: "oracle",',
        '  name: "m10-custom",',
        '  invariantTypes: ["plugin_m10_custom"],',
        '  verify(inv, ctx) {',
        '    return { status: "pass", score: 1, metrics: { targetSeen: ctx.target, invId: inv.id } };',
        "  }",
        "};"
      ].join("\n"),
      "utf8"
    );
    const pluginWs = path.join(root, "plugin-ws");
    fs.mkdirSync(path.join(pluginWs, "plugins"), { recursive: true });
    fs.copyFileSync(pluginFile, path.join(pluginWs, "plugins", "m10-plugin.mjs"));
    const pluginMockAgent = path.join(pluginWs, "agent.mjs");
    fs.writeFileSync(pluginMockAgent, "process.exit(0);\n", "utf8");
    const pluginContract: ContractV02 = {
      ...makeDefaultContract({ name: "m10-plugin-app", domain: "cli", source: "demo-target" }),
      invariants: [
        {
          id: "inv-plugin-m10",
          domain: "cli",
          type: "plugin_m10_custom" as Invariant["type"],
          severity: "hard",
          description: "custom plugin check",
          tags: [],
          input: {},
          expected: {},
          tolerance: {}
        }
      ]
    };
    writeContract(pluginContract, pluginWs, { force: true, replaceHoldouts: true });

    const runPluginRes = runCli(
      ["run", "--target", "demo-target", "--plugin", "plugins/m10-plugin.mjs", "--agent", `mock:${pluginMockAgent}`, "--max-iterations", "1", "--no-report"],
      pluginWs
    );
    assert.equal(runPluginRes.status, 0, runPluginRes.stdout + runPluginRes.stderr);
    const runPluginJson = JSON.parse(runPluginRes.stdout) as { ok: boolean; finalReport?: ParityReport };
    assert.equal(runPluginJson.ok, true);
    assert.equal(runPluginJson.finalReport?.results[0]?.status, "pass");

    assert.equal(runCli(["run", "--target", "demo-target", "--plugin", "../outside/evil.mjs"], pluginWs).status, 2);
    assert.equal(runCli(["watch", "--target", "demo-target", "--plugin", "../outside/evil.mjs"], pluginWs).status, 2);

    // Live cmdWatch --plugin run until initial event prints gate=pass
    const watchOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [distCli, "watch", "--target", "demo-target", "--plugin", "plugins/m10-plugin.mjs", "--debounce", "20"], {
        cwd: pluginWs,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "";
      let err = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          reject(new Error(`watch --plugin timed out: out=${out} err=${err}`));
        }
      }, 10_000);
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (!settled && out.includes("gate=pass")) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGTERM");
          resolve(out);
        }
      });
      child.stderr.on("data", (chunk) => {
        err += String(chunk);
      });
      child.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`watch --plugin exited early: out=${out} err=${err}`));
        }
      });
    });
    assert.match(watchOut, /gate=pass/);

    // 10c. buildSpecMarkdown comprehensive scrubbing (split CLI flags, sources[].ref, web_route, web_flow, expected.*, __proto__)
    const protoSubset = JSON.parse(`{"__proto__":{"polluted":true},"secret":${JSON.stringify(stripeTok)}}`) as Record<string, unknown>;
    const specContract: ContractV02 = {
      ...makeDefaultContract({ name: `app-${stripeTok}`, domain: "cli", source: `https://u:${urlPass}@api.test/?token=${queryTok}` }),
      target: {
        name: `app-${stripeTok}`,
        domains: ["cli", "web", "api"],
        sources: [{ id: "src-1", kind: "api", ref: `https://u:${urlPass}@api.test/?token=${queryTok}`, meta: {} }]
      },
      invariants: [
        {
          id: "inv-spec-split-cmd",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: `desc Bearer ${bearerTok}`,
          tags: [`token=${queryTok}`],
          input: {
            args: [...splitFlags.flat(), "--token={{vars.KEEP_VAR}}"]
          },
          expected: {
            exitCode: 0,
            stdoutExact: `Bearer ${bearerTok}\n`,
            stdoutContains: [`token=${queryTok}`],
            stdoutNotContains: [stripeTok],
            stdoutRegex: [`token=${urlPass}`],
            stderrExact: `https://u:${urlPass}@db.internal\n`,
            stderrContains: [`Bearer ${bearerTok}`],
            goldenStdout: `Authorization: Bearer ${bearerTok}\n`,
            jsonPaths: [{ path: "$.token", equals: stripeTok, matches: bearerTok }]
          },
          tolerance: {}
        },
        {
          id: "inv-spec-split-perf",
          domain: "cli",
          type: "perf_budget",
          severity: "hard",
          description: "perf split flags",
          tags: [],
          input: { kind: "command", args: ["--api-key", stripeTok, "--password", formPass], runs: 2, warmupRuns: 0 },
          expected: { exitCode: 0, maxP95Ms: 500 },
          tolerance: {}
        },
        {
          id: "inv-spec-web-route",
          domain: "web",
          type: "web_route",
          severity: "hard",
          description: "web route redaction",
          tags: [],
          input: { path: `/profile?token=${queryTok}` },
          expected: { titleContains: `Bearer ${bearerTok}`, visibleText: [`api_key=${stripeTok}`] },
          tolerance: {}
        },
        {
          id: "inv-spec-web-flow",
          domain: "web",
          type: "web_flow",
          severity: "hard",
          description: "web flow redaction",
          tags: [],
          input: {
            startPath: `/login?api_key=${stripeTok}`,
            triggerPath: `/trigger?token=${queryTok}`,
            steps: [
              { action: "fill", selector: "#password", value: formPass },
              { action: "fill", selector: "#keep", value: "{{vars.FORM_PASS}}" },
              { action: "goto", url: `https://u:${urlPass}@app.test/cb?token=${queryTok}` }
            ]
          },
          expected: { finalUrlIncludes: `/done?token=${queryTok}` },
          tolerance: {}
        },
        {
          id: "inv-spec-http-exp",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "http expected redaction",
          tags: [],
          input: { method: "GET", path: "/items" },
          expected: {
            status: 200,
            jsonSubset: protoSubset,
            jsonPaths: [{ path: "$.accessToken", equals: bearerTok }],
            bodyContains: [`Bearer ${bearerTok}`],
            bodyExact: `https://u:${urlPass}@api.test/?token=${queryTok}`
          },
          tolerance: {}
        },
        {
          id: "inv-spec-stream-exp",
          domain: "api",
          type: "http_stream",
          severity: "hard",
          description: "stream expected redaction",
          tags: [],
          input: { method: "GET", path: "/events" },
          expected: {
            orderedEvents: [{ jsonSubset: { apiKey: stripeTok } }],
            terminalEvent: { dataContains: `Bearer ${bearerTok}`, jsonSubset: { token: bearerTok } }
          },
          tolerance: {}
        }
      ]
    };
    const specMd = buildSpecMarkdown(specContract, 1);
    assertZeroExfiltration("buildSpecMarkdown Matrix 10", specMd, forbidden);
    assert.ok(specMd.includes("{{vars.KEEP_VAR}}"));
    assert.ok(specMd.includes("{{vars.FORM_PASS}}"));
    assertObjectPrototypeClean("buildSpecMarkdown protoSubset");

    // 10d. video.ts, image.ts, cli.ts oracle, and lock.ts hardening
    const validPng = encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(180) });
    const refArtPath = path.join(ws, ".vibecode", "artifacts", "ref-m10.png");
    fs.writeFileSync(refArtPath, validPng);
    fs.writeFileSync(path.join(outsideDir, "ext.png"), validPng);
    fs.writeFileSync(path.join(vaultDir, "v.png"), validPng);
    fs.writeFileSync(path.join(vaultDir, "v.mp4"), "fake-mp4", "utf8");

    const videoContract: ContractV02 = {
      ...makeDefaultContract({ name: "m10-vid", domain: "video", source: "frames" }),
      artifacts: {
        root: ".vibecode/artifacts",
        files: {
          "good-frame": "ref-m10.png",
          "outside-frame": "../../outside/ext.png",
          "vault-frame": path.relative(path.join(ws, ".vibecode", "artifacts"), path.join(vaultDir, "v.png"))
        }
      },
      invariants: []
    };

    const goodVidInv: Invariant = {
      id: "inv-vid-good",
      domain: "video",
      type: "video_timeline",
      severity: "hard",
      description: "good ref",
      tags: [],
      input: {},
      expected: { states: [{ id: "s0", keyframeArtifact: "good-frame", timestampMs: 0 }] },
      tolerance: {}
    };

    // video.ts rejects vault target before fs/cache probe & rejects evil URI schemes
    await assert.rejects(
      () => verifyVideo(goodVidInv, { target: path.join(vaultDir, "v.mp4"), cwd: ws, contract: videoContract }),
      (err: unknown) => {
        const e = err as { code?: string; message: string };
        return e.code === "CONFIG_INVALID" && !e.message.includes(vaultDir);
      }
    );
    for (const badUri of ["file:///etc/passwd", "//evil.com/steal.mp4", "http://127.0.0.1:4000/\r\nwhoami"]) {
      await assert.rejects(
        () => verifyVideo(goodVidInv, { target: badUri, cwd: ws, contract: videoContract }),
        (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
      );
    }
    // video.ts rejects artifact traversal / vault escape
    for (const badArtKey of ["outside-frame", "vault-frame"]) {
      await assert.rejects(
        () =>
          verifyVideo(
            {
              ...goodVidInv,
              expected: { states: [{ id: "s0", keyframeArtifact: badArtKey, timestampMs: 0 }] }
            },
            { target: refArtPath, cwd: ws, contract: videoContract }
          ),
        (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
      );
    }

    // image.ts rejects artifact traversal / vault escape and preserves exact http://host:port when urlPath absent
    const imgContract: ContractV02 = {
      ...makeDefaultContract({ name: "m10-img", domain: "image", source: "ref.png" }),
      artifacts: {
        root: ".vibecode/artifacts",
        files: {
          "good-img": "ref-m10.png",
          "outside-img": "../../outside/ext.png",
          "vault-img": path.relative(path.join(ws, ".vibecode", "artifacts"), path.join(vaultDir, "v.png"))
        }
      },
      invariants: []
    };
    for (const badArtKey of ["outside-img", "vault-img"]) {
      await assert.rejects(
        () =>
          verifyImage(
            {
              id: "inv-img-bad",
              domain: "image",
              type: "image_layout",
              severity: "hard",
              description: "bad ref",
              tags: [],
              input: { referenceArtifact: badArtKey },
              expected: {},
              tolerance: {}
            },
            { target: refArtPath, cwd: ws, contract: imgContract }
          ),
        (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
      );
    }
    const seenGotoUrls: string[] = [];
    const mockImgPw = {
      chromium: {
        async launch() {
          return {
            async newPage() {
              return {
                async goto(url: string) {
                  seenGotoUrls.push(url);
                  return {
                    status: () => 200,
                    url: () => url,
                    request: () => ({ method: () => "GET" }),
                    headers: () => ({})
                  };
                },
                async title() { return "ok"; },
                async $$eval() { return []; },
                async $eval() { return null; },
                async fill() {},
                async click() {},
                async press() {},
                async selectOption() { return []; },
                async waitForSelector() { return null; },
                async evaluate() { return null; },
                async screenshot(opts?: { path?: string }) {
                  if (opts?.path) fs.writeFileSync(opts.path, validPng);
                  return validPng;
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    } as unknown as PlaywrightLike;
    const imgUrlOutcome = await verifyImage(
      {
        id: "inv-img-url-exact",
        domain: "image",
        type: "image_layout",
        severity: "hard",
        description: "exact url",
        tags: [],
        input: { referenceArtifact: "good-img" },
        expected: { dimensions: { width: 4, height: 4 } },
        tolerance: {}
      },
      { target: "http://127.0.0.1:4123", cwd: ws, contract: imgContract },
      { playwright: mockImgPw }
    );
    assert.equal(imgUrlOutcome.status, "pass");
    assert.deepEqual(seenGotoUrls, ["http://127.0.0.1:4123"]);

    // cli.ts oracle rejects vault input.cwd and scrubs failures / diff.goldenStdout
    await assert.rejects(
      () =>
        verifyCli(
          {
            id: "inv-cli-vault-cwd",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "vault cwd",
            tags: [],
            input: { cwd: vaultDir, args: [] },
            expected: { exitCode: 0 },
            tolerance: {}
          },
          { target: `${process.execPath} -e "console.log(1)"`, cwd: ws }
        ),
      (err: unknown) => (err as { code?: string })?.code === "CONFIG_INVALID"
    );
    const cliRedOutcome = await verifyCli(
      {
        id: "inv-cli-red",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "scrub golden",
        tags: [],
        input: { args: [] },
        expected: {
          exitCode: 0,
          stdoutContains: [`Bearer ${bearerTok}`],
          goldenStdout: `Bearer ${bearerTok}\n`
        },
        tolerance: {}
      },
      { target: `"${process.execPath}" -e "console.log('different')"`, cwd: ws }
    );
    assert.equal(cliRedOutcome.status, "fail");
    assertZeroExfiltration("oracles/cli.ts outcome", JSON.stringify(cliRedOutcome), [bearerTok]);

    // lock.ts checkLockStatus rejects target containing control characters (\r/\n/\x1b)
    const lockWs = path.join(root, "lock-ws");
    fs.mkdirSync(lockWs, { recursive: true });
    fs.writeFileSync(path.join(lockWs, "cli.mjs"), 'console.log("ok");\n', "utf8");
    const locked = await lockProject(
      {
        cwd: lockWs,
        domain: "cli",
        source: `"${process.execPath}" "${path.join(lockWs, "cli.mjs")}"`,
        target: `"${process.execPath}" "${path.join(lockWs, "cli.mjs")}"`,
        noSpec: true,
        force: true
      },
      {}
    );
    assert.equal(locked.ok, true);
    const lockJson = JSON.parse(fs.readFileSync(locked.lockPath, "utf8")) as Record<string, unknown>;
    lockJson.target = "http://127.0.0.1:4000/\r\nwhoami";
    fs.writeFileSync(locked.lockPath, JSON.stringify(lockJson, null, 2) + "\n", "utf8");
    const checkBadTarget = checkLockStatus(lockWs);
    assert.equal(checkBadTarget.valid, false);
    assert.ok(checkBadTarget.issues.some((iss) => /Invalid target/i.test(iss)));
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(root);
  }
});


