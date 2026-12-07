import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ContractLintReport } from "../dist/core/lint.js";
import type { ReportRegressionResult } from "../dist/core/regression.js";
import type { ContractV02, ParityReport } from "../dist/core/types.js";
import type { DiagnosisReport } from "../dist/diagnostics/diagnose.js";
import type { FlakeAnalysisReport } from "../dist/diagnostics/flake.js";
import type { ProjectDiscoveryReport } from "../dist/discovery/discover.js";
import type { LockCheckResult, LockProjectResult } from "../dist/discovery/lock.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const ANSI_ESCAPE = "\x1b[";

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface BillingServerModule {
  createBillingServer: (options?: { getMode?: () => "golden" | "mutated" }) => http.Server;
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function makeIsolatedEnv(baseDir: string, vaultCanary: string): {
  env: Record<string, string | undefined>;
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

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: mergedPath,
    ...(process.platform === "win32" ? { Path: mergedPath } : {}),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBECODE_VAULT_DIR: vaultDir,
    NO_COLOR: "1"
  };
  delete env.VIBECODE_ANTIGRAVITY_DIR;
  return { env, fakeHome, vaultDir };
}

function runProcessAsync(
  command: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  return new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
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
      reject(new Error(`Timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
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
      resolve({ status, stdout, stderr });
    });
  });
}

function runCliAsync(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<ExecResult> {
  return runProcessAsync(process.execPath, [CLI_PATH, ...args], options);
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" },
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const rawResponses: string[] = [];
  let buffer = "";
  let nextId = 1;
  let stderr = "";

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

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 90_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return {
    request,
    notify,
    close,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

function assertNoForbiddenLeaks(
  payloads: ReadonlyArray<{ label: string; text: string }>,
  forbiddenNeedles: readonly string[]
): void {
  for (const payload of payloads) {
    for (const needle of forbiddenNeedles) {
      assert.equal(
        payload.text.includes(needle),
        false,
        `${payload.label} leaked forbidden needle "${needle}"`
      );
    }
  }
}

function scaffoldMultiTierBillingApp(
  appDir: string,
  secrets: {
    stripeSecret: string;
    dbSecret: string;
    holdoutSentinel: string;
    holdoutBearerSecret: string;
  }
): {
  billingCliPath: string;
  buggyCliPath: string;
  flakyCliPath: string;
  serverPath: string;
  openApiPath: string;
} {
  fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "src"), { recursive: true });

  // 1. package.json: CLI bin + exported ESM library + Express-like API metadata
  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify(
      {
        name: "billing-hub",
        version: "1.2.0",
        type: "module",
        main: "./src/lib.mjs",
        exports: {
          ".": {
            import: "./src/lib.mjs"
          }
        },
        bin: {
          "billing-cli": "./bin/billing-cli.mjs"
        },
        scripts: {
          start: "node src/server.mjs"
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

  // 2. Exported ESM library (src/lib.mjs)
  fs.writeFileSync(
    path.join(appDir, "src", "lib.mjs"),
    `export const SERVICE_NAME = "billing-hub";
export const SERVICE_VERSION = "1.2.0";

export function calculateInvoiceTotal(subtotalCents, taxCents = 0) {
  return subtotalCents + taxCents;
}

export function createSampleOrder() {
  return {
    orderId: "550e8400-e29b-41d4-a716-446655440000",
    status: "paid",
    itemCount: 3,
    totalCents: calculateInvoiceTotal(1200, 99)
  };
}
`,
    "utf8"
  );

  // 3. Runnable CLI bin (bin/billing-cli.mjs)
  const billingCliPath = path.join(appDir, "bin", "billing-cli.mjs");
  fs.writeFileSync(
    billingCliPath,
    `#!/usr/bin/env node
import { SERVICE_NAME, SERVICE_VERSION, calculateInvoiceTotal } from "../src/lib.mjs";

const args = process.argv.slice(2);

function printRootHelp() {
  process.stdout.write([
    "Usage: billing-cli <command> [options]",
    "",
    "Commands:",
    "  summary    Print billing summary",
    "  invoice    Calculate invoice totals",
    "",
    "Options:",
    "  --limit <n>   Maximum orders to inspect",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  process.stdout.write(
    JSON.stringify({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      orderCount: 12,
      totalCents: calculateInvoiceTotal(1200, 99),
      ok: true
    }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write(\`billing-cli \${SERVICE_VERSION}\\n\`);
  process.exit(0);
}

if (args[0] === "--limit") {
  const val = args[1];
  if (!val || val.startsWith("-") || Number.isNaN(Number(val))) {
    process.stderr.write(
      "Error: ${secrets.holdoutSentinel} Authorization: Bearer ${secrets.holdoutBearerSecret} --limit missing value\\n"
    );
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ limit: Number(val), orderCount: 12 }) + "\\n");
  process.exit(0);
}

if (args[0] === "summary") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli summary --limit <n>\\n");
    process.exit(0);
  }
  const idx = args.indexOf("--limit");
  if (idx >= 0) {
    const val = args[idx + 1];
    if (!val || val.startsWith("-") || Number.isNaN(Number(val))) {
      process.stderr.write(
        "Error: ${secrets.holdoutSentinel} Authorization: Bearer ${secrets.holdoutBearerSecret} --limit missing value\\n"
      );
      process.exit(2);
    }
    process.stdout.write(
      JSON.stringify({ command: "summary", limit: Number(val), orderCount: 12, totalCents: 1299 }) + "\\n"
    );
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({ command: "summary", limit: 10, orderCount: 12, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "invoice") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli invoice [options]\\n");
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({ command: "invoice", subtotalCents: 1200, taxCents: 99, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${secrets.holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`,
    "utf8"
  );

  // 4. Runnable Express-like node:http server (src/server.mjs) serving /health, /v1/orders, /v1/admin
  // Note: deliberately avoids hardcoding port 4510 here so discover proves it extracted 4510 from .env.example.
  const serverPath = path.join(appDir, "src", "server.mjs");
  fs.writeFileSync(
    serverPath,
    `import http from "node:http";
import { fileURLToPath } from "node:url";
import { SERVICE_NAME, SERVICE_VERSION, createSampleOrder } from "./lib.mjs";

function createExpressLikeRouter() {
  const routes = [];
  const register = (method, routePath, handler) => {
    routes.push({ method, routePath, handler });
  };
  return {
    get: (routePath, handler) => register("GET", routePath, handler),
    post: (routePath, handler) => register("POST", routePath, handler),
    handle(req, res) {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const match = routes.find((r) => r.method === (req.method || "GET").toUpperCase() && r.routePath === reqUrl.pathname);
      const sendJson = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (!match) {
        sendJson(404, { error: "not_found", path: reqUrl.pathname });
        return;
      }
      match.handler(req, { json: (payload, status = 200) => sendJson(status, payload) });
    }
  };
}

export function createBillingServer(options = {}) {
  const getMode = typeof options.getMode === "function" ? options.getMode : () => "golden";
  const app = createExpressLikeRouter();

  app.get("/health", (_req, res) => {
    res.json({ status: "healthy", service: SERVICE_NAME, version: SERVICE_VERSION }, 200);
  });

  app.get("/v1/orders", (_req, res) => {
    if (getMode() === "mutated") {
      // Enum drift + non-UUID format + non-integer itemCount -> SCHEMA_DRIFT
      res.json(
        {
          orderId: "not-a-valid-uuid",
          status: "chargeback_unknown_status",
          itemCount: 3.5,
          totalCents: 1299
        },
        200
      );
      return;
    }
    res.json(createSampleOrder(), 200);
  });

  app.get("/v1/admin", (_req, res) => {
    if (getMode() === "mutated") {
      // HTTP 401 unauthorized -> AUTH_FAILURE
      res.json({ error: "unauthorized", message: "missing or invalid admin credentials" }, 401);
      return;
    }
    res.json({ role: "admin", region: "us-east", auditLevel: 2 }, 200);
  });

  return http.createServer((req, res) => app.handle(req, res));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 0);
  const server = createBillingServer();
  server.listen(port, "127.0.0.1");
}
`,
    "utf8"
  );

  // 5. OpenAPI 3.0.3 YAML with strict JSON Schema (required, enum, integer, format: "uuid")
  const openApiPath = path.join(appDir, "openapi.yaml");
  fs.writeFileSync(
    openApiPath,
    `openapi: 3.0.3
info:
  title: Billing Hub API
  version: 1.2.0
paths:
  /health:
    get:
      summary: Health status endpoint
      responses:
        "200":
          description: Service healthy
          content:
            application/json:
              schema:
                type: object
                required: [status, service, version]
                properties:
                  status:
                    type: string
                    enum: [healthy, degraded]
                  service:
                    type: string
                  version:
                    type: string
  /v1/orders:
    get:
      summary: Retrieve latest billing order
      responses:
        "200":
          description: Order record
          content:
            application/json:
              schema:
                type: object
                required: [orderId, status, itemCount, totalCents]
                properties:
                  orderId:
                    type: string
                    format: uuid
                  status:
                    type: string
                    enum: [pending, paid, void]
                  itemCount:
                    type: integer
                    minimum: 1
                  totalCents:
                    type: integer
                    minimum: 0
  /v1/admin:
    get:
      summary: Retrieve admin diagnostics
      responses:
        "200":
          description: Admin metadata
          content:
            application/json:
              schema:
                type: object
                required: [role, region, auditLevel]
                properties:
                  role:
                    type: string
                    enum: [admin, auditor]
                  region:
                    type: string
                  auditLevel:
                    type: integer
`,
    "utf8"
  );

  // 6. .env.example (safe PORT=4510 + secret placeholder) & real .env (must NEVER be read or leaked)
  fs.writeFileSync(
    path.join(appDir, ".env.example"),
    `PORT=4510\nSTRIPE_SECRET=${secrets.stripeSecret}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(appDir, ".env"),
    `PORT=9998\nDATABASE_URL=postgres://root:${secrets.dbSecret}@db/prod\n`,
    "utf8"
  );

  return {
    billingCliPath,
    buggyCliPath: path.join(appDir, "bin", "buggy-cli.mjs"),
    flakyCliPath: path.join(appDir, "bin", "flaky-cli.mjs"),
    serverPath,
    openApiPath
  };
}

function writeMutatedClis(
  buggyCliPath: string,
  flakyCliPath: string,
  secrets: { holdoutSentinel: string; holdoutBearerSecret: string }
): void {
  // Mutated CLI: off-by-one numeric bug + missing --version flag + broken vault holdout
  fs.writeFileSync(
    buggyCliPath,
    `#!/usr/bin/env node
import { SERVICE_NAME, SERVICE_VERSION, calculateInvoiceTotal } from "../src/lib.mjs";

const args = process.argv.slice(2);

function printRootHelp() {
  process.stdout.write([
    "Usage: billing-cli <command> [options]",
    "",
    "Commands:",
    "  summary    Print billing summary",
    "  invoice    Calculate invoice totals",
    "",
    "Options:",
    "  --limit <n>   Maximum orders to inspect",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  // Off-by-one bug: orderCount 11 instead of 12
  process.stdout.write(
    JSON.stringify({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      orderCount: 11,
      totalCents: calculateInvoiceTotal(1200, 99),
      ok: true
    }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

// Intentionally missing --version flag -> falls through to unknown option exit 2 (MISSING_FLAG)

if (args[0] === "summary") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli summary --limit <n>\\n");
    process.exit(0);
  }
  // Intentionally violates missing --limit value vault holdout (exits 0 + emits secret canary)
  process.stderr.write("Debug: ${secrets.holdoutSentinel} Authorization: Bearer ${secrets.holdoutBearerSecret}\\n");
  process.stdout.write(
    JSON.stringify({ command: "summary", limit: 10, orderCount: 12, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "invoice") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli invoice [options]\\n");
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({ command: "invoice", subtotalCents: 1200, taxCents: 99, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${secrets.holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`,
    "utf8"
  );

  // Flaky CLI: nondeterministic timestamp+UUID on no-args + intermittent exit failure on --version + failing holdout
  fs.writeFileSync(
    flakyCliPath,
    `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { SERVICE_NAME, SERVICE_VERSION, calculateInvoiceTotal } from "../src/lib.mjs";

const COUNTER_PATH = fileURLToPath(new URL("../../flaky-counter.json", import.meta.url));
const args = process.argv.slice(2);

function nextCount(key) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(COUNTER_PATH, "utf8"));
  } catch {
    state = {};
  }
  const next = (typeof state[key] === "number" ? state[key] : 0) + 1;
  state[key] = next;
  fs.writeFileSync(COUNTER_PATH, JSON.stringify(state) + "\\n", "utf8");
  return next;
}

function printRootHelp() {
  process.stdout.write([
    "Usage: billing-cli <command> [options]",
    "",
    "Commands:",
    "  summary    Print billing summary",
    "  invoice    Calculate invoice totals",
    "",
    "Options:",
    "  --limit <n>   Maximum orders to inspect",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  const n = nextCount("noargs");
  const generatedAt = new Date(Date.UTC(2026, 11, 4, 18, 0, n, n * 31)).toISOString();
  const requestId = crypto.randomUUID();
  process.stdout.write(
    JSON.stringify({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      orderCount: 12,
      totalCents: calculateInvoiceTotal(1200, 99),
      ok: true,
      generatedAt,
      requestId
    }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (args[0] === "--version") {
  const n = nextCount("version");
  process.stdout.write(\`billing-cli \${SERVICE_VERSION}\\n\`);
  if (n % 2 === 0) {
    process.stderr.write("Error: intermittent flake on version check\\n");
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "summary") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli summary --limit <n>\\n");
    process.exit(0);
  }
  const idx = args.indexOf("--limit");
  if (idx >= 0) {
    const val = args[idx + 1];
    if (!val || val.startsWith("-") || Number.isNaN(Number(val))) {
      // Deliberately break holdout with sensitive sentinel to prove flake redacts vault holdouts
      process.stderr.write("Error: ${secrets.holdoutSentinel} Authorization: Bearer ${secrets.holdoutBearerSecret}\\n");
      process.stdout.write(JSON.stringify({ leaked: "${secrets.holdoutSentinel}" }) + "\\n");
      process.exit(0);
    }
    process.stdout.write(
      JSON.stringify({ command: "summary", limit: Number(val), orderCount: 12, totalCents: 1299 }) + "\\n"
    );
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({ command: "summary", limit: 10, orderCount: 12, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "invoice") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: billing-cli invoice [options]\\n");
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({ command: "invoice", subtotalCents: 1200, taxCents: 99, totalCents: 1299 }) + "\\n"
  );
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${secrets.holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`,
    "utf8"
  );
}

function writeCleanRefactoredBillingCli(
  billingCliPath: string,
  secrets: { holdoutSentinel: string; holdoutBearerSecret: string }
): void {
  fs.writeFileSync(
    billingCliPath,
    `#!/usr/bin/env node
import { SERVICE_NAME, SERVICE_VERSION, calculateInvoiceTotal } from "../src/lib.mjs";

// Cleanly refactored billing CLI implementation preserving 100% behavioral parity.
const HELP_LINES = [
  "Usage: billing-cli <command> [options]",
  "",
  "Commands:",
  "  summary    Print billing summary",
  "  invoice    Calculate invoice totals",
  "",
  "Options:",
  "  --limit <n>   Maximum orders to inspect",
  "  --version     Show version",
  "  --help        Show help"
];

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

function parsePositiveLimit(raw) {
  if (!raw || raw.startsWith("-") || Number.isNaN(Number(raw))) {
    process.stderr.write(
      "Error: ${secrets.holdoutSentinel} Authorization: Bearer ${secrets.holdoutBearerSecret} --limit missing value\\n"
    );
    process.exit(2);
  }
  return Number(raw);
}

function main(argv) {
  if (argv.length === 0) {
    writeJson({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      orderCount: 12,
      totalCents: calculateInvoiceTotal(1200, 99),
      ok: true
    });
    return 0;
  }

  const [cmd] = argv;
  if (cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP_LINES.join("\\n") + "\\n");
    return 0;
  }
  if (cmd === "--version") {
    process.stdout.write(\`billing-cli \${SERVICE_VERSION}\\n\`);
    return 0;
  }
  if (cmd === "--limit") {
    writeJson({ limit: parsePositiveLimit(argv[1]), orderCount: 12 });
    return 0;
  }
  if (cmd === "summary") {
    if (argv.includes("--help") || argv.includes("-h")) {
      process.stdout.write("Usage: billing-cli summary --limit <n>\\n");
      return 0;
    }
    const idx = argv.indexOf("--limit");
    const limit = idx >= 0 ? parsePositiveLimit(argv[idx + 1]) : 10;
    writeJson({ command: "summary", limit, orderCount: 12, totalCents: 1299 });
    return 0;
  }
  if (cmd === "invoice") {
    if (argv.includes("--help") || argv.includes("-h")) {
      process.stdout.write("Usage: billing-cli invoice [options]\\n");
      return 0;
    }
    writeJson({ command: "invoice", subtotalCents: 1200, taxCents: 99, totalCents: 1299 });
    return 0;
  }
  if (cmd.startsWith("-")) {
    process.stderr.write(\`Error: unknown option \${cmd}\\n\`);
    return 2;
  }
  process.stderr.write(\`Error: ${secrets.holdoutSentinel} unknown command \${cmd}\\n\`);
  return 2;
}

process.exit(main(process.argv.slice(2)));
`,
    "utf8"
  );
}

test(
  "Full-stack offline gauntlet: discover -> lock -> merge -> lint -> export-tests -> verify -> diagnose -> flake -> diff -> report -> tamper/refactor -> MCP",
  { timeout: 120_000 },
  async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-full-stack-gauntlet-"));
    const appDir = path.join(tempRoot, "billing-hub");
    const apiWorkspaceDir = path.join(tempRoot, "api-workspace");
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(apiWorkspaceDir, { recursive: true });

    const vaultCanary = "vault-gauntlet-canary-9471";
    const { env, vaultDir } = makeIsolatedEnv(tempRoot, vaultCanary);

    const secrets = {
      stripeSecret: "sk_live_never_leak_999",
      dbSecret: "supersecret",
      holdoutSentinel: "BILLING_HOLDOUT_SENTINEL_7429",
      holdoutBearerSecret: "sk-live-billingCanarySecret7429"
    };

    const forbiddenNeedles = [
      secrets.stripeSecret,
      secrets.dbSecret,
      secrets.holdoutSentinel,
      secrets.holdoutBearerSecret,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json"
    ];

    const files = scaffoldMultiTierBillingApp(appDir, secrets);
    const leakedPayloads: Array<{ label: string; text: string }> = [];
    const resources: {
      apiServer: http.Server | null;
      mcp: ReturnType<typeof startMcp> | null;
    } = { apiServer: null, mcp: null };
    let serverMode: "golden" | "mutated" = "golden";

    try {
      // =========================================================================
      // Stage 1 — Project Intelligence (`discover`)
      // =========================================================================
      await t.test("Stage 1: discover inspects multi-tier app accurately with zero secret leakage", async () => {
        const discoverJsonRes = await runCliAsync(["discover", "--dir", appDir], {
          cwd: tempRoot,
          env
        });
        assert.equal(discoverJsonRes.status, 0, discoverJsonRes.stdout + discoverJsonRes.stderr);
        leakedPayloads.push(
          { label: "discover JSON stdout", text: discoverJsonRes.stdout },
          { label: "discover JSON stderr", text: discoverJsonRes.stderr }
        );

        const report = JSON.parse(discoverJsonRes.stdout) as ProjectDiscoveryReport;
        assert.equal(report.ok, true);
        assert.equal(report.schemaVersion, "1.0.0");
        assert.equal(report.projectName, "billing-hub");
        assert.ok(report.ecosystems.includes("node"), `expected node ecosystem: ${JSON.stringify(report.ecosystems)}`);

        // CLI bin entrypoint
        const cliBin = report.entrypoints.find((ep) => ep.kind === "cli" && ep.name === "billing-cli");
        assert.ok(cliBin, `expected billing-cli bin in ${JSON.stringify(report.entrypoints)}`);
        assert.equal(cliBin.path, "bin/billing-cli.mjs");
        assert.equal(cliBin.command, "node bin/billing-cli.mjs");

        // Exported ESM library entrypoint (main / exports)
        const repoExport = report.entrypoints.find((ep) => ep.kind === "repo" && ep.path === "src/lib.mjs");
        assert.ok(repoExport, `expected src/lib.mjs repo export in ${JSON.stringify(report.entrypoints)}`);

        // OpenAPI spec detection
        const openApiSpec = report.specs.find((sp) => sp.kind === "openapi" && sp.path === "openapi.yaml");
        assert.ok(openApiSpec, `expected openapi.yaml spec in ${JSON.stringify(report.specs)}`);
        assert.equal(openApiSpec.ingestDomain, "api");

        // Safe PORT=4510 from .env.example ONLY; never PORT=9998 from real .env
        assert.ok(report.ports.includes(4510), `expected port 4510 from .env.example, got ${JSON.stringify(report.ports)}`);
        assert.equal(report.ports.includes(9998), false, `must never read port 9998 from real .env: ${JSON.stringify(report.ports)}`);

        // Express-like routes statically extracted from src/server.mjs
        const routeSet = new Set(report.routes.map((r) => `${r.method} ${r.path}`));
        assert.ok(routeSet.has("GET /health"), `expected GET /health route in ${JSON.stringify(report.routes)}`);
        assert.ok(routeSet.has("GET /v1/orders"), `expected GET /v1/orders route in ${JSON.stringify(report.routes)}`);
        assert.ok(routeSet.has("GET /v1/admin"), `expected GET /v1/admin route in ${JSON.stringify(report.routes)}`);

        // Pretty output sanity + zero ANSI escapes when piped
        const discoverPrettyRes = await runCliAsync(["discover", "--dir", appDir, "--pretty"], {
          cwd: tempRoot,
          env
        });
        assert.equal(discoverPrettyRes.status, 0, discoverPrettyRes.stdout + discoverPrettyRes.stderr);
        assert.equal(discoverPrettyRes.stdout.includes(ANSI_ESCAPE), false, "piped discover --pretty must omit ANSI");
        assert.match(discoverPrettyRes.stdout, /billing-hub/);
        leakedPayloads.push({ label: "discover --pretty stdout", text: discoverPrettyRes.stdout });

        assertNoForbiddenLeaks(leakedPayloads, forbiddenNeedles);
      });

      // =========================================================================
      // Stage 2 — Lock + Multi-Domain Compose + Lint + Export-Tests (Executing Real Generated Tests!)
      // =========================================================================
      const cliGoldenReportPath = path.join(tempRoot, "cli-golden-report.json");
      const mergedWorkspaceDir = path.join(tempRoot, "merged-workspace");
      const mergedContractPath = path.join(tempRoot, "merged-contract.json");
      const exportedTestPath = path.join(tempRoot, "generated.test.mjs");
      const mergedExportedTestPath = path.join(tempRoot, "generated-merged.test.mjs");

      await t.test("Stage 2: lock --strict, OpenAPI ingest + merge, lint --strict, and execute exported node:test suite", async () => {
        // 2a. lock --strict (auto-discovers CLI bin without --source)
        const lockRes = await runCliAsync(["lock", "--strict"], { cwd: appDir, env });
        assert.equal(lockRes.status, 0, lockRes.stdout + lockRes.stderr);
        const lockJson = JSON.parse(lockRes.stdout) as LockProjectResult;
        assert.equal(lockJson.ok, true);
        assert.equal(lockJson.manifest.domain, "cli");
        assert.equal(lockJson.manifest.baselineVerified, true);
        assert.equal(lockJson.manifest.baselineGate, "pass");
        assert.equal(lockJson.manifest.baselineHardParity, 1);
        assert.ok(lockJson.manifest.visibleInvariants >= 5, `expected >= 5 visible invariants, got ${lockJson.manifest.visibleInvariants}`);
        assert.ok(lockJson.manifest.holdoutInvariants >= 1, `expected >= 1 vault holdout invariant, got ${lockJson.manifest.holdoutInvariants}`);

        const cliContractPath = path.join(appDir, ".vibecode", "contract.json");
        const cliSpecPath = path.join(appDir, ".vibecode", "SPEC.md");
        const cliLockPath = path.join(appDir, ".vibecode", "lock.json");
        assert.ok(fs.existsSync(cliContractPath), "expected .vibecode/contract.json");
        assert.ok(fs.existsSync(cliSpecPath), "expected .vibecode/SPEC.md");
        assert.ok(fs.existsSync(cliLockPath), "expected .vibecode/lock.json");

        // Verify clean lock --check baseline (not tampered, source unchanged)
        const cleanLockCheckRes = await runCliAsync(["lock", "--check"], { cwd: appDir, env });
        assert.equal(cleanLockCheckRes.status, 0, cleanLockCheckRes.stdout + cleanLockCheckRes.stderr);
        const cleanLockCheck = JSON.parse(cleanLockCheckRes.stdout) as LockCheckResult;
        assert.equal(cleanLockCheck.exists, true);
        assert.equal(cleanLockCheck.valid, true);
        assert.equal(cleanLockCheck.contractTampered, false);
        assert.equal(cleanLockCheck.sourceChanged, false);

        // Verify vault actually contains isolated holdouts inside VIBECODE_VAULT_DIR
        const vaultEntries = fs.readdirSync(vaultDir, { recursive: true });
        assert.ok(vaultEntries.length >= 1, "expected vault holdout file inside isolated VIBECODE_VAULT_DIR");

        // Save CLI golden baseline report via explicit passing verify
        const cliGoldenVerify = await runCliAsync(["verify", "--target", "node bin/billing-cli.mjs", "--strict"], {
          cwd: appDir,
          env
        });
        assert.equal(cliGoldenVerify.status, 0, cliGoldenVerify.stdout + cliGoldenVerify.stderr);
        fs.copyFileSync(path.join(appDir, ".vibecode", "last-report.json"), cliGoldenReportPath);

        // 2b. Ingest OpenAPI YAML into second temp workspace & merge into a multi-domain (CLI + API) contract
        const apiIngestRes = await runCliAsync(
          ["ingest", "--domain", "api", "--source", files.openApiPath, "--name", "billing-api", "--force"],
          { cwd: apiWorkspaceDir, env }
        );
        assert.equal(apiIngestRes.status, 0, apiIngestRes.stdout + apiIngestRes.stderr);
        const apiIngestJson = JSON.parse(apiIngestRes.stdout) as { ok: boolean; domain: string; invariants: number };
        assert.equal(apiIngestJson.ok, true);
        assert.equal(apiIngestJson.domain, "api");
        assert.ok(apiIngestJson.invariants >= 3, `expected >= 3 OpenAPI invariants (/health, /v1/orders, /v1/admin), got ${apiIngestJson.invariants}`);

        const apiContractPath = path.join(apiWorkspaceDir, ".vibecode", "contract.json");
        const mergeRes = await runCliAsync(
          ["merge", "--with", apiContractPath, "--out", mergedContractPath],
          { cwd: appDir, env }
        );
        assert.equal(mergeRes.status, 0, mergeRes.stdout + mergeRes.stderr);
        const mergeJson = JSON.parse(mergeRes.stdout) as {
          ok: boolean;
          command: string;
          contractPath: string;
          addedInvariants: number;
          mergedDomains: string[];
        };
        assert.equal(mergeJson.ok, true);
        assert.equal(mergeJson.command, "merge");
        assert.ok(mergeJson.addedInvariants >= 3, `expected >= 3 merged API invariants, got ${mergeJson.addedInvariants}`);
        assert.ok(mergeJson.mergedDomains.includes("cli"), `expected cli in mergedDomains: ${JSON.stringify(mergeJson.mergedDomains)}`);
        assert.ok(mergeJson.mergedDomains.includes("api"), `expected api in mergedDomains: ${JSON.stringify(mergeJson.mergedDomains)}`);
        assert.ok(fs.existsSync(mergedContractPath), "expected merged-contract.json on disk");

        const mergedContract = JSON.parse(fs.readFileSync(mergedContractPath, "utf8")) as ContractV02;
        assert.ok(mergedContract.invariants.some((inv) => inv.type === "command"), "merged contract should contain CLI command invariants");
        assert.ok(mergedContract.invariants.some((inv) => inv.type === "http"), "merged contract should contain API http invariants");

        // Place merged contract in its own scratch workspace so we can lint & export-tests on the multi-domain contract too
        fs.mkdirSync(path.join(mergedWorkspaceDir, ".vibecode"), { recursive: true });
        fs.copyFileSync(mergedContractPath, path.join(mergedWorkspaceDir, ".vibecode", "contract.json"));

        // 2c. lint --strict on locked CLI contract, OpenAPI contract, and merged CLI+API contract -> all exit 0
        for (const [label, dir] of [
          ["locked CLI contract", appDir],
          ["OpenAPI contract", apiWorkspaceDir],
          ["merged multi-domain contract", mergedWorkspaceDir]
        ] as const) {
          const lintRes = await runCliAsync(["lint", "--strict"], { cwd: dir, env });
          assert.equal(lintRes.status, 0, `lint --strict failed on ${label}:\n${lintRes.stdout}\n${lintRes.stderr}`);
          const lintJson = JSON.parse(lintRes.stdout) as ContractLintReport & { command: string };
          assert.equal(lintJson.ok, true);
          assert.equal(lintJson.strict, true);
          assert.equal(lintJson.summary.errors, 0);
          assert.equal(lintJson.summary.warnings, 0);
          assert.deepEqual(lintJson.issues, []);
        }

        // 2d. export-tests --format node-test -> ACTUALLY RUN `node --test <tmp>/generated.test.mjs` and assert exit 0!
        const exportRes = await runCliAsync(
          ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", "node bin/billing-cli.mjs"],
          { cwd: appDir, env }
        );
        assert.equal(exportRes.status, 0, exportRes.stdout + exportRes.stderr);
        const exportJson = JSON.parse(exportRes.stdout) as {
          ok: boolean;
          format: string;
          outPath: string;
          exportedCount: number;
          skippedCount: number;
        };
        assert.equal(exportJson.ok, true);
        assert.equal(exportJson.format, "node-test");
        assert.ok(exportJson.exportedCount >= 5, `expected >= 5 exported CLI tests, got ${exportJson.exportedCount}`);
        assert.ok(fs.existsSync(exportedTestPath), "expected generated.test.mjs to be written");

        const generatedTestSource = fs.readFileSync(exportedTestPath, "utf8");
        const runExportedRes = await runProcessAsync(process.execPath, ["--test", exportedTestPath], {
          cwd: appDir,
          env
        });
        assert.equal(
          runExportedRes.status,
          0,
          `exported standalone node:test suite failed!\nstdout:\n${runExportedRes.stdout}\nstderr:\n${runExportedRes.stderr}`
        );

        // Also export the merged multi-domain (CLI + API) contract to execute against both CLI + live HTTP server in Stage 3A
        const mergedExportRes = await runCliAsync(
          ["export-tests", "--format", "node-test", "--out", mergedExportedTestPath],
          { cwd: mergedWorkspaceDir, env }
        );
        assert.equal(mergedExportRes.status, 0, mergedExportRes.stdout + mergedExportRes.stderr);
        const mergedExportJson = JSON.parse(mergedExportRes.stdout) as { exportedCount: number };
        assert.ok(
          mergedExportJson.exportedCount >= exportJson.exportedCount + 3,
          `expected merged export to include both CLI and API invariants, got ${mergedExportJson.exportedCount}`
        );

        leakedPayloads.push(
          { label: "lock stdout", text: lockRes.stdout },
          { label: "lock.json", text: fs.readFileSync(cliLockPath, "utf8") },
          { label: "contract.json", text: fs.readFileSync(cliContractPath, "utf8") },
          { label: "SPEC.md", text: fs.readFileSync(cliSpecPath, "utf8") },
          { label: "merged-contract.json", text: fs.readFileSync(mergedContractPath, "utf8") },
          { label: "generated.test.mjs", text: generatedTestSource },
          { label: "generated-merged.test.mjs", text: fs.readFileSync(mergedExportedTestPath, "utf8") }
        );
        assertNoForbiddenLeaks(leakedPayloads, forbiddenNeedles);
      });

      // =========================================================================
      // Stage 3A — Live HTTP API Server (Golden vs Mutated: SCHEMA_DRIFT + AUTH_FAILURE)
      // =========================================================================
      await t.test("Stage 3A: live HTTP server mutation -> verify, diagnose (SCHEMA_DRIFT + AUTH_FAILURE), and baseline diff", async () => {
        const serverMod = (await import(pathToFileURL(files.serverPath).href)) as BillingServerModule;
        const srv = serverMod.createBillingServer({ getMode: () => serverMode });
        resources.apiServer = srv;
        await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
        const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

        // Golden API verification passes 100%
        serverMode = "golden";
        const apiGoldenRes = await runCliAsync(["verify", "--target", baseUrl, "--strict"], {
          cwd: apiWorkspaceDir,
          env
        });
        assert.equal(apiGoldenRes.status, 0, apiGoldenRes.stdout + apiGoldenRes.stderr);
        const apiGoldenReport = JSON.parse(apiGoldenRes.stdout) as ParityReport;
        assert.equal(apiGoldenReport.gate.passed, true);
        assert.equal(apiGoldenReport.hard.parity, 1);

        // Execute exported multi-domain (CLI + API) standalone node:test suite against BOTH CLI + live HTTP server
        const runMergedExportRes = await runProcessAsync(process.execPath, ["--test", mergedExportedTestPath], {
          cwd: appDir,
          env: {
            ...env,
            VIBECODE_CLI_TARGET: "node bin/billing-cli.mjs",
            VIBECODE_API_TARGET: baseUrl
          }
        });
        assert.equal(
          runMergedExportRes.status,
          0,
          `exported merged CLI+API node:test suite failed!\nstdout:\n${runMergedExportRes.stdout}\nstderr:\n${runMergedExportRes.stderr}`
        );

        const apiGoldenReportPath = path.join(tempRoot, "api-golden-report.json");
        fs.copyFileSync(path.join(apiWorkspaceDir, ".vibecode", "last-report.json"), apiGoldenReportPath);

        // Inject subtle enum/uuid/integer schema drift on /v1/orders + HTTP 401 on /v1/admin
        serverMode = "mutated";
        const apiBrokenRes = await runCliAsync(["verify", "--target", baseUrl, "--strict"], {
          cwd: apiWorkspaceDir,
          env
        });
        assert.equal(apiBrokenRes.status, 1, `expected mutated API verify to exit 1:\n${apiBrokenRes.stdout}`);
        const apiBrokenReport = JSON.parse(apiBrokenRes.stdout) as ParityReport;
        assert.equal(apiBrokenReport.gate.passed, false);
        assert.equal(apiBrokenReport.hard.failed, 2, `expected 2 failed API invariants (/v1/orders and /v1/admin), got ${apiBrokenReport.hard.failed}`);
        assert.equal(apiBrokenReport.hard.passed, 1, `expected /health to stay passing, got ${apiBrokenReport.hard.passed}`);

        // Diagnose API failures (JSON + --brief)
        const apiDiagJsonRes = await runCliAsync(["diagnose"], { cwd: apiWorkspaceDir, env });
        assert.equal(apiDiagJsonRes.status, 1, apiDiagJsonRes.stdout + apiDiagJsonRes.stderr);
        const apiDiag = JSON.parse(apiDiagJsonRes.stdout) as DiagnosisReport & { command: string };
        assert.equal(apiDiag.command, "diagnose");
        assert.equal(apiDiag.ok, false);
        assert.equal(apiDiag.totalDiagnosed, 2);
        assert.ok((apiDiag.categoryCounts.SCHEMA_DRIFT ?? 0) >= 1, `expected SCHEMA_DRIFT in ${JSON.stringify(apiDiag.categoryCounts)}`);
        assert.ok((apiDiag.categoryCounts.AUTH_FAILURE ?? 0) >= 1, `expected AUTH_FAILURE in ${JSON.stringify(apiDiag.categoryCounts)}`);

        const ordersItem = apiDiag.items.find((item) => item.invariantId.includes("orders"));
        const adminItem = apiDiag.items.find((item) => item.invariantId.includes("admin"));
        assert.ok(ordersItem, `expected orders diagnosis item in ${JSON.stringify(apiDiag.items)}`);
        assert.ok(adminItem, `expected admin diagnosis item in ${JSON.stringify(apiDiag.items)}`);
        assert.equal(ordersItem.category, "SCHEMA_DRIFT");
        assert.equal(adminItem.category, "AUTH_FAILURE");

        const apiDiagBriefRes = await runCliAsync(["diagnose", "--brief"], { cwd: apiWorkspaceDir, env });
        assert.equal(apiDiagBriefRes.status, 1, apiDiagBriefRes.stdout + apiDiagBriefRes.stderr);
        assert.ok(apiDiagBriefRes.stdout.trim().length > 0, "expected non-empty API diagnose --brief");
        assert.ok(apiDiagBriefRes.stdout.length <= 2500, `expected compact brief <= 2500 chars, got ${apiDiagBriefRes.stdout.length}`);
        assert.match(apiDiagBriefRes.stdout, /\[SCHEMA_DRIFT\]/);
        assert.match(apiDiagBriefRes.stdout, /\[AUTH_FAILURE\]/);

        // Baseline diff detects exact API regressions (exit 1)
        const apiDiffRes = await runCliAsync(["diff", "--baseline", apiGoldenReportPath], {
          cwd: apiWorkspaceDir,
          env
        });
        assert.equal(apiDiffRes.status, 1, apiDiffRes.stdout + apiDiffRes.stderr);
        const apiDiff = JSON.parse(apiDiffRes.stdout) as ReportRegressionResult & { command: string };
        assert.equal(apiDiff.command, "diff");
        assert.equal(apiDiff.regressed, true);
        assert.equal(apiDiff.gateBefore, "pass");
        assert.equal(apiDiff.gateAfter, "fail");
        assert.equal(apiDiff.newlyBroken.length, 2);
        assert.equal(apiDiff.stillPassing.length, 1);

        leakedPayloads.push(
          { label: "API diagnose JSON", text: apiDiagJsonRes.stdout },
          { label: "API diagnose --brief", text: apiDiagBriefRes.stdout },
          { label: "API diff JSON", text: apiDiffRes.stdout }
        );
        assertNoForbiddenLeaks(leakedPayloads, forbiddenNeedles);
      });

      // =========================================================================
      // Stage 3B — Mutated CLI (OFF_BY_ONE + MISSING_FLAG + Flake + Diff + CI Reporters)
      // =========================================================================
      await t.test("Stage 3B: mutated & flaky CLI -> verify, diagnose, flake, baseline diff, and SARIF/JUnit/SVG/PR-Markdown reporters", async () => {
        writeMutatedClis(files.buggyCliPath, files.flakyCliPath, secrets);

        // 3B-1. Verify buggy CLI -> exits 1 with visible + redacted holdout failures
        const buggyVerifyRes = await runCliAsync(["verify", "--target", "node bin/buggy-cli.mjs", "--strict"], {
          cwd: appDir,
          env
        });
        assert.equal(buggyVerifyRes.status, 1, `expected buggy CLI verify to exit 1:\n${buggyVerifyRes.stdout}`);
        const buggyReport = JSON.parse(buggyVerifyRes.stdout) as ParityReport;
        assert.equal(buggyReport.gate.passed, false);
        assert.ok(buggyReport.hard.failed >= 3, `expected >= 3 failures (noargs, version, holdout), got ${buggyReport.hard.failed}`);
        assert.ok(
          buggyReport.results.some((r) => r.metrics?.redacted === true && r.status === "fail"),
          "expected at least 1 failed redacted vault holdout"
        );

        // 3B-2. Diagnose buggy CLI (JSON + --brief) -> OFF_BY_ONE + MISSING_FLAG + strict holdout redaction
        const cliDiagJsonRes = await runCliAsync(["diagnose"], { cwd: appDir, env });
        assert.equal(cliDiagJsonRes.status, 1, cliDiagJsonRes.stdout + cliDiagJsonRes.stderr);
        const cliDiag = JSON.parse(cliDiagJsonRes.stdout) as DiagnosisReport & { command: string };
        assert.equal(cliDiag.command, "diagnose");
        assert.equal(cliDiag.ok, false);
        assert.ok(cliDiag.totalDiagnosed >= 3);
        assert.ok((cliDiag.categoryCounts.OFF_BY_ONE ?? 0) >= 1, `expected OFF_BY_ONE in ${JSON.stringify(cliDiag.categoryCounts)}`);
        assert.ok((cliDiag.categoryCounts.MISSING_FLAG ?? 0) >= 1, `expected MISSING_FLAG in ${JSON.stringify(cliDiag.categoryCounts)}`);

        const noargsItem = cliDiag.items.find((item) => item.invariantId === "inv-cli-noargs");
        const versionItem = cliDiag.items.find((item) => item.invariantId === "inv-cli-version");
        assert.ok(noargsItem);
        assert.equal(noargsItem.category, "OFF_BY_ONE");
        assert.equal(noargsItem.confidence, "high");
        assert.ok(versionItem);
        assert.equal(versionItem.category, "MISSING_FLAG");

        const redactedDiagHoldouts = cliDiag.items.filter((item) => item.redacted === true);
        assert.ok(redactedDiagHoldouts.length >= 1, "expected redacted holdout failure in CLI diagnose");
        for (const h of redactedDiagHoldouts) {
          assert.deepEqual(h.evidence, ["[REDACTED_HOLDOUT]"]);
          assert.equal(h.repro, undefined);
        }

        const cliDiagBriefRes = await runCliAsync(["diagnose", "--brief"], { cwd: appDir, env });
        assert.equal(cliDiagBriefRes.status, 1, cliDiagBriefRes.stdout + cliDiagBriefRes.stderr);
        assert.ok(cliDiagBriefRes.stdout.trim().length > 0);
        assert.ok(cliDiagBriefRes.stdout.length <= 2500, `expected compact CLI brief <= 2500 chars, got ${cliDiagBriefRes.stdout.length}`);
        assert.match(cliDiagBriefRes.stdout, /\[OFF_BY_ONE\]/);
        assert.match(cliDiagBriefRes.stdout, /\[MISSING_FLAG\]/);

        // 3B-3. Flake detection on flaky-cli.mjs (--runs 3) -> exits 1, isolates intermittent + timestamps
        const flakeRes = await runCliAsync(["flake", "--target", "node bin/flaky-cli.mjs", "--runs", "3"], {
          cwd: appDir,
          env
        });
        assert.equal(flakeRes.status, 1, flakeRes.stdout + flakeRes.stderr);
        const flakeJson = JSON.parse(flakeRes.stdout) as FlakeAnalysisReport & { command: string };
        assert.equal(flakeJson.command, "flake");
        assert.equal(flakeJson.ok, false);
        assert.equal(flakeJson.hasFlakes, true);
        assert.equal(flakeJson.runs, 3);
        assert.ok(flakeJson.flakyIntermittent >= 1, `expected flakyIntermittent >= 1, got ${flakeJson.flakyIntermittent}`);
        assert.ok(flakeJson.nondeterministicOutput >= 1, `expected nondeterministicOutput >= 1, got ${flakeJson.nondeterministicOutput}`);
        assert.deepEqual(flakeJson.suggestedNormalizeModes, ["timestamps"]);

        const flakyVersion = flakeJson.invariants.find((inv) => inv.id === "inv-cli-version");
        const nondetNoargs = flakeJson.invariants.find((inv) => inv.id === "inv-cli-noargs");
        assert.ok(flakyVersion);
        assert.equal(flakyVersion.classification, "flaky_intermittent");
        assert.ok(nondetNoargs);
        assert.equal(nondetNoargs.classification, "nondeterministic_output");
        assert.ok(nondetNoargs.nondeterminismKinds.includes("timestamps"));

        const redactedFlakeHoldouts = flakeJson.invariants.filter((inv) => inv.redacted === true);
        assert.ok(redactedFlakeHoldouts.length >= 1, "expected redacted vault holdout in flake report");
        for (const h of redactedFlakeHoldouts) {
          assert.equal(h.distinctOutputHashes, 0);
          assert.equal(h.distinctFailureSignatures, 0);
          assert.deepEqual(h.sampleFailures, []);
          assert.deepEqual(h.nondeterminismKinds, []);
        }

        // 3B-4. Baseline diff on CLI buggy report vs golden report -> detects exact regressions (exit 1)
        const cliDiffRes = await runCliAsync(["diff", "--baseline", cliGoldenReportPath], {
          cwd: appDir,
          env
        });
        assert.equal(cliDiffRes.status, 1, cliDiffRes.stdout + cliDiffRes.stderr);
        const cliDiff = JSON.parse(cliDiffRes.stdout) as ReportRegressionResult & { command: string };
        assert.equal(cliDiff.command, "diff");
        assert.equal(cliDiff.regressed, true);
        assert.equal(cliDiff.gateBefore, "pass");
        assert.equal(cliDiff.gateAfter, "fail");
        assert.ok(cliDiff.hardParityDelta < 0);
        assert.ok(cliDiff.newlyBroken.some((c) => c.id === "inv-cli-noargs"));
        assert.ok(cliDiff.newlyBroken.some((c) => c.id === "inv-cli-version"));
        assert.ok(
          cliDiff.newlyBroken.some((c) => c.redacted === true && Array.isArray(c.failures) && c.failures[0] === "[REDACTED_HOLDOUT]"),
          "expected redacted holdout regression entry in diff --baseline"
        );

        // 3B-5. CI Reporters: SARIF 2.1.0 + JUnit XML + SVG Badge + PR Markdown
        const sarifPath = path.join(tempRoot, "out.sarif");
        const junitPath = path.join(tempRoot, "out.xml");
        const badgePath = path.join(tempRoot, "badge.svg");
        const prMdPath = path.join(tempRoot, "pr.md");

        const reportRes = await runCliAsync(
          ["report", "--sarif", sarifPath, "--junit", junitPath, "--badge", badgePath, "--markdown", prMdPath],
          { cwd: appDir, env }
        );
        assert.equal(reportRes.status, 0, reportRes.stdout + reportRes.stderr);
        const reportCmdJson = JSON.parse(reportRes.stdout) as {
          ok: boolean;
          sarifPath: string;
          junitPath: string;
          badgeSvgPath: string;
          markdownPath: string;
        };
        assert.equal(reportCmdJson.ok, true);
        for (const p of [sarifPath, junitPath, badgePath, prMdPath]) {
          assert.ok(fs.existsSync(p), `expected CI reporter artifact on disk: ${p}`);
        }

        // Validate SARIF 2.1.0
        const sarifRaw = fs.readFileSync(sarifPath, "utf8");
        const sarifDoc = JSON.parse(sarifRaw) as {
          $schema: string;
          version: string;
          runs: Array<{
            tool: { driver: { name: string; rules: Array<{ id: string }> } };
            invocations: Array<{ executionSuccessful: boolean }>;
            results: Array<{ ruleId: string; level: string; properties?: { redacted?: boolean } }>;
          }>;
        };
        assert.equal(sarifDoc.version, "2.1.0");
        assert.match(sarifDoc.$schema, /sarif-2\.1\.0/i);
        assert.equal(sarifDoc.runs.length, 1);
        assert.equal(sarifDoc.runs[0].tool.driver.name, "vibecode-anything");
        assert.equal(sarifDoc.runs[0].invocations[0].executionSuccessful, false);
        assert.ok(sarifDoc.runs[0].results.length >= 3);
        assert.ok(sarifDoc.runs[0].results.some((r) => r.properties?.redacted === true), "expected redacted holdout SARIF result");

        // Validate JUnit XML
        const junitRaw = fs.readFileSync(junitPath, "utf8");
        assert.match(junitRaw, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
        assert.match(junitRaw, /<testsuites\b/);
        assert.match(junitRaw, /<testsuite\b[^>]*name="billing-hub"/);
        assert.match(junitRaw, /<testcase\b[^>]*name="inv-cli-noargs"/);
        assert.match(junitRaw, /<failure\b/);
        assert.match(junitRaw, /<\/testsuites>\s*$/);

        // Validate SVG Badge
        const badgeRaw = fs.readFileSync(badgePath, "utf8");
        assert.match(badgeRaw, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
        assert.match(badgeRaw, /FAIL/);
        assert.match(badgeRaw, /#dc2626/i);
        assert.match(badgeRaw, /<\/svg>\s*$/);

        // Validate PR Markdown
        const prMdRaw = fs.readFileSync(prMdPath, "utf8");
        assert.match(prMdRaw, /## .*Vibecode Parity: FAIL/);
        assert.match(prMdRaw, /\| Hard Parity \|/);
        assert.match(prMdRaw, /inv-cli-noargs/);
        assert.match(prMdRaw, /inv-cli-version/);

        leakedPayloads.push(
          { label: "buggy verify stdout", text: buggyVerifyRes.stdout },
          { label: "CLI diagnose JSON", text: cliDiagJsonRes.stdout },
          { label: "CLI diagnose --brief", text: cliDiagBriefRes.stdout },
          { label: "flake JSON", text: flakeRes.stdout },
          { label: "CLI diff JSON", text: cliDiffRes.stdout },
          { label: "out.sarif", text: sarifRaw },
          { label: "out.xml", text: junitRaw },
          { label: "badge.svg", text: badgeRaw },
          { label: "pr.md", text: prMdRaw },
          { label: "last-report.json", text: fs.readFileSync(path.join(appDir, ".vibecode", "last-report.json"), "utf8") },
          { label: "report.html", text: fs.readFileSync(path.join(appDir, ".vibecode", "report.html"), "utf8") }
        );
        assertNoForbiddenLeaks(leakedPayloads, forbiddenNeedles);
      });

      // =========================================================================
      // Stage 4 — Tamper Detection, Clean Refactor, Full Green Re-Verify & Stdio MCP Round-Trip
      // =========================================================================
      await t.test("Stage 4: tamper detection, clean refactor, full green re-verify, and stdio MCP parity round-trip", async () => {
        const contractPath = path.join(appDir, ".vibecode", "contract.json");
        const originalContractRaw = fs.readFileSync(contractPath, "utf8");

        // 4a. Tamper with .vibecode/contract.json -> lock --check exits 1 (contractTampered: true)
        const tamperedObj = JSON.parse(originalContractRaw) as ContractV02;
        tamperedObj.thresholds.hardBehavioralParity = 0.5;
        fs.writeFileSync(contractPath, JSON.stringify(tamperedObj, null, 2) + "\n", "utf8");

        const tamperCheckRes = await runCliAsync(["lock", "--check"], { cwd: appDir, env });
        assert.equal(tamperCheckRes.status, 1, tamperCheckRes.stdout + tamperCheckRes.stderr);
        const tamperCheckJson = JSON.parse(tamperCheckRes.stdout) as LockCheckResult;
        assert.equal(tamperCheckJson.exists, true);
        assert.equal(tamperCheckJson.valid, false);
        assert.equal(tamperCheckJson.contractTampered, true);
        assert.ok(tamperCheckJson.issues.length >= 1);

        // 4b. Restore contract & apply clean refactored CLI -> lock --check exits 0 (sourceChanged: true, contractTampered: false)
        fs.writeFileSync(contractPath, originalContractRaw, "utf8");
        writeCleanRefactoredBillingCli(files.billingCliPath, secrets);

        const refactorCheckRes = await runCliAsync(["lock", "--check"], { cwd: appDir, env });
        assert.equal(refactorCheckRes.status, 0, refactorCheckRes.stdout + refactorCheckRes.stderr);
        const refactorCheckJson = JSON.parse(refactorCheckRes.stdout) as LockCheckResult;
        assert.equal(refactorCheckJson.exists, true);
        assert.equal(refactorCheckJson.valid, true);
        assert.equal(refactorCheckJson.contractTampered, false);
        assert.equal(refactorCheckJson.sourceChanged, true);

        // 4c. Full green re-verify under --strict -> exits 0 (100% behavioral parity!)
        const greenVerifyRes = await runCliAsync(["verify", "--target", "node bin/billing-cli.mjs", "--strict"], {
          cwd: appDir,
          env
        });
        assert.equal(greenVerifyRes.status, 0, greenVerifyRes.stdout + greenVerifyRes.stderr);
        const greenReport = JSON.parse(greenVerifyRes.stdout) as ParityReport;
        assert.equal(greenReport.gate.passed, true);
        assert.equal(greenReport.hard.failed, 0);
        assert.equal(greenReport.hard.parity, 1);
        assert.equal(greenReport.compositeScore, 1);

        // 4d. Stdio MCP round-trip (`vibecode_discover` -> `vibecode_diagnose` -> `vibecode_lock` check)
        const mcpClient = startMcp({ cwd: appDir, env });
        resources.mcp = mcpClient;
        const initRes = (await mcpClient.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "full-stack-gauntlet", version: "1.0.0" }
        })) as {
          error?: unknown;
          result: { protocolVersion: string; serverInfo: { name: string } };
        };
        assert.equal(initRes.error, undefined);
        assert.equal(initRes.result.serverInfo.name, "vibecode-anything");
        mcpClient.notify("notifications/initialized");

        // MCP vibecode_discover
        const mcpDiscover = (await mcpClient.request("tools/call", {
          name: "vibecode_discover",
          arguments: {}
        })) as {
          result: {
            isError?: boolean;
            structuredContent: ProjectDiscoveryReport & { tool: string };
          };
        };
        assert.equal(mcpDiscover.result.isError, undefined);
        assert.equal(mcpDiscover.result.structuredContent.tool, "vibecode_discover");
        assert.equal(mcpDiscover.result.structuredContent.projectName, "billing-hub");
        assert.ok(mcpDiscover.result.structuredContent.ports.includes(4510));
        assert.equal(mcpDiscover.result.structuredContent.ports.includes(9998), false);
        assert.ok(mcpDiscover.result.structuredContent.specs.some((s) => s.path === "openapi.yaml"));
        assert.ok(mcpDiscover.result.structuredContent.entrypoints.some((e) => e.kind === "cli" && e.path === "bin/billing-cli.mjs"));
        assert.ok(mcpDiscover.result.structuredContent.entrypoints.some((e) => e.kind === "repo" && e.path === "src/lib.mjs"));

        // MCP vibecode_verify (mutated CLI) -> vibecode_diagnose (broken state + briefOnly) -> vibecode_verify (clean) -> vibecode_diagnose (green)
        const mcpVerifyBroken = (await mcpClient.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: "node bin/buggy-cli.mjs", strict: true }
        })) as {
          result: { isError?: boolean; structuredContent: ParityReport };
        };
        assert.equal(mcpVerifyBroken.result.isError, undefined);
        assert.equal(mcpVerifyBroken.result.structuredContent.gate.passed, false);

        const mcpDiagBroken = (await mcpClient.request("tools/call", {
          name: "vibecode_diagnose",
          arguments: { briefOnly: true, maxBriefChars: 500 }
        })) as {
          result: {
            isError?: boolean;
            structuredContent: {
              ok: boolean;
              tool: string;
              totalDiagnosed: number;
              categoryCounts: Record<string, number>;
              items?: unknown;
              repairBrief: string;
            };
          };
        };
        assert.equal(mcpDiagBroken.result.isError, undefined);
        assert.equal(mcpDiagBroken.result.structuredContent.tool, "vibecode_diagnose");
        assert.equal(mcpDiagBroken.result.structuredContent.ok, false);
        assert.equal(mcpDiagBroken.result.structuredContent.items, undefined);
        assert.ok((mcpDiagBroken.result.structuredContent.categoryCounts.OFF_BY_ONE ?? 0) >= 1);
        assert.ok((mcpDiagBroken.result.structuredContent.categoryCounts.MISSING_FLAG ?? 0) >= 1);
        assert.ok(mcpDiagBroken.result.structuredContent.repairBrief.length <= 500);

        const mcpVerifyClean = (await mcpClient.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: "node bin/billing-cli.mjs", strict: true }
        })) as {
          result: { isError?: boolean; structuredContent: ParityReport };
        };
        assert.equal(mcpVerifyClean.result.isError, undefined);
        assert.equal(mcpVerifyClean.result.structuredContent.gate.passed, true);

        // MCP vibecode_diagnose (green state after refactored re-verify)
        const mcpDiagGreen = (await mcpClient.request("tools/call", {
          name: "vibecode_diagnose",
          arguments: { briefOnly: false }
        })) as {
          result: {
            isError?: boolean;
            structuredContent: DiagnosisReport & { tool: string };
          };
        };
        assert.equal(mcpDiagGreen.result.isError, undefined);
        assert.equal(mcpDiagGreen.result.structuredContent.tool, "vibecode_diagnose");
        assert.equal(mcpDiagGreen.result.structuredContent.ok, true);
        assert.equal(mcpDiagGreen.result.structuredContent.totalDiagnosed, 0);
        assert.deepEqual(mcpDiagGreen.result.structuredContent.items, []);

        // MCP vibecode_lock { check: true }
        const mcpLockCheck = (await mcpClient.request("tools/call", {
          name: "vibecode_lock",
          arguments: { check: true }
        })) as {
          result: {
            isError?: boolean;
            structuredContent: LockCheckResult & { ok: boolean; tool: string; mode: string };
          };
        };
        assert.equal(mcpLockCheck.result.isError, undefined);
        assert.equal(mcpLockCheck.result.structuredContent.tool, "vibecode_lock");
        assert.equal(mcpLockCheck.result.structuredContent.mode, "check");
        assert.equal(mcpLockCheck.result.structuredContent.ok, true);
        assert.equal(mcpLockCheck.result.structuredContent.valid, true);
        assert.equal(mcpLockCheck.result.structuredContent.contractTampered, false);
        assert.equal(mcpLockCheck.result.structuredContent.sourceChanged, true);

        leakedPayloads.push(
          { label: "tamper lock --check stdout", text: tamperCheckRes.stdout },
          { label: "refactor lock --check stdout", text: refactorCheckRes.stdout },
          { label: "green verify stdout", text: greenVerifyRes.stdout },
          { label: "MCP stdout transcript", text: mcpClient.rawTranscript() },
          { label: "MCP stderr", text: mcpClient.stderr() }
        );
        assertNoForbiddenLeaks(leakedPayloads, forbiddenNeedles);
      });
    } finally {
      if (resources.mcp) {
        await resources.mcp.close();
      }
      if (resources.apiServer) {
        const srv = resources.apiServer;
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      cleanupDir(tempRoot);
    }
  }
);
