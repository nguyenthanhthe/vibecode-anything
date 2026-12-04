#!/usr/bin/env node
/**
 * Cycle 7 dogfood: ONE merged contract spanning four domains, verified by ONE compiled CLI command
 * that routes each domain with --target-map (no --target at all) and injects the admin password
 * at runtime via --var (never written to .vibecode/contract.json):
 *
 *   cli  (command)          -> local Node CLI script in the temp workspace
 *   api  (http_workflow)    -> login -> cookie + bearer extraction -> authenticated action -> finallySteps logout
 *   web  (web_ui_states)    -> disabled / empty_state / error_state / keyboard_tab static checks
 *   repo (plugin_svg_a11y)  -> built-in SVG a11y/XSS plugin on a local workspace asset
 *
 * Then it breaks things on purpose (wrong --var secret, mutated HTML with a tabindex="-1" focus trap and
 * a missing role="alert") and proves stdout, stderr, last-report.json, report.html, diagnose and repro
 * never contain either secret, raw or URL-encoded.
 *
 * 100% offline: ephemeral 127.0.0.1:0 servers, a fresh mkdtemp workspace and an isolated VIBECODE_VAULT_DIR.
 * Run: node examples/multidomain-vars-uistates/run.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02, Invariant, ParityReport } from "../../dist/core/types.js";
import type { DiagnosisReport } from "../../dist/diagnostics/diagnose.js";

export const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

export const INVARIANT_IDS = ["inv-cli-status", "inv-api-admin-flow", "inv-web-ui-states", "inv-repo-logo-a11y"] as const;

export interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/* ------------------------------------------------------------------ *
 * Secrets: built dynamically, never a committed literal token pattern.
 * '@', '+', '/', '=' and ' ' make the URL/form/encodeURI encodings all differ from the raw value.
 * ------------------------------------------------------------------ */

export function makeSecret(label: string): string {
  return [`C7@${label}+pass/w rd`, crypto.randomBytes(6).toString("hex"), "="].join("_");
}

/** Raw secret plus every encoding it commonly leaks under. */
export function leakVariants(secret: string): string[] {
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
  return [...variants];
}

export function assertNoLeaks(entries: Array<{ label: string; content: string }>, secrets: readonly string[]): void {
  for (const secret of secrets) {
    const needles = leakVariants(secret);
    for (const { label, content } of entries) {
      for (const needle of needles) {
        assert.equal(content.includes(needle), false, `${label} leaked a runtime secret (variant ${JSON.stringify(needle.slice(0, 6))}...)`);
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Workspace fixtures
 * ------------------------------------------------------------------ */

export const CLI_SCRIPT = [
  "// Local notes CLI under test",
  "const args = process.argv.slice(2);",
  'if (args[0] === "status") {',
  '  process.stdout.write(JSON.stringify({ tool: "notes-cli", version: "1.2.0", ok: true }) + "\\n");',
  "  process.exit(0);",
  "}",
  'process.stderr.write(`unknown command: ${args.join(" ")}\\n`);',
  "process.exit(2);",
  ""
].join("\n");

export const LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
  "  <title>Notes Admin Mark</title>",
  '  <g id="brand-mark">',
  '    <rect id="mark-bg" x="0" y="0" width="120" height="40" rx="8" fill="#0f172a"/>',
  '    <path id="mark-glyph" d="M18 10 L30 30 L42 10" stroke="#38bdf8" stroke-width="4" fill="none"/>',
  "  </g>",
  "</svg>",
  ""
].join("\n");

export const GOOD_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head><title>Notes Admin</title></head>",
  "<body>",
  "  <main>",
  '    <form id="login-form">',
  '      <label for="email">Email</label>',
  '      <input id="email" name="email" type="email" aria-invalid="true">',
  '      <label for="password">Password</label>',
  '      <input id="password" name="password" type="password">',
  '      <button id="submit-btn" type="submit">Sign in</button>',
  '      <button id="delete-btn" type="button" disabled>Delete account</button>',
  '      <p id="form-error" role="alert">Invalid email or password</p>',
  "    </form>",
  '    <section id="notes"><p class="empty-state">No notes yet</p></section>',
  "  </main>",
  "</body>",
  "</html>",
  ""
].join("\n");

/** Regression: password field becomes a tabindex="-1" focus trap and the error loses role="alert". */
export const BROKEN_HTML = GOOD_HTML.replace(
  '<input id="password" name="password" type="password">',
  '<input id="password" name="password" type="password" tabindex="-1">'
).replace('<p id="form-error" role="alert">', '<p id="form-error">');

export function buildContract(opts: { apiKeyHeader?: boolean } = {}): ContractV02 {
  const actionHeaders: Record<string, string> = {
    Authorization: "Bearer {{vars.token}}",
    "content-type": "application/json"
  };
  if (opts.apiKeyHeader) actionHeaders["X-Api-Key"] = "{{vars.API_KEY}}";

  const invariants: Invariant[] = [
    {
      id: "inv-cli-status",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Local notes CLI reports a healthy status as JSON",
      tags: ["cli"],
      input: { args: ["status"], timeoutMs: 10000 },
      expected: {
        exitCode: 0,
        jsonPaths: [
          { path: "$.tool", equals: "notes-cli" },
          { path: "$.ok", equals: true }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-api-admin-flow",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Admin login sets a session cookie and bearer token; authenticated note creation; logout cleanup always runs",
      tags: ["api", "workflow", "auth"],
      input: {
        steps: [
          {
            id: "login",
            method: "POST",
            path: "/login",
            headers: { "content-type": "application/json" },
            body: { username: "admin", password: "{{vars.ADMIN_PASS}}" },
            extract: { token: "$.token" },
            expected: {
              status: 200,
              jsonPaths: [
                { path: "$.ok", equals: true },
                { path: "$.message", equals: "welcome admin" },
                { path: "$.next", equals: "/admin" }
              ]
            }
          },
          {
            id: "create-note",
            method: "POST",
            path: "/admin/notes",
            headers: actionHeaders,
            body: { text: "hello from vibecode" },
            expected: {
              status: 201,
              jsonPaths: [
                { path: "$.ok", equals: true },
                { path: "$.note.text", equals: "hello from vibecode" }
              ]
            }
          }
        ],
        finallySteps: [{ id: "logout", method: "POST", path: "/logout", expected: { status: 200 } }]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-web-ui-states",
      domain: "web",
      type: "web_ui_states",
      severity: "hard",
      description: "Login page keeps disabled, empty, error and keyboard Tab states",
      tags: ["web", "a11y", "ui-states"],
      input: {
        path: "/",
        checks: [
          { id: "delete-disabled", kind: "disabled", selector: "#delete-btn", expectDisabled: true },
          { id: "notes-empty", kind: "empty_state", selector: "#notes", expectTextContains: "No notes yet" },
          {
            id: "login-error",
            kind: "error_state",
            expectRoleAlert: true,
            expectAriaInvalid: "#email",
            expectTextContains: "Invalid email or password"
          },
          { id: "tab-order", kind: "keyboard_tab", expectedFocusOrder: ["#email", "#password", "#submit-btn"] }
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
      description: "Workspace logo.svg is accessible, XSS-free and keeps its vector structure",
      tags: ["plugin", "svg", "a11y"],
      input: { path: "logo.svg" },
      expected: {
        requireViewBox: true,
        requireAccessibleName: true,
        minElements: 3,
        requiredIds: ["brand-mark", "mark-bg", "mark-glyph"]
      },
      tolerance: {}
    }
  ];

  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "manual" },
    target: {
      name: "multidomain-vars-uistates",
      domains: ["cli", "api", "web", "repo"],
      sources: []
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

/** Write cli.mjs, logo.svg and .vibecode/contract.json into `workDir`. */
export function scaffoldWorkspace(workDir: string, opts: { apiKeyHeader?: boolean } = {}): void {
  fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
  fs.writeFileSync(path.join(workDir, "cli.mjs"), CLI_SCRIPT, "utf8");
  fs.writeFileSync(path.join(workDir, "logo.svg"), LOGO_SVG, "utf8");
  fs.writeFileSync(path.join(workDir, ".vibecode", "contract.json"), JSON.stringify(buildContract(opts), null, 2) + "\n", "utf8");
}

/* ------------------------------------------------------------------ *
 * Ephemeral local servers (API + web)
 * ------------------------------------------------------------------ */

export interface FixtureServers {
  apiUrl: string;
  webUrl: string;
  stats: { logins: number; rejectedLogins: number; authorizedActions: number; deniedActions: number; logouts: number };
  /** Every bearer token / session id ever issued (must never appear in any output). */
  issuedTokens: string[];
  setWebHtml(html: string): void;
  close(): Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 64 * 1024) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export async function startFixtureServers(opts: { adminPass: string; apiKey?: string }): Promise<FixtureServers> {
  const sessions = new Map<string, string>(); // sid -> bearer token
  const stats = { logins: 0, rejectedLogins: 0, authorizedActions: 0, deniedActions: 0, logouts: 0 };
  const issuedTokens: string[] = [];
  let webHtml = GOOD_HTML;

  const api = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const cookieSid = /(?:^|;\s*)sid=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1];
      if (req.method === "POST" && url.pathname === "/login") {
        let body: { username?: unknown; password?: unknown } = {};
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid json" });
          return;
        }
        if (body.username !== "admin" || body.password !== opts.adminPass) {
          stats.rejectedLogins++;
          // Deliberately sloppy server: reflects the attempted password raw and URL-encoded, so the
          // oracle's failure text/diff sees the secret and redaction is genuinely exercised.
          const attempted = String(body.password ?? "");
          sendJson(res, 401, {
            ok: false,
            message: `invalid credentials for admin (attempted ${attempted})`,
            next: `/login?user=admin&pass=${encodeURIComponent(attempted)}`
          });
          return;
        }
        const sid = crypto.randomBytes(16).toString("hex");
        const token = crypto.randomBytes(24).toString("hex");
        sessions.set(sid, token);
        issuedTokens.push(sid, token);
        stats.logins++;
        sendJson(res, 200, { ok: true, token, message: "welcome admin", next: "/admin" }, { "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Strict` });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/notes") {
        const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
        const apiKeyOk = opts.apiKey === undefined || req.headers["x-api-key"] === opts.apiKey;
        const authed = Boolean(cookieSid && bearer && sessions.get(cookieSid) === bearer && apiKeyOk);
        if (!authed) {
          stats.deniedActions++;
          sendJson(res, 403, { ok: false, error: "forbidden" });
          return;
        }
        let body: { text?: unknown } = {};
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          body = {};
        }
        stats.authorizedActions++;
        sendJson(res, 201, { ok: true, note: { id: `note-${stats.authorizedActions}`, text: String(body.text ?? "") } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/logout") {
        if (cookieSid) sessions.delete(cookieSid);
        stats.logouts++;
        sendJson(res, 200, { ok: true, loggedOut: true }, { "set-cookie": "sid=; Path=/; Max-Age=0" });
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false });
    });
  });

  const web = http.createServer((req, res) => {
    if ((req.url ?? "/").split("?")[0] === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(webHtml);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  const [apiUrl, webUrl] = await Promise.all([listen(api), listen(web)]);
  return {
    apiUrl,
    webUrl,
    stats,
    issuedTokens,
    setWebHtml(html: string) {
      webHtml = html;
    },
    async close() {
      await Promise.all([closeServer(api), closeServer(web)]);
    }
  };
}

/* ------------------------------------------------------------------ *
 * CLI runner (async spawn: the fixture servers live in THIS event loop, so spawnSync would deadlock)
 * ------------------------------------------------------------------ */

export function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 90000): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vibecode ${args[0]} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

export function parseJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label}: expected JSON, got:\n${text.slice(0, 2000)}`);
  }
}

/** Shell-free command target for the cli domain: absolute node binary + workspace-relative script. */
export function cliTarget(): string {
  return `"${process.execPath}" cli.mjs`;
}

/** Env without inherited VIBECODE_VAR_* values, pointed at an isolated vault. */
export function isolatedEnv(vaultDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VIBECODE_VAR_") && !(key in extra)) delete env[key];
  }
  return env;
}

export function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) return;
    if (code !== "ENOENT") throw err;
  }
}

export function readVibecodeFile(workDir: string, name: string): string {
  return fs.readFileSync(path.join(workDir, ".vibecode", name), "utf8");
}

/* ------------------------------------------------------------------ *
 * Walkthrough
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const secret = makeSecret("admin");
  const wrongSecret = makeSecret("wrong");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-"));
  const workDir = path.join(tempRoot, "workspace");
  const vaultDir = path.join(tempRoot, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const env = isolatedEnv(vaultDir);
  let servers: FixtureServers | undefined;

  try {
    scaffoldWorkspace(workDir);
    servers = await startFixtureServers({ adminPass: secret });

    // 1. The merged contract only holds the {{vars.ADMIN_PASS}} placeholder, never the secret.
    const contractText = readVibecodeFile(workDir, "contract.json");
    assert.ok(contractText.includes("{{vars.ADMIN_PASS}}"));
    assertNoLeaks([{ label: ".vibecode/contract.json", content: contractText }], [secret, wrongSecret]);
    const lint = await runCli(["lint", "--strict"], workDir, env);
    assert.equal(lint.status, 0, `lint --strict failed:\n${lint.stdout}\n${lint.stderr}`);
    const lintJson = parseJson<{ ok: boolean; summary: { invariants: number; errors: number; warnings: number } }>(lint.stdout, "lint");
    assert.equal(lintJson.ok, true);
    assert.equal(lintJson.summary.invariants, 4);
    console.log(
      `1. contract + lint --strict -> exit 0 (invariants=${lintJson.summary.invariants}, errors=${lintJson.summary.errors}, warnings=${lintJson.summary.warnings}, secretInContract=false)`
    );

    const mapArgs = (adminPass: string): string[] => [
      "verify",
      "--target-map",
      `cli=${cliTarget()}`,
      "--target-map",
      `api=${servers!.apiUrl}`,
      "--target-map",
      `web=${servers!.webUrl}`,
      "--var",
      `ADMIN_PASS=${adminPass}`,
      "--concurrency",
      "4",
      "--strict"
    ];

    // 2. ONE command, four domains, no --target.
    const pass = await runCli(mapArgs(secret), workDir, env);
    assert.equal(pass.status, 0, `multi-domain verify failed:\nstdout:\n${pass.stdout}\nstderr:\n${pass.stderr}`);
    const passReport = parseJson<ParityReport>(pass.stdout, "verify pass");
    assert.equal(passReport.gate.status, "pass");
    assert.deepEqual(passReport.results.map((r) => r.id), [...INVARIANT_IDS]);
    for (const r of passReport.results) assert.equal(r.status, "pass", `${r.id}: ${JSON.stringify(r.failures)}`);
    const webPass = passReport.results.find((r) => r.id === "inv-web-ui-states");
    const apiPass = passReport.results.find((r) => r.id === "inv-api-admin-flow");
    assert.equal(webPass?.metrics?.passed, 4);
    assert.equal(apiPass?.metrics?.finallyStepsExecuted, 1);
    assert.equal(servers.stats.logins, 1);
    assert.equal(servers.stats.authorizedActions, 1, "cookie + bearer authenticated action must succeed");
    assert.equal(servers.stats.logouts, 1, "finallySteps logout must run");
    assertNoLeaks(
      [
        { label: "pass stdout", content: pass.stdout },
        { label: "pass stderr", content: pass.stderr },
        { label: "pass last-report.json", content: readVibecodeFile(workDir, "last-report.json") },
        { label: "pass report.html", content: readVibecodeFile(workDir, "report.html") }
      ],
      [secret, ...servers.issuedTokens]
    );
    console.log(
      `2. verify --target-map cli/api/web --var ADMIN_PASS --concurrency 4 --strict (no --target) -> exit 0 (gate=pass, ${passReport.hard.passed}/${passReport.hard.total}, uiChecks=${String(webPass?.metrics?.passed)}/4 backend=${String(webPass?.metrics?.backend)}, logins=${servers.stats.logins}, authedActions=${servers.stats.authorizedActions}, logouts=${servers.stats.logouts})`
    );

    // 3. Wrong --var: login rejected, finally logout still runs, nothing leaks.
    const wrong = await runCli(mapArgs(wrongSecret), workDir, env);
    assert.equal(wrong.status, 1, `wrong-secret verify should exit 1:\n${wrong.stdout}\n${wrong.stderr}`);
    const wrongReport = parseJson<ParityReport>(wrong.stdout, "verify wrong secret");
    const apiWrong = wrongReport.results.find((r) => r.id === "inv-api-admin-flow");
    assert.equal(apiWrong?.status, "fail");
    assert.match(String(apiWrong?.failures?.join("\n")), /step login failed/);
    assert.equal(servers.stats.rejectedLogins, 1);
    assert.equal(servers.stats.logouts, 2, "finallySteps must run even after a failed login");
    const wrongSaved = parseJson<ParityReport>(readVibecodeFile(workDir, "last-report.json"), "last-report.json");
    const wrongRepro = String(wrongSaved.results.find((r) => r.id === "inv-api-admin-flow")?.repro ?? "");
    assert.match(wrongRepro, /--var ADMIN_PASS=<REDACTED>/);
    assert.match(wrongRepro, /--target-map "api=http:\/\/127\.0\.0\.1:\d+"/);
    assert.doesNotMatch(wrongRepro, /--target "/);
    assert.match(String(apiWrong?.repro), /--var ADMIN_PASS=(?:<REDACTED>|\[REDACTED\])/);
    for (const r of wrongReport.results.filter((x) => x.id !== "inv-api-admin-flow")) assert.equal(r.status, "pass", r.id);
    const wrongDiag = await runCli(["diagnose", "--brief"], workDir, env);
    // The sloppy server reflected the wrong password (raw + URL-encoded) into $.message/$.next; the
    // oracle's jsonPath failures carry those values, so redaction markers MUST be present here.
    assert.match(String(apiWrong?.failures?.join("\n")), /jsonPath \$\.message: expected "welcome admin", got "invalid credentials for admin \(attempted \[REDACTED/);
    assert.match(String(apiWrong?.failures?.join("\n")), /jsonPath \$\.next: expected "\/admin", got "\/login\?user=admin&pass=\[REDACTED/);
    assertNoLeaks(
      [
        { label: "wrong stdout", content: wrong.stdout },
        { label: "wrong stderr", content: wrong.stderr },
        { label: "wrong last-report.json", content: readVibecodeFile(workDir, "last-report.json") },
        { label: "wrong report.html", content: readVibecodeFile(workDir, "report.html") },
        { label: "wrong diagnose --brief", content: wrongDiag.stdout + wrongDiag.stderr },
        { label: "wrong repro", content: wrongRepro }
      ],
      [secret, wrongSecret]
    );
    console.log(
      `3. verify with wrong --var ADMIN_PASS -> exit 1 (api=fail at login, logouts=${servers.stats.logouts}, repro="--var ADMIN_PASS=<REDACTED>", leaks=0)`
    );

    // 4. Mutated HTML: tabindex="-1" focus trap + missing role="alert" -> fail, diagnose STATE_ORDER_BROKEN.
    servers.setWebHtml(BROKEN_HTML);
    const broken = await runCli(mapArgs(secret), workDir, env);
    assert.equal(broken.status, 1, `mutated-HTML verify should exit 1:\n${broken.stdout}\n${broken.stderr}`);
    const brokenReport = parseJson<ParityReport>(broken.stdout, "verify broken html");
    const webBroken = brokenReport.results.find((r) => r.id === "inv-web-ui-states");
    assert.equal(webBroken?.status, "fail");
    const webFailures = String(webBroken?.failures?.join("\n"));
    assert.match(webFailures, /\[tab-order\] focus trap: #password has negative tabindex/);
    assert.match(webFailures, /\[login-error\] missing \[role="alert"\]/);
    for (const r of brokenReport.results.filter((x) => x.id !== "inv-web-ui-states")) assert.equal(r.status, "pass", r.id);
    const diag = await runCli(["diagnose"], workDir, env);
    assert.equal(diag.status, 1, `diagnose should exit 1 on failing report:\n${diag.stdout}\n${diag.stderr}`);
    const diagJson = parseJson<DiagnosisReport>(diag.stdout, "diagnose");
    const webDiag = diagJson.items.find((item) => item.invariantId === "inv-web-ui-states");
    assert.equal(webDiag?.category, "STATE_ORDER_BROKEN", JSON.stringify(webDiag));
    const brief = await runCli(["diagnose", "--brief"], workDir, env);
    assert.match(brief.stdout, /STATE_ORDER_BROKEN/);
    assertNoLeaks(
      [
        { label: "broken stdout", content: broken.stdout },
        { label: "broken stderr", content: broken.stderr },
        { label: "broken last-report.json", content: readVibecodeFile(workDir, "last-report.json") },
        { label: "broken report.html", content: readVibecodeFile(workDir, "report.html") },
        { label: "diagnose", content: diag.stdout + diag.stderr },
        { label: "diagnose --brief", content: brief.stdout + brief.stderr }
      ],
      [secret, wrongSecret, ...servers.issuedTokens]
    );
    console.log(
      `4. verify mutated HTML (tabindex=-1 trap, no role=alert) -> exit 1 (web=fail, diagnose=${webDiag?.category}, leaks=0)`
    );

    console.log(
      `5. summary -> domains=cli,api,web,repo invariants=${INVARIANT_IDS.length} secretsLeaked=0 tokensLeaked=0 residue=none`
    );
  } finally {
    await servers?.close();
    removeDirSafe(tempRoot);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const a = path.resolve(entry);
  const b = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  });
}
