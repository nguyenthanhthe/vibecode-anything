import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { renderParityBadgeSvg, renderPrCommentMarkdown } from "../dist/core/badge.js";
import { renderJunitXml, renderSarifReport } from "../dist/core/ci-formats.js";
import { buildHtmlReport } from "../dist/core/html-report.js";
import { analyzeImpact, buildLocalImportGraph, formatPrettyImpact } from "../dist/core/impact.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  redactSensitiveText,
  sanitizeSingleLine,
  stripTerminalEscapes
} from "../dist/core/security.js";
import { writeContract, writeLastReport } from "../dist/core/store.js";
import { redactRuntimeVars } from "../dist/core/target-map.js";
import type { ContractV02, Invariant, OracleContext, ParityReport } from "../dist/core/types.js";
import { formatPrettyWatchEvent, formatWatchEvent, type WatchRunEvent } from "../dist/core/watch.js";
import { diagnoseReport, formatPrettyDiagnosis } from "../dist/diagnostics/diagnose.js";
import { auditContractStrength, formatPrettyMutationAudit } from "../dist/diagnostics/mutation-audit.js";
import { discoverProject } from "../dist/discovery/discover.js";
import { checkLockStatus, computeWorkspaceFingerprint, lockProject } from "../dist/discovery/lock.js";
import { createMcpServer } from "../dist/mcp/server.js";
import { verifyContract } from "../dist/oracles/index.js";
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
