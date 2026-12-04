#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  exportContractDocs,
  readContract,
  readHoldouts,
  type ContractV02,
  type Invariant
} from "../../dist/index.js";

interface VerifySummaryBucket {
  passed?: number;
  total?: number;
  parity?: number;
}

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  holdouts?: number;
  addedInvariants?: number;
  mergedDomains?: string[];
  format?: string;
  documentedCount?: number;
  httpCount?: number;
  cliCount?: number;
  webCount?: number;
  gate?: {
    status?: string;
    exitCode?: number;
  };
  hard?: VerifySummaryBucket;
  results?: Array<{
    id?: string;
    status?: string;
    failures?: string[];
  }>;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

type ReceiverMode = "honest" | "drifted";

interface RecordedWebhookCall {
  method: string;
  pathname: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface EphemeralWebhookServer {
  url: string;
  setMode: (mode: ReceiverMode) => void;
  getCalls: () => RecordedWebhookCall[];
  clearCalls: () => void;
  close: () => Promise<void>;
}

const ANSI_RE = /\x1b\[[0-9;]*m/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ASYNCAPI_SPEC = path.join(HERE, "asyncapi.yaml");
const CLI_TOOL = path.join(HERE, "cli-tool.mjs");

const quote = (value: string): string => `"${value}"`;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

function runProcess(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {}
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: CliJson | null = null;
      try {
        json = JSON.parse(stdout) as CliJson;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return runProcess([CLI, ...args], cwd, { VIBECODE_VAULT_DIR: vaultDir });
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        resolve(raw);
      }
    });
    req.on("error", reject);
  });
}

async function startWebhookReceiverServer(): Promise<EphemeralWebhookServer> {
  let mode: ReceiverMode = "honest";
  const calls: RecordedWebhookCall[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = await readJsonBody(req);
      calls.push({ method, pathname: parsed.pathname, headers: req.headers, body });

      const sendJson = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      const bodyObj =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null;

      if (method === "POST" && parsed.pathname === "/webhooks/invoices/acme") {
        if (mode === "drifted") {
          // Subtle drift: 200 instead of 202 and invalid status enum ("archived")
          sendJson(200, {
            accepted: true,
            eventId: typeof bodyObj?.eventId === "string" ? bodyObj.eventId : "11111111-1111-4111-8111-111111111111",
            status: "archived"
          });
          return;
        }
        sendJson(202, {
          accepted: true,
          eventId: typeof bodyObj?.eventId === "string" ? bodyObj.eventId : "11111111-1111-4111-8111-111111111111",
          status: "queued"
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/webhooks/subscriptions/updated") {
        if (mode === "drifted") {
          // Subtle drift: missing required subscriptionId and drifted plan enum
          sendJson(200, {
            ok: true,
            plan: "legacy"
          });
          return;
        }
        sendJson(200, {
          ok: true,
          subscriptionId: typeof bodyObj?.subscriptionId === "string" ? bodyObj.subscriptionId : "sub_9001",
          plan: typeof bodyObj?.plan === "string" ? bodyObj.plan : "pro"
        });
        return;
      }

      if (method === "GET" && parsed.pathname === "/webhooks/deliveries/health") {
        if (mode === "drifted") {
          // Subtle drift: wrong receiver enum and negative pendingRetries
          sendJson(200, {
            ok: true,
            receiver: "billing-hooks-v0",
            pendingRetries: -1
          });
          return;
        }
        sendJson(200, {
          ok: true,
          receiver: "billing-hooks",
          pendingRetries: 0
        });
        return;
      }

      sendJson(404, { error: "not_found" });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    setMode(nextMode: ReceiverMode): void {
      mode = nextMode;
    },
    getCalls(): RecordedWebhookCall[] {
      return [...calls];
    },
    clearCalls(): void {
      calls.length = 0;
    },
    close: async (): Promise<void> => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex17-"));
const vaultDir = path.join(workDir, "vault");
const cliDir = path.join(workDir, "cli-ws");
const exportDir = path.join(workDir, "exports");
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(cliDir, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

const LEAKED_SECRETS = [
  "bh_cli_runtime_secret_999",
  "bh_live_webhook_secret_901",
  "deadbeefcafebabe1234567890abcdef",
  "bh_apikey_demo_secret_444",
  "whsec_billing_demo_secret_888",
  ".vibecode-vault"
];

try {
  // 1. Ingest AsyncAPI 2.6 webhook spec (secret headers stripped) + ingest local CLI -> merge unified contract
  const asyncApiIngestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "asyncapi",
      "--source",
      ASYNCAPI_SPEC,
      "--header",
      "Authorization: Bearer bh_cli_runtime_secret_999",
      "--name",
      "billing-hooks",
      "--force"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    asyncApiIngestRes.status,
    0,
    `asyncapi ingest failed:\n${asyncApiIngestRes.stdout}\n${asyncApiIngestRes.stderr}`
  );
  assert.equal(asyncApiIngestRes.json?.ok, true);
  assert.equal(asyncApiIngestRes.json?.domain, "api");
  assert.equal(asyncApiIngestRes.json?.invariants, 3, "expected 3 AsyncAPI webhook HTTP invariants");

  const cliCommand = `${quote(process.execPath)} ${quote(CLI_TOOL)}`;
  const cliIngestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      cliCommand,
      "--probe",
      "topics --group billing --json",
      "--probe",
      "inspect --event EVT-1042 --retries 2 --json",
      "--name",
      "hooks-cli",
      "--force"
    ],
    cliDir,
    vaultDir
  );
  assert.equal(
    cliIngestRes.status,
    0,
    `cli ingest failed:\n${cliIngestRes.stdout}\n${cliIngestRes.stderr}`
  );
  assert.equal(cliIngestRes.json?.ok, true);
  assert.equal(cliIngestRes.json?.domain, "cli");

  const cliVisible = readContract(cliDir);
  const cliHoldouts = readHoldouts(cliDir);
  assert.ok(cliVisible.invariants.length >= 2, "expected visible CLI invariants");
  assert.ok(cliHoldouts.length >= 1, "expected CLI holdouts stored in isolated vault");

  const cliContractPath = path.join(cliDir, ".vibecode", "contract.json");
  const mergeRes = await runVibecode(
    ["merge", "--with", cliContractPath, "--name", "billing-hooks"],
    workDir,
    vaultDir
  );
  assert.equal(mergeRes.status, 0, `merge failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`);
  assert.equal(mergeRes.json?.ok, true);
  assert.equal(mergeRes.json?.command, "merge");

  const unifiedContract = readContract(workDir);
  const httpCount = unifiedContract.invariants.filter((i) => i.type === "http").length;
  const cliCount = unifiedContract.invariants.filter((i) => i.type === "command").length;
  assert.equal(httpCount, 3, "merged contract must preserve 3 AsyncAPI webhook HTTP invariants");
  assert.ok(cliCount >= 2, "merged contract must include CLI invariants");
  assert.ok(unifiedContract.target.domains.includes("api"));
  assert.ok(unifiedContract.target.domains.includes("cli"));

  const mergedRaw = JSON.stringify(unifiedContract);
  for (const secret of LEAKED_SECRETS) {
    assert.equal(mergedRaw.includes(secret), false, `merged contract leaked secret: ${secret}`);
  }
  const invoiceInv = unifiedContract.invariants.find((i) => i.input.path === "/webhooks/invoices/acme");
  assert.ok(invoiceInv, "expected resolved {tenant} path /webhooks/invoices/acme");
  assert.equal(invoiceInv.input.headers?.["X-Webhook-Source"], "billing-engine");

  console.log(
    `1. ingest asyncapi.yaml + cli-tool.mjs & merge -> ok (domains=${unifiedContract.target.domains.join("+")}, visible=${unifiedContract.invariants.length}: ${httpCount} http + ${cliCount} cli, holdouts=${cliHoldouts.length} in vault, secretsStripped=true)`
  );

  // 2. Spin up ephemeral 127.0.0.1:0 webhook HTTP server: honest receiver passes (exit 0), drifted receiver fails (exit 1)
  const webhookServer = await startWebhookReceiverServer();
  try {
    webhookServer.setMode("honest");
    const honestVerify = await runVibecode(
      ["verify", "--target", webhookServer.url, "--slice", "api-endpoints", "--no-report"],
      workDir,
      vaultDir
    );
    assert.equal(
      honestVerify.status,
      0,
      `honest webhook verify failed:\n${honestVerify.stdout}\n${honestVerify.stderr}`
    );
    assert.equal(honestVerify.json?.gate?.status, "pass");
    assert.equal(honestVerify.json?.hard?.passed, 3);
    assert.equal(honestVerify.json?.hard?.total, 3);
    assert.equal(honestVerify.json?.hard?.parity, 1);

    const honestCalls = webhookServer.getCalls();
    assert.equal(honestCalls.length, 3, "expected 3 live webhook HTTP requests");
    for (const call of honestCalls) {
      assert.equal(call.headers.authorization, undefined, "redacted Authorization header must not be sent");
      assert.equal(call.headers["x-hub-signature-256"], undefined, "redacted HMAC signature header must not be sent");
      assert.equal(call.headers["x-webhook-secret"], undefined, "redacted webhook secret header must not be sent");
      assert.equal(call.headers["x-api-key"], undefined, "redacted X-API-Key header must not be sent");
    }

    webhookServer.clearCalls();
    webhookServer.setMode("drifted");
    const driftedVerify = await runVibecode(
      ["verify", "--target", webhookServer.url, "--slice", "api-endpoints", "--no-report"],
      workDir,
      vaultDir
    );
    assert.equal(
      driftedVerify.status,
      1,
      `drifted webhook verify must exit 1, got ${String(driftedVerify.status)}:\n${driftedVerify.stdout}`
    );
    assert.equal(driftedVerify.json?.gate?.status, "fail");
    assert.equal(driftedVerify.json?.hard?.passed, 0);
    assert.equal(driftedVerify.json?.hard?.total, 3);
    const failedCount = (driftedVerify.json?.results ?? []).filter((r) => r.status === "fail").length;
    assert.equal(failedCount, 3, "expected all 3 drifted webhook checks to fail");

    console.log(
      `2. live webhook verify -> ok (honest=exit 0 [3/3, parity=100%], drifted=exit 1 [failed=${failedCount}/3], serverClosed=true)`
    );
  } finally {
    await webhookServer.close();
  }

  // 3. export-docs across markdown, html (zero external assets & XSS escaping), and llms-txt --strict (+ --pretty)
  const mdPath = path.join(exportDir, "billing-hooks.md");
  const htmlPath = path.join(exportDir, "billing-hooks.html");
  const llmsPath = path.join(exportDir, "llms.txt");
  const baseUrl = "https://hooks.prod.billing.example/v1";

  const mdCliRes = await runVibecode(
    [
      "export-docs",
      "--format",
      "markdown",
      "--out",
      mdPath,
      "--name",
      "Billing Hooks Portal",
      "--base-url",
      baseUrl,
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(mdCliRes.status, 0, `export-docs markdown failed:\n${mdCliRes.stdout}\n${mdCliRes.stderr}`);
  assert.match(mdCliRes.stdout, /\[DOCS EXPORT\] Markdown/);
  assert.equal(ANSI_RE.test(mdCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const htmlCliRes = await runVibecode(
    [
      "export-docs",
      "--format",
      "html",
      "--out",
      htmlPath,
      "--name",
      "Billing Hooks Portal",
      "--base-url",
      baseUrl
    ],
    workDir,
    vaultDir
  );
  assert.equal(htmlCliRes.status, 0, `export-docs html failed:\n${htmlCliRes.stdout}\n${htmlCliRes.stderr}`);
  assert.equal(htmlCliRes.json?.ok, true);
  assert.equal(htmlCliRes.json?.format, "html");
  assert.equal(htmlCliRes.json?.httpCount, httpCount);
  assert.equal(htmlCliRes.json?.cliCount, cliCount);
  assert.equal(htmlCliRes.json?.documentedCount, unifiedContract.invariants.length);

  const llmsCliRes = await runVibecode(
    [
      "export-docs",
      "--format",
      "llms-txt",
      "--out",
      llmsPath,
      "--name",
      "Billing Hooks Portal",
      "--base-url",
      baseUrl,
      "--strict",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(llmsCliRes.status, 0, `export-docs llms-txt failed:\n${llmsCliRes.stdout}\n${llmsCliRes.stderr}`);
  assert.match(llmsCliRes.stdout, /\[DOCS EXPORT\] llms\.txt/);
  assert.equal(ANSI_RE.test(llmsCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const mdRaw = fs.readFileSync(mdPath, "utf8");
  const htmlRaw = fs.readFileSync(htmlPath, "utf8");
  const llmsRaw = fs.readFileSync(llmsPath, "utf8");

  // Confirm CLI output matches programmatic SDK output byte-for-byte
  const sdkMd = exportContractDocs(unifiedContract, {
    format: "markdown",
    title: "Billing Hooks Portal",
    baseUrl
  });
  const sdkHtml = exportContractDocs(unifiedContract, {
    format: "html",
    title: "Billing Hooks Portal",
    baseUrl
  });
  const sdkLlms = exportContractDocs(unifiedContract, {
    format: "llms-txt",
    title: "Billing Hooks Portal",
    baseUrl,
    strict: true
  });
  assert.equal(mdRaw, sdkMd.content);
  assert.equal(htmlRaw, sdkHtml.content);
  assert.equal(llmsRaw, sdkLlms.content);

  // Structural assertions on Markdown & llms-txt --strict
  assert.match(mdRaw, /^# Billing Hooks Portal/m);
  assert.match(mdRaw, /\/webhooks\/invoices\/acme/);
  assert.match(mdRaw, /## CLI Reference/);
  assert.match(llmsRaw, /^# Billing Hooks Portal/m);
  assert.match(llmsRaw, /Strict schema validation enabled/);
  assert.match(llmsRaw, /## HTTP Endpoints/);
  assert.match(llmsRaw, /## CLI Commands/);

  // Zero external asset URLs in zero-CDN HTML portal
  assert.match(htmlRaw, /^<!DOCTYPE html>/);
  assert.equal(/<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i.test(htmlRaw), false, "HTML must not load external CSS");
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(htmlRaw), false, "HTML must not load external scripts");
  assert.equal(/<img\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(htmlRaw), false, "HTML must not load external images");
  assert.equal(/url\(\s*["']?https?:\/\//i.test(htmlRaw), false, "HTML CSS must not reference external asset URLs");
  assert.equal(/(?:cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis)/i.test(htmlRaw), false);

  // XSS escaping verification: angle brackets in AsyncAPI summary + adversarial XSS payload via SDK
  assert.ok(
    htmlRaw.includes("&lt;billing@example.com&gt;"),
    "HTML portal must escape angle brackets from AsyncAPI summary"
  );
  assert.equal(htmlRaw.includes("<billing@example.com>"), false, "HTML portal must not emit raw angle brackets");

  const xssAndHoldoutContract: ContractV02 = {
    ...unifiedContract,
    invariants: [
      ...unifiedContract.invariants.map((inv, idx) =>
        idx === 0
          ? {
              ...inv,
              description: `${inv.description} <img src=x onerror=alert(1)>`
            }
          : inv
      ),
      {
        id: "inv-secret-holdout-probe-999",
        domain: "api",
        type: "http",
        severity: "hard",
        holdout: true,
        description: "Hidden holdout webhook check",
        tags: ["holdout"],
        sourceId: "src-1",
        input: { method: "POST", path: "/webhooks/internal-holdout-only" },
        expected: { status: 200 },
        tolerance: {}
      } satisfies Invariant
    ]
  };
  const hardenedHtml = exportContractDocs(xssAndHoldoutContract, {
    format: "html",
    title: 'Billing Portal <script>alert("xss")</script>',
    baseUrl
  });
  assert.equal(hardenedHtml.content.includes('<script>alert("xss")</script>'), false, "raw <script> must be escaped");
  assert.equal(hardenedHtml.content.includes("<img src=x onerror=alert(1)>"), false, "raw <img> XSS must be escaped");
  assert.ok(
    hardenedHtml.content.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"),
    "expected HTML-escaped script tag in portal title"
  );
  assert.ok(
    hardenedHtml.content.includes("&lt;img src=x onerror=alert(1)&gt;"),
    "expected HTML-escaped img tag in invariant description"
  );
  assert.equal(hardenedHtml.content.includes("inv-secret-holdout-probe-999"), false, "holdout ID must not leak");
  assert.equal(hardenedHtml.content.includes("/webhooks/internal-holdout-only"), false, "holdout route must not leak");
  assert.equal(hardenedHtml.documentedCount, unifiedContract.invariants.length);

  // Zero secret & zero holdout leakage across all 3 CLI-exported docs
  for (const secret of LEAKED_SECRETS) {
    assert.equal(mdRaw.includes(secret), false, `markdown doc leaked secret: ${secret}`);
    assert.equal(htmlRaw.includes(secret), false, `html doc leaked secret: ${secret}`);
    assert.equal(llmsRaw.includes(secret), false, `llms-txt doc leaked secret: ${secret}`);
  }
  for (const holdout of cliHoldouts) {
    assert.equal(mdRaw.includes(holdout.id), false, `markdown doc leaked holdout ID: ${holdout.id}`);
    assert.equal(htmlRaw.includes(holdout.id), false, `html doc leaked holdout ID: ${holdout.id}`);
    assert.equal(llmsRaw.includes(holdout.id), false, `llms-txt doc leaked holdout ID: ${holdout.id}`);
  }

  console.log(
    `3. export-docs (markdown, html, llms-txt --strict) -> ok (documented=${sdkLlms.documentedCount}: ${sdkLlms.httpCount} http + ${sdkLlms.cliCount} cli, zeroCdn=true, xssEscaped=true, secretsLeaked=0, holdoutsLeaked=0)`
  );
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(workDir);
}
