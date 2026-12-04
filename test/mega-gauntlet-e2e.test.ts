import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  LOCK_FILE,
  computeFileSha256,
  computeWorkspaceFingerprint,
  createDefaultPluginRegistry,
  formatPrettyWatchEvent,
  formatWatchEvent,
  loadLocalPlugins,
  readContract,
  startWatch,
  verifyContract,
  writeContract,
  type ContractLintReport,
  type ContractV02,
  type DiagnosisReport,
  type FlakeAnalysisReport,
  type ImpactAnalysisReport,
  type Invariant,
  type LockCheckResult,
  type LockManifest,
  type MutationAuditReport,
  type ParityReport,
  type ProjectDiscoveryReport,
  type WatchHandle,
  type WatchRunEvent
} from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const ANSI_ESCAPE = "\x1b[";

const VISIBLE_INVARIANT_IDS = [
  "inv-cli-status",
  "inv-api-orders-flow",
  "inv-api-events-stream",
  "inv-api-metrics",
  "inv-web-responsive",
  "inv-web-ui-states",
  "inv-repo-logo-a11y",
  "inv-repo-state-file",
  "inv-plugin-mega-custom"
] as const;

const HOLDOUT_INVARIANT_ID = "inv-holdout-cli-secret";
const ALL_EXPECTED_IDS = [...VISIBLE_INVARIANT_IDS, HOLDOUT_INVARIANT_ID] as const;

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    [key: string]: unknown;
  };
  error?: { code: number; message?: string; data?: unknown };
}

interface MegaApiServer {
  url: string;
  stats: {
    logins: number;
    rejectedLogins: number;
    ordersHits: number;
    logouts: number;
    eventsHits: number;
    metricsHits: number;
  };
  issuedTokens: string[];
  setFlakyMetrics(enabled: boolean): void;
  close(): Promise<void>;
}

interface MegaWebServer {
  url: string;
  hits: number;
  setBroken(broken: boolean): void;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Dynamic secret generation & comprehensive multi-encoding leak guard
 * ------------------------------------------------------------------ */

function makeRuntimeSecret(label: string): string {
  // Include '@', '+', '/', ' ' and '=' so URL, form, JSON, and base64 encodings all differ.
  return [`c9@${label}+sec/val x`, crypto.randomBytes(6).toString("hex"), "="].join("_");
}

function secretEncodingVariants(secret: string): string[] {
  const enc = encodeURIComponent(secret);
  const variants = new Set<string>([
    secret,
    enc,
    enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    enc.replaceAll("%20", "+"),
    new URLSearchParams([["", secret]]).toString().slice(1),
    encodeURI(secret),
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret, "utf8").toString("base64")
  ]);
  return [...variants].filter((v) => v.length >= 4);
}

function assertNoLeaks(
  entries: ReadonlyArray<{ label: string; content: string }>,
  options: {
    secrets?: readonly string[];
    literalNeedles?: readonly string[];
  }
): void {
  const needles: Array<{ desc: string; needle: string }> = [];
  for (const s of options.secrets ?? []) {
    for (const variant of secretEncodingVariants(s)) {
      needles.push({ desc: `secret variant (${variant.slice(0, 8)}...)`, needle: variant });
    }
  }
  for (const literal of options.literalNeedles ?? []) {
    if (literal) needles.push({ desc: `forbidden needle ${JSON.stringify(literal)}`, needle: literal });
  }
  for (const entry of entries) {
    for (const item of needles) {
      assert.equal(
        entry.content.includes(item.needle),
        false,
        `${entry.label} leaked ${item.desc}`
      );
    }
  }
}

/* ------------------------------------------------------------------ *
 * Environment, filesystem, git & subprocess helpers
 * ------------------------------------------------------------------ */

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") throw err;
  }
}

function makeIsolatedEnv(baseDir: string, vaultCanary: string): {
  env: NodeJS.ProcessEnv;
  fakeHome: string;
  vaultDir: string;
} {
  const fakeHome = path.join(baseDir, "home");
  const vaultDir = path.join(baseDir, vaultCanary);
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const nodeBinDir = path.dirname(process.execPath);
  const existingPath = process.env.PATH ?? process.env.Path ?? "";
  const mergedPath = existingPath ? `${nodeBinDir}${path.delimiter}${existingPath}` : nodeBinDir;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: mergedPath,
    ...(process.platform === "win32" ? { Path: mergedPath } : {}),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBECODE_VAULT_DIR: vaultDir,
    NO_COLOR: "1"
  };
  delete env.VIBECODE_ANTIGRAVITY_DIR;
  for (const key of Object.keys(env)) {
    if (key.startsWith("VIBECODE_VAR_")) delete env[key];
  }
  return { env, fakeHome, vaultDir };
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000
  });
}

function runCliAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 90_000
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`CLI timed out (${timeoutMs}ms): ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function readVibecodeArtifactEntries(workDir: string, prefix: string): Array<{ label: string; content: string }> {
  const dir = path.join(workDir, ".vibecode");
  if (!fs.existsSync(dir)) return [];
  const entries: Array<{ label: string; content: string }> = [];
  for (const rel of fs.readdirSync(dir, { recursive: true })) {
    const abs = path.join(dir, String(rel));
    if (fs.statSync(abs).isFile()) {
      entries.push({
        label: `${prefix} .vibecode/${String(rel).replace(/\\/g, "/")}`,
        content: fs.readFileSync(abs, "utf8")
      });
    }
  }
  return entries;
}

async function waitForWatchEvents(events: WatchRunEvent[], expectedCount: number, label: string, timeoutMs = 30_000): Promise<WatchRunEvent> {
  const deadline = Date.now() + timeoutMs;
  while (events.length < expectedCount) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label} (got ${events.length}/${expectedCount} watch events)`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return events[expectedCount - 1]!;
}

/* ------------------------------------------------------------------ *
 * Workspace fixtures & HTML/SVG/plugin sources
 * ------------------------------------------------------------------ */

const GOOD_LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
  "  <title>Mega Service Mark</title>",
  '  <g id="mega-mark">',
  '    <rect id="mega-bg" x="0" y="0" width="120" height="40" rx="8" fill="#0f172a"/>',
  '    <path id="mega-glyph" d="M18 10 L30 30 L42 10" stroke="#38bdf8" stroke-width="4" fill="none"/>',
  "  </g>",
  "</svg>",
  ""
].join("\n");

const UPDATED_LOGO_SVG = GOOD_LOGO_SVG.replace("<title>Mega Service Mark</title>", "<title>Mega Service Mark v2</title>");
const BROKEN_LOGO_SVG = GOOD_LOGO_SVG.replace("  <title>Mega Service Mark</title>\n", "");

const GOOD_WEB_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '  <meta name="viewport" content="width=device-width, initial-scale=1">',
  "  <title>Mega Service Console</title>",
  "  <style>",
  "    * { box-sizing: border-box; }",
  "    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }",
  "    .shell { width: 100%; max-width: 960px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }",
  "    label { display: block; margin-bottom: 4px; }",
  "    input, button { display: block; min-width: 48px; min-height: 44px; padding: 10px 16px; margin-bottom: 8px; }",
  "  </style>",
  "</head>",
  "<body>",
  '  <header class="shell"><h1>Mega Service Console</h1></header>',
  '  <main class="shell">',
  '    <form id="console-form">',
  '      <label for="operator-email">Email</label>',
  '      <input id="operator-email" name="email" type="email" aria-invalid="true">',
  '      <label for="operator-pass">Password</label>',
  '      <input id="operator-pass" name="password" type="password">',
  '      <button id="submit-btn" type="submit">Sign in</button>',
  '      <button id="archive-btn" type="button" disabled>Archive workspace</button>',
  '      <p id="form-error" role="alert">Invalid operator credentials</p>',
  "    </form>",
  '    <section id="activity"><p class="empty-state">No recent activity</p></section>',
  "  </main>",
  "</body>",
  "</html>",
  ""
].join("\n");

// Broken-state mutation: negative tabindex focus trap on #operator-pass + missing role="alert" on #form-error.
const BROKEN_WEB_HTML = GOOD_WEB_HTML.replace(
  '<input id="operator-pass" name="password" type="password">',
  '<input id="operator-pass" name="password" type="password" tabindex="-1">'
).replace('<p id="form-error" role="alert">', '<p id="form-error">');

function scaffoldMegaGitWorkspace(workDir: string, holdoutSentinel: string, env: NodeJS.ProcessEnv): void {
  fs.mkdirSync(path.join(workDir, "src", "cli"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "src", "lib"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "src", "routes"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });

  fs.writeFileSync(
    path.join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "mega-service-c9",
        version: "1.0.0",
        type: "module",
        bin: {
          "mega-cli": "./src/cli/app.mjs"
        },
        scripts: {
          start: "node src/routes/orders.mjs"
        },
        dependencies: {
          express: "^4.19.2"
        }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  fs.writeFileSync(path.join(workDir, "README.md"), "# Mega Service Cycle 9\n\nOffline multi-tier fixture.\n", "utf8");

  // Local CLI binary (src/cli/app.mjs)
  fs.writeFileSync(
    path.join(workDir, "src", "cli", "app.mjs"),
    [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      'if (args[0] === "status") {',
      '  process.stdout.write(JSON.stringify({ service: "mega-service-c9", tier: "cli", version: "1.0.0", ok: true }) + "\\n");',
      "  process.exit(0);",
      "}",
      'if (args[0] === "--help" || args[0] === "-h") {',
      '  process.stdout.write("Usage: mega-cli <status|--help>\\n");',
      "  process.exit(0);",
      "}",
      'if (args[0] === "--holdout-check") {',
      `  process.stdout.write(JSON.stringify({ sentinel: ${JSON.stringify(holdoutSentinel)}, audit: "passed" }) + "\\n");`,
      "  process.exit(0);",
      "}",
      `process.stderr.write("Error: ${holdoutSentinel} unknown command " + args.join(" ") + "\\n");`,
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );

  // Leaf source dependency imported by src/routes/orders.mjs
  fs.writeFileSync(
    path.join(workDir, "src", "lib", "pricing.mjs"),
    [
      "export function calculateOrderTotal(items) {",
      "  return items.reduce((sum, item) => sum + item.cents, 0);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  // Route module importing leaf pricing helper and registering Express-like API routes for discovery
  fs.writeFileSync(
    path.join(workDir, "src", "routes", "orders.mjs"),
    [
      'import { calculateOrderTotal } from "../lib/pricing.mjs";',
      "",
      "export function registerOrderRoutes(router) {",
      '  router.post("/login", (_req, res) => res.json({ ok: true }));',
      '  router.get("/orders", (_req, res) => {',
      '    const items = [{ id: "ord-101", cents: 1500 }];',
      "    res.json({ ok: true, orders: items, totalCents: calculateOrderTotal(items) });",
      "  });",
      '  router.post("/logout", (_req, res) => res.json({ ok: true, loggedOut: true }));',
      '  router.get("/events", (_req, res) => res.end("event: done\\ndata: [DONE]\\n\\n"));',
      '  router.get("/metrics", (_req, res) => res.json({ status: "stable" }));',
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  // Workspace SVG asset for built-in plugin_svg_a11y
  fs.writeFileSync(path.join(workDir, "assets", "logo.svg"), GOOD_LOGO_SVG, "utf8");

  // Workspace JSON state file for built-in plugin_state_file (volatile updatedAt ignored)
  fs.writeFileSync(
    path.join(workDir, "data", "state.json"),
    JSON.stringify(
      {
        version: "1.0.0",
        updatedAt: "2026-12-04T19:00:00.000Z",
        records: [
          { id: "rec-1", qty: 2 },
          { id: "rec-2", qty: 5 }
        ]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  // Isolated metadata file checked by custom ESM plugin (kept disjoint from state.json/logo.svg/orders)
  fs.writeFileSync(
    path.join(workDir, "data", "custom-meta.json"),
    JSON.stringify({ releaseTag: "mega-c9", ready: true }, null, 2) + "\n",
    "utf8"
  );

  // Local custom ESM plugin (invariant type: plugin_mega_custom)
  fs.writeFileSync(
    path.join(workDir, "plugins", "custom-check.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "",
      "export default {",
      '  kind: "oracle",',
      '  name: "mega-custom-check",',
      '  version: "1.0.0",',
      '  invariantTypes: ["plugin_mega_custom"],',
      "  verify(invariant, ctx) {",
      '    const metaPath = path.resolve(ctx.cwd || process.cwd(), String(invariant.input?.metaFile || "data/custom-meta.json"));',
      '    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));',
      "    const expectedTag = invariant.expected?.releaseTag;",
      "    const ok = parsed.releaseTag === expectedTag && parsed.ready === true;",
      "    return {",
      '      status: ok ? "pass" : "fail",',
      "      score: ok ? 1 : 0,",
      "      failures: ok ? [] : [`expected releaseTag=${String(expectedTag)}, got ${String(parsed.releaseTag)}`],",
      '      metrics: { plugin: "mega-custom-check", releaseTag: parsed.releaseTag }',
      "    };",
      "  }",
      "};",
      ""
    ].join("\n"),
    "utf8"
  );

  runGit(workDir, ["init", "-q"], env);
  runGit(workDir, ["config", "user.email", "mega-c9@example.test"], env);
  runGit(workDir, ["config", "user.name", "Mega Gauntlet C9"], env);
  runGit(workDir, ["config", "commit.gpgsign", "false"], env);
  runGit(workDir, ["config", "core.autocrlf", "false"], env);
}

/* ------------------------------------------------------------------ *
 * Contracts (weak draft vs. hardened multi-domain + external holdout)
 * ------------------------------------------------------------------ */

function makeContractShell(invariants: Invariant[]): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T19:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "mega-gauntlet-c9" },
    target: {
      name: "mega-service-c9",
      domains: ["cli", "api", "web", "repo"],
      sources: [
        { id: "src-cli", kind: "cli", ref: "node src/cli/app.mjs", meta: {} },
        { id: "src-api", kind: "api", ref: "http://127.0.0.1/api", meta: {} },
        { id: "src-web", kind: "web", ref: "http://127.0.0.1/web", meta: {} },
        { id: "src-repo", kind: "repo", ref: "workspace", meta: {} }
      ]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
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
    invariants
  };
}

function buildWeakDraftContract(): ContractV02 {
  return makeContractShell([
    {
      id: "inv-weak-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Weak exit-only CLI probe",
      tags: ["cli"],
      sourceId: "src-cli",
      input: { args: ["status"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-weak-metrics",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Weak status-only HTTP probe",
      tags: ["api"],
      sourceId: "src-api",
      input: { method: "GET", path: "/metrics" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-weak-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Weak status-only web probe",
      tags: ["web"],
      sourceId: "src-web",
      input: { path: "/" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);
}

function buildHardenedMegaContract(holdoutSentinel: string): ContractV02 {
  return makeContractShell([
    {
      id: "inv-cli-status",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Local CLI status returns healthy JSON with empty stderr",
      tags: ["cli", "status"],
      sourceId: "src-cli",
      input: { args: ["status"], timeoutMs: 25_000 },
      expected: {
        exitCode: 0,
        stderrExact: "",
        jsonSchema: {
          type: "object",
          required: ["service", "tier", "version", "ok"],
          properties: {
            service: { type: "string" },
            tier: { type: "string" },
            version: { type: "string" },
            ok: { type: "boolean" }
          }
        },
        jsonPaths: [
          { path: "$.service", equals: "mega-service-c9" },
          { path: "$.ok", equals: true }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-api-orders-flow",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Stateful auth workflow logs in with runtime secret, fetches /orders with cookie and bearer, and logs out in finallySteps",
      tags: ["api", "workflow", "orders"],
      sourceId: "src-api",
      input: {
        cookieJar: true,
        timeoutMs: 20_000,
        steps: [
          {
            id: "login",
            method: "POST",
            path: "/login",
            headers: { "content-type": "application/json" },
            body: { username: "operator", secret: "{{vars.SVC_SECRET}}" },
            extract: { token: "$.token" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: {
                type: "object",
                required: ["ok", "token", "user"],
                properties: {
                  ok: { type: "boolean" },
                  token: { type: "string" },
                  user: { type: "object" }
                }
              },
              jsonPaths: [
                { path: "$.ok", equals: true },
                { path: "$.user.role", equals: "admin" },
                { path: "$.message", equals: "welcome operator" },
                { path: "$.next", equals: "/orders" }
              ]
            }
          },
          {
            id: "fetch-orders",
            method: "GET",
            path: "/orders",
            headers: { Authorization: "Bearer {{vars.token}}" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: {
                type: "object",
                required: ["ok", "orders", "totalCents"],
                properties: {
                  ok: { type: "boolean" },
                  orders: { type: "array", minItems: 1 },
                  totalCents: { type: "integer" }
                }
              },
              jsonSubset: { ok: true, totalCents: 1500 },
              jsonPaths: [{ path: "$.orders[0].id", equals: "ord-101" }]
            }
          }
        ],
        finallySteps: [
          {
            id: "logout",
            method: "POST",
            path: "/logout",
            expected: {
              status: 200,
              jsonPaths: [{ path: "$.loggedOut", equals: true }]
            }
          }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-api-events-stream",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Live SSE /events stream emits ordered delta events and terminal [DONE]",
      tags: ["api", "stream", "sse"],
      sourceId: "src-api",
      input: { path: "/events", format: "sse", timeoutMs: 20_000, maxEvents: 10 },
      expected: {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-stream-mode": "sse" },
        minEvents: 3,
        maxEvents: 3,
        forbidMalformedEvents: true,
        orderedEvents: [
          {
            event: "delta",
            jsonSchema: {
              type: "object",
              required: ["seq", "chunk"],
              properties: { seq: { type: "integer" }, chunk: { type: "string" } }
            },
            jsonSubset: { seq: 1, chunk: "alpha" }
          },
          { event: "delta", jsonSubset: { seq: 2, chunk: "beta" } },
          { event: "done", dataExact: "[DONE]" }
        ],
        terminalEvent: { event: "done", dataExact: "[DONE]" }
      },
      tolerance: {}
    },
    {
      id: "inv-api-metrics",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /metrics returns deterministic telemetry snapshot",
      tags: ["api", "metrics"],
      sourceId: "src-api",
      input: { method: "GET", path: "/metrics", timeoutMs: 20_000 },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSchema: {
          type: "object",
          required: ["service", "status", "activeWorkers", "observedAt", "requestId"],
          properties: {
            service: { type: "string" },
            status: { type: "string" },
            activeWorkers: { type: "integer" },
            observedAt: { type: "string" },
            requestId: { type: "string" }
          }
        },
        jsonSubset: { service: "mega-service-c9", status: "stable", activeWorkers: 4 },
        jsonPaths: [
          { path: "$.observedAt", equals: "2026-12-04T19:00:00.000Z" },
          { path: "$.requestId", equals: "00000000-0000-4000-8000-000000000001" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-web-responsive",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Console home page satisfies semantic landmarks and mobile/desktop responsive viewports",
      tags: ["web", "responsive"],
      sourceId: "src-web",
      input: { path: "/", timeoutMs: 20_000 },
      expected: {
        status: 200,
        titleContains: "Mega Service Console",
        landmarks: [
          { tag: "header", required: true },
          { tag: "main", required: true },
          { tag: "form", required: true }
        ],
        responsiveViewports: [
          { name: "mobile", width: 390, height: 844 },
          { name: "desktop", width: 1280, height: 800 }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-web-ui-states",
      domain: "web",
      type: "web_ui_states",
      severity: "hard",
      description: "Console page preserves disabled, empty_state, error_state, and keyboard_tab states",
      tags: ["web", "a11y", "ui-states"],
      sourceId: "src-web",
      input: {
        path: "/",
        checks: [
          { id: "archive-disabled", kind: "disabled", selector: "#archive-btn", expectDisabled: true },
          { id: "activity-empty", kind: "empty_state", selector: "#activity", expectTextContains: "No recent activity" },
          {
            id: "console-error",
            kind: "error_state",
            expectRoleAlert: true,
            expectAriaInvalid: "#operator-email",
            expectTextContains: "Invalid operator credentials"
          },
          { id: "tab-order", kind: "keyboard_tab", expectedFocusOrder: ["#operator-email", "#operator-pass", "#submit-btn"] }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-repo-logo-a11y",
      domain: "repo",
      type: "plugin_svg_a11y",
      severity: "hard",
      description: "Workspace assets/logo.svg is accessible, XSS-free, and keeps its vector structure",
      tags: ["plugin", "svg", "a11y"],
      sourceId: "src-repo",
      input: { path: "assets/logo.svg" },
      expected: {
        requireViewBox: true,
        requireAccessibleName: true,
        minElements: 3,
        requiredIds: ["mega-mark", "mega-bg", "mega-glyph"]
      },
      tolerance: {}
    },
    {
      id: "inv-repo-state-file",
      domain: "repo",
      type: "plugin_state_file",
      severity: "hard",
      description: "Workspace data/state.json matches schema and records while ignoring volatile updatedAt",
      tags: ["plugin", "state"],
      sourceId: "src-repo",
      input: { path: "data/state.json", ignorePaths: ["$.updatedAt"] },
      expected: {
        jsonSchema: {
          type: "object",
          required: ["version", "records"],
          additionalProperties: false,
          properties: {
            version: { type: "string" },
            records: { type: "array", minItems: 2, maxItems: 2 }
          }
        },
        jsonSubset: {
          version: "1.0.0",
          updatedAt: "1999-01-01T00:00:00.000Z"
        },
        jsonPaths: [
          { path: "$.records[0].id", equals: "rec-1" },
          { path: "$.records[1].id", equals: "rec-2" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-plugin-mega-custom",
      domain: "repo",
      type: "plugin_mega_custom",
      severity: "hard",
      description: "Custom ESM plugin verifies workspace release metadata",
      tags: ["plugin", "custom"],
      sourceId: "src-repo",
      input: { metaFile: "data/custom-meta.json" },
      expected: { releaseTag: "mega-c9", ready: true },
      tolerance: {}
    },
    {
      id: HOLDOUT_INVARIANT_ID,
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      holdoutHint: "hidden cli integrity audit",
      description: "Isolated vault holdout probe",
      tags: ["holdout"],
      sourceId: "src-cli",
      input: { args: ["--holdout-check"], timeoutMs: 25_000 },
      expected: {
        exitCode: 0,
        jsonPaths: [
          { path: "$.sentinel", equals: holdoutSentinel },
          { path: "$.audit", equals: "passed" }
        ]
      },
      tolerance: {}
    }
  ]);
}

function writeLockForCurrentContract(workDir: string): LockManifest {
  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const persisted = readContract(workDir);
  const contractSha256 = computeFileSha256(contractPath);
  const fingerprint = computeWorkspaceFingerprint(workDir, [
    "package.json",
    "src/cli/app.mjs",
    "src/lib/pricing.mjs",
    "src/routes/orders.mjs"
  ]);
  const manifest: LockManifest = {
    schemaVersion: "1.0.0",
    lockedAt: "2026-12-04T19:00:00.000Z",
    name: persisted.target.name,
    domain: "api",
    source: "src/routes/orders.mjs",
    contractSha256,
    visibleInvariants: persisted.invariants.length,
    holdoutInvariants: 1,
    baselineVerified: true,
    baselineGate: "pass",
    baselineHardParity: 1.0,
    baselineSoftParity: 1.0,
    sourceFingerprint: fingerprint.sha256,
    fingerprintedFiles: fingerprint.files,
    verifyCommand: "vibecode-anything verify --target-map api=http://127.0.0.1"
  };
  fs.writeFileSync(path.join(workDir, LOCK_FILE), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

/* ------------------------------------------------------------------ *
 * Ephemeral local 127.0.0.1:0 API & Web servers
 * ------------------------------------------------------------------ */

function readBodyText(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(payload));
}

async function startMegaApiServer(svcSecret: string): Promise<MegaApiServer> {
  const sessions = new Map<string, string>();
  const issuedTokens: string[] = [];
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const stats = { logins: 0, rejectedLogins: 0, ordersHits: 0, logouts: 0, eventsHits: 0, metricsHits: 0 };
  let flakyMetrics = false;
  let metricsSeq = 0;

  const schedule = (fn: () => void, ms: number): void => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const cookieSid = /(?:^|;\s*)sid=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1];

      if (method === "POST" && pathname === "/login") {
        let body: { username?: unknown; secret?: unknown } = {};
        try {
          body = JSON.parse(await readBodyText(req)) as typeof body;
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
          return;
        }
        if (body.username !== "operator" || body.secret !== svcSecret) {
          stats.rejectedLogins += 1;
          const attempted = String(body.secret ?? "");
          // Intentionally reflect the attempted secret (raw + URL-encoded) so oracle redaction is genuinely proven.
          sendJson(res, 401, {
            ok: false,
            message: `invalid credentials for operator (attempted ${attempted})`,
            next: `/login?user=operator&secret=${encodeURIComponent(attempted)}`
          });
          return;
        }
        const sid = crypto.randomBytes(16).toString("hex");
        const token = crypto.randomBytes(24).toString("hex");
        sessions.set(sid, token);
        issuedTokens.push(sid, token);
        stats.logins += 1;
        sendJson(
          res,
          200,
          {
            ok: true,
            token,
            user: { name: "operator", role: "admin" },
            message: "welcome operator",
            next: "/orders"
          },
          { "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Strict` }
        );
        return;
      }

      if (method === "GET" && pathname === "/orders") {
        const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
        const authed = Boolean(cookieSid && bearer && sessions.get(cookieSid) === bearer);
        if (!authed) {
          sendJson(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        stats.ordersHits += 1;
        sendJson(res, 200, {
          ok: true,
          orders: [{ id: "ord-101", cents: 1500 }],
          totalCents: 1500
        });
        return;
      }

      if (method === "POST" && pathname === "/logout") {
        if (cookieSid) sessions.delete(cookieSid);
        stats.logouts += 1;
        sendJson(res, 200, { ok: true, loggedOut: true }, { "set-cookie": "sid=; Path=/; Max-Age=0" });
        return;
      }

      if (method === "GET" && pathname === "/events") {
        stats.eventsHits += 1;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          "x-stream-mode": "sse"
        });
        const chunks = [
          ": keepalive\r\n",
          'event: delta\r\nid: 1\r\ndata: {"seq":1,',
          '"chunk":"alpha"}\r\n\r\n',
          'event: delta\nid: 2\ndata: {"seq":2,"chunk":"beta"}\n\n',
          "event: done\ndata: [DONE]\n\n"
        ];
        let idx = 0;
        const sendNext = (): void => {
          if (res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) {
            res.end();
            return;
          }
          res.write(chunks[idx++]!);
          schedule(sendNext, 5);
        };
        sendNext();
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        stats.metricsHits += 1;
        if (flakyMetrics) {
          metricsSeq += 1;
          sendJson(res, 200, {
            service: "mega-service-c9",
            status: "stable",
            activeWorkers: 4,
            observedAt: new Date(Date.UTC(2026, 11, 4, 19, 0, metricsSeq, metricsSeq * 37)).toISOString(),
            requestId: crypto.randomUUID()
          });
          return;
        }
        sendJson(res, 200, {
          service: "mega-service-c9",
          status: "stable",
          activeWorkers: 4,
          observedAt: "2026-12-04T19:00:00.000Z",
          requestId: "00000000-0000-4000-8000-000000000001"
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal" });
    });
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    stats,
    issuedTokens,
    setFlakyMetrics(enabled: boolean) {
      flakyMetrics = enabled;
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function startMegaWebServer(): Promise<MegaWebServer> {
  const sockets = new Set<net.Socket>();
  let broken = false;
  let hits = 0;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/") {
      hits += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(broken ? BROKEN_WEB_HTML : GOOD_WEB_HTML);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    get hits() {
      return hits;
    },
    setBroken(next: boolean) {
      broken = next;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/* ------------------------------------------------------------------ *
 * Stdio JSON-RPC 2.0 MCP client harness
 * ------------------------------------------------------------------ */

function startMcpClient(opts: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: opts.cwd,
    env: { ...opts.env, VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }>();
  const rawResponses: string[] = [];
  let buffer = "";
  let stderr = "";
  let nextId = 1;

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      rawResponses.push(line);
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown, rawParams?: string): Promise<RpcResponse> {
    const id = nextId++;
    const line =
      rawParams !== undefined
        ? `{"jsonrpc":"2.0","id":${id},"method":${JSON.stringify(method)},"params":${rawParams}}`
        : JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 60_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(line + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function shutdownGracefully(timeoutMs = 15_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        closePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            child.kill();
            reject(new Error(`MCP server did not exit cleanly after stdin EOF (${timeoutMs}ms); stderr=${stderr}`));
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function forceClose(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await closePromise;
  }

  return {
    request,
    notify,
    shutdownGracefully,
    forceClose,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

/* ------------------------------------------------------------------ *
 * Unified Cycles 1–9 Offline Full-Stack Mega-Gauntlet
 * ------------------------------------------------------------------ */

test(
  "Cycle 9 unified full-stack mega-gauntlet across Cycles 1–9 (discover, lock, lint+strength, multi-domain verify+reskin+plugins+holdout, affected, diagnose+flake, smart watch, stdio MCP, zero residue)",
  { timeout: 180_000 },
  async () => {
    const repoHadVibecodeBefore = fs.existsSync(path.join(ROOT, ".vibecode"));
    assert.equal(repoHadVibecodeBefore, false, "repo root must start free of .vibecode/");

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-mega-"));
    const workDir = path.join(tempRoot, "workspace");
    fs.mkdirSync(workDir, { recursive: true });

    const vaultCanary = "vault-mega-c9-canary-7731";
    const { env, vaultDir } = makeIsolatedEnv(tempRoot, vaultCanary);
    const svcSecret = makeRuntimeSecret("svc");
    const wrongSvcSecret = makeRuntimeSecret("wrong");
    const holdoutSentinel = "MEGA_C9_HOLDOUT_SENTINEL_9184";

    const forbiddenLiterals = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel
    ] as const;

    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    const api = await startMegaApiServer(svcSecret);
    const web = await startMegaWebServer();
    let watcher: WatchHandle | null = null;
    let mcp: ReturnType<typeof startMcpClient> | null = null;

    const allSecrets = (): string[] => [svcSecret, wrongSvcSecret, ...api.issuedTokens];
    const cliTarget = `"${process.execPath}" src/cli/app.mjs`;
    const targetMapArgs = (): string[] => [
      "--target-map",
      `cli=${cliTarget}`,
      "--target-map",
      `api=${api.url}`,
      "--target-map",
      `web=${web.url}`
    ];

    try {
      scaffoldMegaGitWorkspace(workDir, holdoutSentinel, env);

      // ================================================================
      // 1. Cycle 1: `discover --pretty` + `lock --check` (pass -> tamper -> restore)
      // ================================================================
      const discoverPretty = await runCliAsync(["discover", "--pretty"], workDir, env);
      assert.equal(discoverPretty.status, 0, `discover --pretty failed:\n${discoverPretty.stdout}\n${discoverPretty.stderr}`);
      assert.equal(discoverPretty.stdout.includes(ANSI_ESCAPE), false, "discover --pretty must emit zero ANSI");
      assert.match(discoverPretty.stdout, /mega-service-c9/);
      assert.match(discoverPretty.stdout, /Express/i);
      assert.match(discoverPretty.stdout, /\/orders/);
      assert.match(discoverPretty.stdout, /\/login/);
      assert.match(discoverPretty.stdout, /\/events/);
      assert.match(discoverPretty.stdout, /\/metrics/);

      const discoverJson = await runCliAsync<ProjectDiscoveryReport>(["discover"], workDir, env);
      assert.equal(discoverJson.status, 0, discoverJson.stderr);
      assert.ok(discoverJson.json && discoverJson.json.ok === true);
      assert.ok(discoverJson.json.ecosystems.includes("node"));
      assert.ok(discoverJson.json.frameworks.some((f) => f.id === "express"));
      assert.ok(discoverJson.json.entrypoints.some((e) => e.kind === "cli" && e.path === "src/cli/app.mjs"));
      const discoveredRoutePaths = new Set(discoverJson.json.routes.map((r) => r.path));
      for (const expectedRoute of ["/login", "/orders", "/logout", "/events", "/metrics"]) {
        assert.equal(discoveredRoutePaths.has(expectedRoute), true, `expected discover to detect route ${expectedRoute}`);
      }

      // Write hardened multi-domain contract + isolated external vault holdout + lock manifest
      const hardenedContract = buildHardenedMegaContract(holdoutSentinel);
      writeContract(hardenedContract, workDir, { force: true, replaceHoldouts: true });
      const contractPath = path.join(workDir, ".vibecode", "contract.json");
      const rawContractText = fs.readFileSync(contractPath, "utf8");
      assert.equal(rawContractText.includes(HOLDOUT_INVARIANT_ID), false, "holdout must be split into external vault");
      assert.equal(rawContractText.includes(holdoutSentinel), false, "holdout sentinel must never enter contract.json");
      assert.equal(rawContractText.includes("{{vars.SVC_SECRET}}"), true, "contract must reference runtime var template");
      assert.equal(rawContractText.includes(svcSecret), false, "runtime secret must never enter contract.json");

      writeLockForCurrentContract(workDir);

      // Clean lock --check passes
      const lockCheckPass = await runCliAsync<LockCheckResult>(["lock", "--check"], workDir, env);
      assert.equal(lockCheckPass.status, 0, `lock --check failed:\n${lockCheckPass.stdout}\n${lockCheckPass.stderr}`);
      assert.equal(lockCheckPass.json?.exists, true);
      assert.equal(lockCheckPass.json?.valid, true);
      assert.equal(lockCheckPass.json?.contractTampered, false);

      // Unauthorized contract edit -> lock --check detects tampering (exit 1)
      fs.writeFileSync(contractPath, rawContractText.replace('"totalCents": 1500', '"totalCents": 1'), "utf8");
      const lockCheckTampered = await runCliAsync<LockCheckResult>(["lock", "--check"], workDir, env);
      assert.equal(lockCheckTampered.status, 1, "tampered contract must fail lock --check with exit 1");
      assert.equal(lockCheckTampered.json?.valid, false);
      assert.equal(lockCheckTampered.json?.contractTampered, true);

      // Restore contract -> lock --check passes again (exit 0)
      fs.writeFileSync(contractPath, rawContractText, "utf8");
      const lockCheckRestored = await runCliAsync<LockCheckResult>(["lock", "--check"], workDir, env);
      assert.equal(lockCheckRestored.status, 0, `restored lock --check failed:\n${lockCheckRestored.stdout}`);
      assert.equal(lockCheckRestored.json?.valid, true);
      assert.equal(lockCheckRestored.json?.contractTampered, false);

      // ================================================================
      // 2. Cycles 8 & 9: `lint --strength --strict --pretty` (weak FAIL vs hardened PASS)
      // ================================================================
      writeContract(buildWeakDraftContract(), workDir, { force: true, replaceHoldouts: true });
      const weakLintPretty = await runCliAsync(["lint", "--strength", "--strict", "--pretty"], workDir, env);
      assert.equal(weakLintPretty.status, 1, `expected weak draft to fail with exit 1:\n${weakLintPretty.stdout}`);
      assert.equal(weakLintPretty.stdout.includes(ANSI_ESCAPE), false, "lint --pretty must emit zero ANSI");
      assert.match(weakLintPretty.stdout, /Combined Gate: FAIL/);
      assert.match(weakLintPretty.stdout, /Oracle strength audit: grade [DF]/);

      const weakLintJson = await runCliAsync<ContractLintReport & { strength?: MutationAuditReport }>(
        ["lint", "--strength", "--strict"],
        workDir,
        env
      );
      assert.equal(weakLintJson.status, 1);
      assert.equal(weakLintJson.json?.ok, false);
      assert.equal(weakLintJson.json?.strength?.ok, false);
      assert.match(weakLintJson.json?.strength?.grade ?? "", /^[DF]$/);
      assert.ok(weakLintJson.json?.strength?.contractRisks.some((r) => r.code === "ZERO_HOLDOUTS"));

      // Restore hardened multi-domain contract + holdout -> passes lint + strength with Combined Gate: PASS and grade A/B
      writeContract(hardenedContract, workDir, { force: true, replaceHoldouts: true });
      const strongLintPretty = await runCliAsync(["lint", "--strength", "--strict", "--pretty"], workDir, env);
      assert.equal(
        strongLintPretty.status,
        0,
        `expected hardened contract to pass lint --strength --strict --pretty:\n${strongLintPretty.stdout}\n${strongLintPretty.stderr}`
      );
      assert.equal(strongLintPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(strongLintPretty.stdout, /Combined Gate: PASS \(exit 0\)/);
      assert.match(strongLintPretty.stdout, /Oracle strength audit: grade [AB]/);

      const strongLintJson = await runCliAsync<ContractLintReport & { strength?: MutationAuditReport }>(
        ["lint", "--strength", "--strict"],
        workDir,
        env
      );
      assert.equal(strongLintJson.status, 0);
      assert.equal(strongLintJson.json?.ok, true);
      assert.equal(strongLintJson.json?.summary.errors, 0);
      assert.equal(strongLintJson.json?.summary.warnings, 0);
      assert.match(strongLintJson.json?.strength?.grade ?? "", /^[AB]$/);
      assert.equal(strongLintJson.json?.strength?.score, 100);
      assert.equal(strongLintJson.json?.strength?.summary.holdouts, 1);
      assert.equal(strongLintJson.json?.strength?.summary.invariants, VISIBLE_INVARIANT_IDS.length);

      // Reconfirm lock remains valid after restoring the deterministic hardened contract, then commit baseline git tree
      const lockStillClean = await runCliAsync<LockCheckResult>(["lock", "--check"], workDir, env);
      assert.equal(lockStillClean.status, 0, lockStillClean.stdout + lockStillClean.stderr);
      assert.equal(lockStillClean.json?.valid, true);
      assert.equal(lockStillClean.json?.contractTampered, false);

      runGit(workDir, ["add", "-A"], env);
      runGit(workDir, ["commit", "-q", "-m", "baseline mega-service-c9 with locked hardened contract"], env);

      // ================================================================
      // 3. Cycles 4–9: Full-stack single `verify` (NO `--target`!)
      // ================================================================
      const fullVerify = await runCliAsync<ParityReport & { cacheBypassedReason?: string; reportHtmlPath?: string }>(
        [
          "verify",
          ...targetMapArgs(),
          "--var",
          `SVC_SECRET=${svcSecret}`,
          "--mode",
          "reskin",
          "--concurrency",
          "4",
          "--plugin",
          "plugins/custom-check.mjs",
          "--cache",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(
        fullVerify.status,
        0,
        `full-stack verify failed:\nstdout:\n${fullVerify.stdout}\nstderr:\n${fullVerify.stderr}`
      );
      assert.ok(fullVerify.json, "expected JSON ParityReport from full-stack verify");
      assert.equal(fullVerify.json.gate.passed, true);
      assert.equal(fullVerify.json.gate.status, "pass");
      assert.equal(fullVerify.json.hard.passed, ALL_EXPECTED_IDS.length);
      assert.equal(fullVerify.json.hard.total, ALL_EXPECTED_IDS.length);
      assert.equal(fullVerify.json.parity, 1);
      assert.deepEqual(
        fullVerify.json.results.map((r) => r.id),
        [...ALL_EXPECTED_IDS],
        "bounded concurrency=4 must preserve exact deterministic invariant + holdout ordering"
      );
      for (const r of fullVerify.json.results) {
        assert.equal(r.status, "pass", `expected ${r.id} to pass, got ${JSON.stringify(r)}`);
      }
      const holdoutResult = fullVerify.json.results.find((r) => r.id === HOLDOUT_INVARIANT_ID);
      assert.equal(holdoutResult?.status, "pass", "isolated vault holdout invariant must pass");
      assert.equal(JSON.stringify(holdoutResult).includes(holdoutSentinel), false, "holdout result must never leak sentinel");
      assert.equal(fullVerify.json.cacheBypassedReason, "runtime_vars_present");
      assert.equal(
        fs.existsSync(path.join(workDir, ".vibecode", "cache.json")),
        false,
        "replay cache must never be written when runtime vars are present"
      );
      assert.equal(api.stats.logins, 1);
      assert.equal(api.stats.ordersHits, 1);
      assert.equal(api.stats.logouts, 1, "finallySteps logout must run after orders workflow");
      assert.equal(api.stats.eventsHits, 1);
      assert.equal(api.stats.metricsHits, 1);

      const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
      const reportHtmlPath = path.join(workDir, ".vibecode", "report.html");
      assert.equal(fs.existsSync(lastReportPath), true, "verify must write .vibecode/last-report.json");
      assert.equal(fs.existsSync(reportHtmlPath), true, "verify must write .vibecode/report.html");

      assertNoLeaks(
        [
          { label: "step3 stdout", content: fullVerify.stdout },
          { label: "step3 stderr", content: fullVerify.stderr },
          { label: "step3 last-report.json", content: fs.readFileSync(lastReportPath, "utf8") },
          { label: "step3 report.html", content: fs.readFileSync(reportHtmlPath, "utf8") }
        ],
        { secrets: allSecrets(), literalNeedles: forbiddenLiterals }
      );

      // ================================================================
      // 4. Cycle 8: `verify --affected` (leaf pricing -> orders) + consecutive run without false fallback
      // ================================================================
      fs.appendFileSync(path.join(workDir, "src", "lib", "pricing.mjs"), "// cycle 9 pricing refinement\n", "utf8");
      const ordersBeforeAff1 = api.stats.ordersHits;
      const eventsBeforeAff1 = api.stats.eventsHits;
      const metricsBeforeAff1 = api.stats.metricsHits;

      const affectedRun1 = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetMapArgs(), "--var", `SVC_SECRET=${svcSecret}`],
        workDir,
        env
      );
      assert.equal(
        affectedRun1.status,
        0,
        `verify --affected #1 failed:\nstdout:\n${affectedRun1.stdout}\nstderr:\n${affectedRun1.stderr}`
      );
      assert.ok(affectedRun1.json?.impact, "expected impact payload from verify --affected");
      assert.equal(affectedRun1.json.impact.fallbackToFull, false);
      assert.equal(affectedRun1.json.impact.fallbackReason, "none");
      assert.deepEqual(affectedRun1.json.impact.changedFiles, ["src/lib/pricing.mjs"]);
      assert.deepEqual(affectedRun1.json.impact.transitiveFiles, ["src/routes/orders.mjs"]);
      assert.deepEqual(affectedRun1.json.impact.selectedInvariantIds, ["inv-api-orders-flow"]);
      assert.equal(affectedRun1.json.impact.skippedInvariantIds.length, VISIBLE_INVARIANT_IDS.length - 1);
      assert.deepEqual(
        affectedRun1.json.results.map((r) => r.id),
        ["inv-api-orders-flow"]
      );
      assert.equal(api.stats.ordersHits, ordersBeforeAff1 + 1, "selected orders workflow must execute");
      assert.equal(api.stats.eventsHits, eventsBeforeAff1, "unrelated SSE stream must be skipped");
      assert.equal(api.stats.metricsHits, metricsBeforeAff1, "unrelated metrics endpoint must be skipped");

      // Second consecutive verify --affected while untracked .vibecode/last-report.json & report.html exist on disk
      assert.equal(fs.existsSync(lastReportPath), true);
      assert.equal(fs.existsSync(reportHtmlPath), true);
      const affectedRun2 = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetMapArgs(), "--var", `SVC_SECRET=${svcSecret}`],
        workDir,
        env
      );
      assert.equal(
        affectedRun2.status,
        0,
        `verify --affected #2 failed:\nstdout:\n${affectedRun2.stdout}\nstderr:\n${affectedRun2.stderr}`
      );
      assert.equal(affectedRun2.json?.impact?.fallbackToFull, false, "ephemeral .vibecode outputs must not trigger fallback");
      assert.equal(affectedRun2.json?.impact?.fallbackReason, "none");
      assert.deepEqual(affectedRun2.json?.impact?.changedFiles, ["src/lib/pricing.mjs"]);
      assert.deepEqual(affectedRun2.json?.impact?.selectedInvariantIds, ["inv-api-orders-flow"]);
      assert.equal(api.stats.ordersHits, ordersBeforeAff1 + 2);
      assert.equal(api.stats.eventsHits, eventsBeforeAff1);
      assert.equal(api.stats.metricsHits, metricsBeforeAff1);

      runGit(workDir, ["checkout", "--", "src/lib/pricing.mjs"], env);

      // ================================================================
      // 5. Cycles 2 & 9: Broken web HTML + wrong --var -> verify + diagnose --brief --pretty + flake --runs 3
      // ================================================================
      web.setBroken(true);
      const logoutsBeforeBroken = api.stats.logouts;
      const brokenVerify = await runCliAsync<ParityReport>(
        [
          "verify",
          ...targetMapArgs(),
          "--var",
          `SVC_SECRET=${wrongSvcSecret}`,
          "--mode",
          "reskin",
          "--concurrency",
          "4",
          "--plugin",
          "plugins/custom-check.mjs",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(
        brokenVerify.status,
        1,
        `expected broken web + wrong var verify to exit 1:\n${brokenVerify.stdout}\n${brokenVerify.stderr}`
      );
      assert.ok(
        brokenVerify.json,
        `expected JSON from brokenVerify:\nstdout:\n${brokenVerify.stdout}\nstderr:\n${brokenVerify.stderr}`
      );
      assert.equal(brokenVerify.json.gate.passed, false);
      assert.equal(api.stats.rejectedLogins, 1);
      assert.equal(api.stats.logouts, logoutsBeforeBroken + 1, "finallySteps logout must run even on failed login");

      const brokenById = new Map(brokenVerify.json.results.map((r) => [r.id, r]));
      const apiFail = brokenById.get("inv-api-orders-flow");
      const webFail = brokenById.get("inv-web-ui-states");
      assert.equal(apiFail?.status, "fail");
      assert.equal(webFail?.status, "fail");
      assert.equal(brokenById.get("inv-cli-status")?.status, "pass");
      assert.equal(brokenById.get("inv-repo-logo-a11y")?.status, "pass");
      assert.equal(brokenById.get("inv-repo-state-file")?.status, "pass");
      assert.equal(brokenById.get("inv-plugin-mega-custom")?.status, "pass");

      // Verify clean single-quoted repro (no ugly \" escapes) with --var SVC_SECRET=<REDACTED>
      const apiRepro = String(apiFail?.repro ?? "");
      const webRepro = String(webFail?.repro ?? "");
      for (const repro of [apiRepro, webRepro]) {
        assert.match(repro, /--var SVC_SECRET=<REDACTED>/);
        assert.doesNotMatch(repro, /--target "/, "multi-domain repro must not emit --target when only --target-map was passed");
        if (!cliTarget.includes("'")) {
          assert.equal(
            repro.includes(`--target-map 'cli=${cliTarget}'`),
            true,
            `expected clean single-quoted cli target-map in repro, got: ${repro}`
          );
          assert.equal(repro.includes('\\"'), false, `expected no escaped double quotes in repro, got: ${repro}`);
        }
      }
      // Verify sloppy reflected wrong secret was redacted and no doubled (STATE_ORDER_BROKEN) noise in workflow failure
      const apiFailText = (apiFail?.failures ?? []).join("\n");
      assert.match(apiFailText, /\[REDACTED/);
      assert.equal(apiFailText.includes("(STATE_ORDER_BROKEN)"), false, "workflow failure must not carry doubled (STATE_ORDER_BROKEN) noise");

      // `diagnose --brief --pretty` + JSON
      const diagBriefPretty = await runCliAsync(["diagnose", "--brief", "--pretty"], workDir, env);
      assert.equal(diagBriefPretty.status, 1, `expected diagnose --brief --pretty exit 1:\n${diagBriefPretty.stdout}`);
      assert.equal(diagBriefPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(diagBriefPretty.stdout, /STATE_ORDER_BROKEN/);
      assert.equal(
        diagBriefPretty.stdout.includes("(STATE_ORDER_BROKEN)"),
        false,
        `diagnose --brief --pretty must not emit doubled (STATE_ORDER_BROKEN) noise:\n${diagBriefPretty.stdout}`
      );
      assert.ok(
        diagBriefPretty.stdout.trim().length > 0 && diagBriefPretty.stdout.trim().length <= 2400,
        `expected bounded repairBrief (<=2400 chars), got ${diagBriefPretty.stdout.trim().length}`
      );

      const diagJson = await runCliAsync<DiagnosisReport>(["diagnose"], workDir, env);
      assert.equal(diagJson.status, 1);
      assert.ok(diagJson.json);
      assert.equal(diagJson.json.items.find((i) => i.invariantId === "inv-web-ui-states")?.category, "STATE_ORDER_BROKEN");
      assert.equal(diagJson.json.items.find((i) => i.invariantId === "inv-api-orders-flow")?.category, "AUTH_FAILURE");
      assert.ok(diagJson.json.repairBrief.length > 0 && diagJson.json.repairBrief.length <= 2400);
      assert.equal(diagJson.json.repairBrief.includes("(STATE_ORDER_BROKEN)"), false);

      assertNoLeaks(
        [
          { label: "brokenVerify stdout", content: brokenVerify.stdout },
          { label: "brokenVerify stderr", content: brokenVerify.stderr },
          { label: "diagBriefPretty", content: diagBriefPretty.stdout + diagBriefPretty.stderr },
          { label: "diagJson", content: diagJson.stdout + diagJson.stderr },
          ...readVibecodeArtifactEntries(workDir, "step5")
        ],
        { secrets: allSecrets(), literalNeedles: forbiddenLiterals }
      );
      assert.equal((diagBriefPretty.stdout + diagJson.stdout).includes(HOLDOUT_INVARIANT_ID), false, "diagnose must not mention passing holdout ID");

      // Restore clean web state, enable volatile timestamp+requestId on GET /metrics -> `flake --runs 3`
      web.setBroken(false);
      api.setFlakyMetrics(true);
      const flakeRes = await runCliAsync<FlakeAnalysisReport>(
        ["flake", "--target-map", `api=${api.url}`, "--runs", "3", "--invariant", "inv-api-metrics"],
        workDir,
        env
      );
      assert.equal(flakeRes.status, 1, `expected flake run on volatile /metrics to exit 1:\n${flakeRes.stdout}\n${flakeRes.stderr}`);
      assert.ok(flakeRes.json, "expected JSON FlakeAnalysisReport");
      assert.equal(flakeRes.json.ok, false);
      assert.equal(flakeRes.json.hasFlakes, true);
      assert.equal(flakeRes.json.runs, 3);
      const metricsFlake = flakeRes.json.invariants.find((inv) => inv.id === "inv-api-metrics");
      assert.ok(metricsFlake, "expected inv-api-metrics entry in flake report");
      assert.equal(metricsFlake.classification, "nondeterministic_output");
      assert.equal(metricsFlake.distinctOutputHashes, 3);
      assert.equal(metricsFlake.nondeterminismKinds.includes("timestamps"), true);
      assert.equal(metricsFlake.nondeterminismKinds.includes("uuids_or_ids"), true);
      assert.equal(flakeRes.json.suggestedNormalizeModes.includes("timestamps"), true);
      assert.ok(
        metricsFlake.suggestedRules.some(
          (r) => r.kind === "timestamps" && r.normalizeModes.includes("timestamps") && r.contractHint.includes("expected.normalize")
        ),
        `expected expected.normalize suggestion, got: ${JSON.stringify(metricsFlake.suggestedRules)}`
      );
      api.setFlakyMetrics(false);

      // ================================================================
      // 6. Cycle 8: `startWatch({ smart: true, targets, vars, mode, concurrency })`
      // ================================================================
      const watchRegistry = createDefaultPluginRegistry();
      await loadLocalPlugins(workDir, ["plugins/custom-check.mjs"], { registry: watchRegistry });

      const watchEvents: WatchRunEvent[] = [];
      const watchExecutedIds: Array<string[] | "ALL"> = [];
      const watchErrors: unknown[] = [];
      const ordersBeforeWatch = api.stats.ordersHits;

      watcher = await startWatch(
        {
          smart: true,
          targets: { cli: cliTarget, api: api.url, web: web.url },
          vars: { SVC_SECRET: svcSecret },
          mode: "reskin",
          concurrency: 4,
          strict: true,
          cwd: workDir,
          watchPaths: [path.join(workDir, "src")],
          debounceMs: 20,
          onRun: (ev) => watchEvents.push(ev),
          onError: (err) => watchErrors.push(err)
        },
        {
          verifyContract: async (contract, ctx, deps) => {
            watchExecutedIds.push(ctx.invariantIds && ctx.invariantIds.length > 0 ? [...ctx.invariantIds] : "ALL");
            return verifyContract(contract, { ...ctx, pluginRegistry: watchRegistry }, deps);
          }
        }
      );

      // Initial full pass
      assert.equal(watchEvents.length, 1);
      assert.equal(watchEvents[0]!.reason, "initial");
      assert.equal(
        watchEvents[0]!.report.gate.status,
        "pass",
        `initial watch run failed: ${JSON.stringify(watchEvents[0]!.report.results.filter((r) => r.status !== "pass"))}`
      );
      assert.equal(watchEvents[0]!.report.hard.passed, ALL_EXPECTED_IDS.length);
      assert.equal(watchExecutedIds[0], "ALL");
      assert.equal(api.stats.ordersHits, ordersBeforeWatch + 1);

      const svgPath = path.join(workDir, "assets", "logo.svg");

      // Edit assets/logo.svg -> break a11y (remove <title>) -> selective re-run only runs inv-repo-logo-a11y
      fs.writeFileSync(svgPath, BROKEN_LOGO_SVG, "utf8");
      watcher.trigger([svgPath]);
      const watchBreak = await waitForWatchEvents(watchEvents, 2, "watch run #2 (broken logo.svg)");
      assert.equal(watchBreak.impact?.fallbackToFull, false);
      assert.deepEqual(watchBreak.impact?.selectedInvariantIds, ["inv-repo-logo-a11y"]);
      assert.deepEqual(watchExecutedIds[1], ["inv-repo-logo-a11y"]);
      assert.equal(watchBreak.report.gate.status, "fail");
      assert.deepEqual(watchBreak.newlyBroken, ["inv-repo-logo-a11y"]);
      assert.equal(api.stats.ordersHits, ordersBeforeWatch + 1, "cached API invariant must not re-run on SVG edit");

      // Edit assets/logo.svg -> restore valid accessible SVG (v2 title) -> selective re-run recovers while keeping cached passes
      fs.writeFileSync(svgPath, UPDATED_LOGO_SVG, "utf8");
      watcher.trigger([svgPath]);
      const watchFix = await waitForWatchEvents(watchEvents, 3, "watch run #3 (fixed logo.svg)");
      assert.equal(watchFix.impact?.fallbackToFull, false);
      assert.deepEqual(watchFix.impact?.selectedInvariantIds, ["inv-repo-logo-a11y"]);
      assert.deepEqual(watchExecutedIds[2], ["inv-repo-logo-a11y"]);
      assert.equal(watchFix.report.gate.status, "pass");
      assert.deepEqual(watchFix.newlyFixed, ["inv-repo-logo-a11y"]);
      assert.equal(watchFix.report.hard.passed, ALL_EXPECTED_IDS.length);
      assert.deepEqual(
        watchFix.report.results.map((r) => r.id),
        [...ALL_EXPECTED_IDS],
        "smart watch merged report must preserve all cached passes in deterministic order"
      );
      assert.equal(api.stats.ordersHits, ordersBeforeWatch + 1, "orders API must stay cached across SVG edits");
      assert.equal(watchErrors.length, 0, `unexpected watch errors: ${JSON.stringify(watchErrors)}`);

      const watchLog = watchEvents
        .map((ev) => formatWatchEvent(ev, { vars: { SVC_SECRET: svcSecret } }))
        .concat(watchEvents.map((ev) => formatPrettyWatchEvent(ev, { color: false, vars: { SVC_SECRET: svcSecret } })))
        .join("\n");
      assert.match(watchLog, /smart=1\/9/);
      assertNoLeaks([{ label: "watch formatted output", content: watchLog }], {
        secrets: allSecrets(),
        literalNeedles: [...forbiddenLiterals, HOLDOUT_INVARIANT_ID]
      });

      await watcher.close();
      await watcher.done;
      watcher = null;
      runGit(workDir, ["checkout", "--", "assets/logo.svg"], env);

      // ================================================================
      // 7. Cycles 1–9: Real `dist/cli.js mcp` stdio JSON-RPC 2.0
      // ================================================================
      // Edit leaf src/lib/pricing.mjs so vibecode_verify(affected: true) selects inv-api-orders-flow cleanly
      fs.appendFileSync(path.join(workDir, "src", "lib", "pricing.mjs"), "// mcp affected probe\n", "utf8");

      mcp = startMcpClient({ cwd: workDir, env });

      const initRes = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mega-gauntlet-c9", version: "1.0.0" }
      });
      assert.equal(initRes.error, undefined, JSON.stringify(initRes));
      assert.equal((initRes.result as { protocolVersion?: string })?.protocolVersion, "2025-06-18");
      assert.equal((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "vibecode-anything");
      mcp.notify("notifications/initialized");

      const listRes = await mcp.request("tools/list");
      assert.equal(listRes.error, undefined);
      const tools = (listRes.result as { tools?: Array<{ name: string; inputSchema: Record<string, unknown> }> })?.tools ?? [];
      const toolNames = new Set(tools.map((t) => t.name));
      for (const expectedTool of ["vibecode_discover", "vibecode_lock", "vibecode_verify", "vibecode_diagnose"]) {
        assert.equal(toolNames.has(expectedTool), true, `missing MCP tool ${expectedTool}`);
      }
      const verifySchema = tools.find((t) => t.name === "vibecode_verify")?.inputSchema as {
        additionalProperties?: boolean;
        properties?: Record<string, unknown>;
      };
      assert.equal(verifySchema?.additionalProperties, false);
      assert.equal(verifySchema?.properties?.plugin, undefined, "MCP must not expose plugin property");
      assert.equal(verifySchema?.properties?.plugins, undefined, "MCP must not expose plugins property");

      // vibecode_discover
      const mcpDiscover = await mcp.request("tools/call", { name: "vibecode_discover", arguments: {} });
      assert.equal(mcpDiscover.error, undefined);
      assert.notEqual(mcpDiscover.result?.isError, true, JSON.stringify(mcpDiscover));
      const discSc = mcpDiscover.result?.structuredContent as unknown as ProjectDiscoveryReport;
      assert.equal(discSc.ok, true);
      assert.ok(discSc.ecosystems.includes("node"));
      assert.ok(discSc.routes.some((r) => r.path === "/orders"));

      // vibecode_lock({ check: true })
      const mcpLock = await mcp.request("tools/call", { name: "vibecode_lock", arguments: { check: true } });
      assert.equal(mcpLock.error, undefined);
      assert.notEqual(mcpLock.result?.isError, true, JSON.stringify(mcpLock));
      const lockSc = mcpLock.result?.structuredContent as unknown as LockCheckResult & { ok: boolean };
      assert.equal(lockSc.ok, true);
      assert.equal(lockSc.exists, true);
      assert.equal(lockSc.valid, true);
      assert.equal(lockSc.contractTampered, false);

      // vibecode_verify({ targets, vars, affected: true, mode: "reskin", concurrency: 4, useCache: true })
      const mcpTargets = { cli: cliTarget, api: api.url, web: web.url };
      const ordersBeforeMcp = api.stats.ordersHits;
      const mcpVerify = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          targets: mcpTargets,
          vars: { SVC_SECRET: svcSecret },
          affected: true,
          mode: "reskin",
          concurrency: 4,
          useCache: true,
          strict: true
        }
      });
      assert.equal(mcpVerify.error, undefined);
      assert.notEqual(mcpVerify.result?.isError, true, JSON.stringify(mcpVerify));
      const verifySc = mcpVerify.result?.structuredContent as unknown as ParityReport & {
        impact?: ImpactAnalysisReport;
        cacheBypassedReason?: string;
      };
      assert.equal(verifySc.gate.passed, true);
      assert.equal(verifySc.gate.status, "pass");
      assert.equal(verifySc.cacheBypassedReason, "runtime_vars_present");
      assert.equal(verifySc.impact?.fallbackToFull, false);
      assert.deepEqual(verifySc.impact?.selectedInvariantIds, ["inv-api-orders-flow"]);
      assert.equal(api.stats.ordersHits, ordersBeforeMcp + 1);

      // vibecode_diagnose({ includeStrength: true })
      const mcpDiag = await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { includeStrength: true }
      });
      assert.equal(mcpDiag.error, undefined);
      assert.notEqual(mcpDiag.result?.isError, true, JSON.stringify(mcpDiag));
      const diagSc = mcpDiag.result?.structuredContent as unknown as DiagnosisReport & { strength?: MutationAuditReport };
      assert.equal(diagSc.ok, true);
      assert.equal(diagSc.totalDiagnosed, 0);
      assert.ok(diagSc.strength, "expected strength audit in vibecode_diagnose(includeStrength:true)");
      assert.equal(diagSc.strength.grade, "A");
      assert.equal(diagSc.strength.score, 100);
      assert.equal(diagSc.strength.summary.holdouts, 1);
      assert.ok(
        diagSc.strength.hardeningBrief.length > 0 &&
          diagSc.strength.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS
      );

      // Reject typo/unknown keys and plugin/plugins on vibecode_verify
      const loginsBeforeReject = api.stats.logins;
      const rejectedCalls: Array<{ label: string; pattern: RegExp; res: RpcResponse }> = [
        {
          label: "typo concurreny",
          pattern: /Unexpected vibecode_verify argument:/,
          res: await mcp.request("tools/call", {
            name: "vibecode_verify",
            arguments: { targets: mcpTargets, vars: { SVC_SECRET: svcSecret }, concurreny: 4 }
          })
        },
        {
          label: "unknown targetMap",
          pattern: /Unexpected vibecode_verify argument:/,
          res: await mcp.request("tools/call", {
            name: "vibecode_verify",
            arguments: { targetMap: mcpTargets, vars: { SVC_SECRET: svcSecret } }
          })
        },
        {
          label: "own __proto__",
          pattern: /Unexpected vibecode_verify argument:|CONFIG_INVALID/,
          res: await mcp.request(
            "tools/call",
            undefined,
            `{"name":"vibecode_verify","arguments":{"targets":${JSON.stringify(mcpTargets)},"vars":{"SVC_SECRET":${JSON.stringify(svcSecret)}},"__proto__":"x"}}`
          )
        },
        {
          label: "forbidden plugin",
          pattern: /CLI-only|not permitted/i,
          res: await mcp.request("tools/call", {
            name: "vibecode_verify",
            arguments: { targets: mcpTargets, vars: { SVC_SECRET: svcSecret }, plugin: "plugins/custom-check.mjs" }
          })
        },
        {
          label: "forbidden plugins",
          pattern: /CLI-only|not permitted/i,
          res: await mcp.request("tools/call", {
            name: "vibecode_verify",
            arguments: { targets: mcpTargets, vars: { SVC_SECRET: svcSecret }, plugins: ["plugins/custom-check.mjs"] }
          })
        }
      ];
      for (const item of rejectedCalls) {
        assert.equal(item.res.error, undefined, `${item.label}: should return tool isError result`);
        assert.equal(item.res.result?.isError, true, `${item.label}: expected isError=true`);
        const errObj = (item.res.result?.structuredContent?.error ?? {}) as { code?: string; message?: string };
        assert.equal(errObj.code, "CONFIG_INVALID", `${item.label}: ${JSON.stringify(errObj)}`);
        assert.match(String(errObj.message ?? ""), item.pattern, item.label);
      }
      assert.equal(api.stats.logins, loginsBeforeReject, "rejected MCP calls must never reach the API");

      // Assert zero secret/vault/holdout leaks across ALL JSON-RPC responses, stderr & workspace reports
      assertNoLeaks(
        [
          { label: "MCP raw JSON-RPC transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          ...readVibecodeArtifactEntries(workDir, "step7")
        ],
        { secrets: allSecrets(), literalNeedles: [...forbiddenLiterals, HOLDOUT_INVARIANT_ID] }
      );

      // Clean exit 0 on stdin EOF
      const exitInfo = await mcp.shutdownGracefully(15_000);
      assert.equal(exitInfo.code, 0, `expected MCP server exit 0 on stdin EOF, got ${JSON.stringify(exitInfo)}; stderr=${mcp.stderr()}`);
      mcp = null;
    } finally {
      if (mcp) await mcp.forceClose();
      if (watcher) {
        await watcher.close().catch(() => {});
        await watcher.done.catch(() => {});
      }
      if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
      await Promise.all([api.close(), web.close()]);
      cleanupDir(tempRoot);
    }

    // ================================================================
    // 8. Zero Residue Guarantee in repo root
    // ================================================================
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "must leave zero .vibecode/ residue in repo root");
  }
);
