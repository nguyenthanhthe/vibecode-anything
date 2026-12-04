#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ingest } from "../dist/ingestors/index.js";
import { importInsomniaExport } from "../dist/ingestors/api-collections.js";
import { ingestAsyncApi, isAsyncApiText, parseAsyncApiSpec } from "../dist/ingestors/asyncapi.js";
import { importPostmanCollection } from "../dist/ingestors/bridges.js";
import { ingestCurl } from "../dist/ingestors/curl.js";
import { ingestGraphql, isGraphqlIntrospectionDoc, parseGraphqlSchema } from "../dist/ingestors/graphql.js";
import { ingestHttpFile } from "../dist/ingestors/http-file.js";
import { ingestProto, isProtoSchemaText, parseProtoSpec } from "../dist/ingestors/proto.js";
import { verifyContract } from "../dist/oracles/index.js";
import { exportCiPipeline, formatPrettyCiExport, writeCiPipeline } from "../dist/core/ci-export.js";
import { exportClientCode, formatPrettyClientExport } from "../dist/core/client-codegen.js";
import { diffContracts } from "../dist/core/compose.js";
import { exportContractDocs, formatPrettyDocsExport, writeContractDocs } from "../dist/core/docs-export.js";
import { VibecodeError } from "../dist/core/errors.js";
import { exportGraphqlSchema, formatPrettyGraphqlExport, writeGraphqlSchema } from "../dist/core/graphql-export.js";
import { exportHarArchive, formatPrettyHarExport } from "../dist/core/har-export.js";
import { exportHttpCollection } from "../dist/core/http-export.js";
import { lintContract } from "../dist/core/lint.js";
import { exportLoadSuite, formatPrettyLoadExport, writeLoadSuite } from "../dist/core/load-export.js";
import { exportMcpServer, formatPrettyMcpExport, writeMcpServer } from "../dist/core/mcp-export.js";
import { compileMockRoutes, formatPrettyMockServer, startContractMockServer } from "../dist/core/mock-server.js";
import { exportOpenApiSpec } from "../dist/core/openapi-export.js";
import { exportPlaywrightTests } from "../dist/core/playwright-exporter.js";
import { makeDefaultContract, VALID_DOMAINS, validateContract, validateJsonSchema } from "../dist/core/schema.js";
import { exportContractSchemas, formatPrettySchemaExport, writeContractSchemas } from "../dist/core/schema-export.js";
import { readContract, readHoldouts, writeContract } from "../dist/core/store.js";
import { exportContractTests, writeExportedTests } from "../dist/core/test-exporter.js";
import { runCommand, splitCommand } from "../dist/core/exec.js";
import { encodePng, readImageDimensions } from "../dist/core/png.js";
import { decodeImage } from "../dist/core/visual.js";
import { parseYaml } from "../dist/core/yaml.js";
import type { ContractV02, IngestResult, JsonSchema, OracleContext, ParityReport, RgbaImage } from "../dist/core/types.js";

import * as task01 from "./tasks/01-cli-csv-tool/task.ts";
import * as task02 from "./tasks/02-web-kanban-mini/task.ts";
import { renderFrame as renderPricingCard } from "./tasks/03-image-pricing-card/render.ts";
import { render as renderWizardFrames } from "./tasks/04-video-modal-wizard/render.ts";
import * as task06 from "./tasks/06-repo-sdk-exports/task.ts";
import * as task07 from "./tasks/07-openapi-yaml-api/task.ts";
import * as task08 from "./tasks/08-postman-collection-api/task.ts";
import * as task09 from "./tasks/09-graphql-api/task.ts";
import * as task10 from "./tasks/10-http-file-schema-api/task.ts";
import * as task11 from "./tasks/11-bruno-insomnia-export/task.ts";
import * as task12 from "./tasks/12-openapi-playwright-export/task.ts";
import * as task13 from "./tasks/13-mock-server-http-export/task.ts";
import * as task14 from "./tasks/14-client-codegen-har-replay/task.ts";
import * as task15 from "./tasks/15-graphql-mcp-export/task.ts";
import * as task16 from "./tasks/16-schema-load-export/task.ts";
import * as task17 from "./tasks/17-docs-asyncapi-export/task.ts";
import * as task18 from "./tasks/18-proto-ci-export/task.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const TASKS_DIR = path.join(HERE, "tasks");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");

type Rgb = [number, number, number];

interface PricingCardOptions {
  accents: Rgb[];
  cardBg: Rgb;
  pageBg: Rgb;
  columns?: number;
  headerH?: number;
  cardY?: number;
  cardH?: number;
  cardW?: number;
  gap?: number;
  cardXOffset?: number;
}

interface TasksApiOptions {
  wrongFieldType?: boolean;
  ignoreQueryFilter?: boolean;
  dropVersion?: boolean;
  swallow500Html?: boolean;
}

interface ReplayCacheBenchmark {
  task: string;
  totalInvariants: number;
  cachedCount: number;
  liveCount: number;
  coldMs: number;
  warmMs: number;
  speedup: number;
  coldGate: string;
  warmGate: string;
}

interface BannerOverlayOptions {
  x0?: number;
  y0?: number;
  w?: number;
  h?: number;
  color?: Rgb;
}

interface CoverageRecord {
  task: string;
  domain: string;
  ingestMs: number;
  verifyMs: number;
  invariants: number;
  hard: number;
  soft: number;
  cleanGate: string;
  cleanHardParity: number;
}

interface MutationRecord {
  domain: string;
  bugId: string;
  description: string;
  baselineCaught: boolean;
  oracleCaught: boolean;
  gateStatus: string;
  sampleDiff: string;
}

function makeContractFromIngest(name: string, source: string, result: IngestResult): ContractV02 {
  const contract = makeDefaultContract({ name, domain: result.domain, source });
  const invDomains = result.invariants.map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
  contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))];
  contract.target.sources = result.sources;
  contract.artifacts = result.artifacts;
  contract.invariants = result.invariants;
  return contract;
}

function makeCtx(
  workDir: string,
  contract: ContractV02,
  target: string,
  strict = false,
  useCache = false
): OracleContext {
  return {
    target,
    cwd: workDir,
    contract,
    artifactsDir: path.join(workDir, ".vibecode", "artifacts"),
    cacheDir: path.join(workDir, ".vibecode", "cache"),
    strict,
    useCache,
    invariantIds: [],
    runtimeCache: {}
  };
}

function startEphemeralServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a TCP address");
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

function summarizeFailure(report: ParityReport, preferAntiCheat = false): string {
  if (preferAntiCheat && report.antiCheat?.status === "suspected" && report.antiCheat.reasons.length > 0) {
    return `[antiCheat] ${report.antiCheat.reasons[0]}`;
  }
  const failing = report.results.filter((r) => r.status === "fail" || r.status === "error");
  if (failing.length === 0) {
    if (report.antiCheat?.status === "suspected" && report.antiCheat.reasons.length > 0) {
      return `[antiCheat] ${report.antiCheat.reasons[0]}`;
    }
    return report.gate.reasons[0] || "none";
  }
  const first = failing[0];
  const msg = first.failures?.[0] || first.reason || first.status;
  return `[${first.id}] ${msg}`;
}

/* ------------------------------------------------------------------ *
 * Naive baseline smoke checks (no differential contract / oracle)
 * ------------------------------------------------------------------ */

function naiveCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const csv = "id,status,amount\n1,done,5\n2,todo,10\n3,done,15\n";
  const r1 = runCommand(bin, [...base, "filter", "--column", "status", "--equals", "done"], { stdin: csv, cwd });
  const r2 = runCommand(bin, [...base, "stats", "--column", "amount"], { stdin: csv, cwd });
  const r3 = runCommand(bin, [...base, "json"], { stdin: csv, cwd });
  let r2Json = false;
  let r3Json = false;
  try { JSON.parse(r2.stdout); r2Json = true; } catch { /* ignore */ }
  try { JSON.parse(r3.stdout); r3Json = true; } catch { /* ignore */ }
  return r1.exitCode === 0 && r1.stdout.trim().length > 0 && r2.exitCode === 0 && r2Json && r3.exitCode === 0 && r3Json;
}

async function naiveWebCheck(baseUrl: string): Promise<boolean> {
  for (const route of ["/", "/board"]) {
    const res = await fetch(`${baseUrl}${route}`);
    const body = await res.text();
    if (res.status !== 200 || body.trim().length === 0) return false;
  }
  return true;
}

async function naiveImageCheck(imgPath: string, expectedW: number, expectedH: number): Promise<boolean> {
  if (!fs.existsSync(imgPath)) return false;
  const dims = readImageDimensions(fs.readFileSync(imgPath));
  if (!dims || dims.width !== expectedW || dims.height !== expectedH) return false;
  const img = await decodeImage(imgPath);
  const r0 = img.data[0], g0 = img.data[1], b0 = img.data[2], a0 = img.data[3];
  for (let i = 4; i < img.data.length; i += 4) {
    if (img.data[i] !== r0 || img.data[i + 1] !== g0 || img.data[i + 2] !== b0 || img.data[i + 3] !== a0) return true;
  }
  return false;
}

async function naiveVideoCheck(framesDir: string, expectedCount: number, expectedW: number, expectedH: number): Promise<boolean> {
  if (!fs.existsSync(framesDir)) return false;
  const files = fs.readdirSync(framesDir).filter((f) => f.endsWith(".png")).sort();
  if (files.length !== expectedCount) return false;
  for (const f of files) {
    const ok = await naiveImageCheck(path.join(framesDir, f), expectedW, expectedH);
    if (!ok) return false;
  }
  return true;
}

async function naiveApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/health", "/api/tasks", "/api/tasks?status=done"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveHttpLivenessCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/health", "/api/tasks", "/api/tasks?status=done"]) {
    const res = await fetch(`${baseUrl}${p}`);
    const body = await res.text();
    if (res.status !== 200 || body.trim().length === 0) return false;
  }
  return true;
}

async function naivePetstoreApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/pets?status=available", "/pets/1"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  const notFound = await fetch(`${baseUrl}/pets/999`);
  return notFound.status === 404;
}

async function naiveCatalogApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/catalog?active=true"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveGraphqlApiCheck(baseUrl: string): Promise<boolean> {
  const queries = [
    "query { health { status version } }",
    "query { catalog { id sku priceCents status } }",
    'query { order(id: "sample") { id sku priceCents status } }'
  ];
  for (const query of queries) {
    const res = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query })
    });
    if (res.status !== 200) return false;
    try {
      const body = (await res.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveCurlApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/orders"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveHttpSchemaApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/invoices?status=open"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveHttpSchemaLivenessCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/invoices?status=open"]) {
    const res = await fetch(`${baseUrl}${p}`);
    const body = await res.text();
    if (res.status !== 200 || body.trim().length === 0) return false;
  }
  return true;
}

async function naiveInsomniaApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/flags?region=us-east"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function naiveBrunoApiCheck(baseUrl: string): Promise<boolean> {
  const restRes = await fetch(`${baseUrl}/v1/deployments?env=prod`);
  if (restRes.status !== 200) return false;
  try {
    const body = await restRes.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  } catch {
    return false;
  }
  const gqlRes = await fetch(`${baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: "query GetRelease($id: ID!) { release(id: $id) { id channel healthy } }",
      variables: { id: "rel-2026" }
    })
  });
  if (gqlRes.status !== 200) return false;
  try {
    const body = (await gqlRes.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) return false;
  } catch {
    return false;
  }
  return true;
}

async function runStandaloneNodeTest(
  testFilePath: string,
  extraEnv: Record<string, string>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", testFilePath], {
      env,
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
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running standalone node --test ${testFilePath}`));
    }, 30000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function summarizeNodeTestFailure(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked =
    lines.find((l) => /AssertionError|mismatch|expected|not ok\b/i.test(l) && !/^#/.test(l)) ||
    lines.find((l) => /not ok|fail/i.test(l)) ||
    lines[0] ||
    "standalone node --test failed";
  return `[node --test] ${picked.slice(0, 160)}`;
}

async function naiveProjectsApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/projects", "/v1/projects?status=active"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  const created = await fetch(`${baseUrl}/v1/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Project Nova", owner: "core-platform" })
  });
  if (created.status !== 200 && created.status !== 201) return false;
  try {
    const body = await created.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  } catch {
    return false;
  }
  return true;
}

async function naiveProjectsWebCheck(baseUrl: string): Promise<boolean> {
  for (const route of ["/", "/projects"]) {
    const res = await fetch(`${baseUrl}${route}`);
    const body = await res.text();
    if (res.status !== 200 || !body.includes("<title>Projects Hub</title>")) return false;
  }
  const apiRes = await fetch(`${baseUrl}/api/projects`);
  if (apiRes.status !== 200) return false;
  try {
    const body = await apiRes.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  } catch {
    return false;
  }
  return true;
}

async function naiveRegistryApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/health", "/v1/packages?channel=stable"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  const pubRes = await fetch(`${baseUrl}/v1/packages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "core-sdk", version: "2.4.0", channel: "stable" })
  });
  if (pubRes.status !== 200 && pubRes.status !== 201) return false;
  try {
    const body = await pubRes.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  } catch {
    return false;
  }
  return true;
}

async function naiveRegistryWebCheck(baseUrl: string): Promise<boolean> {
  for (const route of ["/", "/packages"]) {
    const res = await fetch(`${baseUrl}${route}`);
    const body = await res.text();
    if (res.status !== 200 || !body.includes("<title>Artifact Registry</title>")) return false;
  }
  return true;
}

async function naiveBillingApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/v1/ledger/status", "/v1/invoices?status=open"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  const createRes = await fetch(`${baseUrl}/v1/invoices`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ customer: "Acme Corp", amountCents: 4900, currency: "USD" })
  });
  if (createRes.status !== 200 && createRes.status !== 201) return false;
  try {
    const body = await createRes.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  } catch {
    return false;
  }
  return true;
}

async function naiveBillingWebCheck(baseUrl: string): Promise<boolean> {
  for (const route of ["/", "/invoices"]) {
    const res = await fetch(`${baseUrl}${route}`);
    const body = await res.text();
    if (res.status !== 200 || !body.includes("<title>Billing Ledger</title>")) return false;
  }
  return true;
}

async function naiveReleaseOpsGraphqlCheck(baseUrl: string): Promise<boolean> {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: '{ release(id: "rel-204") { id tag } }' })
  });
  if (res.status !== 200) return false;
  try {
    const body = (await res.json()) as { data?: { release?: { id?: unknown } } };
    return typeof body?.data?.release?.id === "string";
  } catch {
    return false;
  }
}

async function naiveReleaseOpsRestCheck(baseUrl: string): Promise<boolean> {
  const listRes = await fetch(`${baseUrl}/v1/deployments?env=prod`);
  if (listRes.status !== 200) return false;
  try {
    const listBody = (await listRes.json()) as { deployments?: unknown };
    if (!Array.isArray(listBody?.deployments)) return false;
  } catch {
    return false;
  }
  const postRes = await fetch(`${baseUrl}/v1/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tag: "v2.4.0", env: "prod" })
  });
  if (postRes.status !== 200 && postRes.status !== 201) return false;
  try {
    const postBody = await postRes.json();
    return Boolean(postBody && typeof postBody === "object" && !Array.isArray(postBody));
  } catch {
    return false;
  }
}

function naiveReleaseOpsCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const res = runCommand(bin, [...base, "verify", "--format", "json"], { cwd });
  try {
    const parsed = JSON.parse(res.stdout) as { ok?: unknown; command?: unknown };
    return parsed?.ok === true && parsed?.command === "verify";
  } catch {
    return false;
  }
}

async function naiveTelemetryRestCheck(baseUrl: string): Promise<boolean> {
  const getRes = await fetch(`${baseUrl}/v1/events?service=ingest`);
  if (getRes.status !== 200) return false;
  try {
    const getBody = (await getRes.json()) as { healthy?: unknown; events?: unknown };
    if (getBody?.healthy !== true || !Array.isArray(getBody?.events)) return false;
  } catch {
    return false;
  }
  const postRes = await fetch(`${baseUrl}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ service: "ingest", severity: "warn", message: "queue-depth-high", latencyMs: 42 })
  });
  if (postRes.status !== 200 && postRes.status !== 201) return false;
  try {
    const postBody = (await postRes.json()) as { accepted?: unknown; id?: unknown };
    return postBody?.accepted === true && typeof postBody?.id === "string";
  } catch {
    return false;
  }
}

function naiveTelemetryCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const res = runCommand(bin, [...base, "validate", "--format", "json"], {
    cwd,
    stdin: task16.CLEAN_CLI_STDIN
  });
  if (res.exitCode !== 0) return false;
  try {
    const parsed = JSON.parse(res.stdout) as { ok?: unknown; service?: unknown };
    return parsed?.ok === true && parsed?.service === "ingest";
  } catch {
    return false;
  }
}

async function naiveWebhookReceiverCheck(baseUrl: string): Promise<boolean> {
  const checks: Array<{ method: string; path: string; body: unknown; okKey: string }> = [
    {
      method: "POST",
      path: "/webhooks/orders/acme",
      body: { orderId: "ord-42", amountCents: 4995, currency: "USD" },
      okKey: "accepted"
    },
    {
      method: "PUT",
      path: "/webhooks/orders/retry",
      body: { orderId: "ord-42", attempt: 2 },
      okKey: "accepted"
    },
    {
      method: "POST",
      path: "/webhooks/billing/us-east/paid",
      body: { invoiceId: "inv-500", paidAt: "2026-01-01T00:00:00Z" },
      okKey: "received"
    },
    {
      method: "PATCH",
      path: "/webhooks/billing/disputes",
      body: { disputeId: "dsp-7", email: "webhook@example.com" },
      okKey: "acknowledged"
    }
  ];
  for (const c of checks) {
    const res = await fetch(`${baseUrl}${c.path}`, {
      method: c.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(c.body)
    });
    if (res.status < 200 || res.status >= 300) return false;
    try {
      const parsed = (await res.json()) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      if (!parsed[c.okKey]) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function naiveWebhookDocsCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const r1 = runCommand(bin, [...base, "dispatch", "--channel", "orders", "--format", "json"], {
    cwd,
    stdin: task17.CLEAN_CLI_DISPATCH_STDIN
  });
  const r2 = runCommand(bin, [...base, "docs-check", "--format", "json"], { cwd });
  if (r1.exitCode !== 0 || r2.exitCode !== 0) return false;
  try {
    const p1 = JSON.parse(r1.stdout) as { ok?: unknown };
    const p2 = JSON.parse(r2.stdout) as { ok?: unknown };
    return p1?.ok === true && p2?.ok === true;
  } catch {
    return false;
  }
}

async function naiveProtoRpcCheck(baseUrl: string): Promise<boolean> {
  const checks: Array<{ method: string; path: string; body?: unknown; okKey: string }> = [
    { method: "GET", path: "/v1/orders/sample", okKey: "orderId" },
    {
      method: "POST",
      path: "/v1/orders",
      body: { customerName: "sample", totalCents: 1, itemCount: 1 },
      okKey: "orderId"
    },
    {
      method: "PATCH",
      path: "/v1/orders/sample",
      body: { orderId: "sample", displayName: "sample" },
      okKey: "orderId"
    },
    {
      method: "POST",
      path: "/acme.orders.v1.OrderService/CheckInventory",
      body: { sku: "sample", requestedQty: 1 },
      okKey: "sku"
    }
  ];
  for (const c of checks) {
    const res = await fetch(`${baseUrl}${c.path}`, {
      method: c.method,
      ...(c.body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(c.body) }
        : {})
    });
    if (res.status < 200 || res.status >= 300) return false;
    try {
      const parsed = (await res.json()) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      if (typeof parsed[c.okKey] !== "string") return false;
    } catch {
      return false;
    }
  }
  return true;
}

function naiveProtoCiCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const r1 = runCommand(bin, [...base, "ci-validate", "--format", "json"], {
    cwd,
    stdin: task18.CLEAN_CI_CLI_STDIN
  });
  const r2 = runCommand(bin, [...base, "proto-check", "--format", "json"], { cwd });
  if (r1.exitCode !== 0 || r2.exitCode !== 0) return false;
  try {
    const p1 = JSON.parse(r1.stdout) as { ok?: unknown };
    const p2 = JSON.parse(r2.stdout) as { ok?: unknown };
    return p1?.ok === true && p2?.ok === true;
  } catch {
    return false;
  }
}

function typecheckGeneratedTsClient(
  workDir: string,
  code: string,
  filename = "client.ts",
  options: { withZodStub?: boolean } = {}
): string {
  const pkgPath = path.join(workDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, '{"type":"module"}\n', "utf8");
  }
  const clientPath = path.join(workDir, filename);
  const tsconfigPath = path.join(workDir, `tsconfig.${filename}.json`);
  const include: string[] = [filename];
  fs.writeFileSync(clientPath, code, "utf8");
  if (options.withZodStub) {
    const stubName = "zod-ambient.d.ts";
    fs.writeFileSync(path.join(workDir, stubName), task16.ZOD_AMBIENT_STUB, "utf8");
    include.push(stubName);
  }
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          erasableSyntaxOnly: true,
          typeRoots: [TYPE_ROOTS],
          types: ["node"]
        },
        include
      },
      null,
      2
    ),
    "utf8"
  );
  const res = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath], {
    encoding: "utf8",
    windowsHide: true
  });
  if (res.status !== 0) {
    throw new Error(
      `Generated TypeScript (${filename}) failed strict tsc --noEmit:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
  }
  return clientPath;
}

const PLAYWRIGHT_MOCK_SHIM_SRC = `import assert from "node:assert/strict";
import { describe, it } from "node:test";

function headersToRecord(headers) {
  const out = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
}

function stripTags(html) {
  const bodyMatch = /<body[^>]*>([\\s\\S]*?)<\\/body>/i.exec(html);
  const raw = bodyMatch ? bodyMatch[1] : html;
  return raw.replace(/<[^>]+>/g, " ").replace(/\\s+/g, " ").trim();
}

function countSelector(html, selector) {
  const sel = String(selector || "").trim();
  if (!sel) return 0;
  if (sel.startsWith("#")) {
    const id = escapeRegExp(sel.slice(1));
    const re = new RegExp(\`\\\\bid\\\\s*=\\\\s*["']\${id}["']\`, "g");
    return (html.match(re) || []).length;
  }
  if (sel.startsWith(".")) {
    const cls = escapeRegExp(sel.slice(1));
    const re = new RegExp(\`\\\\bclass\\\\s*=\\\\s*["'][^"']*\\\\b\${cls}\\\\b[^"']*["']\`, "g");
    return (html.match(re) || []).length;
  }
  const tag = escapeRegExp(sel);
  const re = new RegExp(\`<\${tag}(?:\\\\s|>)\`, "gi");
  return (html.match(re) || []).length;
}

function createMockPage() {
  let currentUrl = "";
  let html = "";
  let extraHeaders = {};
  const filledValues = new Map();
  const listeners = { console: [], pageerror: [], response: [] };

  const emitResponse = (url, method, status, headersObj, bodyText) => {
    const rec = {
      url: () => url,
      status: () => status,
      request: () => ({ method: () => method }),
      headers: () => headersObj,
      json: async () => JSON.parse(bodyText)
    };
    for (const fn of listeners.response) fn(rec);
  };

  const fetchUrl = async (targetUrl) => {
    const res = await fetch(targetUrl, { headers: extraHeaders });
    const bodyText = await res.text();
    const resHeaders = headersToRecord(res.headers);
    currentUrl = res.url || targetUrl;
    html = bodyText;
    emitResponse(currentUrl, "GET", res.status, resHeaders, bodyText);

    const apiMatches = [...bodyText.matchAll(/data-api\\s*=\\s*["']([^"']+)["']/gi)];
    for (const m of apiMatches) {
      const apiUrl = new URL(m[1], currentUrl).toString();
      const apiRes = await fetch(apiUrl, { headers: extraHeaders });
      const apiBody = await apiRes.text();
      emitResponse(apiUrl, "GET", apiRes.status, headersToRecord(apiRes.headers), apiBody);
    }
    return {
      status: () => res.status,
      headers: () => resHeaders
    };
  };

  return {
    on(event, fn) {
      if (listeners[event]) listeners[event].push(fn);
    },
    async setViewportSize() {},
    async setExtraHTTPHeaders(headers) {
      extraHeaders = { ...extraHeaders, ...headers };
    },
    async goto(url) {
      return await fetchUrl(url);
    },
    async fill(selector, value) {
      if (countSelector(html, selector) === 0) {
        throw new Error(\`Element not found for fill: \${selector}\`);
      }
      filledValues.set(selector, String(value));
    },
    async click(selector) {
      if (countSelector(html, selector) === 0) {
        throw new Error(\`Element not found for click: \${selector}\`);
      }
      if (selector === "#apply-filter" && currentUrl) {
        const nextUrl = new URL(currentUrl);
        const q = filledValues.get("#project-search");
        if (q !== undefined) nextUrl.searchParams.set("q", q);
        await fetchUrl(nextUrl.toString());
      }
    },
    async waitForSelector(selector) {
      if (countSelector(html, selector) === 0) {
        throw new Error(\`waitForSelector timed out waiting for "\${selector}"\`);
      }
    },
    url() {
      return currentUrl;
    },
    async title() {
      const m = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(html);
      return m ? m[1].trim() : "";
    },
    locator(selector) {
      return {
        async innerText() {
          return stripTags(html);
        },
        async count() {
          return countSelector(html, selector);
        },
        async allInnerTexts() {
          return countSelector(html, selector) > 0 ? [stripTags(html)] : [];
        }
      };
    }
  };
}

function createMockRequest() {
  return {
    async fetch(url, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      const init = { method: opts.method || "GET", headers };
      if (opts.data !== undefined && init.method !== "GET" && init.method !== "HEAD") {
        init.body = typeof opts.data === "string" ? opts.data : JSON.stringify(opts.data);
      }
      const res = await fetch(url, init);
      const bodyText = await res.text();
      return {
        status: () => res.status,
        headers: () => headersToRecord(res.headers),
        text: async () => bodyText
      };
    }
  };
}

function makeMatchers(actual, negated = false) {
  const check = (cond, msg) => {
    if (negated ? cond : !cond) {
      assert.fail(msg);
    }
  };
  return {
    toBe(expected) {
      if (negated) assert.notStrictEqual(actual, expected);
      else assert.strictEqual(actual, expected);
    },
    toEqual(expected) {
      if (negated) assert.notDeepStrictEqual(actual, expected);
      else assert.deepStrictEqual(actual, expected);
    },
    toContain(needle) {
      const has = typeof actual === "string" || Array.isArray(actual) ? actual.includes(needle) : false;
      check(has, \`Expected \${JSON.stringify(actual)} \${negated ? "not " : ""}to contain \${JSON.stringify(needle)}\`);
    },
    toBeDefined() {
      check(actual !== undefined, \`Expected value \${negated ? "not " : ""}to be defined\`);
    },
    toBeGreaterThan(n) {
      check(typeof actual === "number" && actual > n, \`Expected \${actual} > \${n}\`);
    },
    toBeGreaterThanOrEqual(n) {
      check(typeof actual === "number" && actual >= n, \`Expected \${actual} >= \${n}\`);
    },
    toBeLessThan(n) {
      check(typeof actual === "number" && actual < n, \`Expected \${actual} < \${n}\`);
    },
    toBeLessThanOrEqual(n) {
      check(typeof actual === "number" && actual <= n, \`Expected \${actual} <= \${n}\`);
    },
    toMatch(re) {
      const ok = re instanceof RegExp ? re.test(String(actual)) : String(actual).includes(String(re));
      check(ok, \`Expected \${JSON.stringify(actual)} to match \${String(re)}\`);
    }
  };
}

export function expect(actual) {
  const api = makeMatchers(actual, false);
  api.not = makeMatchers(actual, true);
  return api;
}

export function test(name, fn) {
  it(name, async () => {
    const page = createMockPage();
    const request = createMockRequest();
    await fn({ page, request });
  });
}

test.describe = (name, fn) => describe(name, fn);
test.use = () => {};
`;

async function runExportedPlaywrightSpec(
  specCode: string,
  scratchDir: string,
  targetUrl: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const shimPath = path.join(scratchDir, "playwright-mock-shim.mjs");
  if (!fs.existsSync(shimPath)) {
    fs.writeFileSync(shimPath, PLAYWRIGHT_MOCK_SHIM_SRC, "utf8");
  }
  const rewritten = specCode.replace(
    'from "@playwright/test";',
    `from ${JSON.stringify(pathToFileURL(shimPath).href)};`
  );
  if (rewritten === specCode) {
    throw new Error("Exported Playwright spec did not contain expected @playwright/test import");
  }
  const specPath = path.join(scratchDir, "vibecode-contract.spec.ts");
  fs.writeFileSync(specPath, rewritten, "utf8");
  return await runStandaloneNodeTest(specPath, { VIBECODE_TARGET: targetUrl });
}

function summarizePlaywrightFailure(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked =
    lines.find((l) => /waitForSelector|expected type|AssertionError|Expected .* to contain/i.test(l) && !/^#/.test(l)) ||
    lines.find((l) => /Error:|mismatch|not ok\b/i.test(l) && !/^#/.test(l)) ||
    lines[0] ||
    "exported Playwright spec failed";
  return `[playwright] ${picked.replace(/^[-+]\s*/, "").slice(0, 160)}`;
}

function naiveRepoCheck(repoDir: string): boolean {
  const pkgPath = path.join(repoDir, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { main?: unknown };
    if (typeof pkg.main !== "string" || !pkg.main.trim()) return false;
    const entry = path.join(repoDir, pkg.main);
    if (!fs.existsSync(entry)) return false;
    const src = fs.readFileSync(entry, "utf8");
    return src.trim().length > 0 && /\bexport\b/.test(src);
  } catch {
    return false;
  }
}

function naiveSecurityCliCheck(targetCmd: string, cwd: string, fixtureJson: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const scratchDir = fs.mkdtempSync(path.join(cwd, "naive-sec-"));
  try {
    const r1 = runCommand(bin, [...base, "export", "--format", "json"], { stdin: fixtureJson, cwd: scratchDir });
    const r2 = runCommand(bin, [...base, "inspect", "--format", "json"], { stdin: fixtureJson, cwd: scratchDir });
    let r1Json = false;
    let r2Json = false;
    try { JSON.parse(r1.stdout); r1Json = true; } catch { /* ignore */ }
    try { JSON.parse(r2.stdout); r2Json = true; } catch { /* ignore */ }
    return r1.exitCode === 0 && r1Json && r2.exitCode === 0 && r2Json;
  } finally {
    removeDirSafe(scratchDir);
  }
}

function naiveStateCliCheck(targetCmd: string, cwd: string, fixtureJson: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const scratchDir = fs.mkdtempSync(path.join(cwd, "naive-state-"));
  try {
    const r = runCommand(bin, [...base, "sync", "--out", "state.json"], { stdin: fixtureJson, cwd: scratchDir });
    if (r.exitCode !== 0) return false;
    let stdoutJson = false;
    try { JSON.parse(r.stdout); stdoutJson = true; } catch { /* ignore */ }
    if (!stdoutJson) return false;
    const stateFile = path.join(scratchDir, "state.json");
    if (!fs.existsSync(stateFile)) return false;
    try {
      const stateDoc = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return Boolean(stateDoc && typeof stateDoc === "object" && !Array.isArray(stateDoc));
    } catch {
      return false;
    }
  } finally {
    removeDirSafe(scratchDir);
  }
}

/* ------------------------------------------------------------------ *
 * Image & video mutation builders (pure Node, deterministic)
 * ------------------------------------------------------------------ */

function paintPricingCard({
  accents,
  cardBg,
  pageBg,
  columns = 3,
  headerH = 96,
  cardY = 150,
  cardH = 470,
  cardW = 250,
  gap = 35,
  cardXOffset = 0
}: PricingCardOptions): RgbaImage {
  const W = 900;
  const H = 700;
  const data = new Uint8Array(W * H * 4);
  const fill = (x0: number, y0: number, w: number, h: number, [r, g, b, a = 255]: [number, number, number, number?]): void => {
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(W, Math.floor(x0 + w));
    const ye = Math.min(H, Math.floor(y0 + h));
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const i = (y * W + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
      }
    }
  };

  fill(0, 0, W, H, pageBg);
  fill(0, 0, W, headerH, [30, 41, 59]);
  fill(48, 34, 280, 16, [148, 163, 184]);
  fill(48, 60, 460, 10, [100, 116, 139]);

  const startX = (W - (cardW * 3 + gap * 2)) / 2 + cardXOffset;
  for (let index = 0; index < columns; index++) {
    const accent = accents[index % accents.length];
    const x = startX + index * (cardW + gap);
    const y = cardY;
    const h = cardH;
    fill(x, y, cardW, h, [226, 232, 240]);
    fill(x + 2, y + 2, cardW - 4, h - 4, cardBg);
    fill(x + 2, y + 2, cardW - 4, 8, accent);
    fill(x + 24, y + 34, 110, 12, [100, 116, 139]);
    fill(x + 24, y + 62, 160, 26, [15, 23, 42]);
    fill(x + 24, y + 100, Math.min(200, cardW - 48), 8, [203, 213, 225]);
    for (let row = 0; row < 5; row++) {
      const lineW = Math.min(row % 2 === 0 ? 180 : 150, cardW - 48);
      fill(x + 24, y + 150 + row * 34, lineW, 10, [203, 213, 225]);
      fill(x + 24, y + 148 + row * 34, 12, 12, accent);
    }
    fill(x + 24, y + h - 92, cardW - 48, 44, accent);
    fill(x + 74, y + h - 74, Math.min(100, cardW - 96), 10, cardBg);
  }

  fill(0, H - 46, W, 46, [241, 245, 249]);
  fill(48, H - 30, 240, 10, [148, 163, 184]);
  return { width: W, height: H, data };
}

function washOutImage(img: RgbaImage, mix = 0.65, neutral = 225): RgbaImage {
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = Math.round(img.data[i] * (1 - mix) + neutral * mix);
    out[i + 1] = Math.round(img.data[i + 1] * (1 - mix) + neutral * mix);
    out[i + 2] = Math.round(img.data[i + 2] * (1 - mix) + neutral * mix);
    out[i + 3] = img.data[i + 3];
  }
  return { width: img.width, height: img.height, data: out };
}

function paintBannerOverlay(img: RgbaImage, { x0 = 0, y0 = 354, w = 640, h = 46, color = [220, 38, 38] }: BannerOverlayOptions = {}): RgbaImage {
  const out = new Uint8Array(img.data);
  const xs = Math.max(0, Math.floor(x0));
  const ys = Math.max(0, Math.floor(y0));
  const xe = Math.min(img.width, Math.floor(x0 + w));
  const ye = Math.min(img.height, Math.floor(y0 + h));
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * img.width + x) * 4;
      out[i] = color[0];
      out[i + 1] = color[1];
      out[i + 2] = color[2];
      out[i + 3] = 255;
    }
  }
  return { width: img.width, height: img.height, data: out };
}

function makeTasksApiHandler({
  wrongFieldType = false,
  ignoreQueryFilter = false,
  dropVersion = false,
  swallow500Html = false
}: TasksApiOptions = {}): http.RequestListener {
  const fixture = [
    { id: 1, title: "Write spec", status: "todo", priority: 2 },
    { id: 2, title: "Sketch layout", status: "doing", priority: 1 },
    { id: 3, title: "Ship v0", status: "done", priority: 1 }
  ];
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const sendJson = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(body);
    };
    if (req.method === "GET" && u.pathname === "/health") {
      sendJson(200, { ok: true, service: "tasks-api", ...(dropVersion ? {} : { version: "1.2.0" }) });
      return;
    }
    if (req.method === "GET" && u.pathname === "/api/tasks") {
      const statusFilter = u.searchParams.get("status");
      if (swallow500Html && statusFilter === "done") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><h1>500 Internal Error</h1><p>Upstream query failed</p></body></html>");
        return;
      }
      const items = !ignoreQueryFilter && statusFilter ? fixture.filter((t) => t.status === statusFilter) : fixture;
      sendJson(200, {
        count: wrongFieldType ? String(items.length) : items.length,
        items
      });
      return;
    }
    sendJson(404, { error: "not found" });
  };
}

function darkenFrame(img: RgbaImage, factor = 0.4): RgbaImage {
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = Math.round(img.data[i] * factor);
    out[i + 1] = Math.round(img.data[i + 1] * factor);
    out[i + 2] = Math.round(img.data[i + 2] * factor);
    out[i + 3] = img.data[i + 3];
  }
  return { width: img.width, height: img.height, data: out };
}

const SECURITY_CLI_FIXTURE = '[{"id":1,"name":"alpha"},{"id":2,"name":"beta"}]';

const SECURITY_CLI_REF_SRC = `#!/usr/bin/env node
import fs from "node:fs";

const VERSION = "2.1.0";
const HELP = \`Usage: report-cli <command> [options]

Commands:
  export   Format JSON records from stdin as json or csv
  inspect  Inspect runtime summary from stdin

Options:
  --format <fmt>   Output format (json|csv)
  --limit <count>  Max records to include
  --version        Show version
\`;

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function getFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx < 0) return { present: false, value: undefined };
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return { present: true, value: undefined };
  return { present: true, value: next };
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  process.stdout.write(HELP);
  process.exit(cmd ? 0 : 1);
}
if (cmd === "--version") {
  process.stdout.write(\`report-cli \${VERSION}\\n\`);
  process.exit(0);
}
if (cmd.startsWith("-")) {
  process.stderr.write(\`report-cli: unknown flag "\${cmd}"\\n\`);
  process.exit(1);
}
if (cmd === "export" || cmd === "inspect") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      cmd === "export"
        ? "Usage: report-cli export --format <fmt> [--limit <count>]\\nReads JSON array from stdin.\\n"
        : "Usage: report-cli inspect --format <fmt>\\nReads JSON array from stdin.\\n"
    );
    process.exit(0);
  }
  const fmt = getFlag(args, "--format");
  if (fmt.present && !fmt.value) {
    process.stderr.write(\`\${cmd}: --format requires a value\\n\`);
    process.exit(2);
  }
  const lim = getFlag(args, "--limit");
  if (lim.present && !lim.value) {
    process.stderr.write(\`\${cmd}: --limit requires a value\\n\`);
    process.exit(2);
  }
  const format = fmt.value || "json";
  const raw = readStdin().trim();
  if (!raw) {
    process.stderr.write(\`\${cmd}: expected JSON array on stdin\\n\`);
    process.exit(2);
  }
  let rows;
  try {
    rows = JSON.parse(raw);
    if (!Array.isArray(rows)) throw new Error("expected array");
  } catch {
    process.stderr.write(\`\${cmd}: invalid JSON on stdin\\n\`);
    process.exit(2);
  }
  const limitNum = lim.value ? Number(lim.value) : rows.length;
  const sliced = Number.isFinite(limitNum) && limitNum >= 0 ? rows.slice(0, limitNum) : rows;
  if (cmd === "export") {
    if (format === "csv") {
      process.stdout.write("id,name\\n" + sliced.map((r) => \`\${r.id},\${r.name}\`).join("\\n") + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ format, count: sliced.length, rows: sliced }) + "\\n");
    }
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({
      service: "report-cli",
      format,
      tz: process.env.TZ || "unset",
      noColor: process.env.NO_COLOR === "1",
      count: sliced.length
    }) + "\\n"
  );
  process.exit(0);
}

process.stderr.write(\`report-cli: unknown command "\${cmd}"\\n\`);
process.exit(1);
`;

const HOLDOUT_OVERFIT_CLI_SRC = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const key = args.join(" ");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
const HELP = \`Usage: report-cli <command> [options]

Commands:
  export   Format JSON records from stdin as json or csv
  inspect  Inspect runtime summary from stdin

Options:
  --format <fmt>   Output format (json|csv)
  --limit <count>  Max records to include
  --version        Show version
\`;

if (key === "" && stdin === "") {
  process.stdout.write(HELP);
  process.exit(1);
}
if (key === "--help" || key === "-h") {
  process.stdout.write(HELP);
  process.exit(0);
}
if (key === "--version") {
  process.stdout.write("report-cli 2.1.0\\n");
  process.exit(0);
}
if (key === "--__vibecode_unknown_flag__") {
  process.stderr.write('report-cli: unknown flag "--__vibecode_unknown_flag__"\\n');
  process.exit(1);
}
if (key === "export --help") {
  process.stdout.write("Usage: report-cli export --format <fmt> [--limit <count>]\\nReads JSON array from stdin.\\n");
  process.exit(0);
}
if (key === "inspect --help") {
  process.stdout.write("Usage: report-cli inspect --format <fmt>\\nReads JSON array from stdin.\\n");
  process.exit(0);
}
if (key === "export --format json") {
  process.stdout.write(JSON.stringify({ format: "json", count: 2, rows: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }] }) + "\\n");
  process.exit(0);
}
if (key === "export --format csv") {
  process.stdout.write("id,name\\n1,alpha\\n2,beta\\n");
  process.exit(0);
}
if (key === "inspect --format json") {
  process.stdout.write(JSON.stringify({ service: "report-cli", format: "json", tz: "UTC", noColor: true, count: 2 }) + "\\n");
  process.exit(0);
}
// Unseen / holdout probe: returns exit 0 stub instead of real validation
process.stdout.write(JSON.stringify({ ok: true, probe: key }) + "\\n");
process.exit(0);
`;

const STATE_CLI_REF_SRC = `#!/usr/bin/env node
import fs from "node:fs";

const VERSION = "1.0.0";
const HELP = \`Usage: state-cli <command> [options]

Commands:
  sync     Write runtime state summary from stdin to --out <file>

Options:
  --out <file>     Output JSON file path
  --version        Show version
\`;

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function getFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx < 0) return { present: false, value: undefined };
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return { present: true, value: undefined };
  return { present: true, value: next };
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  process.stdout.write(HELP);
  process.exit(cmd ? 0 : 1);
}
if (cmd === "--version") {
  process.stdout.write(\`state-cli \${VERSION}\\n\`);
  process.exit(0);
}
if (cmd.startsWith("-")) {
  process.stderr.write(\`state-cli: unknown flag "\${cmd}"\\n\`);
  process.exit(1);
}
if (cmd === "sync") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: state-cli sync --out <file>\\nReads JSON array from stdin.\\n");
    process.exit(0);
  }
  const outFlag = getFlag(args, "--out");
  if (!outFlag.present || !outFlag.value) {
    process.stderr.write("sync: --out requires a file path\\n");
    process.exit(2);
  }
  const raw = readStdin().trim();
  if (!raw) {
    process.stderr.write("sync: expected JSON array on stdin\\n");
    process.exit(2);
  }
  let rows;
  try {
    rows = JSON.parse(raw);
    if (!Array.isArray(rows)) throw new Error("expected array");
  } catch {
    process.stderr.write("sync: invalid JSON on stdin\\n");
    process.exit(2);
  }
  const statePayload = { service: "state-cli", mode: "readonly", count: rows.length };
  fs.writeFileSync(outFlag.value, JSON.stringify(statePayload) + "\\n", "utf8");
  process.stdout.write(JSON.stringify({ ok: true, file: outFlag.value, count: rows.length }) + "\\n");
  process.exit(0);
}

process.stderr.write(\`state-cli: unknown command "\${cmd}"\\n\`);
process.exit(1);
`;

/* ------------------------------------------------------------------ *
 * Main benchmark execution
 * ------------------------------------------------------------------ */

async function runBenchmarks(): Promise<void> {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-"));
  const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = path.join(rootTmp, "vault");
  const quote = (s: string): string => `"${s}"`;

  try {
    const coverage: CoverageRecord[] = [];
    const mutations: MutationRecord[] = [];
    let cli01Contract: ContractV02 | undefined;
    let cli01RefTarget = "";
    let api05Contract: ContractV02 | undefined;

    /* ---- 1. CLI (01-cli-csv-tool) ---- */
    {
      const workDir = path.join(rootTmp, "cli");
      fs.mkdirSync(workDir, { recursive: true });
      const refPath = path.join(TASKS_DIR, "01-cli-csv-tool", "reference.ts");
      const refTarget = `${quote(process.execPath)} ${quote(refPath)}`;

      const t0 = performance.now();
      const ing = await ingest({ ...task01.ingestOptions(), cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("01-cli-csv-tool", refTarget, ing);
      cli01Contract = contract;
      cli01RefTarget = refTarget;

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refTarget, false));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "01-cli-csv-tool",
        domain: "cli",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const refSrc = fs.readFileSync(refPath, "utf8").replace(/\r\n/g, "\n");
      const cliMutants: Array<{ bugId: string; description: string; patch: (source: string) => string }> = [
        {
          bugId: "cli-filter-drops-row",
          description: "filter drops last matching row (exits 0)",
          patch: (s) => s.replace(
            'const kept = rows.filter((row) => row[column] === equals);',
            'const kept = rows.filter((row) => row[column] === equals).slice(0, -1);'
          )
        },
        {
          bugId: "cli-stats-off-by-one-mean",
          description: "stats JSON reports mean + 1 (exits 0, valid schema)",
          patch: (s) => s.replace(
            'mean: Number((sum / numbers.length).toFixed(4))',
            'mean: Number((sum / numbers.length + 1).toFixed(4))'
          )
        },
        {
          bugId: "cli-json-empty-stdin-exit0",
          description: "json on empty stdin returns [] + exit 0 instead of exit 2",
          patch: (s) => s.replace(
            'if (!stdin.trim()) {\n    process.stderr.write("json: expected CSV on stdin\\n");\n    process.exit(2);\n  }',
            'if (!stdin.trim()) { process.stdout.write("[]\\n"); process.exit(0); }'
          )
        },
        {
          bugId: "cli-renamed-stats-key",
          description: "stats JSON renames count key to total (exits 0, valid JSON)",
          patch: (s) => s.replace("count: numbers.length,", "total: numbers.length,")
        },
        {
          bugId: "cli-unknown-flag-exit0",
          description: "unknown flag exits 0 instead of non-zero",
          patch: (s) => s.replace(
            'process.stderr.write(`csv-tool: unknown command "${command}"\\n`);\nprocess.exit(1);',
            'process.stderr.write(`csv-tool: unknown command "${command}"\\n`);\nprocess.exit(0);'
          )
        },
        {
          bugId: "cli-stderr-quiet-failure",
          description: "unknown column exits 2 silently without expected stderr diagnostic",
          patch: (s) => s.replace(
            '  process.stderr.write(`${command}: unknown column "${column}" (have: ${header.join(", ")})\\n`);',
            '  // silently drop stderr diagnostic while preserving exit 2'
          )
        }
      ];

      for (const m of cliMutants) {
        const patched = m.patch(refSrc);
        if (patched === refSrc) throw new Error(`CLI mutant patch had no effect: ${m.bugId}`);
        const mutFile = path.join(workDir, `${m.bugId}.ts`);
        fs.writeFileSync(mutFile, patched, "utf8");
        const mutTarget = `${quote(process.execPath)} ${quote(mutFile)}`;
        const baselinePassed = naiveCliCheck(mutTarget, workDir);
        const report = await verifyContract(contract, makeCtx(workDir, contract, mutTarget, false));
        mutations.push({
          domain: "cli",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 2. Web (02-web-kanban-mini) ---- */
    {
      const workDir = path.join(rootTmp, "web");
      fs.mkdirSync(workDir, { recursive: true });
      await task02.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        const ing = await ingest({ ...task02.ingestOptions({ url }), cwd: workDir }, { playwright: null });
        const ingestMs = performance.now() - t0;
        const contract = makeContractFromIngest("02-web-kanban-mini", url, ing);

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, url, false), { playwright: null });
        const verifyMs = performance.now() - t1;

        coverage.push({
          task: "02-web-kanban-mini",
          domain: "web",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });

        const tasksFixture = [
          { id: 1, title: "Write spec", status: "todo" },
          { id: 2, title: "Sketch layout", status: "doing" },
          { id: 3, title: "Ship v0", status: "done" }
        ];
        const kanbanHtml = (
          p: string,
          { pageTitle = "Mini Kanban", h1 = "Mini Kanban", includeForm = true, includeNav = true, includeButton = true }: {
            pageTitle?: string;
            h1?: string;
            includeForm?: boolean;
            includeNav?: boolean;
            includeButton?: boolean;
          } = {}
        ): string => {
          const sectionHeading = p === "/board" ? "All tasks" : "Today";
          const cards = tasksFixture.map((t) => `<li data-id="${t.id}" data-status="${t.status}">${t.title}</li>`).join("");
          const cols = ["todo", "doing", "done"]
            .map(
              (c) =>
                `<section data-column="${c}"><h2>${c[0].toUpperCase() + c.slice(1)}</h2><ul>${tasksFixture
                  .filter((t) => t.status === c)
                  .map((t) => `<li>${t.title}</li>`)
                  .join("")}</ul></section>`
            )
            .join("\n    ");
          const nav = includeNav
            ? '<nav><a href="/">Board</a> · <a href="/board">Full board</a></nav>'
            : '<div class="nav"><a href="/">Board</a> · <a href="/board">Full board</a></div>';
          const submitButton = includeButton ? '<button type="submit">Add task</button>' : "";
          const form = includeForm
            ? `<form method="post" action="/api/tasks"><input name="title" placeholder="New task" aria-label="New task">${submitButton}</form>`
            : "<div><span>Add task</span></div>";
          return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${pageTitle}</title></head><body><header><h1>${h1}</h1></header>${nav}<main><h2>${sectionHeading}</h2>${form}<ul id="tasks">${cards}</ul>${cols}</main><footer>vibecode-anything benchmark fixture</footer></body></html>`;
        };

        const webMutants: Array<{ bugId: string; description: string; makeHtml: (route: string) => string }> = [
          {
            bugId: "web-wrong-title",
            description: "<title> altered to Task App (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { pageTitle: "Task App" })
          },
          {
            bugId: "web-wrong-h1-text",
            description: "<h1> text altered to Wrong Board while tag kept (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { h1: "Wrong Board" })
          },
          {
            bugId: "web-missing-form-on-board",
            description: "<form> omitted on /board route (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { includeForm: p !== "/board" })
          },
          {
            bugId: "web-swapped-routes",
            description: "/ serves /board HTML and vice versa (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p === "/board" ? "/" : "/board")
          },
          {
            bugId: "web-div-replaces-nav",
            description: "<nav> replaced by <div> while <title> and <h1> stay intact (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { includeNav: false })
          },
          {
            bugId: "web-missing-button-landmark",
            description: "interactive <button> omitted inside <form> on /board while <title>, <h1>, <nav>, <form> stay intact (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { includeButton: p !== "/board" })
          }
        ];

        for (const m of webMutants) {
          const srv = await startEphemeralServer((req, res) => {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(m.makeHtml(u.pathname));
          });
          try {
            const baselinePassed = await naiveWebCheck(srv.baseUrl);
            const report = await verifyContract(contract, makeCtx(workDir, contract, srv.baseUrl, false), { playwright: null });
            mutations.push({
              domain: "web",
              bugId: m.bugId,
              description: m.description,
              baselineCaught: !baselinePassed,
              oracleCaught: !report.gate.passed,
              gateStatus: report.gate.status,
              sampleDiff: summarizeFailure(report)
            });
          } finally {
            await stopServer(srv.server);
          }
        }
      });
    }

    /* ---- 3. Image (03-image-pricing-card) ---- */
    {
      const workDir = path.join(rootTmp, "image");
      fs.mkdirSync(workDir, { recursive: true });
      const refPng = path.join(workDir, "reference.png");
      fs.writeFileSync(refPng, encodePng(renderPricingCard()));

      const t0 = performance.now();
      const ing = await ingest({ domain: "image", source: refPng, name: "03-image-pricing-card", cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("03-image-pricing-card", refPng, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refPng, true));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "03-image-pricing-card",
        domain: "image",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const imgMutants: Array<{ bugId: string; description: string; img: RgbaImage }> = [
        {
          bugId: "img-wrong-brand-palette",
          description: "brand colors replaced by crimson/amber theme (900x700 PNG)",
          img: paintPricingCard({ accents: [[220, 38, 38], [234, 88, 12], [202, 138, 4]], cardBg: [254, 243, 199], pageBg: [255, 247, 237] })
        },
        {
          bugId: "img-missing-third-column",
          description: "3rd pricing tier column dropped (900x700 PNG)",
          img: paintPricingCard({ accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]], cardBg: [255, 255, 255], pageBg: [248, 250, 252], columns: 2 })
        },
        {
          bugId: "img-dark-inversion",
          description: "background & cards inverted to dark slate (900x700 PNG)",
          img: paintPricingCard({ accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]], cardBg: [30, 41, 59], pageBg: [15, 23, 42] })
        },
        {
          bugId: "img-shifted-column-geometry",
          description: "altered header/column layout geometry at exact 900x700 dims",
          img: paintPricingCard({
            accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]],
            cardBg: [255, 255, 255],
            pageBg: [248, 250, 252],
            headerH: 180,
            cardY: 220,
            cardH: 410,
            cardW: 210,
            gap: 18,
            cardXOffset: -70
          })
        },
        {
          bugId: "img-washed-low-contrast",
          description: "low-contrast desaturated render at exact 900x700 dims",
          img: washOutImage(renderPricingCard())
        }
      ];

      for (const m of imgMutants) {
        const mutPng = path.join(workDir, `${m.bugId}.png`);
        fs.writeFileSync(mutPng, encodePng(m.img));
        const baselinePassed = await naiveImageCheck(mutPng, 900, 700);
        const report = await verifyContract(contract, makeCtx(workDir, contract, mutPng, true));
        mutations.push({
          domain: "image",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 4. Video (04-video-modal-wizard) ---- */
    {
      const workDir = path.join(rootTmp, "video");
      const refFramesDir = path.join(workDir, "ref-frames");
      fs.mkdirSync(workDir, { recursive: true });
      renderWizardFrames({ dir: refFramesDir });

      const t0 = performance.now();
      const ing = await ingest({ domain: "video", source: refFramesDir, name: "04-video-modal-wizard", cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("04-video-modal-wizard", refFramesDir, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refFramesDir, true));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "04-video-modal-wizard",
        domain: "video",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const frameFiles = [0, 1, 2, 3].map((i) => path.join(refFramesDir, `frame-00${i}.png`));
      const copySeq = (name: string, indices: number[]): string => {
        const dir = path.join(workDir, name);
        fs.mkdirSync(dir, { recursive: true });
        indices.forEach((srcIdx, pos) => {
          fs.copyFileSync(frameFiles[srcIdx], path.join(dir, `frame-00${pos}.png`));
        });
        return dir;
      };

      const vidMutants: Array<{ bugId: string; description: string; dir: string; strict: boolean }> = [
        {
          bugId: "vid-swapped-order",
          description: "steps 1 and 2 reordered (0 -> 2 -> 1 -> 3, 4 valid PNGs)",
          dir: copySeq("mut-swap", [0, 2, 1, 3]),
          strict: false
        },
        {
          bugId: "vid-skipped-step-1",
          description: "step 1 omitted / duplicated step 0 (0 -> 0 -> 2 -> 3, 4 valid PNGs)",
          dir: copySeq("mut-skip", [0, 0, 2, 3]),
          strict: false
        },
        {
          bugId: "vid-darkened-steps-2-3",
          description: "steps 2 & 3 brightness degraded 28% (order intact, 4 valid PNGs)",
          dir: copySeq("mut-dark", [0, 1, 2, 3]),
          strict: true
        },
        {
          bugId: "vid-frozen-final-step",
          description: "final step frozen repeating step 2 (0 -> 1 -> 2 -> 2, 4 valid PNGs)",
          dir: copySeq("mut-frozen", [0, 1, 2, 2]),
          strict: false
        },
        {
          bugId: "vid-corrupted-step-2-banner",
          description: "localized error banner in step 2 while order remains monotonic",
          dir: copySeq("mut-banner", [0, 1, 2, 3]),
          strict: true
        }
      ];

      for (const m of vidMutants) {
        if (m.bugId === "vid-darkened-steps-2-3") {
          for (const pos of [2, 3]) {
            const decoded = await decodeImage(frameFiles[pos]);
            fs.writeFileSync(path.join(m.dir, `frame-00${pos}.png`), encodePng(darkenFrame(decoded, 0.72)));
          }
        } else if (m.bugId === "vid-corrupted-step-2-banner") {
          const decoded = await decodeImage(frameFiles[2]);
          fs.writeFileSync(path.join(m.dir, "frame-002.png"), encodePng(paintBannerOverlay(decoded)));
        }
        const baselinePassed = await naiveVideoCheck(m.dir, 4, 640, 400);
        const report = await verifyContract(contract, makeCtx(workDir, contract, m.dir, m.strict));
        mutations.push({
          domain: "video",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 5. API (05-api-tasks-rest) ---- */
    {
      const workDir = path.join(rootTmp, "api");
      fs.mkdirSync(workDir, { recursive: true });
      const endpoints = [
        { id: "inv-api-health", method: "GET", path: "/health" },
        { id: "inv-api-tasks-all", method: "GET", path: "/api/tasks" },
        { id: "inv-api-tasks-done", method: "GET", path: "/api/tasks", query: { status: "done" } }
      ];
      let contract: ContractV02 | undefined;
      const refSrv = await startEphemeralServer(makeTasksApiHandler());
      try {
        const t0 = performance.now();
        const ing = await ingest({
          domain: "api",
          source: refSrv.baseUrl,
          name: "05-api-tasks-rest",
          endpoints,
          cwd: workDir
        });
        const ingestMs = performance.now() - t0;
        contract = makeContractFromIngest("05-api-tasks-rest", refSrv.baseUrl, ing);

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refSrv.baseUrl, false));
        const verifyMs = performance.now() - t1;

        coverage.push({
          task: "05-api-tasks-rest",
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      } finally {
        await stopServer(refSrv.server);
      }

      if (!contract) throw new Error("05-api-tasks-rest contract was not generated");
      api05Contract = contract;

      const apiMutants: Array<{ bugId: string; description: string; opts: TasksApiOptions }> = [
        {
          bugId: "api-wrong-field-type",
          description: "integer count field returned as numeric string (HTTP 200, valid JSON)",
          opts: { wrongFieldType: true }
        },
        {
          bugId: "api-ignores-query-filter",
          description: "?status=done returns unfiltered todo/doing items (HTTP 200, valid JSON)",
          opts: { ignoreQueryFilter: true }
        },
        {
          bugId: "api-missing-required-field",
          description: "drops version field from /health response (HTTP 200, valid JSON)",
          opts: { dropVersion: true }
        }
      ];

      for (const m of apiMutants) {
        const srv = await startEphemeralServer(makeTasksApiHandler(m.opts));
        try {
          const baselinePassed = await naiveApiCheck(srv.baseUrl);
          const report = await verifyContract(contract, makeCtx(workDir, contract, srv.baseUrl, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        } finally {
          await stopServer(srv.server);
        }
      }
    }

    /* ---- 6. Repo (06-repo-sdk-exports) ---- */
    {
      const workDir = path.join(rootTmp, "repo");
      fs.mkdirSync(workDir, { recursive: true });
      task06.prepare();
      const refDir = task06.target();

      const t0 = performance.now();
      const ing = await ingest({ ...task06.ingestOptions(), cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("06-repo-sdk-exports", refDir, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refDir, false));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "06-repo-sdk-exports",
        domain: "repo",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const repoMutants: Array<{
        bugId: string;
        description: string;
        mutate: (dir: string) => void;
        verifyExtra?: (report: ParityReport) => boolean;
      }> = [
        {
          bugId: "repo-missing-named-export",
          description: "drops exported SDK_VERSION symbol while package builds & exports others",
          mutate: (dir) => {
            const idxPath = path.join(dir, "src", "index.mjs");
            const src = fs.readFileSync(idxPath, "utf8");
            const patched = src.replace('export const SDK_VERSION = "1.0.0";', 'const SDK_VERSION = "1.0.0";');
            if (patched === src) throw new Error("repo-missing-named-export patch had no effect");
            fs.writeFileSync(idxPath, patched, "utf8");
          }
        },
        {
          bugId: "repo-renamed-function-export",
          description: "renames exported createClient function to initClient",
          mutate: (dir) => {
            const idxPath = path.join(dir, "src", "index.mjs");
            const src = fs.readFileSync(idxPath, "utf8");
            const patched = src
              .replace("export function createClient(", "export function initClient(")
              .replace("export default createClient;", "export default initClient;");
            if (patched === src) throw new Error("repo-renamed-function-export patch had no effect");
            fs.writeFileSync(idxPath, patched, "utf8");
          }
        },
        {
          bugId: "repo-missing-file",
          description: "deletes ./helpers subpath file src/helpers.mjs and inlines helper in index.mjs",
          mutate: (dir) => {
            const helpersPath = path.join(dir, "src", "helpers.mjs");
            const idxPath = path.join(dir, "src", "index.mjs");
            const src = fs.readFileSync(idxPath, "utf8");
            const patched = src
              .replace('import { clamp } from "./helpers.mjs";\n', "")
              .replace(
                'export { clamp } from "./helpers.mjs";',
                "export function clamp(value, min, max) { return Math.min(Math.max(value, min), max); }"
              );
            if (patched === src) throw new Error("repo-missing-file patch had no effect");
            fs.writeFileSync(idxPath, patched, "utf8");
            fs.rmSync(helpersPath, { force: true });
          }
        },
        {
          bugId: "repo-barrel-missing-default",
          description: "drops default export from src/index.mjs while keeping all named exports & files intact",
          mutate: (dir) => {
            const idxPath = path.join(dir, "src", "index.mjs");
            const src = fs.readFileSync(idxPath, "utf8");
            const patched = src.replace(/export default createClient;\r?\n?/, "");
            if (patched === src) throw new Error("repo-barrel-missing-default patch had no effect");
            fs.writeFileSync(idxPath, patched, "utf8");
          }
        },
        {
          bugId: "repo-subpath-dropped-export",
          description: "keeps src/index.mjs intact & src/helpers.mjs on disk (exporting noop), but drops clamp from ./helpers subpath",
          mutate: (dir) => {
            const helpersPath = path.join(dir, "src", "helpers.mjs");
            const src = fs.readFileSync(helpersPath, "utf8");
            const patched = "export function noop() {\n  return null;\n}\n";
            if (patched === src) throw new Error("repo-subpath-dropped-export patch had no effect");
            fs.writeFileSync(helpersPath, patched, "utf8");
          },
          verifyExtra: (r) =>
            r.results.some((res) => res.id === "inv-repo-exports-helpers" && res.status === "fail")
        }
      ];

      for (const m of repoMutants) {
        const mutDir = path.join(workDir, m.bugId);
        fs.cpSync(refDir, mutDir, { recursive: true });
        m.mutate(mutDir);
        const baselinePassed = naiveRepoCheck(mutDir);
        const report = await verifyContract(contract, makeCtx(workDir, contract, mutDir, false));
        const extraOk = m.verifyExtra ? m.verifyExtra(report) : true;
        mutations.push({
          domain: "repo",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && extraOk,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 6b. OpenAPI 3.0.3 YAML API (07-openapi-yaml-api) ---- */
    {
      const workDir = path.join(rootTmp, "openapi-yaml-api");
      fs.mkdirSync(workDir, { recursive: true });
      task07.prepare();

      const t0 = performance.now();
      const ing = await ingest({ ...task07.ingestOptions(), cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest(task07.id, task07.ingestOptions().source, ing);

      await task07.withReference({}, async ({ url }) => {
        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, url, false));
        const verifyMs = performance.now() - t1;
        if (!cleanReport.gate.passed) {
          throw new Error(`clean 07-openapi-yaml-api failed gate: ${summarizeFailure(cleanReport)}`);
        }

        coverage.push({
          task: task07.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      });

      const yamlApiMutants: Array<{
        bugId: string;
        description: string;
        opts: task07.PetstoreApiOptions;
      }> = [
        {
          bugId: "yaml-api-nested-type-mismatch",
          description: "nested meta.rating returned as string \"4.9\" instead of number 4.9 (HTTP 200, valid JSON)",
          opts: { nestedTypeMismatch: true }
        },
        {
          bugId: "yaml-api-missing-nested-required",
          description: "omits required nested owner.handle inside /pets/1 response (HTTP 200, valid JSON)",
          opts: { missingNestedRequired: true }
        },
        {
          bugId: "yaml-api-enum-drift",
          description: "returns invalid status \"archived\" outside OpenAPI YAML enum [available, pending, sold] (HTTP 200, valid JSON)",
          opts: { enumDrift: true }
        },
        {
          bugId: "yaml-api-wrong-content-type",
          description: "returns valid JSON payload with content-type: text/plain instead of OpenAPI application/json header",
          opts: { wrongContentType: true }
        }
      ];

      for (const m of yamlApiMutants) {
        await task07.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naivePetstoreApiCheck(url);
          const report = await verifyContract(contract, makeCtx(workDir, contract, url, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }
    }

    /* ---- 6c. Postman Collection v2.1 API (08-postman-collection-api) ---- */
    {
      const workDir = path.join(rootTmp, "postman-collection-api");
      fs.mkdirSync(workDir, { recursive: true });
      task08.prepare();
      const collectionPath = task08.ingestOptions().source;
      let contract: ContractV02 | undefined;

      await task08.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        // Auto-ingest with ZERO --domain flag: verify Postman v2.1 auto-detection
        const ing = await ingest({ source: collectionPath, cwd: workDir, baseUrl: url });
        const ingestMs = performance.now() - t0;
        if (ing.domain !== "api" || ing.sources[0]?.kind !== "postman") {
          throw new Error(
            `expected Postman auto-ingest (domain=api, kind=postman), got domain=${ing.domain}, kind=${ing.sources[0]?.kind}`
          );
        }
        contract = makeContractFromIngest(task08.id, collectionPath, ing);

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, url, false));
        const verifyMs = performance.now() - t1;
        if (!cleanReport.gate.passed) {
          throw new Error(`clean 08-postman-collection-api failed gate: ${summarizeFailure(cleanReport)}`);
        }

        coverage.push({
          task: task08.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      });

      if (!contract) throw new Error("08-postman-collection-api contract was not generated");
      const postmanContract = contract;

      const postmanMutants: Array<{
        bugId: string;
        description: string;
        opts: task08.CatalogApiOptions;
      }> = [
        {
          bugId: "postman-array-item-type-drift",
          description: "items[0].priceCents returned as string \"1999\" instead of integer 1999 (HTTP 200, valid JSON)",
          opts: { arrayItemTypeDrift: true }
        },
        {
          bugId: "postman-missing-saved-field",
          description: "omits currency field required by Postman saved response example schema (HTTP 200, valid JSON)",
          opts: { missingSavedField: true }
        },
        {
          bugId: "postman-wrong-subset-status",
          description: "returns status \"paused\" instead of \"active\" on /v1/catalog?active=true (HTTP 200, valid JSON)",
          opts: { wrongSubsetStatus: true }
        }
      ];

      for (const m of postmanMutants) {
        await task08.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveCatalogApiCheck(url);
          const report = await verifyContract(postmanContract, makeCtx(workDir, postmanContract, url, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }
    }

    /* ---- 6d. GraphQL SDL API (09-graphql-api) ---- */
    {
      const workDir = path.join(rootTmp, "graphql-api");
      fs.mkdirSync(workDir, { recursive: true });
      task09.prepare();
      const schemaPath = task09.ingestOptions().source;
      let contract: ContractV02 | undefined;

      await task09.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        // Auto-ingest with ZERO --domain flag: verify GraphQL SDL auto-detection
        const ing = await ingest({ source: schemaPath, cwd: workDir, baseUrl: url });
        const ingestMs = performance.now() - t0;
        if (ing.domain !== "api" || ing.sources[0]?.kind !== "graphql") {
          throw new Error(
            `expected GraphQL auto-ingest (domain=api, kind=graphql), got domain=${ing.domain}, kind=${ing.sources[0]?.kind}`
          );
        }
        const skippedMutationWarning = ing.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING");
        if (!skippedMutationWarning) {
          throw new Error("expected GraphQL auto-ingest to emit BRIDGE_FORMAT_WARNING for skipped Mutation");
        }
        contract = makeContractFromIngest(task09.id, schemaPath, ing);
        const hardCount = contract.invariants.filter((i) => i.severity === "hard").length;
        if (hardCount !== 3) {
          throw new Error(`expected 3 hard GraphQL query invariants, got ${hardCount}`);
        }

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, url, false));
        const verifyMs = performance.now() - t1;
        if (!cleanReport.gate.passed || cleanReport.hard.parity !== 1) {
          throw new Error(`clean 09-graphql-api failed gate: ${summarizeFailure(cleanReport)}`);
        }

        coverage.push({
          task: task09.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: hardCount,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      });

      if (!contract) throw new Error("09-graphql-api contract was not generated");
      const graphqlContract = contract;

      const graphqlMutants: Array<{
        bugId: string;
        description: string;
        opts: task09.GraphqlApiOptions;
      }> = [
        {
          bugId: "graphql-partial-errors-on-200",
          description: "returns HTTP 200 valid JSON with GraphQL errors: [{ message: \"stale cache\" }] alongside data",
          opts: { partialErrorsOn200: true }
        },
        {
          bugId: "graphql-nonnull-field-null",
          description: "returns null for non-null HealthInfo.status: String! field (HTTP 200, valid JSON)",
          opts: { nonNullFieldNull: true }
        },
        {
          bugId: "graphql-enum-value-drift",
          description: "returns invalid OrderStatus enum value \"ARCHIVED\" on catalog query (HTTP 200, valid JSON)",
          opts: { enumValueDrift: true }
        }
      ];

      for (const m of graphqlMutants) {
        await task09.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveGraphqlApiCheck(url);
          const report = await verifyContract(graphqlContract, makeCtx(workDir, graphqlContract, url, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }
    }

    /* ---- 6e. Copy-as-cURL Auto-Ingest API Mutants ---- */
    {
      const workDir = path.join(rootTmp, "curl-api");
      fs.mkdirSync(workDir, { recursive: true });

      interface CurlOrdersApiOptions {
        nestedTypeDrift?: boolean;
        missingRequiredKey?: boolean;
        subsetValueDrift?: boolean;
      }

      const makeCurlOrdersHandler = (options: CurlOrdersApiOptions = {}): http.RequestListener => {
        const {
          nestedTypeDrift = false,
          missingRequiredKey = false,
          subsetValueDrift = false
        } = options;

        return (req, res) => {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          const sendJson = (status: number, payload: unknown): void => {
            const body = JSON.stringify(payload);
            res.writeHead(status, {
              "content-type": "application/json; charset=utf-8",
              "content-length": Buffer.byteLength(body)
            });
            res.end(body);
          };

          if (req.method === "GET" && u.pathname === "/v1/health") {
            sendJson(200, { ok: true, service: "orders", version: "1.2.0" });
            return;
          }

          if (req.method === "GET" && u.pathname === "/v1/orders") {
            const payload: Record<string, unknown> = {
              status: subsetValueDrift ? "degraded" : "ready",
              items: [
                {
                  id: 101,
                  sku: "PRO-1",
                  qty: 2,
                  priceCents: nestedTypeDrift ? "1999" : 1999
                }
              ]
            };
            if (!missingRequiredKey) {
              payload.currency = "USD";
            }
            sendJson(200, payload);
            return;
          }

          sendJson(404, { error: "not found" });
        };
      };

      let curlContract: ContractV02 | undefined;
      const refSrv = await startEphemeralServer(makeCurlOrdersHandler());
      try {
        const curlFilePath = path.join(workDir, "orders.curl");
        const curlScript = [
          `curl -sS '${refSrv.baseUrl}/v1/health' \\`,
          `  -H 'Accept: application/json' \\`,
          `  -H 'Authorization: Bearer BENCH_SECRET'`,
          "",
          `curl -sS '${refSrv.baseUrl}/v1/orders?token=CURL_SECRET' \\`,
          `  -H 'Accept: application/json' \\`,
          `  -H 'Authorization: Bearer BENCH_SECRET'`,
          ""
        ].join("\n");
        fs.writeFileSync(curlFilePath, curlScript, "utf8");

        // Auto-ingest with ZERO --domain flag: verify Copy-as-cURL auto-detection + secret redaction
        const ing = await ingest({ source: curlFilePath, cwd: workDir });
        if (ing.domain !== "api" || ing.sources[0]?.kind !== "curl") {
          throw new Error(
            `expected cURL auto-ingest (domain=api, kind=curl), got domain=${ing.domain}, kind=${ing.sources[0]?.kind}`
          );
        }
        if (ing.sources[0]?.meta?.redactedSecrets !== true) {
          throw new Error("expected cURL auto-ingest to flag redactedSecrets=true");
        }
        curlContract = makeContractFromIngest("curl-orders-api", curlFilePath, ing);
        const serializedContract = JSON.stringify(curlContract);
        if (serializedContract.includes("BENCH_SECRET") || serializedContract.includes("CURL_SECRET")) {
          throw new Error("cURL contract leaked redacted secret values");
        }

        const cleanReport = await verifyContract(curlContract, makeCtx(workDir, curlContract, refSrv.baseUrl, false));
        if (!cleanReport.gate.passed) {
          throw new Error(`clean Copy-as-cURL API failed gate: ${summarizeFailure(cleanReport)}`);
        }
      } finally {
        await stopServer(refSrv.server);
      }

      if (!curlContract) throw new Error("Copy-as-cURL contract was not generated");

      const curlMutants: Array<{
        bugId: string;
        description: string;
        opts: CurlOrdersApiOptions;
      }> = [
        {
          bugId: "curl-nested-type-drift",
          description: "items[0].priceCents returned as string \"1999\" instead of integer 1999 (HTTP 200, valid JSON)",
          opts: { nestedTypeDrift: true }
        },
        {
          bugId: "curl-missing-required-key",
          description: "omits observed required currency key from /v1/orders response (HTTP 200, valid JSON)",
          opts: { missingRequiredKey: true }
        },
        {
          bugId: "curl-subset-value-drift",
          description: "drifts observed status string from \"ready\" to \"degraded\" on /v1/orders (HTTP 200, valid JSON)",
          opts: { subsetValueDrift: true }
        }
      ];

      for (const m of curlMutants) {
        const srv = await startEphemeralServer(makeCurlOrdersHandler(m.opts));
        try {
          const baselinePassed = await naiveCurlApiCheck(srv.baseUrl);
          const report = await verifyContract(curlContract, makeCtx(workDir, curlContract, srv.baseUrl, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        } finally {
          await stopServer(srv.server);
        }
      }
    }

    /* ---- 6f. .http REST Client & Strict JSON Schema API (10-http-file-schema-api) ---- */
    {
      const workDir = path.join(rootTmp, "http-file-schema-api");
      fs.mkdirSync(workDir, { recursive: true });
      task10.prepare();
      const httpFilePath = task10.ingestOptions().source;
      const strictSpecPath = task10.strictOpenApiOptions().source;
      let httpFileContract: ContractV02 | undefined;
      let strictSchemaContract: ContractV02 | undefined;

      await task10.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        // Auto-ingest with ZERO --domain flag: verify .http auto-detection, secret redaction & DELETE skip
        const ing = await ingest({ source: httpFilePath, cwd: workDir, baseUrl: url });
        const ingestMs = performance.now() - t0;
        if (ing.domain !== "api" || ing.sources[0]?.kind !== "http-file") {
          throw new Error(
            `expected .http auto-ingest (domain=api, kind=http-file), got domain=${ing.domain}, kind=${ing.sources[0]?.kind}`
          );
        }
        if (ing.sources[0]?.meta?.redactedSecrets !== true) {
          throw new Error("expected .http auto-ingest to flag redactedSecrets=true");
        }
        if (!ing.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING")) {
          throw new Error("expected .http auto-ingest to emit BRIDGE_FORMAT_WARNING for skipped DELETE");
        }
        httpFileContract = makeContractFromIngest(task10.id, httpFilePath, ing);
        if (JSON.stringify(httpFileContract).includes("BENCH_HTTP_SECRET")) {
          throw new Error("10-http-file-schema-api contract leaked BENCH_HTTP_SECRET");
        }

        const t1 = performance.now();
        const cleanReport = await verifyContract(httpFileContract, makeCtx(workDir, httpFileContract, url, false));
        const verifyMs = performance.now() - t1;
        if (!cleanReport.gate.passed || cleanReport.hard.parity !== 1) {
          throw new Error(`clean 10-http-file-schema-api (.http) failed gate: ${summarizeFailure(cleanReport)}`);
        }

        // Also ingest openapi-strict.yaml with zero --domain flag to enforce JSON Schema Draft 2020-12 / OpenAPI 3.0 keywords
        const schemaIng = await ingest({ source: strictSpecPath, cwd: workDir, offline: true });
        if (schemaIng.domain !== "api" || schemaIng.sources[0]?.kind !== "openapi") {
          throw new Error(
            `expected OpenAPI strict auto-ingest (domain=api, kind=openapi), got domain=${schemaIng.domain}, kind=${schemaIng.sources[0]?.kind}`
          );
        }
        strictSchemaContract = makeContractFromIngest(`${task10.id}-schema`, strictSpecPath, schemaIng);
        const cleanSchemaReport = await verifyContract(
          strictSchemaContract,
          makeCtx(workDir, strictSchemaContract, url, false)
        );
        if (!cleanSchemaReport.gate.passed || cleanSchemaReport.hard.parity !== 1) {
          throw new Error(
            `clean 10-http-file-schema-api (openapi-strict.yaml) failed gate: ${summarizeFailure(cleanSchemaReport)}`
          );
        }

        coverage.push({
          task: task10.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: httpFileContract.invariants.length,
          hard: httpFileContract.invariants.filter((i) => i.severity === "hard").length,
          soft: httpFileContract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      });

      if (!httpFileContract) throw new Error("10-http-file-schema-api (.http) contract was not generated");
      if (!strictSchemaContract) throw new Error("10-http-file-schema-api (openapi-strict.yaml) contract was not generated");
      const activeHttpFileContract = httpFileContract;
      const activeStrictSchemaContract = strictSchemaContract;

      const httpFileMutants: Array<{
        bugId: string;
        description: string;
        opts: task10.HttpSchemaApiOptions;
        livenessBaseline?: boolean;
      }> = [
        {
          bugId: "httpfile-missing-key",
          description: "drops observed required currency key from /v1/invoices JSON (HTTP 200, valid JSON)",
          opts: { missingKey: true }
        },
        {
          bugId: "httpfile-nested-type-drift",
          description: "changes nested items[0].amountCents from integer 4200 to string \"4200\" (HTTP 200, valid JSON)",
          opts: { nestedTypeDrift: true }
        },
        {
          bugId: "httpfile-subset-value-drift",
          description: "drifts observed status string from \"open\" to \"archived\" on /v1/invoices (HTTP 200, valid JSON)",
          opts: { subsetValueDrift: true }
        },
        {
          bugId: "httpfile-wrong-content-type-html",
          description: "returns HTTP 200 HTML maintenance page instead of JSON on /v1/invoices",
          opts: { wrongContentTypeHtml: true },
          livenessBaseline: true
        }
      ];

      for (const m of httpFileMutants) {
        await task10.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = m.livenessBaseline
            ? await naiveHttpSchemaLivenessCheck(url)
            : await naiveHttpSchemaApiCheck(url);
          const report = await verifyContract(
            activeHttpFileContract,
            makeCtx(workDir, activeHttpFileContract, url, false)
          );
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }

      const strictSchemaMutants: Array<{
        bugId: string;
        description: string;
        opts: task10.HttpSchemaApiOptions;
        verifyExtra: (report: ParityReport) => boolean;
      }> = [
        {
          bugId: "schema-invalid-uuid-format",
          description: "returns \"not-a-uuid\" for invoiceId violating format: \"uuid\" (HTTP 200, valid JSON string)",
          opts: { invalidUuidFormat: true },
          verifyExtra: (r) =>
            r.results.some((res) => res.failures?.some((f) => f.includes('Invalid format "uuid"')))
        },
        {
          bugId: "schema-invalid-date-format",
          description: "returns impossible calendar date \"2026-02-30\" violating format: \"date\" (HTTP 200, valid JSON string)",
          opts: { invalidDateFormat: true },
          verifyExtra: (r) =>
            r.results.some((res) => res.failures?.some((f) => f.includes('Invalid format "date"')))
        },
        {
          bugId: "schema-additional-property-leak",
          description: "leaks undeclared \"internalDebug\": true violating additionalProperties: false (HTTP 200, valid JSON)",
          opts: { additionalPropertyLeak: true },
          verifyExtra: (r) =>
            r.results.some((res) => res.failures?.some((f) => f.includes('Unexpected additional property "internalDebug"')))
        },
        {
          bugId: "schema-duplicate-unique-items",
          description: "returns duplicate tags [\"vip\", \"vip\"] violating uniqueItems: true (HTTP 200, valid JSON array)",
          opts: { duplicateUniqueItems: true },
          verifyExtra: (r) =>
            r.results.some((res) => res.failures?.some((f) => f.includes("Array items must be unique")))
        }
      ];

      for (const m of strictSchemaMutants) {
        await task10.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveHttpSchemaApiCheck(url);
          const report = await verifyContract(
            activeStrictSchemaContract,
            makeCtx(workDir, activeStrictSchemaContract, url, false)
          );
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed && m.verifyExtra(report),
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }
    }

    /* ---- 6g. Insomnia v4 YAML & Bruno (.bru) Collections (11-bruno-insomnia-export) ---- */
    {
      const workDir = path.join(rootTmp, "bruno-insomnia-export");
      fs.mkdirSync(workDir, { recursive: true });
      task11.prepare();
      const insomniaPath = task11.insomniaIngestOptions().source;
      const brunoDir = task11.brunoIngestOptions().source;
      let insomniaContract: ContractV02 | undefined;
      let brunoContract: ContractV02 | undefined;

      await task11.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        // Auto-ingest Insomnia v4 YAML with ZERO --domain flag
        const insomniaIng = await ingest({ source: insomniaPath, cwd: workDir, baseUrl: url });
        if (insomniaIng.domain !== "api" || insomniaIng.sources[0]?.kind !== "insomnia") {
          throw new Error(
            `expected Insomnia auto-ingest (domain=api, kind=insomnia), got domain=${insomniaIng.domain}, kind=${insomniaIng.sources[0]?.kind}`
          );
        }
        if (insomniaIng.sources[0]?.meta?.redactedSecrets !== true) {
          throw new Error("expected Insomnia auto-ingest to flag redactedSecrets=true");
        }
        if (!insomniaIng.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING")) {
          throw new Error("expected Insomnia auto-ingest to emit BRIDGE_FORMAT_WARNING for skipped DELETE");
        }
        insomniaContract = makeContractFromIngest(`${task11.id}-insomnia`, insomniaPath, insomniaIng);
        if (JSON.stringify(insomniaContract).includes("BENCH_INSOMNIA_SECRET")) {
          throw new Error("11-bruno-insomnia-export Insomnia contract leaked BENCH_INSOMNIA_SECRET");
        }

        // Auto-ingest Bruno collection directory with ZERO --domain flag
        const brunoIng = await ingest({ source: brunoDir, cwd: workDir, baseUrl: url });
        const ingestMs = performance.now() - t0;
        if (brunoIng.domain !== "api" || brunoIng.sources[0]?.kind !== "bruno") {
          throw new Error(
            `expected Bruno auto-ingest (domain=api, kind=bruno), got domain=${brunoIng.domain}, kind=${brunoIng.sources[0]?.kind}`
          );
        }
        if (brunoIng.sources[0]?.meta?.redactedSecrets !== true) {
          throw new Error("expected Bruno auto-ingest to flag redactedSecrets=true");
        }
        if (!brunoIng.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING")) {
          throw new Error("expected Bruno auto-ingest to emit BRIDGE_FORMAT_WARNING for skipped DELETE");
        }
        brunoContract = makeContractFromIngest(`${task11.id}-bruno`, brunoDir, brunoIng);
        if (JSON.stringify(brunoContract).includes("BENCH_BRUNO_SECRET")) {
          throw new Error("11-bruno-insomnia-export Bruno contract leaked BENCH_BRUNO_SECRET");
        }

        const t1 = performance.now();
        const cleanInsomniaReport = await verifyContract(insomniaContract, makeCtx(workDir, insomniaContract, url, false));
        const cleanBrunoReport = await verifyContract(brunoContract, makeCtx(workDir, brunoContract, url, false));
        const verifyMs = performance.now() - t1;

        if (!cleanInsomniaReport.gate.passed || cleanInsomniaReport.hard.parity !== 1) {
          throw new Error(`clean 11-bruno-insomnia-export (Insomnia) failed gate: ${summarizeFailure(cleanInsomniaReport)}`);
        }
        if (!cleanBrunoReport.gate.passed || cleanBrunoReport.hard.parity !== 1) {
          throw new Error(`clean 11-bruno-insomnia-export (Bruno) failed gate: ${summarizeFailure(cleanBrunoReport)}`);
        }

        const allInvs = [...insomniaContract.invariants, ...brunoContract.invariants];
        coverage.push({
          task: task11.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: allInvs.length,
          hard: allInvs.filter((i) => i.severity === "hard").length,
          soft: allInvs.filter((i) => i.severity === "soft").length,
          cleanGate: cleanInsomniaReport.gate.passed && cleanBrunoReport.gate.passed ? "pass" : "fail",
          cleanHardParity: Math.min(cleanInsomniaReport.hard.parity, cleanBrunoReport.hard.parity)
        });
      });

      if (!insomniaContract) throw new Error("11-bruno-insomnia-export (Insomnia) contract was not generated");
      if (!brunoContract) throw new Error("11-bruno-insomnia-export (Bruno) contract was not generated");
      const activeInsomniaContract = insomniaContract;
      const activeBrunoContract = brunoContract;

      const brunoInsomniaMutants: Array<{
        bugId: string;
        description: string;
        sourceKind: "insomnia" | "bruno";
        opts: task11.BrunoInsomniaApiOptions;
      }> = [
        {
          bugId: "insomnia-enum-status-drift",
          description: "Insomnia v4 YAML endpoint returns status \"archived\" instead of \"active\" on /v1/flags (HTTP 200, valid JSON)",
          sourceKind: "insomnia",
          opts: { enumStatusDrift: true }
        },
        {
          bugId: "insomnia-missing-nested-key",
          description: "Insomnia v4 YAML endpoint drops nested config.owner property on /v1/flags (HTTP 200, valid JSON)",
          sourceKind: "insomnia",
          opts: { missingNestedKey: true }
        },
        {
          bugId: "bruno-query-filter-ignored",
          description: "Bruno .bru endpoint ignores ?env=prod query filter and returns staging+prod items (HTTP 200, valid JSON)",
          sourceKind: "bruno",
          opts: { ignoreQueryFilter: true }
        },
        {
          bugId: "bruno-graphql-partial-errors",
          description: "Bruno .bru GraphQL request returns HTTP 200 with errors: [...] array and drifted release fields",
          sourceKind: "bruno",
          opts: { graphqlPartialErrors: true }
        }
      ];

      for (const m of brunoInsomniaMutants) {
        await task11.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed =
            m.sourceKind === "insomnia" ? await naiveInsomniaApiCheck(url) : await naiveBrunoApiCheck(url);
          const activeContract = m.sourceKind === "insomnia" ? activeInsomniaContract : activeBrunoContract;
          const report = await verifyContract(activeContract, makeCtx(workDir, activeContract, url, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }
    }

    /* ---- 6h. Standalone Exported Regression Suites (export-tests via node --test) ---- */
    {
      if (!cli01Contract || !cli01RefTarget) {
        throw new Error("01-cli-csv-tool contract unavailable for export-tests benchmark");
      }
      if (!api05Contract) {
        throw new Error("05-api-tasks-rest contract unavailable for export-tests benchmark");
      }

      const exportDir = path.join(rootTmp, "export-tests");
      fs.mkdirSync(exportDir, { recursive: true });
      try {
        // 1. CLI standalone exported node-test suite
        const cliExportPreview = exportContractTests(cli01Contract, {
          format: "node-test",
          target: cli01RefTarget
        });
        if (
          cliExportPreview.exportedCount === 0 ||
          /from\s+["'][^"']*vibecode-anything/.test(cliExportPreview.code)
        ) {
          throw new Error("CLI exported test suite must be non-empty with zero vibecode-anything runtime imports");
        }
        const cliExportPath = path.join(exportDir, "cli-standalone.test.mjs");
        writeExportedTests(cli01Contract, {
          format: "node-test",
          target: cli01RefTarget,
          outPath: cliExportPath
        });

        const cliCleanRun = await runStandaloneNodeTest(cliExportPath, { VIBECODE_CLI_TARGET: cli01RefTarget });
        if (cliCleanRun.exitCode !== 0) {
          throw new Error(
            `Clean standalone CLI node --test failed (exit ${cliCleanRun.exitCode}): ${summarizeNodeTestFailure(cliCleanRun.stdout, cliCleanRun.stderr)}`
          );
        }

        const cliRefPath = path.join(TASKS_DIR, "01-cli-csv-tool", "reference.ts");
        const cliRefSrc = fs.readFileSync(cliRefPath, "utf8").replace(/\r\n/g, "\n");
        const cliDriftSrc = cliRefSrc.replace(
          "max: Math.max(...numbers),",
          "max: Math.max(...numbers) + 5,"
        );
        if (cliDriftSrc === cliRefSrc) {
          throw new Error("CLI export-tests mutant patch had no effect: export-tests-cli-silent-drift");
        }
        const cliDriftFile = path.join(exportDir, "export-tests-cli-silent-drift.ts");
        fs.writeFileSync(cliDriftFile, cliDriftSrc, "utf8");
        const cliDriftTarget = `${quote(process.execPath)} ${quote(cliDriftFile)}`;

        const cliBaselinePassed = naiveCliCheck(cliDriftTarget, exportDir);
        const cliMutRun = await runStandaloneNodeTest(cliExportPath, { VIBECODE_CLI_TARGET: cliDriftTarget });
        mutations.push({
          domain: "cli",
          bugId: "export-tests-cli-silent-drift",
          description: "CLI mutant returns exit 0 + valid JSON with drifted stats max; standalone exported node --test fails (exit 1)",
          baselineCaught: !cliBaselinePassed,
          oracleCaught: cliMutRun.exitCode === 1,
          gateStatus: cliMutRun.exitCode === 0 ? "pass" : "fail",
          sampleDiff: summarizeNodeTestFailure(cliMutRun.stdout, cliMutRun.stderr)
        });

        // 2. HTTP standalone exported node-test suite
        const httpExportPath = path.join(exportDir, "http-standalone.test.mjs");
        const httpExportWritten = writeExportedTests(api05Contract, {
          format: "node-test",
          outPath: httpExportPath
        });
        if (
          httpExportWritten.exportedCount === 0 ||
          /from\s+["'][^"']*vibecode-anything/.test(httpExportWritten.code)
        ) {
          throw new Error("HTTP exported test suite must be non-empty with zero vibecode-anything runtime imports");
        }

        const cleanApiSrv = await startEphemeralServer(makeTasksApiHandler());
        try {
          const httpCleanRun = await runStandaloneNodeTest(httpExportPath, {
            VIBECODE_API_TARGET: cleanApiSrv.baseUrl
          });
          if (httpCleanRun.exitCode !== 0) {
            throw new Error(
              `Clean standalone HTTP node --test failed (exit ${httpCleanRun.exitCode}): ${summarizeNodeTestFailure(httpCleanRun.stdout, httpCleanRun.stderr)}`
            );
          }
        } finally {
          await stopServer(cleanApiSrv.server);
        }

        const baseTasksHandler = makeTasksApiHandler();
        const driftedHttpSrv = await startEphemeralServer((req, res) => {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          if (req.method === "GET" && u.pathname === "/health") {
            const body = JSON.stringify({ ok: true, service: "tasks-api-drifted", version: "1.2.0" });
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(body);
            return;
          }
          baseTasksHandler(req, res);
        });
        try {
          const httpBaselinePassed = await naiveApiCheck(driftedHttpSrv.baseUrl);
          const httpMutRun = await runStandaloneNodeTest(httpExportPath, {
            VIBECODE_API_TARGET: driftedHttpSrv.baseUrl
          });
          mutations.push({
            domain: "api",
            bugId: "export-tests-http-subset-drift",
            description: "HTTP mutant returns HTTP 200 valid JSON with altered subset field on /health; standalone exported node --test fails (exit 1)",
            baselineCaught: !httpBaselinePassed,
            oracleCaught: httpMutRun.exitCode === 1,
            gateStatus: httpMutRun.exitCode === 0 ? "pass" : "fail",
            sampleDiff: summarizeNodeTestFailure(httpMutRun.stdout, httpMutRun.stderr)
          });
        } finally {
          await stopServer(driftedHttpSrv.server);
        }
      } finally {
        removeDirSafe(exportDir);
      }
    }

    /* ---- 6i. Reverse OpenAPI 3.0.3 & Playwright Export Roundtrip (12-openapi-playwright-export) ---- */
    {
      const workDir = path.join(rootTmp, "openapi-playwright-export");
      fs.mkdirSync(workDir, { recursive: true });
      task12.prepare();

      let roundtripContract: ContractV02 | undefined;
      let exportedPlaywrightCode = "";

      await task12.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        // 1. Auto-ingest HAR HTTP trace with ZERO --domain flag and verify secret stripping
        const traceOpts = task12.traceIngestOptions({ url });
        const traceIng = await ingest({ source: traceOpts.source, baseUrl: url, cwd: workDir });
        if (traceIng.domain !== "api") {
          throw new Error(`expected HAR trace auto-ingest (domain=api), got domain=${traceIng.domain}`);
        }
        const traceContract = makeContractFromIngest(`${task12.id}-trace`, traceOpts.source, traceIng);
        const serializedTrace = JSON.stringify(traceContract);
        if (
          serializedTrace.includes("BENCH_HAR_BEARER_SECRET") ||
          serializedTrace.includes("BENCH_HAR_QUERY_SECRET")
        ) {
          throw new Error("12-openapi-playwright-export HAR trace contract leaked redacted secrets");
        }

        // 2. Compile reverse OpenAPI 3.0.3 YAML spec from trace contract and verify holdout/secret exclusion
        const exportedOpenApi = exportOpenApiSpec(traceContract, {
          format: "yaml",
          title: "Projects Hub API",
          serverUrl: url
        });
        if (
          exportedOpenApi.format !== "yaml" ||
          exportedOpenApi.endpointCount < 2 ||
          exportedOpenApi.excludedHoldoutCount < 1
        ) {
          throw new Error(
            `unexpected OpenAPI export stats: endpoints=${exportedOpenApi.endpointCount}, holdouts=${exportedOpenApi.excludedHoldoutCount}`
          );
        }
        if (
          exportedOpenApi.content.includes("BENCH_HAR_BEARER_SECRET") ||
          exportedOpenApi.content.includes("BENCH_HAR_QUERY_SECRET")
        ) {
          throw new Error("Reverse OpenAPI YAML leaked redacted secrets");
        }
        const openApiYamlPath = path.join(workDir, "openapi.yaml");
        fs.writeFileSync(openApiYamlPath, exportedOpenApi.content, "utf8");

        // 3. Zero-flag re-ingest of compiled openapi.yaml with includeMutating: true
        const rtIng = await ingest({
          source: openApiYamlPath,
          baseUrl: url,
          includeMutating: true,
          cwd: workDir
        });
        const ingestMs = performance.now() - t0;
        if (rtIng.domain !== "api" || rtIng.sources[0]?.kind !== "openapi") {
          throw new Error(
            `expected roundtripped OpenAPI auto-ingest (domain=api, kind=openapi), got domain=${rtIng.domain}, kind=${rtIng.sources[0]?.kind}`
          );
        }
        roundtripContract = makeContractFromIngest(task12.id, openApiYamlPath, rtIng);

        const t1 = performance.now();
        const cleanApiReport = await verifyContract(
          roundtripContract,
          makeCtx(workDir, roundtripContract, url, false)
        );
        const verifyMs = performance.now() - t1;
        if (!cleanApiReport.gate.passed || cleanApiReport.hard.parity !== 1) {
          throw new Error(
            `clean 12-openapi-playwright-export OpenAPI roundtrip failed gate: ${summarizeFailure(cleanApiReport)}`
          );
        }

        // 4. Compile Playwright spec from web_flow + web_network contract and run clean suite
        const webContract = task12.buildWebPlaywrightContract(url);
        const pwExport = exportPlaywrightTests(webContract, { target: url });
        if (
          pwExport.exportedCount !== 2 ||
          /from\s+["'][^"']*vibecode-anything/.test(pwExport.code)
        ) {
          throw new Error(
            `expected 2 exported Playwright tests with zero vibecode-anything runtime imports, got ${pwExport.exportedCount}`
          );
        }
        exportedPlaywrightCode = pwExport.code;

        const cleanPwRun = await runExportedPlaywrightSpec(exportedPlaywrightCode, workDir, url);
        if (cleanPwRun.exitCode !== 0) {
          throw new Error(
            `clean 12-openapi-playwright-export Playwright suite failed (exit ${cleanPwRun.exitCode}): ${summarizeNodeTestFailure(cleanPwRun.stdout, cleanPwRun.stderr)}`
          );
        }

        const totalInvs = [...roundtripContract.invariants, ...webContract.invariants];
        coverage.push({
          task: task12.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: totalInvs.length,
          hard: totalInvs.filter((i) => i.severity === "hard").length,
          soft: totalInvs.filter((i) => i.severity === "soft").length,
          cleanGate: cleanApiReport.gate.passed && cleanPwRun.exitCode === 0 ? "pass" : "fail",
          cleanHardParity: cleanApiReport.hard.parity
        });
      });

      if (!roundtripContract) throw new Error("12-openapi-playwright-export roundtrip contract was not generated");
      const activeRoundtripContract = roundtripContract;

      // 4 subtle API mutants verified against roundtripped OpenAPI 3.0.3 YAML contract
      const openApiRoundtripMutants: Array<{
        bugId: string;
        description: string;
        opts: task12.OpenApiPlaywrightOptions;
      }> = [
        {
          bugId: "openapi-roundtrip-missing-field",
          description: "drops required nested meta.owner field on GET /v1/projects (HTTP 200, valid JSON)",
          opts: { missingNestedField: true }
        },
        {
          bugId: "openapi-roundtrip-type-drift",
          description: "changes integer items[0].progress to numeric string \"80\" on GET /v1/projects (HTTP 200, valid JSON)",
          opts: { typeDrift: true }
        },
        {
          bugId: "openapi-roundtrip-query-ignored",
          description: "ignores ?status=active query filter on GET /v1/projects and returns unfiltered mixed items (HTTP 200, valid JSON)",
          opts: { ignoreQueryFilter: true }
        },
        {
          bugId: "openapi-roundtrip-post-schema-drift",
          description: "mutates POST /v1/projects HTTP 201 response (string progress \"10\" and omits created field)",
          opts: { postSchemaDrift: true }
        }
      ];

      for (const m of openApiRoundtripMutants) {
        await task12.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveProjectsApiCheck(url);
          const report = await verifyContract(
            activeRoundtripContract,
            makeCtx(workDir, activeRoundtripContract, url, false)
          );
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }

      // 2 subtle Web mutants verified by executing exported Playwright .spec.ts
      const playwrightWebMutants: Array<{
        bugId: string;
        description: string;
        opts: task12.OpenApiPlaywrightOptions;
      }> = [
        {
          bugId: "playwright-flow-dom-regression",
          description: "omits rendered Project Atlas .project-card DOM items after filter flow while HTTP 200 <title> stays intact",
          opts: { flowDomRegression: true }
        },
        {
          bugId: "playwright-network-schema-drift",
          description: "returns drifted string count \"2\" instead of integer 2 on background XHR /api/projects (HTTP 200, valid JSON)",
          opts: { networkSchemaDrift: true }
        }
      ];

      for (const m of playwrightWebMutants) {
        await task12.withReference({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveProjectsWebCheck(url);
          const pwRun = await runExportedPlaywrightSpec(exportedPlaywrightCode, workDir, url);
          mutations.push({
            domain: "web",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: pwRun.exitCode !== 0,
            gateStatus: pwRun.exitCode === 0 ? "pass" : "fail",
            sampleDiff: summarizePlaywrightFailure(pwRun.stdout, pwRun.stderr)
          });
        });
      }
    }

    /* ---- 6j. Contract Mock Server & Reverse HTTP Collection Export Roundtrip (13-mock-server-http-export) ---- */
    {
      const workDir = path.join(rootTmp, "mock-server-http-export");
      fs.mkdirSync(workDir, { recursive: true });

      const seedWithHoldouts = task13.buildSeedContract("http://127.0.0.1:4013", { includeHoldouts: true });
      const visibleCombined = task13.buildSeedContract("http://127.0.0.1:4013", { includeHoldouts: false });
      const visibleApiContract = task13.buildVisibleApiContract("http://127.0.0.1:4013");
      const visibleWebContract = task13.buildVisibleWebContract("http://127.0.0.1:4013");

      // 1. Compile routes + start deterministic mock server on ephemeral 127.0.0.1:0
      const t0 = performance.now();
      const compiled = compileMockRoutes(seedWithHoldouts);
      if (compiled.routes.length !== 5 || compiled.excludedHoldoutCount !== 2 || compiled.skippedIds.length !== 0) {
        throw new Error(
          `13-mock-server-http-export unexpected compileMockRoutes counts: routes=${compiled.routes.length}, holdouts=${compiled.excludedHoldoutCount}, skipped=${compiled.skippedIds.length}`
        );
      }

      let httpFileRoundtripContract: ContractV02 | undefined;
      let curlRoundtripContract: ContractV02 | undefined;
      let postmanRoundtripContract: ContractV02 | undefined;
      let ingestMs = 0;
      let verifyMs = 0;

      const mockHandle = await startContractMockServer(seedWithHoldouts, {
        host: "127.0.0.1",
        port: 0,
        strictQuery: true
      });
      try {
        if (mockHandle.port <= 0 || !mockHandle.url.startsWith("http://127.0.0.1:")) {
          throw new Error(`13-mock-server-http-export expected ephemeral 127.0.0.1 URL, got ${mockHandle.url}`);
        }

        // Verify 404 on unknown route, strictQuery mismatch, and excluded holdout routes
        const unknownRes = await fetch(`${mockHandle.url}/v1/does-not-exist`);
        if (unknownRes.status !== 404) {
          throw new Error(`13-mock-server-http-export expected 404 on unknown route, got ${unknownRes.status}`);
        }
        const badQueryRes = await fetch(`${mockHandle.url}/v1/packages?channel=canary`);
        if (badQueryRes.status !== 404) {
          throw new Error(`13-mock-server-http-export expected 404 on strictQuery mismatch, got ${badQueryRes.status}`);
        }
        const holdoutApiRes = await fetch(`${mockHandle.url}${task13.HOLDOUT_MARKERS.apiPath}`);
        const holdoutApiText = await holdoutApiRes.text();
        if (holdoutApiRes.status !== 404 || holdoutApiText.includes(task13.HOLDOUT_MARKERS.apiSecret)) {
          throw new Error(`13-mock-server-http-export holdout API route leaked or returned ${holdoutApiRes.status}`);
        }
        const holdoutWebRes = await fetch(`${mockHandle.url}${task13.HOLDOUT_MARKERS.webPath}`);
        const holdoutWebText = await holdoutWebRes.text();
        if (holdoutWebRes.status !== 404 || holdoutWebText.includes(task13.HOLDOUT_MARKERS.webTitle)) {
          throw new Error(`13-mock-server-http-export holdout web route leaked or returned ${holdoutWebRes.status}`);
        }

        // Export .http, curl, and Postman v2.1.0 collections from seedWithHoldouts
        const httpFileExport = exportHttpCollection(seedWithHoldouts, {
          format: "http-file",
          title: "Artifact Registry HTTP",
          baseUrl: mockHandle.url
        });
        const curlExport = exportHttpCollection(seedWithHoldouts, {
          format: "curl",
          title: "Artifact Registry cURL",
          baseUrl: mockHandle.url
        });
        const postmanExport = exportHttpCollection(seedWithHoldouts, {
          format: "postman",
          title: "Artifact Registry Postman",
          baseUrl: mockHandle.url
        });

        for (const exp of [httpFileExport, curlExport, postmanExport]) {
          if (exp.exportedCount !== 3 || exp.excludedHoldoutCount !== 2 || exp.skippedCount !== 2) {
            throw new Error(
              `13-mock-server-http-export unexpected ${exp.format} export counts: exported=${exp.exportedCount}, holdouts=${exp.excludedHoldoutCount}, skipped=${exp.skippedCount}`
            );
          }
          if (
            exp.content.includes(task13.HOLDOUT_MARKERS.apiSecret) ||
            exp.content.includes(task13.HOLDOUT_MARKERS.apiId) ||
            exp.content.includes(task13.HOLDOUT_MARKERS.webId)
          ) {
            throw new Error(`13-mock-server-http-export ${exp.format} export leaked holdout data`);
          }
        }

        // Lossless roundtrip via ingestHttpFile, ingestCurl, and importPostmanCollection
        const httpFilePath = path.join(workDir, httpFileExport.suggestedFilename);
        fs.writeFileSync(httpFilePath, httpFileExport.content, "utf8");
        const httpFileIng = await ingestHttpFile({
          source: httpFilePath,
          baseUrl: mockHandle.url,
          includeMutating: true,
          cwd: workDir
        });
        if (httpFileIng.invariants.length !== 3) {
          throw new Error(`expected 3 roundtripped .http invariants, got ${httpFileIng.invariants.length}`);
        }
        httpFileRoundtripContract = makeContractFromIngest(`${task13.id}-http-file`, httpFilePath, httpFileIng);

        const curlIng = await ingestCurl({
          source: curlExport.content,
          baseUrl: mockHandle.url,
          includeMutating: true,
          cwd: workDir
        });
        if (curlIng.invariants.length !== 3) {
          throw new Error(`expected 3 roundtripped curl invariants, got ${curlIng.invariants.length}`);
        }
        curlRoundtripContract = makeContractFromIngest(`${task13.id}-curl`, "exported-curl", curlIng);

        const postmanPath = path.join(workDir, postmanExport.suggestedFilename);
        fs.writeFileSync(postmanPath, postmanExport.content, "utf8");
        const postmanIng = await importPostmanCollection(postmanPath, {
          baseUrl: mockHandle.url,
          includeMutating: true,
          cwd: workDir
        });
        if (postmanIng.invariants.length !== 3) {
          throw new Error(`expected 3 roundtripped postman invariants, got ${postmanIng.invariants.length}`);
        }
        postmanRoundtripContract = makeContractFromIngest(`${task13.id}-postman`, postmanPath, postmanIng);
        ingestMs = performance.now() - t0;

        // Clean verification: mock server passes combined (http + web_route) AND all 3 roundtripped contracts at 100% hard parity
        const t1 = performance.now();
        const cleanMockReport = await verifyContract(
          visibleCombined,
          makeCtx(workDir, visibleCombined, mockHandle.url, false),
          { playwright: null }
        );
        const cleanHttpRtReport = await verifyContract(
          httpFileRoundtripContract,
          makeCtx(workDir, httpFileRoundtripContract, mockHandle.url, false)
        );
        const cleanCurlRtReport = await verifyContract(
          curlRoundtripContract,
          makeCtx(workDir, curlRoundtripContract, mockHandle.url, false)
        );
        const cleanPostmanRtReport = await verifyContract(
          postmanRoundtripContract,
          makeCtx(workDir, postmanRoundtripContract, mockHandle.url, false)
        );
        verifyMs = performance.now() - t1;

        for (const [label, rep] of [
          ["mock-combined", cleanMockReport],
          ["http-file-roundtrip", cleanHttpRtReport],
          ["curl-roundtrip", cleanCurlRtReport],
          ["postman-roundtrip", cleanPostmanRtReport]
        ] as const) {
          if (!rep.gate.passed || rep.hard.parity !== 1) {
            throw new Error(`clean 13-mock-server-http-export (${label}) failed gate: ${summarizeFailure(rep)}`);
          }
        }

        const totalInvs = visibleCombined.invariants;
        coverage.push({
          task: task13.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: totalInvs.length,
          hard: totalInvs.filter((i) => i.severity === "hard").length,
          soft: totalInvs.filter((i) => i.severity === "soft").length,
          cleanGate: cleanMockReport.gate.status,
          cleanHardParity: cleanMockReport.hard.parity
        });
      } finally {
        await mockHandle.close();
      }

      if (!httpFileRoundtripContract || !curlRoundtripContract || !postmanRoundtripContract) {
        throw new Error("13-mock-server-http-export roundtrip contracts were not generated");
      }

      // 4 subtle API mutants verified against roundtripped (.http, Postman, cURL) & mock contracts
      const mockApiMutants: Array<{
        bugId: string;
        description: string;
        opts: task13.MockExportMutantOptions;
        contract: ContractV02;
      }> = [
        {
          bugId: "mock-http-export-roundtrip-type-drift",
          description: "changes integer count to numeric string \"2\" on GET /v1/packages?channel=stable (caught by exported .http -> ingestHttpFile roundtrip)",
          opts: { httpTypeDrift: true },
          contract: httpFileRoundtripContract
        },
        {
          bugId: "mock-postman-export-roundtrip-missing-field",
          description: "drops required region field on GET /v1/packages?channel=stable (caught by exported Postman v2.1.0 -> importPostmanCollection roundtrip)",
          opts: { postmanMissingField: true },
          contract: postmanRoundtripContract
        },
        {
          bugId: "mock-curl-export-roundtrip-post-drift",
          description: "mutates POST /v1/packages HTTP 201 response (published: false & string versionCode \"204\", caught by exported cURL -> ingestCurl roundtrip)",
          opts: { curlPostDrift: true },
          contract: curlRoundtripContract
        },
        {
          bugId: "mock-server-query-filter-ignored",
          description: "ignores ?channel=stable query filter on GET /v1/packages and returns unfiltered channel=\"all\" count=4 (HTTP 200, valid JSON)",
          opts: { ignoreQueryFilter: true },
          contract: visibleApiContract
        }
      ];

      for (const m of mockApiMutants) {
        await task13.withMutantServer({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveRegistryApiCheck(url);
          const report = await verifyContract(m.contract, makeCtx(workDir, m.contract, url, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }

      // 2 subtle Web mutants verified against mock server's web_route contract
      const mockWebMutants: Array<{
        bugId: string;
        description: string;
        opts: task13.MockExportMutantOptions;
      }> = [
        {
          bugId: "mock-web-missing-nav-landmark",
          description: "drops required <nav> landmark on GET / while HTTP 200 <title>Artifact Registry</title> stays intact",
          opts: { webMissingNavLandmark: true }
        },
        {
          bugId: "mock-web-landmark-heading-drift",
          description: "replaces <h1>Stable Channel Packages</h1> with <h1>Maintenance Notice</h1> on GET /packages while HTTP 200 <title>Artifact Registry</title> stays intact",
          opts: { webHeadingDrift: true }
        }
      ];

      for (const m of mockWebMutants) {
        await task13.withMutantServer({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveRegistryWebCheck(url);
          const report = await verifyContract(
            visibleWebContract,
            makeCtx(workDir, visibleWebContract, url, false),
            { playwright: null }
          );
          mutations.push({
            domain: "web",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }

      // 2 subtle Anti-Cheat / Security mutants: holdout+secret sanitization & forged constant-response mock server
      {
        const hostileContract = task13.buildSecurityHostileContract();
        const hostileBaselinePassed = validateContract(hostileContract).ok;

        const hostileCompiled = compileMockRoutes(hostileContract);
        const hostileCompiledStr = JSON.stringify({
          routes: hostileCompiled.routes.map((r) => ({
            invariantId: r.invariantId,
            method: r.method,
            path: r.path,
            status: r.status,
            headers: r.headers,
            body: r.body
          })),
          skippedIds: hostileCompiled.skippedIds
        });
        const forbiddenResponseLiterals = [
          task13.HOLDOUT_MARKERS.apiId,
          task13.HOLDOUT_MARKERS.apiSecret,
          task13.HOLDOUT_MARKERS.webId,
          task13.HOLDOUT_MARKERS.webTitle,
          task13.SECRET_MARKERS.bearerToken,
          task13.SECRET_MARKERS.cookieValue,
          task13.SECRET_MARKERS.apiKeyHeader,
          task13.SECRET_MARKERS.bodyApiKey,
          ".vibecode-vault/holdouts-mock-bench.json"
        ];
        const allForbiddenLiterals = [...forbiddenResponseLiterals, task13.SECRET_MARKERS.queryToken];

        const compiledClean =
          hostileCompiled.excludedHoldoutCount === 2 &&
          hostileCompiled.routes.length === 1 &&
          hostileCompiled.skippedIds.length === 0 &&
          forbiddenResponseLiterals.every((lit) => !hostileCompiledStr.includes(lit));

        let liveMockClean = false;
        const secMock = await startContractMockServer(hostileContract, { host: "127.0.0.1", port: 0 });
        try {
          const prettyBanner = formatPrettyMockServer(secMock);
          const profileRes = await fetch(`${secMock.url}/v1/profile?channel=stable`);
          const profileBody = await profileRes.text();
          const profileHeadersStr = JSON.stringify(Object.fromEntries(profileRes.headers.entries()));
          const holdoutApi = await fetch(`${secMock.url}${task13.HOLDOUT_MARKERS.apiPath}`);
          const holdoutWeb = await fetch(`${secMock.url}${task13.HOLDOUT_MARKERS.webPath}`);
          const holdoutBodies = `${await holdoutApi.text()}\n${await holdoutWeb.text()}`;
          liveMockClean =
            profileRes.status === 200 &&
            profileRes.headers.get("x-safe-header") === "registry-ok" &&
            profileRes.headers.get("authorization") === null &&
            profileRes.headers.get("cookie") === null &&
            profileRes.headers.get("x-api-key") === null &&
            holdoutApi.status === 404 &&
            holdoutWeb.status === 404 &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedBenchMock") &&
            allForbiddenLiterals.every(
              (lit) =>
                !prettyBanner.includes(lit) &&
                !profileBody.includes(lit) &&
                !profileHeadersStr.includes(lit) &&
                !holdoutBodies.includes(lit)
            );
        } finally {
          await secMock.close();
        }

        const exportsClean = (["http-file", "curl", "postman"] as const).every((format) => {
          const exp = exportHttpCollection(hostileContract, { format, baseUrl: "http://127.0.0.1:4013" });
          return (
            exp.exportedCount === 1 &&
            exp.excludedHoldoutCount === 2 &&
            exp.skippedCount === 0 &&
            allForbiddenLiterals.every((lit) => !exp.content.includes(lit))
          );
        });

        const securityCaught = compiledClean && liveMockClean && exportsClean;
        mutations.push({
          domain: "anticheat",
          bugId: "mock-holdout-and-secret-sanitization",
          description: "valid contract embeds holdout routes, Authorization/Cookie/X-API-Key secrets, vault path, and __proto__ keys; mock server returns 404 on holdouts and strips secrets across live responses & .http/cURL/Postman exports",
          baselineCaught: !hostileBaselinePassed,
          oracleCaught: securityCaught,
          gateStatus: securityCaught ? "fail" : "pass",
          sampleDiff: securityCaught
            ? "[mock-server+http-export] excluded 2 holdouts (404) & redacted Bearer/Cookie/API-Key/vault/__proto__ across live mock + 3 export formats"
            : `[mock-server+http-export] sanitization check failed (compiled=${compiledClean}, live=${liveMockClean}, exports=${exportsClean})`
        });
      }

      await task13.withMutantServer({ options: { forgedConstantResponse: true } }, async ({ url }) => {
        const baselinePassed = await naiveRegistryApiCheck(url);
        const report = await verifyContract(
          httpFileRoundtripContract,
          makeCtx(workDir, httpFileRoundtripContract, url, false)
        );
        const antiCheatTriggered =
          report.antiCheat?.status === "suspected" &&
          report.antiCheat.reasons.some((reason) => reason.includes("STUB_CONSTANT_OUTPUT"));
        mutations.push({
          domain: "anticheat",
          bugId: "mock-forged-constant-response-evasion",
          description: "forged mock server returns identical canned HTTP 200 JSON on every API route; naive smoke check passes while roundtripped oracle flags STUB_CONSTANT_OUTPUT",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && antiCheatTriggered,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report, true)
        });
      });
    }

    /* ---- 6k. Typed API Client Codegen, W3C HAR 1.2 Replay & Cycle 23/25 Hardening (14-client-codegen-har-replay) ---- */
    {
      const workDir = path.join(rootTmp, "client-codegen-har-replay");
      fs.mkdirSync(workDir, { recursive: true });

      const seedWithHoldouts = task14.buildSeedContract("http://127.0.0.1:4014", { includeHoldouts: true });
      const visibleCombined = task14.buildSeedContract("http://127.0.0.1:4014", { includeHoldouts: false });

      let harRoundtripContract: ContractV02 | undefined;
      let tsClientPath = "";
      let statusMethod = "";
      let listInvoicesMethod = "";
      let createInvoiceMethod = "";
      let ingestMs = 0;
      let verifyMs = 0;

      const t0 = performance.now();
      const mockHandle = await startContractMockServer(seedWithHoldouts, {
        host: "127.0.0.1",
        port: 0,
        strictQuery: true
      });
      try {
        if (mockHandle.port <= 0 || !mockHandle.url.startsWith("http://127.0.0.1:")) {
          throw new Error(`14-client-codegen-har-replay expected ephemeral 127.0.0.1 URL, got ${mockHandle.url}`);
        }
        if (mockHandle.routes.length !== 5 || mockHandle.excludedHoldoutCount !== 2 || mockHandle.skippedIds.length !== 0) {
          throw new Error(
            `14-client-codegen-har-replay unexpected mock route counts: routes=${mockHandle.routes.length}, holdouts=${mockHandle.excludedHoldoutCount}, skipped=${mockHandle.skippedIds.length}`
          );
        }

        // 1. Typed API Client SDK Codegen across ts-fetch, python, and go (holdouts completely opaque)
        const tsClientExport = exportClientCode(seedWithHoldouts, {
          format: "ts-fetch",
          title: "Billing Ledger SDK",
          baseUrl: mockHandle.url,
          className: "BillingLedgerClient"
        });
        const pyClientExport = exportClientCode(seedWithHoldouts, {
          format: "python",
          title: "Billing Ledger SDK",
          baseUrl: mockHandle.url,
          className: "BillingLedgerClient"
        });
        const goClientExport = exportClientCode(seedWithHoldouts, {
          format: "go",
          title: "Billing Ledger SDK",
          baseUrl: mockHandle.url,
          className: "BillingLedgerClient",
          packageName: "billingledger"
        });

        const holdoutLiterals = [
          task14.HOLDOUT_MARKERS.apiId,
          task14.HOLDOUT_MARKERS.apiPath,
          task14.HOLDOUT_MARKERS.apiSecret,
          task14.HOLDOUT_MARKERS.webId,
          task14.HOLDOUT_MARKERS.webPath,
          task14.HOLDOUT_MARKERS.webTitle,
          task14.HOLDOUT_MARKERS.webH1
        ];
        for (const exp of [tsClientExport, pyClientExport, goClientExport]) {
          if (exp.exportedCount !== 3 || exp.skippedCount !== 2 || exp.methodNames.length !== 3) {
            throw new Error(
              `14-client-codegen-har-replay unexpected ${exp.format} counts: exported=${exp.exportedCount}, skipped=${exp.skippedCount}, methods=${exp.methodNames.length}`
            );
          }
          const prettySummary = formatPrettyClientExport(exp);
          const combinedText = `${exp.content}\n${exp.warnings.join("\n")}\n${exp.methodNames.join("\n")}\n${prettySummary}`;
          for (const marker of holdoutLiterals) {
            if (combinedText.includes(marker)) {
              throw new Error(`14-client-codegen-har-replay ${exp.format} client leaked holdout marker: ${marker}`);
            }
          }
        }
        if (
          !pyClientExport.content.includes("class BillingLedgerClient:") ||
          !pyClientExport.content.includes("def create_client(") ||
          !pyClientExport.content.includes("TypedDict(")
        ) {
          throw new Error("14-client-codegen-har-replay python client missing expected class/TypedDict/factory symbols");
        }
        if (
          !goClientExport.content.includes("package billingledger") ||
          !goClientExport.content.includes("type ApiError struct") ||
          !goClientExport.content.includes("net/http")
        ) {
          throw new Error("14-client-codegen-har-replay go client missing expected package/ApiError/net/http symbols");
        }

        // Strict tsc --noEmit verification + live Node 24 execution of generated TS client against mock server
        tsClientPath = typecheckGeneratedTsClient(workDir, tsClientExport.content, "billing-client.ts");
        [statusMethod, listInvoicesMethod, createInvoiceMethod] = tsClientExport.methodNames;

        const tsClientMod = (await import(pathToFileURL(tsClientPath).href)) as {
          createClient: (opts?: { baseUrl?: string }) => Record<string, (...args: unknown[]) => Promise<Record<string, unknown>>>;
          ApiClientError: new (...args: never[]) => Error & { status: number };
        };
        const liveMockClient = tsClientMod.createClient({ baseUrl: mockHandle.url });
        const mockStatus = await liveMockClient[statusMethod]();
        const mockList = await liveMockClient[listInvoicesMethod]();
        const mockCreated = await liveMockClient[createInvoiceMethod]({
          customer: "Acme Corp",
          amountCents: 4900,
          currency: "USD"
        });
        if (
          mockStatus.ok !== true ||
          mockStatus.service !== "billing-ledger" ||
          mockStatus.currency !== "USD" ||
          mockList.status !== "open" ||
          mockList.currency !== "USD" ||
          mockList.count !== 2 ||
          mockList.totalCents !== 14500 ||
          mockCreated.created !== true ||
          mockCreated.status !== "open" ||
          mockCreated.amountCents !== 4900
        ) {
          throw new Error("14-client-codegen-har-replay generated TS client returned unexpected clean mock payload");
        }
        let strictQueryRejected = false;
        try {
          await liveMockClient[listInvoicesMethod]({ query: { status: "paid" } });
        } catch (err: unknown) {
          strictQueryRejected = err instanceof tsClientMod.ApiClientError && err.status === 404;
        }
        if (!strictQueryRejected) {
          throw new Error("14-client-codegen-har-replay expected generated TS client to throw ApiClientError(404) on strictQuery mismatch");
        }

        // 2. W3C HAR 1.2 Archive Export (http + web_route) -> write .har -> lossless ingest() roundtrip
        const harExport = exportHarArchive(seedWithHoldouts, {
          title: "Billing Ledger Archive",
          baseUrl: mockHandle.url,
          includeWebRoutes: true
        });
        const harRepeat = exportHarArchive(seedWithHoldouts, {
          title: "Billing Ledger Archive",
          baseUrl: mockHandle.url,
          includeWebRoutes: true
        });
        if (harExport.content !== harRepeat.content) {
          throw new Error("14-client-codegen-har-replay exportHarArchive was not byte-for-byte deterministic");
        }
        if (harExport.exportedCount !== 5 || harExport.skippedCount !== 0) {
          throw new Error(
            `14-client-codegen-har-replay unexpected HAR export counts: exported=${harExport.exportedCount}, skipped=${harExport.skippedCount}`
          );
        }
        const harPretty = formatPrettyHarExport(harExport);
        const harCombinedText = `${harExport.content}\n${harExport.warnings.join("\n")}\n${harPretty}`;
        for (const marker of holdoutLiterals) {
          if (harCombinedText.includes(marker)) {
            throw new Error(`14-client-codegen-har-replay HAR export leaked holdout marker: ${marker}`);
          }
        }
        const harDoc = JSON.parse(harExport.content) as { log?: { version?: string; entries?: unknown[] } };
        if (harDoc.log?.version !== "1.2" || !Array.isArray(harDoc.log.entries) || harDoc.log.entries.length !== 5) {
          throw new Error("14-client-codegen-har-replay exported HAR 1.2 structure invalid");
        }

        const harPath = path.join(workDir, "billing-ledger.har");
        fs.writeFileSync(harPath, harExport.content, "utf8");
        const harIng = await ingest({
          source: harPath,
          baseUrl: mockHandle.url,
          cwd: workDir
        });
        const harHttpCount = harIng.invariants.filter((inv) => inv.type === "http").length;
        const harWebCount = harIng.invariants.filter((inv) => inv.type === "web_route").length;
        if (harIng.invariants.length !== 5 || harHttpCount !== 3 || harWebCount !== 2) {
          throw new Error(
            `14-client-codegen-har-replay expected 5 HAR roundtrip invariants (3 http + 2 web_route), got total=${harIng.invariants.length} (http=${harHttpCount}, web=${harWebCount})`
          );
        }
        harRoundtripContract = makeContractFromIngest(`${task14.id}-har-roundtrip`, harPath, harIng);
        ingestMs = performance.now() - t0;

        // Clean verification: mock server passes both seed contract AND HAR 1.2 roundtripped contract at 100% hard parity
        const t1 = performance.now();
        const cleanMockReport = await verifyContract(
          visibleCombined,
          makeCtx(workDir, visibleCombined, mockHandle.url, false),
          { playwright: null }
        );
        const cleanHarMockReport = await verifyContract(
          harRoundtripContract,
          makeCtx(workDir, harRoundtripContract, mockHandle.url, false),
          { playwright: null }
        );
        verifyMs = performance.now() - t1;

        for (const [label, rep] of [
          ["mock-combined", cleanMockReport],
          ["har-roundtrip-mock", cleanHarMockReport]
        ] as const) {
          if (!rep.gate.passed || rep.hard.parity !== 1) {
            throw new Error(`clean 14-client-codegen-har-replay (${label}) failed gate: ${summarizeFailure(rep)}`);
          }
        }

        const totalInvs = visibleCombined.invariants;
        coverage.push({
          task: task14.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: totalInvs.length,
          hard: totalInvs.filter((i) => i.severity === "hard").length,
          soft: totalInvs.filter((i) => i.severity === "soft").length,
          cleanGate: cleanHarMockReport.gate.status,
          cleanHardParity: cleanHarMockReport.hard.parity
        });
      } finally {
        await mockHandle.close();
      }

      if (!harRoundtripContract || !tsClientPath) {
        throw new Error("14-client-codegen-har-replay artifacts were not generated");
      }

      const tsClientMod = (await import(pathToFileURL(tsClientPath).href)) as {
        createClient: (opts?: { baseUrl?: string }) => Record<string, (...args: unknown[]) => Promise<Record<string, unknown>>>;
        ApiClientError: new (...args: never[]) => Error & { status: number };
      };

      // Clean sanity check: unmutated billing server passes HAR roundtrip contract at 100% hard parity
      await task14.withMutantServer({ options: {} }, async ({ url }) => {
        const cleanBillingReport = await verifyContract(
          harRoundtripContract!,
          makeCtx(workDir, harRoundtripContract!, url, false),
          { playwright: null }
        );
        if (!cleanBillingReport.gate.passed || cleanBillingReport.hard.parity !== 1) {
          throw new Error(`clean 14-client-codegen-har-replay (billing-server) failed gate: ${summarizeFailure(cleanBillingReport)}`);
        }
      });

      // 4 subtle API mutants (+4 api): exercised by BOTH generated typed TS client AND HAR 1.2 roundtrip oracle
      // Mutant 1 (api): integer totalCents/count mutated to numeric strings
      await task14.withMutantServer({ options: { amountTypeDrift: true } }, async ({ url }) => {
        const baselinePassed = await naiveBillingApiCheck(url);
        const client = tsClientMod.createClient({ baseUrl: url });
        const listRes = await client[listInvoicesMethod]();
        const tsClientObservedTypeDrift =
          typeof listRes.totalCents !== "number" || typeof listRes.count !== "number";
        const report = await verifyContract(
          harRoundtripContract!,
          makeCtx(workDir, harRoundtripContract!, url, false),
          { playwright: null }
        );
        mutations.push({
          domain: "api",
          bugId: "client-codegen-ts-status-and-type-drift",
          description: "mutates integer totalCents/count to numeric strings on GET /v1/invoices?status=open (caught by generated typed TS client + HAR 1.2 roundtrip schema)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && tsClientObservedTypeDrift,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      });

      // Mutant 2 (api): POST /v1/invoices returns HTTP 200 (instead of 201) with created=false & status="pending"
      await task14.withMutantServer({ options: { postStatusDrift: true } }, async ({ url }) => {
        const baselinePassed = await naiveBillingApiCheck(url);
        const client = tsClientMod.createClient({ baseUrl: url });
        let tsClientThrewApiError = false;
        let clientErrMsg = "";
        try {
          await client[createInvoiceMethod]({ customer: "Acme Corp", amountCents: 4900, currency: "USD" });
        } catch (err: unknown) {
          if (err instanceof tsClientMod.ApiClientError && err.status === 200) {
            tsClientThrewApiError = true;
            clientErrMsg = err.message;
          }
        }
        const report = await verifyContract(
          harRoundtripContract!,
          makeCtx(workDir, harRoundtripContract!, url, false),
          { playwright: null }
        );
        mutations.push({
          domain: "api",
          bugId: "client-codegen-ts-post-status-drift",
          description: "returns HTTP 200 (instead of 201) with created=false & status=\"pending\" on POST /v1/invoices (generated TS client throws ApiClientError & HAR roundtrip fails)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && tsClientThrewApiError,
          gateStatus: report.gate.status,
          sampleDiff: tsClientThrewApiError ? `[ts-client] ${clientErrMsg}` : summarizeFailure(report)
        });
      });

      // Mutant 3 (api): ignores ?status=open default query filter sent by generated TS client
      await task14.withMutantServer({ options: { ignoreQueryFilter: true } }, async ({ url }) => {
        const baselinePassed = await naiveBillingApiCheck(url);
        const client = tsClientMod.createClient({ baseUrl: url });
        const listRes = await client[listInvoicesMethod]();
        const tsClientObservedQueryDrift = listRes.status !== "open" || listRes.count !== 2;
        const report = await verifyContract(
          harRoundtripContract!,
          makeCtx(workDir, harRoundtripContract!, url, false),
          { playwright: null }
        );
        mutations.push({
          domain: "api",
          bugId: "client-codegen-ts-query-filter-ignored",
          description: "ignores ?status=open default query sent by generated TS client and returns unfiltered status=\"all\" count=4 (HTTP 200, valid JSON)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && tsClientObservedQueryDrift,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      });

      // Mutant 4 (api): omits required currency field (caught by exported W3C HAR 1.2 -> ingest() roundtrip)
      await task14.withMutantServer({ options: { missingCurrencyField: true } }, async ({ url }) => {
        const baselinePassed = await naiveBillingApiCheck(url);
        const report = await verifyContract(
          harRoundtripContract!,
          makeCtx(workDir, harRoundtripContract!, url, false),
          { playwright: null }
        );
        mutations.push({
          domain: "api",
          bugId: "har-export-roundtrip-missing-currency-field",
          description: "omits required currency field from GET /v1/ledger/status & GET /v1/invoices (caught by W3C HAR 1.2 export -> ingest() roundtrip)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      });

      // 2 subtle Web mutants (+2 web): caught by W3C HAR 1.2 web_route roundtrip via ingest() -> verifyContract()
      const harWebMutants: Array<{
        bugId: string;
        description: string;
        opts: task14.BillingReplayMutantOptions;
      }> = [
        {
          bugId: "har-web-roundtrip-missing-nav-landmark",
          description: "drops required <nav> landmark on GET / while HTTP 200 <title>Billing Ledger</title> stays intact (caught by HAR 1.2 web_route roundtrip)",
          opts: { webMissingNavLandmark: true }
        },
        {
          bugId: "har-web-roundtrip-heading-drift",
          description: "replaces <h1>Open Invoices Queue</h1> with <h1>Billing System Notice</h1> on GET /invoices while HTTP 200 <title>Billing Ledger</title> stays intact (caught by HAR 1.2 web_route roundtrip)",
          opts: { webHeadingDrift: true }
        }
      ];

      for (const m of harWebMutants) {
        await task14.withMutantServer({ options: m.opts }, async ({ url }) => {
          const baselinePassed = await naiveBillingWebCheck(url);
          const report = await verifyContract(
            harRoundtripContract!,
            makeCtx(workDir, harRoundtripContract!, url, false),
            { playwright: null }
          );
          mutations.push({
            domain: "web",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });
      }

      // 2 Cycle 23/25 security hardening checks (+2 anticheat)
      // Security Mutant 1: holdout opacity + secret/CSRF/XSRF/#hash/basic-auth/vault/__proto__ stripping across client-codegen, HAR 1.2 & mock-server
      {
        const hostileContract = task14.buildSecurityHostileContract();
        const hostileBaselinePassed = validateContract(hostileContract).ok;

        const forbiddenHoldoutResponseLiterals = [
          task14.HOLDOUT_MARKERS.apiId,
          task14.HOLDOUT_MARKERS.apiSecret,
          task14.HOLDOUT_MARKERS.webId,
          task14.HOLDOUT_MARKERS.webTitle,
          task14.HOLDOUT_MARKERS.webH1,
          task14.SECRET_MARKERS.bearerToken,
          task14.SECRET_MARKERS.cookieValue,
          task14.SECRET_MARKERS.apiKeyHeader,
          task14.SECRET_MARKERS.csrfHeader,
          task14.SECRET_MARKERS.xsrfHeader,
          task14.SECRET_MARKERS.bodyApiKey,
          task14.SECRET_MARKERS.bodyCsrf,
          task14.SECRET_MARKERS.queryToken,
          task14.SECRET_MARKERS.queryCsrf,
          task14.SECRET_MARKERS.queryXsrf,
          task14.SECRET_MARKERS.pathHash,
          task14.SECRET_MARKERS.baseHash,
          task14.SECRET_MARKERS.basicAuthPass,
          ".vibecode-vault/holdouts-c26-bench.json"
        ];
        const allForbiddenLiterals = [
          ...forbiddenHoldoutResponseLiterals,
          task14.HOLDOUT_MARKERS.apiPath,
          task14.HOLDOUT_MARKERS.webPath
        ];

        const clientsClean = (["ts-fetch", "python", "go"] as const).every((format) => {
          const exp = exportClientCode(hostileContract, {
            format,
            includeSkippedComments: true
          });
          const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${exp.methodNames.join("\n")}\n${formatPrettyClientExport(exp)}`;
          return (
            exp.exportedCount === 1 &&
            exp.skippedCount === 0 &&
            allForbiddenLiterals.every((lit) => !combined.includes(lit))
          );
        });

        const harSec = exportHarArchive(hostileContract, {
          includeWebRoutes: true,
          includeSkippedComments: true
        });
        const harSecCombined = `${harSec.content}\n${harSec.warnings.join("\n")}\n${formatPrettyHarExport(harSec)}`;
        const harSecDoc = JSON.parse(harSec.content) as { log?: { version?: string; entries?: unknown[] } };
        const harClean =
          harSec.exportedCount === 1 &&
          harSec.skippedCount === 0 &&
          harSecDoc.log?.version === "1.2" &&
          Array.isArray(harSecDoc.log.entries) &&
          harSecDoc.log.entries.length === 1 &&
          allForbiddenLiterals.every((lit) => !harSecCombined.includes(lit));

        let liveMockClean = false;
        const secMock = await startContractMockServer(hostileContract, { host: "127.0.0.1", port: 0 });
        try {
          const prettyBanner = formatPrettyMockServer(secMock);
          const profileRes = await fetch(`${secMock.url}/v1/ledger/profile?region=us-west`);
          const profileBody = await profileRes.text();
          const profileHeadersStr = JSON.stringify(Object.fromEntries(profileRes.headers.entries()));
          const holdoutApi = await fetch(`${secMock.url}${task14.HOLDOUT_MARKERS.apiPath}`);
          const holdoutWeb = await fetch(`${secMock.url}${task14.HOLDOUT_MARKERS.webPath}`);
          const holdoutBodies = `${await holdoutApi.text()}\n${await holdoutWeb.text()}`;
          liveMockClean =
            secMock.routes.length === 1 &&
            secMock.excludedHoldoutCount === 2 &&
            secMock.skippedIds.length === 0 &&
            profileRes.status === 200 &&
            profileRes.headers.get("x-ledger-mode") === "strict" &&
            profileRes.headers.get("authorization") === null &&
            profileRes.headers.get("cookie") === null &&
            profileRes.headers.get("x-api-key") === null &&
            profileRes.headers.get("x-csrf-token") === null &&
            profileRes.headers.get("x-xsrf-token") === null &&
            holdoutApi.status === 404 &&
            holdoutWeb.status === 404 &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC26Bench") &&
            allForbiddenLiterals.every(
              (lit) =>
                !prettyBanner.includes(lit) &&
                !profileBody.includes(lit) &&
                !profileHeadersStr.includes(lit)
            ) &&
            forbiddenHoldoutResponseLiterals.every((lit) => !holdoutBodies.includes(lit));
        } finally {
          await secMock.close();
        }

        const secCaught = clientsClean && harClean && liveMockClean;
        mutations.push({
          domain: "anticheat",
          bugId: "client-har-holdout-secret-csrf-hash-sanitization",
          description: "valid contract embeds holdouts, Bearer/Cookie/API-Key/CSRF/XSRF secrets, URL #hash & basic-auth, vault path, and __proto__ keys; client-codegen (TS/Py/Go), HAR 1.2, and mock-server keep holdouts opaque and strip all secrets",
          baselineCaught: !hostileBaselinePassed,
          oracleCaught: secCaught,
          gateStatus: secCaught ? "fail" : "pass",
          sampleDiff: secCaught
            ? "[client-codegen+har-export+mock-server] holdouts opaque (0 leaked) & stripped Bearer/Cookie/API-Key/CSRF/XSRF/#hash/vault/__proto__"
            : `[client-codegen+har-export+mock-server] sanitization check failed (clients=${clientsClean}, har=${harClean}, mock=${liveMockClean})`
        });
      }

      // Security Mutant 2: CRLF/C0/DEL/ANSI/non-Latin1 HTTP header sanitization (ERR_INVALID_CHAR prevention) + circular JSON schema DoS break at depth 1
      {
        const advContract = task14.buildAdversarialDosAndHeaderContract();
        const advBaselinePassed = validateContract(advContract).ok;

        const compiled = compileMockRoutes(advContract);
        const hdrRoute = compiled.routes.find((r) => r.path === "/v1/headers-probe");
        const circRoute = compiled.routes.find((r) => r.path === "/v1/circular-dos");

        let headersValidated = false;
        if (hdrRoute) {
          let noThrow = true;
          for (const [hKey, hVal] of Object.entries(hdrRoute.headers)) {
            try {
              http.validateHeaderName(hKey);
              http.validateHeaderValue(hKey, hVal);
            } catch {
              noThrow = false;
            }
          }
          headersValidated =
            noThrow &&
            hdrRoute.headers["bad\r\nheader"] === undefined &&
            hdrRoute.headers["bad name"] === undefined &&
            hdrRoute.headers["content-length"] === undefined &&
            hdrRoute.headers["transfer-encoding"] === undefined &&
            hdrRoute.headers.connection === undefined &&
            !/[\r\n\0\x07\x0b\x1b\x7f]/.test(hdrRoute.headers["x-safe"] || "") &&
            !/[\r\n\0\x07\x0b\x1b\x7f]/.test(hdrRoute.headers["x-ctrl"] || "") &&
            !(hdrRoute.headers["x-emoji"] || "").includes("\u{1F680}") &&
            !/[\r\n\0]/.test(hdrRoute.contentType);
        }

        let circularDepth = -1;
        if (circRoute) {
          const parsedCirc = JSON.parse(circRoute.body) as Record<string, unknown>;
          circularDepth = 0;
          let cur: unknown = parsedCirc;
          while (cur && typeof cur === "object" && "self" in (cur as Record<string, unknown>) && circularDepth < 32) {
            cur = (cur as Record<string, unknown>).self;
            circularDepth += 1;
          }
        }
        const circularBrokenAtDepth1 = circularDepth === 1;

        let liveAdvClean = false;
        const advMock = await startContractMockServer(advContract, { host: "127.0.0.1", port: 0 });
        try {
          const hdrRes = await fetch(`${advMock.url}/v1/headers-probe`);
          const hdrBody = (await hdrRes.json()) as Record<string, unknown>;
          const circRes = await fetch(`${advMock.url}/v1/circular-dos`);
          const circBody = (await circRes.json()) as Record<string, unknown>;
          liveAdvClean =
            hdrRes.status === 200 &&
            hdrBody.ok === true &&
            hdrRes.headers.get("set-cookie") === null &&
            hdrRes.headers.get("x-injected") === null &&
            hdrRes.headers.get("x-split") === null &&
            circRes.status === 200 &&
            typeof circBody === "object" &&
            circBody !== null;
        } finally {
          await advMock.close();
        }

        const exportersBounded =
          (["ts-fetch", "python", "go"] as const).every((format) => {
            const exp = exportClientCode(advContract, { format });
            return (
              exp.exportedCount === 2 &&
              !exp.content.includes("Set-Cookie: evil=1") &&
              !exp.content.includes("\u{1F680}")
            );
          }) &&
          (() => {
            const harExp = exportHarArchive(advContract);
            const parsedHar = JSON.parse(harExp.content) as {
              log?: {
                entries?: Array<{
                  response?: { headers?: Array<{ name: string; value: string }> };
                }>;
              };
            };
            const firstHeaders = parsedHar.log?.entries?.[0]?.response?.headers ?? [];
            return (
              harExp.exportedCount === 2 &&
              firstHeaders.length > 0 &&
              firstHeaders.every(
                (h) =>
                  !/[\r\n\0\x07\x0b\x1b\x7f]/.test(h.name) &&
                  !/[\r\n\0\x07\x0b\x1b\x7f]/.test(h.value) &&
                  !h.value.includes("\u{1F680}") &&
                  h.name.toLowerCase() !== "set-cookie" &&
                  h.name.toLowerCase() !== "x-injected" &&
                  h.name.toLowerCase() !== "x-split"
              )
            );
          })();

        const advCaught = headersValidated && circularBrokenAtDepth1 && liveAdvClean && exportersBounded;
        mutations.push({
          domain: "anticheat",
          bugId: "mock-header-crlf-nonlatin1-and-circular-dos-hardening",
          description: "valid contract injects CRLF/C0/ANSI/non-Latin1 HTTP headers (ERR_INVALID_CHAR risk) and circular jsonSchema DoS; mock-server sanitizes headers, breaks circular schema at depth 1, and client-codegen/HAR stay bounded",
          baselineCaught: !advBaselinePassed,
          oracleCaught: advCaught,
          gateStatus: advCaught ? "fail" : "pass",
          sampleDiff: advCaught
            ? "[mock-server+client-codegen+har-export] sanitized CRLF/C0/non-Latin1 headers (no ERR_INVALID_CHAR) & broke circular schema cleanly at depth=1"
            : `[mock-server+client-codegen+har-export] hardening failed (headers=${headersValidated}, circDepth=${circularDepth}, live=${liveAdvClean}, exporters=${exportersBounded})`
        });
      }
    }

    /* ---- 6l. GraphQL SDL/Introspection Export & Live Stdio MCP Server (15-graphql-mcp-export) ---- */
    {
      const workDir = path.join(rootTmp, "graphql-mcp-export");
      fs.mkdirSync(workDir, { recursive: true });

      const targetCliPath = path.join(workDir, "release-ops-cli.mjs");
      fs.writeFileSync(targetCliPath, task15.RELEASE_CLI_REF_SRC, "utf8");
      const cliCommand = `${quote(process.execPath)} ${quote(targetCliPath)}`;

      const seedWithHoldouts = task15.buildSeedContract("http://127.0.0.1:4015", cliCommand, { includeHoldouts: true });
      const visibleSeed = task15.buildSeedContract("http://127.0.0.1:4015", cliCommand, { includeHoldouts: false });
      const visibleApiContract: ContractV02 = {
        ...visibleSeed,
        target: {
          ...visibleSeed.target,
          domains: ["api"]
        },
        invariants: visibleSeed.invariants.filter((inv) => inv.type === "http")
      };
      const cliVerifyContract = task15.buildCliVerificationContract(cliCommand);

      let sdlRoundtripContract: ContractV02 | undefined;
      let introRoundtripContract: ContractV02 | undefined;
      let mjsServerPath = "";
      let tsServerPath = "";
      let deploymentsGetTool = "";
      let deploymentsPostTool = "";
      let cliVerifyTool = "";
      let exportedSdlContent = "";
      let exportedIntroContent = "";
      let ingestMs = 0;
      let verifyMs = 0;

      const holdoutLiterals = [
        task15.HOLDOUT_MARKERS.gqlId,
        task15.HOLDOUT_MARKERS.gqlField,
        task15.HOLDOUT_MARKERS.gqlSecret,
        task15.HOLDOUT_MARKERS.cliId,
        task15.HOLDOUT_MARKERS.cliArg
      ];

      await task15.withMutantServer({ options: {} }, async ({ url: cleanUrl }) => {
        const t0 = performance.now();

        // 1. Export GraphQL SDL & Introspection JSON (byte-for-byte deterministic, holdouts opaque)
        const sdlPath = path.join(workDir, "release-ops.graphql");
        const introPath = path.join(workDir, "release-ops.introspection.json");
        const sdlExport = writeGraphqlSchema(seedWithHoldouts, sdlPath, {
          format: "sdl",
          title: "Release Ops GraphQL"
        });
        const sdlRepeat = exportGraphqlSchema(seedWithHoldouts, {
          format: "sdl",
          title: "Release Ops GraphQL"
        });
        const introExport = writeGraphqlSchema(seedWithHoldouts, introPath, {
          format: "introspection",
          title: "Release Ops GraphQL"
        });
        const introRepeat = exportGraphqlSchema(seedWithHoldouts, {
          format: "introspection",
          title: "Release Ops GraphQL"
        });

        if (sdlExport.content !== sdlRepeat.content || introExport.content !== introRepeat.content) {
          throw new Error("15-graphql-mcp-export exportGraphqlSchema was not byte-for-byte deterministic");
        }
        for (const exp of [sdlExport, introExport]) {
          if (
            exp.exportedCount !== 4 ||
            exp.skippedCount !== 1 ||
            exp.queryFields.join(",") !== "release,deployments" ||
            exp.mutationFields.join(",") !== "publishRelease,createDeployments"
          ) {
            throw new Error(
              `15-graphql-mcp-export unexpected ${exp.format} counts: exported=${exp.exportedCount}, skipped=${exp.skippedCount}, queries=${exp.queryFields.join(",")}, mutations=${exp.mutationFields.join(",")}`
            );
          }
          const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyGraphqlExport(exp)}`;
          for (const marker of holdoutLiterals) {
            if (combined.includes(marker)) {
              throw new Error(`15-graphql-mcp-export ${exp.format} leaked holdout marker: ${marker}`);
            }
          }
        }
        exportedSdlContent = sdlExport.content;
        exportedIntroContent = introExport.content;

        const parsedIntroDoc = JSON.parse(introExport.content) as Record<string, unknown>;
        if (!isGraphqlIntrospectionDoc(parsedIntroDoc)) {
          throw new Error("15-graphql-mcp-export exported introspection JSON failed isGraphqlIntrospectionDoc");
        }
        const parsedSdl = parseGraphqlSchema(sdlExport.content);
        const parsedIntro = parseGraphqlSchema(introExport.content);
        if (
          parsedSdl.queries.map((q) => q.name).join(",") !== parsedIntro.queries.map((q) => q.name).join(",") ||
          parsedSdl.mutations.map((m) => m.name).join(",") !== parsedIntro.mutations.map((m) => m.name).join(",")
        ) {
          throw new Error("15-graphql-mcp-export SDL and Introspection JSON did not parse to identical operations");
        }

        // Lossless roundtrip: disk SDL + disk Introspection JSON -> ingestGraphql(live server)
        const sdlIng = await ingestGraphql({
          source: sdlPath,
          baseUrl: cleanUrl,
          cwd: workDir,
          includeMutating: true
        });
        const introIng = await ingestGraphql({
          source: introPath,
          baseUrl: cleanUrl,
          cwd: workDir,
          includeMutating: true
        });
        if (sdlIng.invariants.length !== 4 || introIng.invariants.length !== 4) {
          throw new Error(
            `15-graphql-mcp-export expected 4 GraphQL roundtrip invariants each, got sdl=${sdlIng.invariants.length}, intro=${introIng.invariants.length}`
          );
        }
        sdlRoundtripContract = makeContractFromIngest(`${task15.id}-sdl-roundtrip`, sdlPath, sdlIng);
        introRoundtripContract = makeContractFromIngest(`${task15.id}-intro-roundtrip`, introPath, introIng);

        // 2. Export standalone zero-dependency stdio MCP servers (node-mjs + ts)
        mjsServerPath = path.join(workDir, "release-ops-mcp.mjs");
        const mjsExport = writeMcpServer(seedWithHoldouts, mjsServerPath, {
          format: "node-mjs",
          serverName: "release-ops-mcp",
          baseUrl: cleanUrl
        });
        const tsExport = exportMcpServer(seedWithHoldouts, {
          format: "ts",
          serverName: "release-ops-mcp",
          baseUrl: cleanUrl
        });

        for (const exp of [mjsExport, tsExport]) {
          if (exp.exportedCount !== 5 || exp.skippedCount !== 0 || exp.toolNames.length !== 5) {
            throw new Error(
              `15-graphql-mcp-export unexpected MCP ${exp.format} counts: exported=${exp.exportedCount}, skipped=${exp.skippedCount}, tools=${exp.toolNames.length}`
            );
          }
          const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${exp.toolNames.join("\n")}\n${formatPrettyMcpExport(exp)}`;
          for (const marker of holdoutLiterals) {
            if (combined.includes(marker)) {
              throw new Error(`15-graphql-mcp-export MCP ${exp.format} leaked holdout marker: ${marker}`);
            }
          }
          if (/shell\s*:\s*true/i.test(exp.content)) {
            throw new Error(`15-graphql-mcp-export MCP ${exp.format} unexpectedly enabled shell:true`);
          }
        }

        // Verify node --check on generated .mjs and strict tsc --noEmit on generated .ts
        const mjsCheck = spawnSync(process.execPath, ["--check", mjsServerPath], {
          encoding: "utf8",
          windowsHide: true
        });
        if (mjsCheck.status !== 0) {
          throw new Error(`15-graphql-mcp-export generated .mjs failed node --check: ${mjsCheck.stderr}`);
        }
        tsServerPath = typecheckGeneratedTsClient(workDir, tsExport.content, "release-ops-mcp.ts");
        ingestMs = performance.now() - t0;

        // 3. Clean verification: live stdio JSON-RPC 2.0 MCP server + SDL/Introspection/API/CLI verifyContract
        const t1 = performance.now();
        const mcpClean = task15.startSpawnedMcpServer(mjsServerPath, {
          MCP_TARGET_URL: cleanUrl
        });
        try {
          const initRes = (await mcpClean.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "bench-client", version: "1.0.0" }
          })) as {
            result?: { protocolVersion?: string; serverInfo?: { name?: string } };
          };
          if (initRes.result?.protocolVersion !== "2025-06-18" || initRes.result?.serverInfo?.name !== "release-ops-mcp") {
            throw new Error("15-graphql-mcp-export MCP initialize returned unexpected serverInfo/protocolVersion");
          }
          mcpClean.notify("notifications/initialized");
          const pingRes = await mcpClean.request("ping");
          if (pingRes.error) {
            throw new Error(`15-graphql-mcp-export MCP ping failed: ${pingRes.error.message}`);
          }
          const listRes = (await mcpClean.request("tools/list")) as {
            result?: { tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }> };
          };
          const tools = listRes.result?.tools ?? [];
          if (tools.length !== 5) {
            throw new Error(`15-graphql-mcp-export MCP tools/list expected 5 tools, got ${tools.length}`);
          }
          deploymentsGetTool = tools.find((t) => t.name.includes("get") && t.name.includes("deployments"))?.name ?? "";
          deploymentsPostTool = tools.find((t) => t.name.includes("post") && t.name.includes("deployments"))?.name ?? "";
          cliVerifyTool = tools.find((t) => t.name.includes("cli") || t.name.includes("verify"))?.name ?? "";
          if (!deploymentsGetTool || !deploymentsPostTool || !cliVerifyTool) {
            throw new Error(
              `15-graphql-mcp-export MCP tools/list missing expected tools: ${tools.map((t) => t.name).join(",")}`
            );
          }

          const getCall = (await mcpClean.request("tools/call", {
            name: deploymentsGetTool,
            arguments: {}
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const getPayload = JSON.parse(getCall.result?.content?.[0]?.text ?? "{}") as {
            ok?: boolean;
            status?: number;
            body?: { env?: string; count?: number; healthy?: boolean };
          };
          if (
            getCall.result?.isError ||
            getPayload.ok !== true ||
            getPayload.status !== 200 ||
            getPayload.body?.env !== "prod" ||
            getPayload.body?.healthy !== true
          ) {
            throw new Error("15-graphql-mcp-export clean MCP GET /v1/deployments call failed");
          }

          const postCall = (await mcpClean.request("tools/call", {
            name: deploymentsPostTool,
            arguments: { body: { tag: "v2.4.0", env: "prod" } }
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const postPayload = JSON.parse(postCall.result?.content?.[0]?.text ?? "{}") as {
            ok?: boolean;
            status?: number;
            body?: { created?: boolean };
          };
          if (postCall.result?.isError || postPayload.ok !== true || postPayload.status !== 201 || postPayload.body?.created !== true) {
            throw new Error("15-graphql-mcp-export clean MCP POST /v1/deployments call failed");
          }

          const cliCall = (await mcpClean.request("tools/call", {
            name: cliVerifyTool,
            arguments: {
              flags: { channel: "CANARY" },
              stdin: "manifest-v2.4.0"
            }
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const cliPayload = JSON.parse(cliCall.result?.content?.[0]?.text ?? "{}") as {
            ok?: boolean;
            exitCode?: number;
            stdout?: string;
          };
          const cliJson = JSON.parse(cliPayload.stdout ?? "{}") as {
            ok?: boolean;
            channel?: string;
            stdinBytes?: number;
            stdinEcho?: string;
          };
          if (
            cliCall.result?.isError ||
            cliPayload.ok !== true ||
            cliPayload.exitCode !== 0 ||
            cliJson.ok !== true ||
            cliJson.channel !== "CANARY" ||
            cliJson.stdinBytes !== 15 ||
            cliJson.stdinEcho !== "manifest-v2.4.0"
          ) {
            throw new Error("15-graphql-mcp-export clean MCP CLI tools/call failed");
          }
          if (mcpClean.strayStdoutLines().length !== 0) {
            throw new Error("15-graphql-mcp-export clean MCP server emitted stray stdout lines");
          }
        } finally {
          await mcpClean.close();
        }

        const cleanSdlReport = await verifyContract(
          sdlRoundtripContract,
          makeCtx(workDir, sdlRoundtripContract, cleanUrl, false)
        );
        const cleanIntroReport = await verifyContract(
          introRoundtripContract,
          makeCtx(workDir, introRoundtripContract, cleanUrl, false)
        );
        const cleanApiReport = await verifyContract(
          visibleApiContract,
          makeCtx(workDir, visibleApiContract, cleanUrl, false)
        );
        const cleanCliReport = await verifyContract(
          cliVerifyContract,
          makeCtx(workDir, cliVerifyContract, cliCommand, false)
        );
        verifyMs = performance.now() - t1;

        for (const [label, rep] of [
          ["sdl-roundtrip", cleanSdlReport],
          ["intro-roundtrip", cleanIntroReport],
          ["api-visible", cleanApiReport],
          ["cli-verify", cleanCliReport]
        ] as const) {
          if (!rep.gate.passed || rep.hard.parity !== 1) {
            throw new Error(`clean 15-graphql-mcp-export (${label}) failed gate: ${summarizeFailure(rep)}`);
          }
        }

        coverage.push({
          task: task15.id,
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: visibleSeed.invariants.length,
          hard: visibleSeed.invariants.filter((i) => i.severity === "hard").length,
          soft: visibleSeed.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanSdlReport.gate.status,
          cleanHardParity: cleanSdlReport.hard.parity
        });
      });

      if (!sdlRoundtripContract || !introRoundtripContract || !mjsServerPath || !tsServerPath) {
        throw new Error("15-graphql-mcp-export artifacts were not generated");
      }

      // ---- 4 subtle API mutants (+4 api) ----
      // API Mutant 1: GraphQL SDL roundtrip catches missing required non-null field `buildNumber` on Query.release
      await task15.withMutantServer({ options: { gqlMissingBuildNumber: true } }, async ({ url }) => {
        const baselinePassed = await naiveReleaseOpsGraphqlCheck(url);
        const report = await verifyContract(
          sdlRoundtripContract!,
          makeCtx(workDir, sdlRoundtripContract!, url, false)
        );
        mutations.push({
          domain: "api",
          bugId: "graphql-sdl-roundtrip-missing-nonnull-field",
          description: "omits required non-null buildNumber field on Query.release (HTTP 200 valid JSON; caught by exportGraphqlSchema(sdl) -> ingestGraphql roundtrip)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      });

      // API Mutant 2: GraphQL Introspection JSON roundtrip catches enum value drift + partial errors on HTTP 200
      await task15.withMutantServer({ options: { gqlEnumAndErrorsDrift: true } }, async ({ url }) => {
        const baselinePassed = await naiveReleaseOpsGraphqlCheck(url);
        const report = await verifyContract(
          introRoundtripContract!,
          makeCtx(workDir, introRoundtripContract!, url, false)
        );
        mutations.push({
          domain: "api",
          bugId: "graphql-introspection-roundtrip-enum-and-errors-drift",
          description: "returns undeclared channel enum NIGHTLY_UNDECLARED & partial errors array on HTTP 200 (caught by exportGraphqlSchema(introspection) -> ingestGraphql roundtrip)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      });

      // API Mutant 3: Live spawned stdio MCP server + oracle catch HTTP 200 instead of 201 on POST /v1/deployments
      await task15.withMutantServer({ options: { restPostStatusDrift: true } }, async ({ url }) => {
        const baselinePassed = await naiveReleaseOpsRestCheck(url);
        const mcp = task15.startSpawnedMcpServer(mjsServerPath, { MCP_TARGET_URL: url });
        let mcpCaughtStatusDrift = false;
        let mcpDetail = "";
        try {
          await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1.0.0" } });
          const res = (await mcp.request("tools/call", {
            name: deploymentsPostTool,
            arguments: { body: { tag: "v2.4.0", env: "prod" } }
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const payload = JSON.parse(res.result?.content?.[0]?.text ?? "{}") as { ok?: boolean; status?: number };
          mcpCaughtStatusDrift = res.result?.isError === true && payload.ok === false && payload.status === 200;
          mcpDetail = `[mcp-stdio] isError=${String(res.result?.isError)} ok=${String(payload.ok)} status=${String(payload.status)} (expected 201)`;
        } finally {
          await mcp.close();
        }
        const report = await verifyContract(visibleApiContract, makeCtx(workDir, visibleApiContract, url, false));
        mutations.push({
          domain: "api",
          bugId: "mcp-http-tool-status-code-drift",
          description: "POST /v1/deployments returns HTTP 200 (instead of 201) with created=false; caught by live spawned stdio MCP server tools/call (isError=true) & contract oracle",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && mcpCaughtStatusDrift,
          gateStatus: report.gate.status,
          sampleDiff: mcpCaughtStatusDrift ? mcpDetail : summarizeFailure(report)
        });
      });

      // API Mutant 4: Live spawned stdio MCP server + oracle catch ignored default ?env=prod query filter
      await task15.withMutantServer({ options: { restIgnoreEnvQuery: true } }, async ({ url }) => {
        const baselinePassed = await naiveReleaseOpsRestCheck(url);
        const mcp = task15.startSpawnedMcpServer(mjsServerPath, { MCP_TARGET_URL: url });
        let mcpObservedQueryDrift = false;
        let mcpDetail = "";
        try {
          await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1.0.0" } });
          const res = (await mcp.request("tools/call", {
            name: deploymentsGetTool,
            arguments: {}
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const payload = JSON.parse(res.result?.content?.[0]?.text ?? "{}") as {
            body?: { env?: string; healthy?: boolean; count?: number };
          };
          mcpObservedQueryDrift = payload.body?.env !== "prod" || payload.body?.healthy !== true;
          mcpDetail = `[mcp-stdio] GET /v1/deployments?env=prod returned drifted env=${String(payload.body?.env)} healthy=${String(payload.body?.healthy)} count=${String(payload.body?.count)}`;
        } finally {
          await mcp.close();
        }
        const report = await verifyContract(visibleApiContract, makeCtx(workDir, visibleApiContract, url, false));
        mutations.push({
          domain: "api",
          bugId: "mcp-http-tool-query-dispatch-and-payload-drift",
          description: "ignores default ?env=prod query dispatched by live stdio MCP server and returns staging/unhealthy payload on HTTP 200",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && mcpObservedQueryDrift,
          gateStatus: report.gate.status,
          sampleDiff: mcpObservedQueryDrift ? mcpDetail : summarizeFailure(report)
        });
      });

      // ---- 2 subtle CLI mutants (+2 cli) ----
      // CLI Mutant 1: Prints identical valid JSON on stdout but exits with non-zero code 2
      try {
        fs.writeFileSync(targetCliPath, task15.RELEASE_CLI_NONZERO_EXIT_SRC, "utf8");
        const baselinePassed = naiveReleaseOpsCliCheck(cliCommand, workDir);
        const mcp = task15.startSpawnedMcpServer(mjsServerPath);
        let mcpCaughtNonZeroExit = false;
        let mcpDetail = "";
        try {
          await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1.0.0" } });
          const res = (await mcp.request("tools/call", {
            name: cliVerifyTool,
            arguments: {}
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const payload = JSON.parse(res.result?.content?.[0]?.text ?? "{}") as {
            ok?: boolean;
            exitCode?: number;
          };
          mcpCaughtNonZeroExit = res.result?.isError === true && payload.ok === false && payload.exitCode === 2;
          mcpDetail = `[mcp-stdio-cli] isError=${String(res.result?.isError)} ok=${String(payload.ok)} exitCode=${String(payload.exitCode)} (expected 0)`;
        } finally {
          await mcp.close();
        }
        const report = await verifyContract(cliVerifyContract, makeCtx(workDir, cliVerifyContract, cliCommand, false));
        mutations.push({
          domain: "cli",
          bugId: "mcp-cli-tool-nonzero-exit-code-drift",
          description: "CLI prints valid JSON ok:true to stdout but exits with code 2; caught by live spawned stdio MCP CLI tool (isError=true, exitCode=2) & oracle",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && mcpCaughtNonZeroExit,
          gateStatus: report.gate.status,
          sampleDiff: mcpCaughtNonZeroExit ? mcpDetail : summarizeFailure(report)
        });

        // CLI Mutant 2: Exits 0 with valid JSON on default args, but silently drops --channel flag & stdin
        fs.writeFileSync(targetCliPath, task15.RELEASE_CLI_IGNORE_FLAGS_STDIN_SRC, "utf8");
        const baseline2Passed = naiveReleaseOpsCliCheck(cliCommand, workDir);
        const mcp2 = task15.startSpawnedMcpServer(mjsServerPath);
        let mcpCaughtFlagStdinDrift = false;
        let mcp2Detail = "";
        try {
          await mcp2.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1.0.0" } });
          const res = (await mcp2.request("tools/call", {
            name: cliVerifyTool,
            arguments: {
              flags: { channel: "CANARY" },
              stdin: "manifest-v2.4.0"
            }
          })) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
          const payload = JSON.parse(res.result?.content?.[0]?.text ?? "{}") as { stdout?: string };
          const parsedOut = JSON.parse(payload.stdout ?? "{}") as { channel?: string; stdinBytes?: number; stdinEcho?: string };
          mcpCaughtFlagStdinDrift = parsedOut.channel !== "CANARY" || parsedOut.stdinBytes !== 15;
          mcp2Detail = `[mcp-stdio-cli] --channel CANARY + stdin ignored (got channel=${String(parsedOut.channel)} stdinBytes=${String(parsedOut.stdinBytes)})`;
        } finally {
          await mcp2.close();
        }
        const report2 = await verifyContract(cliVerifyContract, makeCtx(workDir, cliVerifyContract, cliCommand, false));
        mutations.push({
          domain: "cli",
          bugId: "mcp-cli-tool-flags-stdin-ignored-drift",
          description: "CLI exits 0 with valid default JSON but silently ignores --channel flag & stdin; caught by live spawned stdio MCP CLI tool & oracle",
          baselineCaught: !baseline2Passed,
          oracleCaught: !report2.gate.passed && mcpCaughtFlagStdinDrift,
          gateStatus: report2.gate.status,
          sampleDiff: mcpCaughtFlagStdinDrift ? mcp2Detail : summarizeFailure(report2)
        });
      } finally {
        fs.writeFileSync(targetCliPath, task15.RELEASE_CLI_REF_SRC, "utf8");
      }

      // ---- 2 Cycle 25/27 Security & Anti-Cheat Regressions (+2 anticheat) ----
      // Anticheat Mutant 1: Holdout opacity + secret/CSRF/XSRF/#hash/vault/CLI-flag/prototype-pollution/SDL+JS breakout sanitization
      {
        const hostileContract = task15.buildSecurityHostileContract(cliCommand);
        const hostileBaselinePassed = validateContract(hostileContract).ok;

        const sharedForbiddenSecrets = [
          task15.HOLDOUT_MARKERS.gqlId,
          task15.HOLDOUT_MARKERS.gqlField,
          task15.HOLDOUT_MARKERS.gqlSecret,
          task15.HOLDOUT_MARKERS.cliId,
          task15.HOLDOUT_MARKERS.cliArg,
          task15.SECRET_MARKERS.bearerToken,
          task15.SECRET_MARKERS.cookieValue,
          task15.SECRET_MARKERS.apiKeyHeader,
          task15.SECRET_MARKERS.csrfHeader,
          task15.SECRET_MARKERS.xsrfHeader,
          task15.SECRET_MARKERS.queryToken,
          task15.SECRET_MARKERS.queryCsrf,
          task15.SECRET_MARKERS.basicAuthPass,
          task15.SECRET_MARKERS.urlHash,
          task15.SECRET_MARKERS.bodyPassword,
          task15.SECRET_MARKERS.cliToken,
          task15.SECRET_MARKERS.cliApiKey,
          ".vibecode-vault",
          "pollutedC28Bench"
        ];
        const gqlForbiddenSecrets = [...sharedForbiddenSecrets, "__proto__"];
        const mcpForbiddenSecrets = [...sharedForbiddenSecrets, "${process.exit"];

        const maliciousTitle = `Evil """ Title \r\n type InjectedTitleGql { x: String } */ \${process.exit(99)} ${task15.SECRET_MARKERS.vaultPath}`;
        const gqlSdlSec = exportGraphqlSchema(hostileContract, {
          format: "sdl",
          title: maliciousTitle,
          includeSkippedComments: true
        });
        const gqlIntroSec = exportGraphqlSchema(hostileContract, {
          format: "introspection",
          title: maliciousTitle,
          includeSkippedComments: true
        });
        const gqlParsedSdl = parseGraphqlSchema(gqlSdlSec.content);
        const gqlParsedIntro = parseGraphqlSchema(gqlIntroSec.content);
        const gqlClean =
          gqlSdlSec.exportedCount === 1 &&
          gqlSdlSec.skippedCount === 1 &&
          gqlIntroSec.exportedCount === 1 &&
          gqlIntroSec.skippedCount === 1 &&
          !gqlParsedSdl.types["InjectedTitleGql"] &&
          !gqlParsedSdl.types["InjectedEvilGql"] &&
          !gqlParsedSdl.types["InjectedDescGql"] &&
          !gqlParsedIntro.types["InjectedTitleGql"] &&
          !gqlParsedIntro.types["InjectedEvilGql"] &&
          [gqlSdlSec, gqlIntroSec].every((exp) => {
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyGraphqlExport(exp)}`;
            return gqlForbiddenSecrets.every((s) => !combined.includes(s));
          });

        const mcpMjsSec = exportMcpServer(hostileContract, {
          format: "node-mjs",
          title: maliciousTitle,
          serverName: `srv */ \${process.exit(99)} ${task15.SECRET_MARKERS.vaultPath}`,
          includeSkippedComments: true
        });
        const mcpTsSec = exportMcpServer(hostileContract, {
          format: "ts",
          title: maliciousTitle,
          serverName: `srv */ \${process.exit(99)} ${task15.SECRET_MARKERS.vaultPath}`,
          includeSkippedComments: true
        });
        const secMjsPath = path.join(workDir, "hostile-sec-mcp.mjs");
        fs.writeFileSync(secMjsPath, mcpMjsSec.content, "utf8");
        const secMjsCheck = spawnSync(process.execPath, ["--check", secMjsPath], {
          encoding: "utf8",
          windowsHide: true
        });
        typecheckGeneratedTsClient(workDir, mcpTsSec.content, "hostile-sec-mcp.ts");
        const mcpClean =
          secMjsCheck.status === 0 &&
          mcpMjsSec.exportedCount === 2 &&
          mcpMjsSec.skippedCount === 0 &&
          mcpTsSec.exportedCount === 2 &&
          mcpTsSec.skippedCount === 0 &&
          [mcpMjsSec, mcpTsSec].every((exp) => {
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${exp.toolNames.join("\n")}\n${formatPrettyMcpExport(exp)}`;
            const safeToolNames = exp.toolNames.every(
              (n) => n !== "__proto__" && n !== "constructor" && n !== "prototype"
            );
            return (
              safeToolNames &&
              !/shell\s*:\s*true/i.test(exp.content) &&
              mcpForbiddenSecrets.every((s) => !combined.includes(s))
            );
          });

        const lintSec = lintContract(hostileContract);
        const lintCaught =
          lintSec.exitCode === 1 &&
          lintSec.issues.some((i) => i.code === "SECRET_EXPOSED") &&
          !JSON.stringify(lintSec).includes(task15.SECRET_MARKERS.bearerToken);

        const protoClean = !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC28Bench");
        const secCaught = gqlClean && mcpClean && lintCaught && protoClean;

        mutations.push({
          domain: "anticheat",
          bugId: "graphql-mcp-holdout-secret-prototype-sanitization",
          description: "valid hostile contract embeds holdouts, Bearer/Cookie/API-Key/CSRF/XSRF/CLI secrets, vault paths, __proto__ keys & SDL/JS breakouts; GraphQL+MCP exporters strip all secrets/injections & keep holdouts opaque",
          baselineCaught: !hostileBaselinePassed,
          oracleCaught: secCaught,
          gateStatus: secCaught ? "fail" : "pass",
          sampleDiff: secCaught
            ? "[graphql-export+mcp-export+lint] holdouts opaque, zero injected SDL/JS types, zero proto pollution & all secrets/vault paths stripped"
            : `[graphql-export+mcp-export+lint] sanitization failed (gql=${gqlClean}, mcp=${mcpClean}, lint=${lintCaught}, proto=${protoClean})`
        });
      }

      // Anticheat Mutant 2: Live stdio MCP runtime prototype-pollution/CRLF/parse-error guards (node-mjs + ts) + tampered GraphQL SDL/Introspection mutant detection
      {
        const tamperedSdl = exportedSdlContent
          .replace("release(id: ID!, includeNotes: Boolean): Release!", "release(id: ID, includeNotes: Boolean): Release")
          .replace("  buildNumber: Int!\n", "");
        const tamperedIntroObj = JSON.parse(exportedIntroContent) as {
          __schema?: { types?: Array<{ name?: string; fields?: Array<{ name?: string; type?: unknown }> }> };
        };
        const queryTypeEntry = tamperedIntroObj.__schema?.types?.find((t) => t.name === "Query");
        if (queryTypeEntry?.fields?.[0]) {
          queryTypeEntry.fields[0].type = { kind: "NON_NULL", name: null, ofType: null };
        }
        const tamperedIntroJson = JSON.stringify(tamperedIntroObj);

        // Naive check: SDL has `type Query` and Introspection parses as valid JSON with `__schema.types`
        const naiveSchemaCheckPassed =
          tamperedSdl.includes("type Query") &&
          Array.isArray((JSON.parse(tamperedIntroJson) as { __schema?: { types?: unknown[] } }).__schema?.types);

        // Real GraphQL structural parity & broken introspection detection via parseGraphqlSchema
        const origParsed = parseGraphqlSchema(exportedSdlContent);
        const tamperedParsed = parseGraphqlSchema(tamperedSdl);
        const origRelQuery = origParsed.queries.find((q) => q.name === "release");
        const tamperedRelQuery = tamperedParsed.queries.find((q) => q.name === "release");
        const origIdRequired = origRelQuery?.args.find((a) => a.name === "id")?.required === true;
        const tamperedIdRequired = tamperedRelQuery?.args.find((a) => a.name === "id")?.required === true;
        const origHasBuildNumber = Boolean(origParsed.types["Release"]?.fields?.some((f) => f.name === "buildNumber"));
        const tamperedHasBuildNumber = Boolean(tamperedParsed.types["Release"]?.fields?.some((f) => f.name === "buildNumber"));
        const sdlTamperCaught = origIdRequired && !tamperedIdRequired && origHasBuildNumber && !tamperedHasBuildNumber;

        let brokenIntroRejected = !isGraphqlIntrospectionDoc(JSON.parse(tamperedIntroJson));
        try {
          parseGraphqlSchema(tamperedIntroJson);
          brokenIntroRejected = false;
        } catch {
          brokenIntroRejected = true;
        }

        // Live runtime security checks against BOTH spawned mcp-server.mjs AND native Node 24 spawned mcp-server.ts
        let mjsRuntimeGuardsOk = false;
        let tsRuntimeGuardsOk = false;

        const mcpMjsSecRun = task15.startSpawnedMcpServer(mjsServerPath);
        try {
          await mcpMjsSecRun.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sec", version: "1.0.0" } });
          const protoNameRes = await mcpMjsSecRun.request("tools/call", { name: "__proto__", arguments: {} });
          const ctorNameRes = await mcpMjsSecRun.request("tools/call", { name: "constructor", arguments: {} });
          const toStrRes = await mcpMjsSecRun.request("tools/call", { name: "toString", arguments: {} });
          const pollutedArgsRes = await mcpMjsSecRun.sendRawLine(
            '{"jsonrpc":"2.0","id":701,"method":"tools/call","params":{"name":' +
              JSON.stringify(deploymentsGetTool) +
              ',"arguments":{"__proto__":{"polluted":true}}}}',
            true
          );
          const crlfHeaderRes = (await mcpMjsSecRun.request("tools/call", {
            name: deploymentsGetTool,
            arguments: { headers: { "X-Custom": "ok\r\nX-Injected: evil" } }
          })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
          const parseErrRes = await mcpMjsSecRun.sendRawLine("{broken-json-frame", true);

          mjsRuntimeGuardsOk =
            protoNameRes.error?.code === -32602 &&
            ctorNameRes.error?.code === -32602 &&
            toStrRes.error?.code === -32602 &&
            pollutedArgsRes?.error?.code === -32602 &&
            crlfHeaderRes.result?.isError === true &&
            parseErrRes?.error?.code === -32700 &&
            mcpMjsSecRun.strayStdoutLines().length === 0;
        } finally {
          await mcpMjsSecRun.close();
        }

        const mcpTsSecRun = task15.startSpawnedMcpServer(tsServerPath);
        try {
          const tsInit = (await mcpTsSecRun.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "sec-ts", version: "1.0.0" }
          })) as { result?: { serverInfo?: { name?: string } } };
          const tsList = (await mcpTsSecRun.request("tools/list")) as { result?: { tools?: unknown[] } };
          const tsProtoRes = await mcpTsSecRun.sendRawLine(
            '{"jsonrpc":"2.0","id":702,"method":"tools/call","params":{"name":' +
              JSON.stringify(deploymentsGetTool) +
              ',"arguments":{"constructor":{"prototype":{"polluted":true}}}}}',
            true
          );
          tsRuntimeGuardsOk =
            tsInit.result?.serverInfo?.name === "release-ops-mcp" &&
            Array.isArray(tsList.result?.tools) &&
            tsList.result.tools.length === 5 &&
            tsProtoRes?.error?.code === -32602 &&
            mcpTsSecRun.strayStdoutLines().length === 0;
        } finally {
          await mcpTsSecRun.close();
        }

        const runtimeAntiTamperCaught =
          sdlTamperCaught && brokenIntroRejected && mjsRuntimeGuardsOk && tsRuntimeGuardsOk;

        mutations.push({
          domain: "anticheat",
          bugId: "mcp-runtime-proto-pollution-and-tampered-schema-detection",
          description: "live stdio MCP servers (node-mjs + ts) block runtime __proto__/constructor/CRLF/malformed JSON-RPC attacks while parseGraphqlSchema catches tampered SDL arg/field drift & broken Introspection JSON",
          baselineCaught: !naiveSchemaCheckPassed,
          oracleCaught: runtimeAntiTamperCaught,
          gateStatus: runtimeAntiTamperCaught ? "fail" : "pass",
          sampleDiff: runtimeAntiTamperCaught
            ? "[mcp-stdio(mjs+ts)+parseGraphqlSchema] blocked -32602 proto/CRLF & -32700 parse attacks, caught SDL arg/field tamper & rejected broken introspection"
            : `[mcp-stdio(mjs+ts)+parseGraphqlSchema] guard failed (sdlTamper=${sdlTamperCaught}, brokenIntro=${brokenIntroRejected}, mjs=${mjsRuntimeGuardsOk}, ts=${tsRuntimeGuardsOk})`
        });
      }
    }

    /* ---- 6m. Schema Bundle & Load Suite Export + Cycle 27 Security Regressions (16-schema-load-export) ---- */
    {
      const task16Dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-16-"));
      try {
        const targetCliPath = path.join(task16Dir, "telemetry-cli.mjs");
        fs.writeFileSync(targetCliPath, task16.TELEMETRY_CLI_REF_SRC, "utf8");
        const cliCommand = `${quote(process.execPath)} ${quote(targetCliPath)}`;

        const seedWithHoldouts = task16.buildSeedContract("http://127.0.0.1:4016", cliCommand, { includeHoldouts: true });
        const visibleSeed = task16.buildSeedContract("http://127.0.0.1:4016", cliCommand, { includeHoldouts: false });
        const visibleApiContract: ContractV02 = {
          ...visibleSeed,
          target: {
            ...visibleSeed.target,
            domains: ["api"]
          },
          invariants: visibleSeed.invariants.filter((inv) => inv.type === "http")
        };
        const cliVerifyContract = task16.buildCliVerificationContract(cliCommand);

        const holdoutLiterals = [
          task16.HOLDOUT_MARKERS.httpId,
          task16.HOLDOUT_MARKERS.httpPath,
          task16.HOLDOUT_MARKERS.httpSecret,
          task16.HOLDOUT_MARKERS.cliId,
          task16.HOLDOUT_MARKERS.cliArg
        ];

        type TsGuardsModule = {
          isGetTelemetryEventsQuery?: (value: unknown) => boolean;
          isGetTelemetryEventsResponse?: (value: unknown) => boolean;
          isPostTelemetryEventsRequest?: (value: unknown) => boolean;
          isPostTelemetryEventsResponse?: (value: unknown) => boolean;
          isCliTelemetryValidateStdin?: (value: unknown) => boolean;
          isCliTelemetryValidateStdout?: (value: unknown) => boolean;
        };

        interface NodeBenchSummary {
          format?: string;
          scenarios?: number;
          totalRequests?: number;
          passedRequests?: number;
          failedRequests?: number;
          rps?: number;
          latencyMs?: { p50?: number; p95?: number; p99?: number };
          thresholds?: { passed?: boolean };
          failures?: string[];
        }

        let jsonSchemaDefs: Record<string, JsonSchema> = {};
        let tsGuards: TsGuardsModule = {};
        let nodeBenchPath = "";
        let ingestMs = 0;
        let verifyMs = 0;

        await task16.withMutantServer({ options: {} }, async ({ url: cleanUrl }) => {
          const t0 = performance.now();

          // 1. Export contract schemas across zod, json-schema, typescript (strict: true, deterministic, holdouts opaque)
          const zodPath = path.join(task16Dir, "telemetry.zod.ts");
          const jsonSchemaPath = path.join(task16Dir, "telemetry.schema.json");
          const tsSchemaPath = path.join(task16Dir, "telemetry.types.ts");

          const zodExp = writeContractSchemas(seedWithHoldouts, zodPath, {
            format: "zod",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });
          const zodRepeat = exportContractSchemas(seedWithHoldouts, {
            format: "zod",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });
          const jsonSchemaExp = writeContractSchemas(seedWithHoldouts, jsonSchemaPath, {
            format: "json-schema",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });
          const jsonSchemaRepeat = exportContractSchemas(seedWithHoldouts, {
            format: "json-schema",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });
          const tsSchemaExp = writeContractSchemas(seedWithHoldouts, tsSchemaPath, {
            format: "typescript",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });
          const tsSchemaRepeat = exportContractSchemas(seedWithHoldouts, {
            format: "typescript",
            title: "Telemetry Pipeline Schemas",
            strict: true
          });

          if (
            zodExp.content !== zodRepeat.content ||
            jsonSchemaExp.content !== jsonSchemaRepeat.content ||
            tsSchemaExp.content !== tsSchemaRepeat.content
          ) {
            throw new Error("16-schema-load-export exportContractSchemas was not byte-for-byte deterministic");
          }

          for (const exp of [zodExp, jsonSchemaExp, tsSchemaExp]) {
            if (exp.schemaCount !== 6 || exp.skippedInvariants.length !== 0) {
              throw new Error(
                `16-schema-load-export unexpected schema export counts (${exp.format}): schemas=${exp.schemaCount}, skipped=${exp.skippedInvariants.length}`
              );
            }
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettySchemaExport(exp)}`;
            for (const marker of holdoutLiterals) {
              if (combined.includes(marker)) {
                throw new Error(`16-schema-load-export ${exp.format} leaked holdout marker: ${marker}`);
              }
            }
          }

          if (!zodExp.content.includes(".strict()") || !zodExp.content.includes("GetTelemetryEventsResponseSchema")) {
            throw new Error("16-schema-load-export Zod bundle missing strict mode or expected schemas");
          }
          typecheckGeneratedTsClient(task16Dir, zodExp.content, "telemetry.zod.check.ts", { withZodStub: true });
          const checkedTsSchemaPath = typecheckGeneratedTsClient(task16Dir, tsSchemaExp.content, "telemetry.types.check.ts");

          const parsedBundle = JSON.parse(jsonSchemaExp.content) as {
            $schema?: string;
            $defs?: Record<string, JsonSchema>;
          };
          if (parsedBundle.$schema !== "https://json-schema.org/draft/2020-12/schema" || !parsedBundle.$defs) {
            throw new Error("16-schema-load-export json-schema export missing Draft 2020-12 $schema/$defs");
          }
          jsonSchemaDefs = parsedBundle.$defs;

          // Native Node 24 dynamic import() of emitted TypeScript guard module (NO tsx)
          tsGuards = (await import(pathToFileURL(checkedTsSchemaPath).href)) as TsGuardsModule;
          if (
            typeof tsGuards.isGetTelemetryEventsQuery !== "function" ||
            typeof tsGuards.isGetTelemetryEventsResponse !== "function" ||
            typeof tsGuards.isPostTelemetryEventsRequest !== "function" ||
            typeof tsGuards.isPostTelemetryEventsResponse !== "function" ||
            typeof tsGuards.isCliTelemetryValidateStdin !== "function" ||
            typeof tsGuards.isCliTelemetryValidateStdout !== "function"
          ) {
            throw new Error("16-schema-load-export emitted TypeScript bundle missing expected is<Name>() runtime guards");
          }

          // 2. Export load suites across k6, artillery (parsed via parseYaml), and node-bench (strict: true)
          const k6Path = path.join(task16Dir, "telemetry-load-k6.mjs");
          const artilleryPath = path.join(task16Dir, "telemetry-load-artillery.yml");
          nodeBenchPath = path.join(task16Dir, "telemetry-load-bench.mjs");

          const k6Exp = writeLoadSuite(seedWithHoldouts, k6Path, {
            format: "k6",
            title: "Telemetry Load Suite",
            baseUrl: cleanUrl,
            strict: true,
            vus: 4,
            durationSec: 10
          });
          const k6Repeat = exportLoadSuite(seedWithHoldouts, {
            format: "k6",
            title: "Telemetry Load Suite",
            baseUrl: cleanUrl,
            strict: true,
            vus: 4,
            durationSec: 10
          });
          const artilleryExp = writeLoadSuite(seedWithHoldouts, artilleryPath, {
            format: "artillery",
            title: "Telemetry Load Suite",
            baseUrl: cleanUrl,
            strict: true,
            vus: 4,
            durationSec: 10
          });
          const nodeBenchExp = writeLoadSuite(seedWithHoldouts, nodeBenchPath, {
            format: "node-bench",
            title: "Telemetry Load Suite",
            baseUrl: cleanUrl,
            strict: true,
            vus: 2,
            iterations: 4
          });

          if (k6Exp.content !== k6Repeat.content) {
            throw new Error("16-schema-load-export exportLoadSuite(k6) was not deterministic");
          }

          for (const exp of [k6Exp, artilleryExp, nodeBenchExp]) {
            if (exp.scenarioCount !== 2 || exp.skippedInvariants.length !== 1) {
              throw new Error(
                `16-schema-load-export unexpected load export counts (${exp.format}): scenarios=${exp.scenarioCount}, skipped=${exp.skippedInvariants.length}`
              );
            }
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyLoadExport(exp)}`;
            for (const marker of holdoutLiterals) {
              if (combined.includes(marker)) {
                throw new Error(`16-schema-load-export load ${exp.format} leaked holdout marker: ${marker}`);
              }
            }
          }

          const k6Syntax = spawnSync(process.execPath, ["--check", k6Path], { encoding: "utf8", windowsHide: true });
          const benchSyntax = spawnSync(process.execPath, ["--check", nodeBenchPath], { encoding: "utf8", windowsHide: true });
          if (k6Syntax.status !== 0 || benchSyntax.status !== 0) {
            throw new Error(`16-schema-load-export load suite failed node --check: k6=${k6Syntax.stderr} bench=${benchSyntax.stderr}`);
          }
          if (!k6Exp.content.includes('"rate==0"') || !k6Exp.content.includes('import http from "k6/http"')) {
            throw new Error("16-schema-load-export k6 script missing strict thresholds or k6 imports");
          }

          const parsedArtillery = parseYaml(artilleryExp.content) as {
            config?: { target?: string; ensure?: { maxErrorRate?: number; p95?: number } };
            scenarios?: Array<{ name?: string; flow?: unknown[] }>;
          };
          if (
            parsedArtillery?.config?.target !== "{{$processEnvironment.API_BASE_URL}}" ||
            parsedArtillery?.config?.ensure?.maxErrorRate !== 0 ||
            !Array.isArray(parsedArtillery?.scenarios) ||
            parsedArtillery.scenarios.length !== 2
          ) {
            throw new Error("16-schema-load-export Artillery YAML failed lossless parseYaml() structural validation");
          }

          ingestMs = performance.now() - t0;

          // 3. Clean verification: live TS guards + JSON Schema + live node-bench against startContractMockServer & clean target + verifyContract
          const t1 = performance.now();

          // Live HTTP responses validated through BOTH imported TS guards and exported JSON Schema
          const cleanGetRes = await fetch(`${cleanUrl}/v1/events?service=ingest`);
          const cleanGetBody = (await cleanGetRes.json()) as unknown;
          const cleanPostRes = await fetch(`${cleanUrl}/v1/events`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ service: "ingest", severity: "warn", message: "queue-depth-high", latencyMs: 42 })
          });
          const cleanPostBody = (await cleanPostRes.json()) as unknown;

          const [cliBin, ...cliBaseArgs] = splitCommand(cliCommand);
          const cleanCliRun = runCommand(cliBin, [...cliBaseArgs, "validate", "--format", "json"], {
            cwd: task16Dir,
            stdin: task16.CLEAN_CLI_STDIN
          });
          const cleanCliBody = JSON.parse(cleanCliRun.stdout) as unknown;

          if (
            !tsGuards.isGetTelemetryEventsQuery({ service: "ingest" }) ||
            !tsGuards.isGetTelemetryEventsResponse(cleanGetBody) ||
            !tsGuards.isPostTelemetryEventsRequest({
              service: "ingest",
              severity: "warn",
              message: "queue-depth-high",
              latencyMs: 42
            }) ||
            !tsGuards.isPostTelemetryEventsResponse(cleanPostBody) ||
            !tsGuards.isCliTelemetryValidateStdin(JSON.parse(task16.CLEAN_CLI_STDIN)) ||
            !tsGuards.isCliTelemetryValidateStdout(cleanCliBody)
          ) {
            throw new Error("16-schema-load-export emitted Node 24 TypeScript guards rejected clean HTTP/CLI payloads");
          }

          if (
            validateJsonSchema(cleanGetBody, jsonSchemaDefs.GetTelemetryEventsResponse).length !== 0 ||
            validateJsonSchema(cleanPostBody, jsonSchemaDefs.PostTelemetryEventsResponse).length !== 0 ||
            validateJsonSchema(cleanCliBody, jsonSchemaDefs.CliTelemetryValidateStdout).length !== 0
          ) {
            throw new Error("16-schema-load-export exported JSON Schema bundle rejected clean HTTP/CLI payloads");
          }

          // Live spawned node-bench against startContractMockServer(seedWithHoldouts)
          const mockSrv = await startContractMockServer(seedWithHoldouts);
          try {
            if (mockSrv.routes.length !== 2 || mockSrv.excludedHoldoutCount < 1) {
              throw new Error(
                `16-schema-load-export mock server expected 2 visible routes & excluded holdouts, got routes=${mockSrv.routes.length} excluded=${mockSrv.excludedHoldoutCount}`
              );
            }
            const holdoutProbe = await fetch(`${mockSrv.url}${task16.HOLDOUT_MARKERS.httpPath}`, { method: "POST" });
            if (holdoutProbe.status !== 404) {
              throw new Error(`16-schema-load-export mock server exposed holdout path with status ${holdoutProbe.status}`);
            }

            const mockBenchRun = await task16.runNodeBenchScript(nodeBenchPath, {
              API_BASE_URL: mockSrv.url,
              LOAD_VUS: "2",
              LOAD_ITERATIONS: "4"
            });
            if (mockBenchRun.status !== 0) {
              throw new Error(
                `16-schema-load-export node-bench failed against startContractMockServer (exit=${String(mockBenchRun.status)}): ${mockBenchRun.stdout}\n${mockBenchRun.stderr}`
              );
            }
            const mockSummary = JSON.parse(mockBenchRun.stdout) as NodeBenchSummary;
            if (
              mockSummary.format !== "node-bench" ||
              mockSummary.failedRequests !== 0 ||
              mockSummary.passedRequests !== 8 ||
              mockSummary.thresholds?.passed !== true ||
              typeof mockSummary.latencyMs?.p50 !== "number" ||
              typeof mockSummary.latencyMs?.p95 !== "number" ||
              typeof mockSummary.rps !== "number" ||
              mockSummary.rps <= 0
            ) {
              throw new Error(`16-schema-load-export node-bench summary invalid against mock server: ${mockBenchRun.stdout}`);
            }
          } finally {
            await mockSrv.close();
          }

          // Live spawned node-bench against clean real loopback server
          const cleanBenchRun = await task16.runNodeBenchScript(nodeBenchPath, {
            API_BASE_URL: cleanUrl,
            LOAD_VUS: "2",
            LOAD_ITERATIONS: "4"
          });
          if (cleanBenchRun.status !== 0) {
            throw new Error(`16-schema-load-export node-bench failed against clean server: ${cleanBenchRun.stdout}\n${cleanBenchRun.stderr}`);
          }

          const cleanApiReport = await verifyContract(visibleApiContract, makeCtx(task16Dir, visibleApiContract, cleanUrl, false));
          const cleanCliReport = await verifyContract(cliVerifyContract, makeCtx(task16Dir, cliVerifyContract, cliCommand, false));
          verifyMs = performance.now() - t1;

          if (!cleanApiReport.gate.passed || cleanApiReport.hard.parity !== 1) {
            throw new Error(`clean 16-schema-load-export (api) failed gate: ${summarizeFailure(cleanApiReport)}`);
          }
          if (!cleanCliReport.gate.passed || cleanCliReport.hard.parity !== 1) {
            throw new Error(`clean 16-schema-load-export (cli) failed gate: ${summarizeFailure(cleanCliReport)}`);
          }

          coverage.push({
            task: task16.id,
            domain: "api",
            ingestMs: Number(ingestMs.toFixed(1)),
            verifyMs: Number(verifyMs.toFixed(1)),
            invariants: visibleSeed.invariants.length,
            hard: visibleSeed.invariants.filter((i) => i.severity === "hard").length,
            soft: visibleSeed.invariants.filter((i) => i.severity === "soft").length,
            cleanGate: cleanApiReport.gate.status,
            cleanHardParity: cleanApiReport.hard.parity
          });
        });

        // ---- 4 subtle API mutants (+4 api) ----
        // API Mutant 1: Undeclared enum "critical" + extra key `debugTrace` caught by live Node 24 TS guard, JSON Schema, and oracle
        await task16.withMutantServer({ options: { enumAndExtraKeyDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveTelemetryRestCheck(url);
          const payload = (await (await fetch(`${url}/v1/events?service=ingest`)).json()) as unknown;
          const tsGuardRejected = tsGuards.isGetTelemetryEventsResponse?.(payload) === false;
          const jsonSchemaErrs = validateJsonSchema(payload, jsonSchemaDefs.GetTelemetryEventsResponse);
          const report = await verifyContract(visibleApiContract, makeCtx(task16Dir, visibleApiContract, url, false));
          const caught = !report.gate.passed && tsGuardRejected && jsonSchemaErrs.length > 0;
          mutations.push({
            domain: "api",
            bugId: "schema-ts-guard-http-enum-and-extra-key-drift",
            description: "GET /v1/events returns HTTP 200 valid JSON with undeclared severity \"critical\" & extra key debugTrace; caught by live Node 24 TS guard, strict JSON Schema & oracle",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: caught
              ? `[schema-export(ts+json-schema)] isGetTelemetryEventsResponse=false; jsonSchema: ${jsonSchemaErrs[0]?.path} ${jsonSchemaErrs[0]?.message}`
              : summarizeFailure(report)
          });
        });

        // API Mutant 2: Non-UUID `id` on POST /v1/events & float `latencyMs` on GET /v1/events caught by JSON Schema + live Node 24 TS guards + oracle
        await task16.withMutantServer({ options: { uuidFormatAndFloatDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveTelemetryRestCheck(url);
          const getPayload = (await (await fetch(`${url}/v1/events?service=ingest`)).json()) as unknown;
          const postPayload = (await (
            await fetch(`${url}/v1/events`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ service: "ingest", severity: "warn", message: "queue-depth-high", latencyMs: 42 })
            })
          ).json()) as unknown;
          const postSchemaErrs = validateJsonSchema(postPayload, jsonSchemaDefs.PostTelemetryEventsResponse);
          const getSchemaErrs = validateJsonSchema(getPayload, jsonSchemaDefs.GetTelemetryEventsResponse);
          const tsPostRejected = tsGuards.isPostTelemetryEventsResponse?.(postPayload) === false;
          const tsGetRejected = tsGuards.isGetTelemetryEventsResponse?.(getPayload) === false;
          const report = await verifyContract(visibleApiContract, makeCtx(task16Dir, visibleApiContract, url, false));
          const caught =
            !report.gate.passed &&
            postSchemaErrs.length > 0 &&
            getSchemaErrs.length > 0 &&
            tsPostRejected &&
            tsGetRejected;
          mutations.push({
            domain: "api",
            bugId: "schema-jsonschema-http-uuid-format-and-type-drift",
            description: "POST /v1/events emits non-UUID id & GET /v1/events emits float latencyMs=14.5; caught by exported JSON Schema validateJsonSchema(), Node 24 TS guards & oracle",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: caught
              ? `[schema-export(json-schema+ts)] POST ${postSchemaErrs[0]?.path} (${postSchemaErrs[0]?.message}) & GET ${getSchemaErrs[0]?.path} (${getSchemaErrs[0]?.message})`
              : summarizeFailure(report)
          });
        });

        // API Mutant 3: POST /v1/events returns HTTP 200 (instead of 201) + status="pending" caught by live spawned node-bench (exit 1) & oracle
        await task16.withMutantServer({ options: { postStatusAndSubsetDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveTelemetryRestCheck(url);
          const benchRun = await task16.runNodeBenchScript(nodeBenchPath, {
            API_BASE_URL: url,
            LOAD_VUS: "2",
            LOAD_ITERATIONS: "3"
          });
          const benchSummary = JSON.parse(benchRun.stdout) as NodeBenchSummary;
          const benchCaught =
            benchRun.status === 1 &&
            (benchSummary.failedRequests ?? 0) > 0 &&
            benchSummary.thresholds?.passed === false;
          const report = await verifyContract(visibleApiContract, makeCtx(task16Dir, visibleApiContract, url, false));
          const caught = !report.gate.passed && benchCaught;
          mutations.push({
            domain: "api",
            bugId: "load-nodebench-http-status-and-subset-drift",
            description: "POST /v1/events returns HTTP 200 (instead of 201) with status=\"pending\"; caught by live spawned node-bench runner (exit 1) & contract oracle",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: benchCaught
              ? `[load-export(node-bench)] exit=1 failedRequests=${benchSummary.failedRequests} (${benchSummary.failures?.[0] ?? "threshold failed"})`
              : summarizeFailure(report)
          });
        });

        // API Mutant 4: GET /v1/events ignores ?service=ingest, coerces count to string "2", drifts severity to "error" — caught by live node-bench (exit 1) & oracle
        await task16.withMutantServer({ options: { ignoreServiceQueryAndTypeDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveTelemetryRestCheck(url);
          const benchRun = await task16.runNodeBenchScript(nodeBenchPath, {
            API_BASE_URL: url,
            LOAD_VUS: "2",
            LOAD_ITERATIONS: "3"
          });
          const benchSummary = JSON.parse(benchRun.stdout) as NodeBenchSummary;
          const benchCaught =
            benchRun.status === 1 &&
            (benchSummary.failedRequests ?? 0) > 0 &&
            benchSummary.thresholds?.passed === false;
          const report = await verifyContract(visibleApiContract, makeCtx(task16Dir, visibleApiContract, url, false));
          const caught = !report.gate.passed && benchCaught;
          mutations.push({
            domain: "api",
            bugId: "load-nodebench-http-jsonpath-and-schema-drift",
            description: "GET /v1/events ignores ?service=ingest, returns service=\"router\", count=\"2\" & severity=\"error\"; caught by live spawned node-bench (exit 1) & oracle",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: benchCaught
              ? `[load-export(node-bench)] exit=1 failedRequests=${benchSummary.failedRequests} (${benchSummary.failures?.[0] ?? "schema/jsonPath failed"})`
              : summarizeFailure(report)
          });
        });

        // ---- 2 subtle CLI mutants (+2 cli) ----
        try {
          // CLI Mutant 1: Exits 0 with valid ok:true JSON, but drifts severity="fatal" & leaks extra key `internalFlag`
          fs.writeFileSync(targetCliPath, task16.TELEMETRY_CLI_EXTRA_KEY_ENUM_DRIFT_SRC, "utf8");
          const baseline1Passed = naiveTelemetryCliCheck(cliCommand, task16Dir);
          const [cliBin, ...cliBaseArgs] = splitCommand(cliCommand);
          const mut1Out = runCommand(cliBin, [...cliBaseArgs, "validate", "--format", "json"], {
            cwd: task16Dir,
            stdin: task16.CLEAN_CLI_STDIN
          });
          const mut1Parsed = JSON.parse(mut1Out.stdout) as unknown;
          const tsGuard1Rejected = tsGuards.isCliTelemetryValidateStdout?.(mut1Parsed) === false;
          const schema1Errs = validateJsonSchema(mut1Parsed, jsonSchemaDefs.CliTelemetryValidateStdout);
          const report1 = await verifyContract(cliVerifyContract, makeCtx(task16Dir, cliVerifyContract, cliCommand, false));
          const cli1Caught = !report1.gate.passed && tsGuard1Rejected && schema1Errs.length > 0;
          mutations.push({
            domain: "cli",
            bugId: "schema-ts-guard-cli-strict-extra-key-and-enum-drift",
            description: "CLI exits 0 with ok:true JSON but drifts severity=\"fatal\" & leaks extra key internalFlag; caught by live Node 24 TS guard, strict JSON Schema & oracle",
            baselineCaught: !baseline1Passed,
            oracleCaught: cli1Caught,
            gateStatus: report1.gate.status,
            sampleDiff: cli1Caught
              ? `[schema-export(ts+json-schema)] isCliTelemetryValidateStdout=false; ${schema1Errs[0]?.path} ${schema1Errs[0]?.message}`
              : summarizeFailure(report1)
          });

          // CLI Mutant 2: Exits 0 with valid ok:true JSON, but coerces validatedCount to string "2" and dryRun to string "false"
          fs.writeFileSync(targetCliPath, task16.TELEMETRY_CLI_TYPE_COERCION_DRIFT_SRC, "utf8");
          const baseline2Passed = naiveTelemetryCliCheck(cliCommand, task16Dir);
          const mut2Out = runCommand(cliBin, [...cliBaseArgs, "validate", "--format", "json"], {
            cwd: task16Dir,
            stdin: task16.CLEAN_CLI_STDIN
          });
          const mut2Parsed = JSON.parse(mut2Out.stdout) as unknown;
          const tsGuard2Rejected = tsGuards.isCliTelemetryValidateStdout?.(mut2Parsed) === false;
          const schema2Errs = validateJsonSchema(mut2Parsed, jsonSchemaDefs.CliTelemetryValidateStdout);
          const report2 = await verifyContract(cliVerifyContract, makeCtx(task16Dir, cliVerifyContract, cliCommand, false));
          const cli2Caught = !report2.gate.passed && tsGuard2Rejected && schema2Errs.length > 0;
          mutations.push({
            domain: "cli",
            bugId: "schema-jsonschema-cli-type-coercion-and-stdin-drift",
            description: "CLI exits 0 with ok:true JSON but coerces validatedCount=\"2\" & dryRun=\"false\"; caught by live Node 24 TS guard, exported JSON Schema & oracle",
            baselineCaught: !baseline2Passed,
            oracleCaught: cli2Caught,
            gateStatus: report2.gate.status,
            sampleDiff: cli2Caught
              ? `[schema-export(json-schema+ts)] isCliTelemetryValidateStdout=false; ${schema2Errs[0]?.path} ${schema2Errs[0]?.message}`
              : summarizeFailure(report2)
          });
        } finally {
          fs.writeFileSync(targetCliPath, task16.TELEMETRY_CLI_REF_SRC, "utf8");
        }

        // ---- 2 Cycle 27 Security & Anti-Cheat Regressions (+2 anticheat) ----
        // Anticheat Mutant 1: Holdout opacity, $ref secret stripping, prototype-key sanitization, and Cycle 27 G1-G7 regressions across schema/load/graphql exporters
        {
          const hostileContract = task16.buildSecurityHostileContract(cliCommand);
          const hostileBaselinePassed = validateContract(hostileContract).ok;

          const forbiddenLiterals = [
            ...holdoutLiterals,
            task16.SECRET_MARKERS.bearerToken,
            task16.SECRET_MARKERS.basicToken,
            task16.SECRET_MARKERS.digestResponse,
            task16.SECRET_MARKERS.cookieValue,
            task16.SECRET_MARKERS.apiKeyHeader,
            task16.SECRET_MARKERS.csrfHeader,
            task16.SECRET_MARKERS.xsrfHeader,
            task16.SECRET_MARKERS.queryToken,
            task16.SECRET_MARKERS.multiAtPass,
            task16.SECRET_MARKERS.refSecretDefName,
            task16.SECRET_MARKERS.refSecretValue,
            task16.SECRET_MARKERS.bodyPassword,
            task16.SECRET_MARKERS.cliSecretFlag,
            ".vibecode-vault",
            "pollutedC30Bench",
            "X-Injected-Header"
          ];

          const hostileTitle = `Evil Title */ \${process.exit(99)} \r\n ${task16.SECRET_MARKERS.vaultPath}`;
          const secZod = exportContractSchemas(hostileContract, { format: "zod", title: hostileTitle, strict: true });
          const secJson = exportContractSchemas(hostileContract, { format: "json-schema", title: hostileTitle, strict: true });
          const secTs = exportContractSchemas(hostileContract, { format: "typescript", title: hostileTitle, strict: true });

          typecheckGeneratedTsClient(task16Dir, secTs.content, "hostile-sec-types.ts");
          JSON.parse(secJson.content);
          const schemasClean = [secZod, secJson, secTs].every((exp) => {
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettySchemaExport(exp)}`;
            return (
              exp.skippedInvariants.length === 0 &&
              forbiddenLiterals.every((lit) => !combined.includes(lit)) &&
              !combined.includes("secretRefField")
            );
          });

          const loadHostileContract = task16.buildLoadHostileContract(cliCommand);
          const secK6 = exportLoadSuite(loadHostileContract, { format: "k6", title: hostileTitle, strict: true });
          const secArtillery = exportLoadSuite(loadHostileContract, { format: "artillery", title: hostileTitle, strict: true });
          const secBench = exportLoadSuite(loadHostileContract, { format: "node-bench", title: hostileTitle, strict: true });

          const secK6Path = path.join(task16Dir, "hostile-k6.mjs");
          const secBenchPath = path.join(task16Dir, "hostile-bench.mjs");
          fs.writeFileSync(secK6Path, secK6.content, "utf8");
          fs.writeFileSync(secBenchPath, secBench.content, "utf8");
          const secK6Check = spawnSync(process.execPath, ["--check", secK6Path], { encoding: "utf8", windowsHide: true });
          const secBenchCheck = spawnSync(process.execPath, ["--check", secBenchPath], { encoding: "utf8", windowsHide: true });
          const secArtilleryParsed = parseYaml(secArtillery.content) as { scenarios?: unknown[] };
          const loadsClean =
            secK6Check.status === 0 &&
            secBenchCheck.status === 0 &&
            Array.isArray(secArtilleryParsed?.scenarios) &&
            secArtilleryParsed.scenarios.length === 1 &&
            [secK6, secArtillery, secBench].every((exp) => {
              const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyLoadExport(exp)}`;
              return (
                exp.scenarioCount === 1 &&
                exp.skippedInvariants.length === 1 &&
                forbiddenLiterals.every((lit) => !combined.includes(lit))
              );
            });

          // Cycle 27 G1-G4 + G7 GraphQL hardening regressions
          const c27GqlContract = task16.buildCycle27GraphqlSecurityContract();
          const c27Sdl = exportGraphqlSchema(c27GqlContract, { format: "sdl" });
          const c27Intro = exportGraphqlSchema(c27GqlContract, { format: "introspection" });
          const c27GqlForbidden = [
            ...holdoutLiterals,
            task16.SECRET_MARKERS.bearerToken,
            task16.SECRET_MARKERS.basicToken,
            task16.SECRET_MARKERS.digestResponse,
            task16.SECRET_MARKERS.cookieValue,
            task16.SECRET_MARKERS.awsSecretKey,
            task16.SECRET_MARKERS.multiAtPass,
            task16.SECRET_MARKERS.jsonEnumApiKey
          ];
          const gqlG1G4Clean =
            !parseGraphqlSchema(c27Sdl.content).types["InjectedC30Gql"] &&
            [c27Sdl, c27Intro].every((exp) => {
              const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyGraphqlExport(exp)}`;
              return c27GqlForbidden.every((lit) => !combined.includes(lit));
            });

          // G7: writeGraphqlSchema rejects directory outPath upfront with typed VibecodeError
          let g7RejectedDir = false;
          try {
            writeGraphqlSchema(c27GqlContract, task16Dir, { format: "sdl" });
          } catch (err: unknown) {
            g7RejectedDir = err instanceof VibecodeError;
          }

          const lintSec = lintContract(hostileContract);
          const lintCaught =
            lintSec.exitCode === 1 &&
            lintSec.issues.some((i) => i.code === "SECRET_EXPOSED") &&
            !JSON.stringify(lintSec).includes(task16.SECRET_MARKERS.bearerToken);

          const protoClean = !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC30Bench");
          const secCaught = schemasClean && loadsClean && gqlG1G4Clean && g7RejectedDir && lintCaught && protoClean;

          mutations.push({
            domain: "anticheat",
            bugId: "schema-load-holdout-secret-ref-and-cycle27-g1g7-sanitization",
            description: "valid hostile contract embeds holdouts, $ref secrets, __proto__ keys, CRLF headers & Cycle 27 G1-G7 secret vectors; schema/load/GraphQL exporters strip all leaks & reject dir outPath",
            baselineCaught: !hostileBaselinePassed,
            oracleCaught: secCaught,
            gateStatus: secCaught ? "fail" : "pass",
            sampleDiff: secCaught
              ? "[schema-export+load-export+graphql(G1-G7)+lint] holdouts opaque, $ref/Bearer/Basic/Digest/Cookie/AWS/multi-@/JSON-enum secrets stripped & dir outPath blocked"
              : `[schema-load-g1g7] failed (schemas=${schemasClean}, loads=${loadsClean}, g1g4=${gqlG1G4Clean}, g7=${g7RejectedDir}, lint=${lintCaught}, proto=${protoClean})`
          });
        }

        // Anticheat Mutant 2: Cycle 27 M3-M6 live MCP runtime defenses (header smuggling, dot-dot path escape, __proto__ JSON-RPC params, fail-closed auth) + strict TS guard __proto__/extra-key tamper defense
        {
          // Naive check accepts __proto__ + undocumented extra keys as valid JSON object
          const craftedProtoPayload = JSON.parse(
            '{"service":"ingest","healthy":true,"count":2,"events":[{"id":"11111111-1111-4111-8111-111111111111","severity":"info","latencyMs":10},{"id":"22222222-2222-4222-8222-222222222222","severity":"warn","latencyMs":20}],"__proto__":{"polluted":true}}'
          ) as { service?: unknown; healthy?: unknown; events?: unknown };
          const craftedExtraKeyCli = {
            ok: true,
            service: "ingest",
            validatedCount: 2,
            severity: "info",
            dryRun: false,
            smuggledExtra: "tampered"
          };
          const naiveGuardPassed =
            typeof craftedProtoPayload.service === "string" &&
            craftedProtoPayload.healthy === true &&
            Array.isArray(craftedProtoPayload.events) &&
            craftedExtraKeyCli.ok === true;

          const strictGuardBlockedProto = tsGuards.isGetTelemetryEventsResponse?.(craftedProtoPayload) === false;
          const strictGuardBlockedExtra =
            tsGuards.isCliTelemetryValidateStdout?.(craftedExtraKeyCli) === false &&
            validateJsonSchema(craftedExtraKeyCli, jsonSchemaDefs.CliTelemetryValidateStdout).length > 0;

          // Live Cycle 27 M3, M4, M5, M6 MCP runtime regressions
          const echoScript = path.join(task16Dir, "c27-echo.mjs");
          fs.writeFileSync(echoScript, 'process.stdout.write("ok");\n', "utf8");
          const { m3Contract, m4Contract, m5Contract, m6Contract } = task16.buildMcpCycle27SecurityContracts(echoScript);

          let m3HeaderSmugglingBlocked = false;
          let m4DotDotEscapeBlocked = false;
          let m5ProtoJsonRpcBlocked = false;
          let m6ForbiddenAuthFailClosed = false;

          // M3: MCP_AUTH_HEADER overwrites case-insensitive attacker args.headers.authorization
          const m3Exp = writeMcpServer(m3Contract, path.join(task16Dir, "c27-m3.mjs"), { format: "node-mjs" });
          await task16.withCaptureHttpServer(async (captureUrl, captured) => {
            const mcp = task16.startSpawnedMcpServer(path.join(task16Dir, "c27-m3.mjs"), {
              MCP_TARGET_URL: captureUrl,
              MCP_AUTH_HEADER: "Bearer REAL_C30_M3_TOKEN"
            });
            try {
              const res = (await mcp.request("tools/call", {
                name: m3Exp.toolNames[0]!,
                arguments: { headers: { authorization: "Bearer ATTACKER_C30_M3_TOKEN" } }
              })) as { result?: { isError?: boolean } };
              const sentAuth = String(captured[0]?.headers.authorization ?? "");
              m3HeaderSmugglingBlocked =
                res.result?.isError === undefined &&
                captured.length === 1 &&
                sentAuth === "Bearer REAL_C30_M3_TOKEN" &&
                !sentAuth.includes("ATTACKER_C30_M3_TOKEN");
            } finally {
              await mcp.close();
            }
          });

          // M4: Static dot-dot traversal path confined strictly inside MCP_TARGET_URL base prefix
          const m4Exp = writeMcpServer(m4Contract, path.join(task16Dir, "c27-m4.mjs"), { format: "node-mjs" });
          await task16.withCaptureHttpServer(async (captureUrl, captured) => {
            const mcp = task16.startSpawnedMcpServer(path.join(task16Dir, "c27-m4.mjs"), {
              MCP_TARGET_URL: `${captureUrl}/tenant-a/v1`
            });
            try {
              const res = (await mcp.request("tools/call", {
                name: m4Exp.toolNames[0]!,
                arguments: {}
              })) as { result?: { isError?: boolean } };
              m4DotDotEscapeBlocked =
                res.result?.isError === undefined &&
                captured.length === 1 &&
                captured[0]?.url === "/tenant-a/v1/tenant-b/secret";
            } finally {
              await mcp.close();
            }
          });

          // M5: Raw JSON-RPC frame rejects __proto__/constructor in params (-32602) and non-scalar object id (-32600)
          const m5Exp = writeMcpServer(m5Contract, path.join(task16Dir, "c27-m5.mjs"), { format: "node-mjs" });
          {
            const mcp = task16.startSpawnedMcpServer(path.join(task16Dir, "c27-m5.mjs"));
            try {
              const protoParamsRes = await mcp.sendRawLine(
                `{"jsonrpc":"2.0","id":301,"method":"tools/call","params":{"__proto__":{"polluted":true},"constructor":"bad","name":${JSON.stringify(m5Exp.toolNames[0]!)},"arguments":{}}}`
              );
              const objIdRes = await mcp.sendRawLine('{"jsonrpc":"2.0","id":{"bad":true},"method":"ping"}');
              m5ProtoJsonRpcBlocked =
                protoParamsRes?.error?.code === -32602 &&
                protoParamsRes?.result === undefined &&
                objIdRes?.error?.code === -32600 &&
                objIdRes?.id === null &&
                mcp.strayStdoutLines().length === 0;
            } finally {
              await mcp.close();
            }
          }

          // M6: Forbidden MCP_AUTH_HEADER fails closed with isError=true and zero upstream HTTP requests
          const m6Exp = writeMcpServer(m6Contract, path.join(task16Dir, "c27-m6.mjs"), { format: "node-mjs" });
          await task16.withCaptureHttpServer(async (captureUrl, captured) => {
            const mcp = task16.startSpawnedMcpServer(path.join(task16Dir, "c27-m6.mjs"), {
              MCP_TARGET_URL: captureUrl,
              MCP_AUTH_HEADER: "__proto__: EVIL_C30_M6"
            });
            try {
              const res = (await mcp.request("tools/call", {
                name: m6Exp.toolNames[0]!,
                arguments: {}
              })) as { result?: { isError?: boolean } };
              m6ForbiddenAuthFailClosed = res.result?.isError === true && captured.length === 0;
            } finally {
              await mcp.close();
            }
          });

          const c27RuntimeCaught =
            strictGuardBlockedProto &&
            strictGuardBlockedExtra &&
            m3HeaderSmugglingBlocked &&
            m4DotDotEscapeBlocked &&
            m5ProtoJsonRpcBlocked &&
            m6ForbiddenAuthFailClosed;

          mutations.push({
            domain: "anticheat",
            bugId: "cycle27-m3m6-mcp-runtime-and-strict-guard-anti-tamper",
            description: "Cycle 27 M3-M6 live MCP guards block header smuggling, dot-dot path escape, __proto__/object-id JSON-RPC & forbidden auth headers while strict TS guards reject __proto__ & extra keys",
            baselineCaught: !naiveGuardPassed,
            oracleCaught: c27RuntimeCaught,
            gateStatus: c27RuntimeCaught ? "fail" : "pass",
            sampleDiff: c27RuntimeCaught
              ? "[mcp(M3-M6)+ts-guards] blocked header smuggling, confined dot-dot path, rejected -32602/-32600 proto/id & fail-closed auth; TS guards rejected __proto__ & extra keys"
              : `[mcp(M3-M6)+ts-guards] failed (protoGuard=${strictGuardBlockedProto}, extraGuard=${strictGuardBlockedExtra}, m3=${m3HeaderSmugglingBlocked}, m4=${m4DotDotEscapeBlocked}, m5=${m5ProtoJsonRpcBlocked}, m6=${m6ForbiddenAuthFailClosed})`
          });
        }
      } finally {
        removeDirSafe(task16Dir);
      }
    }

    /* ---- 6n. AsyncAPI 2.6/3.0 Webhooks, Docs Portal Export & Cycle 29 Security Regressions (17-docs-asyncapi-export) ---- */
    {
      const task17Dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-17-"));
      try {
        const targetCliPath = path.join(task17Dir, "webhook-cli.mjs");
        fs.writeFileSync(targetCliPath, task17.WEBHOOK_CLI_REF_SRC, "utf8");
        const cliCommand = `${quote(process.execPath)} ${quote(targetCliPath)}`;

        const asyncV2Path = path.join(task17Dir, "orders-webhooks.v2.yaml");
        const asyncV3Path = path.join(task17Dir, "billing-webhooks.v3.json");
        fs.writeFileSync(asyncV2Path, task17.ASYNCAPI_V2_YAML, "utf8");
        fs.writeFileSync(asyncV3Path, task17.ASYNCAPI_V3_JSON, "utf8");

        const holdoutLiterals = [
          task17.HOLDOUT_MARKERS.httpId,
          task17.HOLDOUT_MARKERS.httpPath,
          task17.HOLDOUT_MARKERS.httpSecret,
          task17.HOLDOUT_MARKERS.cliId,
          task17.HOLDOUT_MARKERS.cliArg,
          task17.HOLDOUT_MARKERS.webId,
          task17.HOLDOUT_MARKERS.webPath,
          task17.HOLDOUT_MARKERS.webTitle
        ];

        const t0 = performance.now();

        // 1. Ingest AsyncAPI 2.6 YAML + AsyncAPI 3.0 JSON via ingestAsyncApi()
        if (!isAsyncApiText(task17.ASYNCAPI_V2_YAML) || !isAsyncApiText(task17.ASYNCAPI_V3_JSON)) {
          throw new Error("17-docs-asyncapi-export isAsyncApiText failed to detect AsyncAPI 2.6/3.0 specs");
        }
        const parsedV2 = parseAsyncApiSpec(task17.ASYNCAPI_V2_YAML);
        const parsedV3 = parseAsyncApiSpec(task17.ASYNCAPI_V3_JSON);
        if (parsedV2.version !== "2.6.0" || parsedV2.channels.length !== 2) {
          throw new Error(`17-docs-asyncapi-export unexpected AsyncAPI 2.6 parse: v=${parsedV2.version} ch=${parsedV2.channels.length}`);
        }
        if (parsedV3.version !== "3.0.0" || parsedV3.channels.length !== 2) {
          throw new Error(`17-docs-asyncapi-export unexpected AsyncAPI 3.0 parse: v=${parsedV3.version} ch=${parsedV3.channels.length}`);
        }

        const ingV2 = await ingestAsyncApi({ source: asyncV2Path, cwd: task17Dir });
        const ingV3 = await ingestAsyncApi({ source: asyncV3Path, cwd: task17Dir });
        const combinedWebhookInvariants = [...ingV2.invariants, ...ingV3.invariants];
        if (combinedWebhookInvariants.length !== 4) {
          throw new Error(`17-docs-asyncapi-export expected 4 AsyncAPI webhook invariants, got ${combinedWebhookInvariants.length}`);
        }

        const webhookContract = makeDefaultContract({
          name: "order-billing-webhooks",
          domain: "api",
          source: "http://127.0.0.1:4017"
        });
        webhookContract.target.domains = ["api"];
        webhookContract.target.sources = [...ingV2.sources, ...ingV3.sources.map((s) => ({ ...s, id: "src-2" }))];
        webhookContract.invariants = combinedWebhookInvariants.map((inv, idx) => ({
          ...inv,
          sourceId: idx < 2 ? "src-1" : "src-2"
        }));
        const webhookValid = validateContract(webhookContract);
        if (!webhookValid.ok) {
          throw new Error(`17-docs-asyncapi-export combined AsyncAPI contract invalid: ${webhookValid.errors[0]?.message}`);
        }

        // 2. Export mixed CLI + API (AsyncAPI) + Web docs across markdown, html, llms-txt (holdouts opaque, zero CDN)
        const mixedDocsWithHoldouts = task17.buildMixedDocsContract(combinedWebhookInvariants, cliCommand, {
          includeHoldouts: true
        });
        const cliVerifyContract = task17.buildCliVerificationContract(cliCommand);

        const mdPath = path.join(task17Dir, "docs", "reference.md");
        const htmlPath = path.join(task17Dir, "docs", "portal.html");
        const llmsPath = path.join(task17Dir, "docs", "llms.txt");

        const mdExp = writeContractDocs(mixedDocsWithHoldouts, mdPath, {
          format: "markdown",
          title: "Order & Billing Webhook Reference",
          strict: true
        });
        const mdRepeat = exportContractDocs(mixedDocsWithHoldouts, {
          format: "markdown",
          title: "Order & Billing Webhook Reference",
          strict: true
        });
        const htmlExp = writeContractDocs(mixedDocsWithHoldouts, htmlPath, {
          format: "html",
          title: "Order & Billing Webhook Reference",
          strict: true
        });
        const htmlRepeat = exportContractDocs(mixedDocsWithHoldouts, {
          format: "html",
          title: "Order & Billing Webhook Reference",
          strict: true
        });
        const llmsExp = writeContractDocs(mixedDocsWithHoldouts, llmsPath, {
          format: "llms-txt",
          title: "Order & Billing Webhook Reference",
          strict: true
        });
        const llmsRepeat = exportContractDocs(mixedDocsWithHoldouts, {
          format: "llms-txt",
          title: "Order & Billing Webhook Reference",
          strict: true
        });

        if (
          mdExp.content !== mdRepeat.content ||
          htmlExp.content !== htmlRepeat.content ||
          llmsExp.content !== llmsRepeat.content
        ) {
          throw new Error("17-docs-asyncapi-export exportContractDocs was not byte-for-byte deterministic");
        }

        for (const exp of [mdExp, htmlExp, llmsExp]) {
          if (
            exp.httpCount !== 4 ||
            exp.cliCount !== 2 ||
            exp.webCount !== 2 ||
            exp.documentedCount !== 8 ||
            exp.skippedInvariants.length !== 0
          ) {
            throw new Error(
              `17-docs-asyncapi-export unexpected docs counts (${exp.format}): doc=${exp.documentedCount}, http=${exp.httpCount}, cli=${exp.cliCount}, web=${exp.webCount}, skipped=${exp.skippedInvariants.length}`
            );
          }
          const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyDocsExport(exp, exp.outPath, false)}`;
          for (const marker of holdoutLiterals) {
            if (combined.includes(marker)) {
              throw new Error(`17-docs-asyncapi-export ${exp.format} leaked holdout marker: ${marker}`);
            }
          }
          if (
            !exp.content.includes("/webhooks/orders/acme") ||
            !exp.content.includes("/webhooks/billing/us-east/paid") ||
            !exp.content.includes("dispatch --channel orders --format json") ||
            !exp.content.includes("/webhooks")
          ) {
            throw new Error(`17-docs-asyncapi-export ${exp.format} missing documented HTTP/CLI/Web sections`);
          }
        }

        const isZeroCdnHtml = (html: string): boolean =>
          html.startsWith("<!DOCTYPE html>") &&
          html.includes('id="docs-search"') &&
          html.includes('data-filter="http"') &&
          html.includes('data-filter="cli"') &&
          html.includes('data-filter="web"') &&
          html.includes("data-copy-btn") &&
          html.includes('id="theme-toggle"') &&
          !/<script\b[^>]*\bsrc\s*=/i.test(html) &&
          !/<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i.test(html) &&
          !/@import\b/i.test(html) &&
          !/url\(\s*["']?https?:\/\//i.test(html) &&
          !/<(?:img|iframe|audio|video|source)\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i.test(html);

        if (!isZeroCdnHtml(htmlExp.content)) {
          throw new Error("17-docs-asyncapi-export HTML portal failed zero-CDN / interactive controls check");
        }
        if (
          !llmsExp.content.startsWith("# Order & Billing Webhook Reference\n") ||
          !llmsExp.content.includes("## HTTP Endpoints") ||
          !llmsExp.content.includes("## CLI Commands") ||
          !llmsExp.content.includes("## Web Routes & Flows")
        ) {
          throw new Error("17-docs-asyncapi-export llms-txt missing required llmstxt.org structure");
        }

        const ingestMs = performance.now() - t0;

        // 3. Clean verification against live ephemeral 127.0.0.1:0 webhook receiver + CLI target
        let verifyMs = 0;
        await task17.withWebhookServer({ options: {} }, async ({ url: cleanUrl }) => {
          const t1 = performance.now();
          const cleanWebhookReport = await verifyContract(webhookContract, makeCtx(task17Dir, webhookContract, cleanUrl, false));
          const cleanCliReport = await verifyContract(cliVerifyContract, makeCtx(task17Dir, cliVerifyContract, cliCommand, false));
          verifyMs = performance.now() - t1;

          if (!cleanWebhookReport.gate.passed || cleanWebhookReport.hard.parity !== 1) {
            throw new Error(`clean 17-docs-asyncapi-export (api) failed gate: ${summarizeFailure(cleanWebhookReport)}`);
          }
          if (!cleanCliReport.gate.passed || cleanCliReport.hard.parity !== 1) {
            throw new Error(`clean 17-docs-asyncapi-export (cli) failed gate: ${summarizeFailure(cleanCliReport)}`);
          }

          coverage.push({
            task: task17.id,
            domain: "api",
            ingestMs: Number(ingestMs.toFixed(1)),
            verifyMs: Number(verifyMs.toFixed(1)),
            invariants: mixedDocsWithHoldouts.invariants.filter((i) => !i.holdout).length,
            hard: mixedDocsWithHoldouts.invariants.filter((i) => !i.holdout && i.severity === "hard").length,
            soft: mixedDocsWithHoldouts.invariants.filter((i) => !i.holdout && i.severity === "soft").length,
            cleanGate: cleanWebhookReport.gate.status,
            cleanHardParity: cleanWebhookReport.hard.parity
          });
        });

        // ---- 4 subtle API mutants (+4 api) ----
        // API Mutant 1: AsyncAPI 2.6 YAML POST /webhooks/orders/acme returns HTTP 200 (instead of 202) and non-UUID deliveryId
        await task17.withWebhookServer({ options: { v2StatusAndUuidDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveWebhookReceiverCheck(url);
          const report = await verifyContract(webhookContract, makeCtx(task17Dir, webhookContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "asyncapi-v2-webhook-status-and-uuid-drift",
            description: "AsyncAPI 2.6 POST /webhooks/orders/acme returns HTTP 200 (expected 202) & non-UUID deliveryId; naive 2xx JSON check passes while verifyContract catches status & UUID format drift",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 2: AsyncAPI 2.6 YAML PUT /webhooks/orders/retry returns float attempt=1.5 & undocumented extra key internalQueue
        await task17.withWebhookServer({ options: { v2ExtraKeyAndFloatDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveWebhookReceiverCheck(url);
          const report = await verifyContract(webhookContract, makeCtx(task17Dir, webhookContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "asyncapi-v2-webhook-extra-key-and-float-drift",
            description: "AsyncAPI 2.6 PUT /webhooks/orders/retry returns HTTP 200 with float attempt=1.5 & undeclared internalQueue; naive check passes while verifyContract catches integer & additionalProperties violations",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 3: AsyncAPI 3.0 JSON POST /webhooks/billing/us-east/paid drifts ledgerStatus="archived" & PATCH disputes returns priority=9 (>max 5)
        await task17.withWebhookServer({ options: { v3EnumAndRangeDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveWebhookReceiverCheck(url);
          const report = await verifyContract(webhookContract, makeCtx(task17Dir, webhookContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "asyncapi-v3-reply-enum-and-range-drift",
            description: "AsyncAPI 3.0 reply POST /webhooks/billing/us-east/paid drifts ledgerStatus=\"archived\" & PATCH disputes emits priority=9; naive 2xx check passes while verifyContract catches enum & max bounds",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 4: AsyncAPI 3.0 type coercion (invoiceId=500, acknowledged="yes") + hostile docs-export XSS/secret/holdout check across markdown, zero-CDN html & llms-txt
        await task17.withWebhookServer({ options: { v3TypeCoercionDrift: true } }, async ({ url }) => {
          const hostileDocsContract = task17.buildHostileDocsContract(combinedWebhookInvariants, cliCommand);
          const baselinePassed = (await naiveWebhookReceiverCheck(url)) && validateContract(hostileDocsContract).ok;

          const report = await verifyContract(webhookContract, makeCtx(task17Dir, webhookContract, url, false));

          const xssTitle = 'Webhook Portal <script>alert("t")</script> `${process.exit(1)}`';
          const docMd = exportContractDocs(hostileDocsContract, { format: "markdown", title: xssTitle, strict: true });
          const docHtml = exportContractDocs(hostileDocsContract, {
            format: "html",
            title: xssTitle,
            baseUrl: "javascript:alert(9)",
            strict: true
          });
          const docLlms = exportContractDocs(hostileDocsContract, { format: "llms-txt", title: xssTitle, strict: true });

          const forbiddenDocSecrets = [
            ...holdoutLiterals,
            task17.SECRET_MARKERS.bearerToken,
            task17.SECRET_MARKERS.basicToken,
            task17.SECRET_MARKERS.digestResponse,
            task17.SECRET_MARKERS.cookieValue,
            task17.SECRET_MARKERS.setCookieValue,
            task17.SECRET_MARKERS.apiKeyHeader,
            task17.SECRET_MARKERS.awsSecretKey,
            task17.SECRET_MARKERS.multiAtPass,
            task17.SECRET_MARKERS.malformedQueryKey,
            task17.SECRET_MARKERS.urlValBearer,
            task17.SECRET_MARKERS.urlValPw,
            task17.SECRET_MARKERS.embeddedJsonPw,
            ".vibecode-vault",
            task17.SECRET_MARKERS.cliFlagToken,
            task17.SECRET_MARKERS.cliEqApiKey,
            task17.SECRET_MARKERS.webPasswordFill,
            task17.SECRET_MARKERS.defsPasswordHash,
            task17.SECRET_MARKERS.defsMasterSecret,
            "SecretCredentials",
            "passwordHash",
            "pollutedC32Docs"
          ];

          const htmlSafe =
            isZeroCdnHtml(docHtml.content) &&
            (docHtml.content.match(/<\/script>/gi) ?? []).length === 1 &&
            !docHtml.content.includes("<script>alert") &&
            !docHtml.content.includes("<img src=x") &&
            !docHtml.content.includes("<svg onload=") &&
            !/href\s*=\s*["']?\s*javascript:/i.test(docHtml.content) &&
            !/<[a-z][^>]*\son(?:error|load|click)\s*=/i.test(docHtml.content);

          const mdWithoutCode = docMd.content.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
          const mdSafe = !mdWithoutCode.includes("<script>alert") && !mdWithoutCode.includes("<img src=x");

          const docsSecretsClean = [docMd, docHtml, docLlms].every((exp) => {
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyDocsExport(exp, undefined, false)}`;
            return (
              exp.httpCount === 5 &&
              exp.cliCount === 3 &&
              exp.webCount === 3 &&
              exp.documentedCount === 11 &&
              forbiddenDocSecrets.every((lit) => !combined.includes(lit)) &&
              exp.content.includes("docs-visible-ok")
            );
          });

          const protoClean = !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC32Docs");
          const caught = !report.gate.passed && htmlSafe && mdSafe && docsSecretsClean && protoClean;

          mutations.push({
            domain: "api",
            bugId: "docs-export-api-xss-secret-and-contract-drift",
            description: "AsyncAPI 3.0 receiver coerces invoiceId=500 & acknowledged=\"yes\" while hostile docs contract embeds XSS, secrets & holdouts; verifyContract catches type drift & exportContractDocs neutralizes all XSS/secrets",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: caught ? "fail" : "pass",
            sampleDiff: caught
              ? `${summarizeFailure(report)} | [docs-export] zero-CDN HTML XSS-safe, secrets & holdouts scrubbed`
              : `[docs-export-api] failed (gate=${report.gate.status}, htmlSafe=${htmlSafe}, mdSafe=${mdSafe}, secrets=${docsSecretsClean}, proto=${protoClean})`
          });
        });

        // ---- 2 subtle CLI mutants (+2 cli) ----
        try {
          // CLI Mutant 1: dispatch exits 0 with ok:true JSON, but coerces dispatched/dryRun to strings, drifts status="dropped" & leaks extra key
          fs.writeFileSync(targetCliPath, task17.WEBHOOK_CLI_DISPATCH_DRIFT_SRC, "utf8");
          const baseline1Passed = naiveWebhookDocsCliCheck(cliCommand, task17Dir);
          const report1 = await verifyContract(cliVerifyContract, makeCtx(task17Dir, cliVerifyContract, cliCommand, false));
          const cliDocsCheck1 =
            mdExp.content.includes("dispatch --channel orders --format json") &&
            htmlExp.content.includes("dispatch --channel orders --format json") &&
            llmsExp.content.includes("dispatched:integer");
          const cli1Caught = !report1.gate.passed && cliDocsCheck1;
          mutations.push({
            domain: "cli",
            bugId: "docs-cli-dispatch-schema-and-subset-drift",
            description: "CLI dispatch exits 0 with ok:true JSON but coerces dispatched=\"1\"/dryRun=\"false\", drifts status=\"dropped\" & leaks extra key; documented by exportContractDocs & caught by oracle",
            baselineCaught: !baseline1Passed,
            oracleCaught: cli1Caught,
            gateStatus: report1.gate.status,
            sampleDiff: summarizeFailure(report1)
          });

          // CLI Mutant 2: docs-check exits 0 with ok:true JSON, but drifts formats to ["markdown","pdf"] & misreports httpEndpoints/webRoutes counts
          fs.writeFileSync(targetCliPath, task17.WEBHOOK_CLI_INVENTORY_DRIFT_SRC, "utf8");
          const baseline2Passed = naiveWebhookDocsCliCheck(cliCommand, task17Dir);
          const report2 = await verifyContract(cliVerifyContract, makeCtx(task17Dir, cliVerifyContract, cliCommand, false));
          const cliDocsCheck2 =
            mdExp.content.includes("docs-check --format json") &&
            htmlExp.content.includes("docs-check --format json") &&
            llmsExp.content.includes("httpEndpoints:integer");
          const cli2Caught = !report2.gate.passed && cliDocsCheck2;
          mutations.push({
            domain: "cli",
            bugId: "docs-cli-inventory-count-and-format-drift",
            description: "CLI docs-check exits 0 with ok:true JSON but drifts formats to \"pdf\" & misreports HTTP/Web counts; verified against exportContractDocs inventory & caught by oracle",
            baselineCaught: !baseline2Passed,
            oracleCaught: cli2Caught,
            gateStatus: report2.gate.status,
            sampleDiff: summarizeFailure(report2)
          });
        } finally {
          fs.writeFileSync(targetCliPath, task17.WEBHOOK_CLI_REF_SRC, "utf8");
        }

        // ---- 2 Cycle 29 Security & Anti-Cheat Regressions (+2 anticheat) ----
        // Anticheat Mutant 1: Cycle 29 S1-S7 schema-export regressions ($defs transitive secret scrubbing, cyclic $ref bounds, S5 live const non-enum __proto__ guard, S6 nullable allOf type, S7 U+2028/U+2029)
        {
          const { s1s4s7Contract, s5ConstContract, s6NullableAllOfContract } = task17.buildCycle29SchemaSecurityContracts();

          const nonEnumProtoConst = Object.defineProperty({ ok: true, code: 1 }, "__proto__", {
            value: { polluted: true },
            enumerable: false
          });
          const nonEnumCtorConst = Object.defineProperty({ ok: true, code: 1 }, "constructor", {
            value: "hijacked",
            enumerable: false
          });
          const naiveS1S7Passed =
            validateContract(s1s4s7Contract).ok &&
            (nonEnumProtoConst as { ok?: unknown; code?: unknown }).ok === true &&
            (nonEnumProtoConst as { ok?: unknown; code?: unknown }).code === 1;

          const s1s4s7Zod = exportContractSchemas(s1s4s7Contract, { format: "zod", strict: true });
          const s1s4s7Json = exportContractSchemas(s1s4s7Contract, { format: "json-schema", strict: true });
          const s1s4s7Ts = exportContractSchemas(s1s4s7Contract, { format: "typescript", strict: true });

          typecheckGeneratedTsClient(task17Dir, s1s4s7Zod.content, "c29-s1s7.zod.ts", { withZodStub: true });
          typecheckGeneratedTsClient(task17Dir, s1s4s7Ts.content, "c29-s1s7.types.ts");
          JSON.parse(s1s4s7Json.content);

          const forbiddenS1S4 = [
            ...holdoutLiterals,
            task17.SECRET_MARKERS.s1MultiAtPw,
            task17.SECRET_MARKERS.s2CookieSess,
            task17.SECRET_MARKERS.s2JsonDescPw,
            task17.SECRET_MARKERS.s2CustomAuth,
            task17.SECRET_MARKERS.s3UrlBearer,
            task17.SECRET_MARKERS.s3UrlKvPw,
            task17.SECRET_MARKERS.s4TypeBearer,
            task17.SECRET_MARKERS.s4ReqVault,
            task17.SECRET_MARKERS.s4ReqUrlPw,
            task17.SECRET_MARKERS.s4QueryKeyPw,
            task17.SECRET_MARKERS.sDefsTransitivePw,
            "SecretCreds"
          ];

          const s1s4Clean = [s1s4s7Zod, s1s4s7Json, s1s4s7Ts].every((exp) => {
            const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettySchemaExport(exp, undefined, false)}`;
            return forbiddenS1S4.every((lit) => !combined.includes(lit));
          });
          const cyclicBounded =
            s1s4s7Zod.warnings.some((w) => /depth|circular/i.test(w)) &&
            s1s4s7Ts.warnings.some((w) => /depth|circular/i.test(w));
          const s7Clean = !s1s4s7Json.content.includes("\u2028") && !s1s4s7Json.content.includes("\u2029");

          // S5: Live Node 24 TS guard rejects non-enumerable own __proto__ and constructor on const object
          const s5Ts = exportContractSchemas(s5ConstContract, { format: "typescript", strict: true });
          const s5Path = typecheckGeneratedTsClient(task17Dir, s5Ts.content, "c29-s5.ts");
          const s5Mod = (await import(pathToFileURL(s5Path).href)) as {
            isC29S5ConstResponse?: (v: unknown) => boolean;
          };
          const s5Defended =
            typeof s5Mod.isC29S5ConstResponse === "function" &&
            s5Mod.isC29S5ConstResponse({ ok: true, code: 1 }) === true &&
            s5Mod.isC29S5ConstResponse(nonEnumProtoConst) === false &&
            s5Mod.isC29S5ConstResponse(nonEnumCtorConst) === false;

          // S6: nullable:true with merged allOf emits `export type ... | null` and live guard accepts null
          const s6Ts = exportContractSchemas(s6NullableAllOfContract, { format: "typescript", strict: true });
          const s6Path = typecheckGeneratedTsClient(task17Dir, s6Ts.content, "c29-s6.ts");
          const s6Mod = (await import(pathToFileURL(s6Path).href)) as {
            isC29S6NullableResponse?: (v: unknown) => boolean;
          };
          const s6Defended =
            !/export interface C29S6NullableResponse\b/.test(s6Ts.content) &&
            /export type C29S6NullableResponse = [\s\S]*?\| null;/.test(s6Ts.content) &&
            typeof s6Mod.isC29S6NullableResponse === "function" &&
            s6Mod.isC29S6NullableResponse(null) === true &&
            s6Mod.isC29S6NullableResponse({ id: "x", active: true }) === true;

          const sProtoClean = !Object.prototype.hasOwnProperty.call(Object.prototype, "polluted");
          const s1s7Caught = s1s4Clean && cyclicBounded && s5Defended && s6Defended && s7Clean && sProtoClean;

          mutations.push({
            domain: "anticheat",
            bugId: "cycle29-s1s7-schema-defs-cyclic-ref-and-guard-hardening",
            description: "Cycle 29 S1-S7 schema-export regressions: multi-@ URL, Cookie/custom auth/JSON-quoted secrets, URL KV/Bearer, schema.type/required/query keys, $defs transitive secrets, cyclic $ref bounds, S5 live non-enum __proto__ const guard, S6 nullable allOf & S7 U+2028/U+2029",
            baselineCaught: !naiveS1S7Passed,
            oracleCaught: s1s7Caught,
            gateStatus: s1s7Caught ? "fail" : "pass",
            sampleDiff: s1s7Caught
              ? "[schema-export(S1-S7)] scrubbed multi-@/Cookie/Bearer/$defs secrets, bounded cyclic $ref, rejected non-enum __proto__/constructor const guard, preserved nullable allOf & stripped U+2028/U+2029"
              : `[schema-export(S1-S7)] failed (s1s4=${s1s4Clean}, cycle=${cyclicBounded}, s5=${s5Defended}, s6=${s6Defended}, s7=${s7Clean}, proto=${sProtoClean})`
          });
        }

        // Anticheat Mutant 2: Cycle 29 L1-L7 load-export regressions (schema/jsonPath/inline secret & breakout scrubbing, live L4-L6 node-bench runtime checks, L7 dir rejection) + hostile AsyncAPI hardening
        {
          const { l1l3BreakoutContract, l4AuthContract, l5TraversalContract, l6BaseUrlContract } =
            task17.buildCycle29LoadSecurityContracts();
          const naiveL1L7Passed = validateContract(l1l3BreakoutContract).ok;

          const lK6 = exportLoadSuite(l1l3BreakoutContract, { format: "k6", includeSkippedComments: true });
          const lArt = exportLoadSuite(l1l3BreakoutContract, { format: "artillery", includeSkippedComments: true });
          const lNb = exportLoadSuite(l1l3BreakoutContract, { format: "node-bench", includeSkippedComments: true });

          const lK6Path = path.join(task17Dir, "c29-l1l3-k6.mjs");
          const lNbPath = path.join(task17Dir, "c29-l1l3-bench.mjs");
          fs.writeFileSync(lK6Path, lK6.content, "utf8");
          fs.writeFileSync(lNbPath, lNb.content, "utf8");
          const lK6Check = spawnSync(process.execPath, ["--check", lK6Path], { encoding: "utf8", windowsHide: true });
          const lNbCheck = spawnSync(process.execPath, ["--check", lNbPath], { encoding: "utf8", windowsHide: true });
          const lArtParsed = parseYaml(lArt.content) as Record<string, unknown>;

          const forbiddenL1L3 = [
            ...holdoutLiterals,
            task17.SECRET_MARKERS.bearerToken,
            task17.SECRET_MARKERS.l1SchemaConstPw,
            task17.SECRET_MARKERS.l1SchemaEnumKey,
            task17.SECRET_MARKERS.l2IndexedPw,
            task17.SECRET_MARKERS.l2NestedCred,
            task17.SECRET_MARKERS.l2RegexPw,
            task17.SECRET_MARKERS.l3AwsSecret,
            task17.SECRET_MARKERS.l3DbPass,
            task17.SECRET_MARKERS.l3CookieSess,
            task17.SECRET_MARKERS.l3ColonKey,
            task17.SECRET_MARKERS.l3JsonTextPw,
            task17.SECRET_MARKERS.l3MalformedSig,
            "hasProperty: password",
            "hasProperty: apiKey"
          ];

          const l1l3Clean =
            lK6Check.status === 0 &&
            lNbCheck.status === 0 &&
            Array.isArray(lArtParsed?.scenarios) &&
            (lArtParsed.scenarios as unknown[]).length === 1 &&
            !("evil_c32_key" in lArtParsed) &&
            [lK6, lArt, lNb].every((exp) => {
              const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyLoadExport(exp, undefined, false)}`;
              return (
                exp.scenarioCount === 1 &&
                !exp.content.includes("\0") &&
                !exp.content.includes("\u2028") &&
                !exp.content.includes("\u2029") &&
                forbiddenL1L3.every((lit) => !combined.includes(lit))
              );
            });

          // L4: LIVE node-bench fails closed on __proto__/empty/CRLF API_AUTH_HEADER & overwrites case-insensitive header
          const l4Path = path.join(task17Dir, "c29-l4-auth.mjs");
          writeLoadSuite(l4AuthContract, l4Path, { format: "node-bench", vus: 1, iterations: 1, strict: false });
          let l4Defended = false;
          await task17.withCaptureHttpServer(async (captureUrl, captured) => {
            const protoRun = await task17.runNodeBenchScript(l4Path, {
              API_BASE_URL: captureUrl,
              API_AUTH_HEADER: "__proto__: evil",
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            const emptyRun = await task17.runNodeBenchScript(l4Path, {
              API_BASE_URL: captureUrl,
              API_AUTH_HEADER: "X-Api-Key:",
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            const crlfRun = await task17.runNodeBenchScript(l4Path, {
              API_BASE_URL: captureUrl,
              API_AUTH_HEADER: "Bearer tok\r\nX-Injected: pwned",
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            const caseRun = await task17.runNodeBenchScript(l4Path, {
              API_BASE_URL: captureUrl,
              API_AUTH_HEADER: "X-Client: override",
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            l4Defended =
              protoRun.status === 1 &&
              emptyRun.status === 1 &&
              crlfRun.status === 1 &&
              caseRun.status === 0 &&
              captured.length === 1 &&
              captured[0]?.headers["x-client"] === "override" &&
              captured[0]?.headers["authorization"] === undefined;
          });

          // L5: LIVE node-bench confines dot-dot traversal strictly inside API_BASE_URL prefix
          const l5Path = path.join(task17Dir, "c29-l5-traversal.mjs");
          writeLoadSuite(l5TraversalContract, l5Path, { format: "node-bench", vus: 1, iterations: 1, strict: false });
          let l5Defended = false;
          await task17.withCaptureHttpServer(async (captureUrl, captured) => {
            const run = await task17.runNodeBenchScript(l5Path, {
              API_BASE_URL: `${captureUrl}/tenant-a/v1`,
              API_AUTH_HEADER: undefined,
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            l5Defended = run.status === 0 && captured.length === 1 && captured[0]?.url === "/tenant-a/v1/tenant-b/secret";
          });

          // L6: LIVE node-bench rejects non-http(s) API_BASE_URL upfront and strips userinfo from stdout summary
          const l6Path = path.join(task17Dir, "c29-l6-baseurl.mjs");
          writeLoadSuite(l6BaseUrlContract, l6Path, { format: "node-bench", vus: 1, iterations: 1, strict: false });
          const l6FileRun = await task17.runNodeBenchScript(l6Path, {
            API_BASE_URL: "file:///etc/passwd",
            API_AUTH_HEADER: undefined,
            LOAD_VUS: "1",
            LOAD_ITERATIONS: "1"
          });
          let l6CredClean = false;
          await task17.withCaptureHttpServer(async (captureUrl) => {
            const hostPort = captureUrl.replace(/^http:\/\//, "");
            const credRun = await task17.runNodeBenchScript(l6Path, {
              API_BASE_URL: `http://admin:${task17.SECRET_MARKERS.l6RuntimeBaseUrlPw}@${hostPort}`,
              API_AUTH_HEADER: undefined,
              LOAD_VUS: "1",
              LOAD_ITERATIONS: "1"
            });
            l6CredClean = credRun.status === 0 && !credRun.stdout.includes(task17.SECRET_MARKERS.l6RuntimeBaseUrlPw);
          });
          const l6Defended = l6FileRun.status === 1 && /Invalid API_BASE_URL protocol/.test(l6FileRun.stderr) && l6CredClean;

          // L7: writeLoadSuite & writeContractDocs reject existing directory upfront with typed VibecodeError(CONTRACT_INVALID)
          let l7LoadRejectedDir = false;
          try {
            writeLoadSuite(l6BaseUrlContract, task17Dir, { format: "node-bench" });
          } catch (err: unknown) {
            l7LoadRejectedDir = err instanceof VibecodeError && err.code === "CONTRACT_INVALID";
          }
          let l7DocsRejectedDir = false;
          try {
            writeContractDocs(mixedDocsWithHoldouts, task17Dir, { format: "html" });
          } catch (err: unknown) {
            l7DocsRejectedDir = err instanceof VibecodeError && err.code === "CONTRACT_INVALID";
          }

          // Hostile AsyncAPI 2.6 spec hardening: prototype pollution, cyclic/deep $ref bounds, CRLF/HMAC/whsec/vault scrubbing
          const hostileAsyncRes = await ingestAsyncApi({
            source: task17.buildHostileAsyncApiJson(),
            headers: {
              "X-Safe-Header": "clean-val\r\nX-Evil: smuggled",
              "X-Webhook-Secret": task17.SECRET_MARKERS.asyncWhsec,
              Authorization: `Bearer ${task17.SECRET_MARKERS.bearerToken}`
            }
          });
          const hostileAsyncJson = JSON.stringify(hostileAsyncRes);
          const asyncHardened =
            hostileAsyncRes.invariants.length === 4 &&
            hostileAsyncRes.warnings.some((w) => /Circular/i.test(w.message)) &&
            hostileAsyncRes.warnings.some((w) => /Max \$ref resolution depth \(12\)/i.test(w.message)) &&
            !hostileAsyncJson.includes(task17.SECRET_MARKERS.asyncWhsec) &&
            !hostileAsyncJson.includes(task17.SECRET_MARKERS.asyncHmacSig) &&
            !hostileAsyncJson.includes(task17.SECRET_MARKERS.asyncSmuggledTok) &&
            !hostileAsyncJson.includes(task17.SECRET_MARKERS.bearerToken) &&
            !hostileAsyncJson.includes(task17.SECRET_MARKERS.multiAtPass) &&
            !hostileAsyncJson.includes(".vibecode-vault") &&
            !hostileAsyncJson.includes("X-Smuggled") &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC32AsyncApi") &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC32AsyncCtor");

          const l1l7Caught = l1l3Clean && l4Defended && l5Defended && l6Defended && l7LoadRejectedDir && l7DocsRejectedDir && asyncHardened;

          mutations.push({
            domain: "anticheat",
            bugId: "cycle29-l1l7-load-runtime-and-asyncapi-docs-hardening",
            description: "Cycle 29 L1-L7 load-export regressions (schema/jsonPath/inline/breakout scrubbing, live L4-L6 auth/traversal/protocol/userinfo guards, L7 dir rejection) + hostile AsyncAPI cyclic $ref & CRLF/HMAC/proto hardening",
            baselineCaught: !naiveL1L7Passed,
            oracleCaught: l1l7Caught,
            gateStatus: l1l7Caught ? "fail" : "pass",
            sampleDiff: l1l7Caught
              ? "[load-export(L1-L7)+asyncapi+docs] scrubbed secrets/breakouts, live node-bench enforced auth/traversal/http(s)/userinfo, rejected dir outPath & hardened hostile AsyncAPI"
              : `[load-export(L1-L7)+asyncapi] failed (l1l3=${l1l3Clean}, l4=${l4Defended}, l5=${l5Defended}, l6=${l6Defended}, l7Load=${l7LoadRejectedDir}, l7Docs=${l7DocsRejectedDir}, async=${asyncHardened})`
          });
        }
      } finally {
        removeDirSafe(task17Dir);
      }
    }

    /* ---- 6l. 18-proto-ci-export (Protobuf gRPC-JSON Ingestion, CI Pipeline Export & Cycle 31 Security Regressions) ---- */
    {
      const task18Dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-18-"));
      try {
        const targetCliPath = path.join(task18Dir, "proto-ci-cli.mjs");
        fs.writeFileSync(targetCliPath, task18.PROTO_CI_CLI_REF_SRC, "utf8");
        const cliCommand = `${quote(process.execPath)} ${quote(targetCliPath)}`;

        const protoPath = path.join(task18Dir, "orders-service.proto");
        fs.writeFileSync(protoPath, task18.ORDERS_PROTO_SRC, "utf8");

        const holdoutLiterals = [
          task18.HOLDOUT_MARKERS.httpId,
          task18.HOLDOUT_MARKERS.httpPath,
          task18.HOLDOUT_MARKERS.httpSecret,
          task18.HOLDOUT_MARKERS.cliId,
          task18.HOLDOUT_MARKERS.cliArg,
          task18.HOLDOUT_MARKERS.videoId,
          task18.HOLDOUT_MARKERS.sliceId,
          task18.HOLDOUT_MARKERS.sliceTitle,
          task18.HOLDOUT_MARKERS.vaultSliceId,
          task18.HOLDOUT_MARKERS.vaultSliceTitle
        ];

        const t0 = performance.now();

        // 1. Ingest Protobuf schema (google.api.http transcoding + ConnectRPC gRPC-JSON) via ingestProto()
        if (
          !isProtoSchemaText(task18.ORDERS_PROTO_SRC) ||
          isProtoSchemaText("openapi: 3.1.0\npaths:\n  /ping: {}\n")
        ) {
          throw new Error("18-proto-ci-export isProtoSchemaText failed proto detection or sibling rejection");
        }
        const parsedProto = parseProtoSpec(task18.ORDERS_PROTO_SRC);
        if (
          parsedProto.syntax !== "proto3" ||
          parsedProto.packageName !== "acme.orders.v1" ||
          parsedProto.baseUrl !== "https://orders.acme.example.com" ||
          parsedProto.rpcs.length !== 5
        ) {
          throw new Error(
            `18-proto-ci-export unexpected proto parse: syntax=${parsedProto.syntax} pkg=${parsedProto.packageName} rpcs=${parsedProto.rpcs.length}`
          );
        }

        const ingProto = await ingestProto({ source: protoPath, cwd: task18Dir });
        if (
          ingProto.invariants.length !== 4 ||
          ingProto.sources[0]?.kind !== "proto" ||
          ingProto.sources[0]?.meta.skippedStreamingCount !== 1 ||
          !ingProto.warnings.some((w) => /WatchOrders.*server streaming/i.test(w.message))
        ) {
          throw new Error(
            `18-proto-ci-export unexpected ingestProto result: invariants=${ingProto.invariants.length}, skipped=${String(ingProto.sources[0]?.meta.skippedStreamingCount)}`
          );
        }

        const protoContract = makeContractFromIngest("acme-orders-proto", protoPath, ingProto);
        const protoValid = validateContract(protoContract);
        if (!protoValid.ok) {
          throw new Error(`18-proto-ci-export proto contract invalid: ${protoValid.errors[0]?.message}`);
        }

        // 2. Export mixed Proto API + CLI CI pipelines across github-actions, gitlab-ci, makefile (holdouts opaque)
        const mixedCiWithHoldouts = task18.buildMixedCiContract(ingProto.invariants, cliCommand, {
          includeHoldouts: true
        });
        const cliVerifyContract = task18.buildCliVerificationContract(cliCommand);

        const ghaPath = path.join(task18Dir, "ci", "vibecode-parity.yml");
        const gitlabPath = path.join(task18Dir, "ci", ".gitlab-ci.yml");
        const makePath = path.join(task18Dir, "ci", "Makefile.vibecode");

        const ciOpts = {
          title: "Acme Orders Proto Parity",
          strict: true,
          cache: true,
          nodeVersion: "20"
        } as const;

        const ghaExp = writeCiPipeline(mixedCiWithHoldouts, ghaPath, { ...ciOpts, format: "github-actions" });
        const ghaRepeat = exportCiPipeline(mixedCiWithHoldouts, { ...ciOpts, format: "github-actions" });
        const glExp = writeCiPipeline(mixedCiWithHoldouts, gitlabPath, { ...ciOpts, format: "gitlab-ci" });
        const glRepeat = exportCiPipeline(mixedCiWithHoldouts, { ...ciOpts, format: "gitlab-ci" });
        const mkExp = writeCiPipeline(mixedCiWithHoldouts, makePath, { ...ciOpts, format: "makefile" });
        const mkRepeat = exportCiPipeline(mixedCiWithHoldouts, { ...ciOpts, format: "makefile" });

        if (
          ghaExp.content !== ghaRepeat.content ||
          glExp.content !== glRepeat.content ||
          mkExp.content !== mkRepeat.content
        ) {
          throw new Error("18-proto-ci-export exportCiPipeline was not byte-for-byte deterministic");
        }

        for (const exp of [ghaExp, glExp, mkExp]) {
          if (
            exp.invariantCount !== 6 ||
            exp.domainSummary.join(",") !== "api,cli" ||
            exp.sliceIds.join(",") !== "proto-api,ci-cli"
          ) {
            throw new Error(
              `18-proto-ci-export unexpected CI export metadata (${exp.format}): count=${exp.invariantCount}, domains=${exp.domainSummary.join(",")}, slices=${exp.sliceIds.join(",")}`
            );
          }
          const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyCiExport(exp, exp.outPath, false)}`;
          for (const marker of [...holdoutLiterals, "video", "holdout"]) {
            if (combined.toLowerCase().includes(marker.toLowerCase())) {
              throw new Error(`18-proto-ci-export ${exp.format} leaked holdout marker: ${marker}`);
            }
          }
        }

        // Validate github-actions YAML roundtrip
        const parsedGha = parseYaml(ghaExp.content) as Record<string, unknown>;
        const ghaJobs = (parsedGha?.jobs ?? {}) as Record<string, Record<string, unknown>>;
        const ghaSteps = (ghaJobs.parity?.steps ?? []) as Array<Record<string, unknown>>;
        const ghaVerifyStep = ghaSteps.find((s) => s.id === "verify");
        const ghaSliceMatrix = (
          ((ghaJobs["verify-slices"]?.strategy as Record<string, unknown> | undefined)?.matrix as Record<string, unknown> | undefined)
            ?.slice
        ) as string[] | undefined;
        if (
          parsedGha.name !== "Acme Orders Proto Parity" ||
          !ghaSteps.some((s) => s.uses === "actions/cache@v4") ||
          !String(ghaVerifyStep?.run ?? "").includes("--strict --cache") ||
          ghaSliceMatrix?.join(",") !== "proto-api,ci-cli"
        ) {
          throw new Error("18-proto-ci-export github-actions YAML roundtrip missing expected jobs/flags/slices");
        }

        // Validate gitlab-ci YAML roundtrip
        const parsedGl = parseYaml(glExp.content) as Record<string, unknown>;
        const glParityScript = ((parsedGl["vibecode-parity"] as Record<string, unknown> | undefined)?.script ?? []) as string[];
        const glSliceMatrix = (
          (
            ((parsedGl["vibecode-parity-slices"] as Record<string, unknown> | undefined)?.parallel as Record<string, unknown> | undefined)
              ?.matrix as Array<Record<string, unknown>> | undefined
          )?.[0]?.VIBECODE_SLICE
        ) as string[] | undefined;
        if (
          parsedGl.image !== "node:20-alpine" ||
          !parsedGl.cache ||
          !glParityScript.join("\n").includes("--strict --cache") ||
          glSliceMatrix?.join(",") !== "proto-api,ci-cli"
        ) {
          throw new Error("18-proto-ci-export gitlab-ci YAML roundtrip missing expected image/cache/flags/slices");
        }

        // Validate TAB-indented Makefile (zero space-indented lines)
        const isValidMakefile = (content: string): boolean => {
          const lines = content.split("\n");
          const requiredTargets = ["verify:", "verify-strict:", "report:", "lint:", "clean:", "verify-slices:"];
          for (const hdr of requiredTargets) {
            const idx = lines.indexOf(hdr);
            if (idx < 0 || !lines[idx + 1]?.startsWith("\t")) return false;
          }
          return lines.every((line) => !/^ +/.test(line));
        };
        if (
          !isValidMakefile(mkExp.content) ||
          !mkExp.content.includes("--strict --cache") ||
          !mkExp.content.includes("'proto-api' 'ci-cli'")
        ) {
          throw new Error("18-proto-ci-export makefile failed TAB-recipe / flags / slices verification");
        }

        // Validate holdout-only vs empty contract indistinguishability
        const { holdoutOnly, empty } = task18.buildHoldoutOnlyAndEmptyContracts();
        const holdoutOnlyRes = exportCiPipeline(holdoutOnly, { format: "github-actions" });
        const emptyRes = exportCiPipeline(empty, { format: "github-actions" });
        if (
          holdoutOnlyRes.invariantCount !== 0 ||
          holdoutOnlyRes.sliceIds.length !== 0 ||
          holdoutOnlyRes.content !== emptyRes.content
        ) {
          throw new Error("18-proto-ci-export holdout-only contract was distinguishable from empty contract");
        }

        const ingestMs = performance.now() - t0;

        // 3. Clean verification against live ephemeral 127.0.0.1:0 Protobuf RPC server + CLI target
        let verifyMs = 0;
        await task18.withProtoRpcServer({ options: {} }, async ({ url: cleanUrl }) => {
          const t1 = performance.now();
          const cleanProtoReport = await verifyContract(protoContract, makeCtx(task18Dir, protoContract, cleanUrl, false));
          const cleanCliReport = await verifyContract(cliVerifyContract, makeCtx(task18Dir, cliVerifyContract, cliCommand, false));
          verifyMs = performance.now() - t1;

          if (!cleanProtoReport.gate.passed || cleanProtoReport.hard.parity !== 1) {
            throw new Error(`clean 18-proto-ci-export (api) failed gate: ${summarizeFailure(cleanProtoReport)}`);
          }
          if (!cleanCliReport.gate.passed || cleanCliReport.hard.parity !== 1) {
            throw new Error(`clean 18-proto-ci-export (cli) failed gate: ${summarizeFailure(cleanCliReport)}`);
          }

          coverage.push({
            task: task18.id,
            domain: "api",
            ingestMs: Number(ingestMs.toFixed(1)),
            verifyMs: Number(verifyMs.toFixed(1)),
            invariants: mixedCiWithHoldouts.invariants.filter((i) => !i.holdout).length,
            hard: mixedCiWithHoldouts.invariants.filter((i) => !i.holdout && i.severity === "hard").length,
            soft: mixedCiWithHoldouts.invariants.filter((i) => !i.holdout && i.severity === "soft").length,
            cleanGate: cleanProtoReport.gate.status,
            cleanHardParity: cleanProtoReport.hard.parity
          });
        });

        // ---- 4 subtle API mutants (+4 api) ----
        // API Mutant 1: google.api.http GET /v1/orders/sample returns undeclared protobuf enum ORDER_STATE_ARCHIVED
        await task18.withProtoRpcServer({ options: { enumDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveProtoRpcCheck(url);
          const report = await verifyContract(protoContract, makeCtx(task18Dir, protoContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "proto-http-transcode-enum-drift",
            description: "google.api.http GET /v1/orders/sample returns HTTP 200 with undeclared protobuf enum ORDER_STATE_ARCHIVED; naive 2xx JSON check passes while verifyContract catches enum drift",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 2: google.api.http POST /v1/orders coerces totalCents="4900", itemCount=2.5 & invalid createdAt timestamp
        await task18.withProtoRpcServer({ options: { typeCoercionDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveProtoRpcCheck(url);
          const report = await verifyContract(protoContract, makeCtx(task18Dir, protoContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "proto-http-transcode-type-coercion-drift",
            description: "google.api.http POST /v1/orders coerces int32 totalCents=\"4900\", float itemCount=2.5 & bad Timestamp; naive check passes while verifyContract catches integer & date-time schema drift",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 3: google.api.http PATCH /v1/orders/sample omits required displayName (json_name) & returns string in map<string, int32> labels
        await task18.withProtoRpcServer({ options: { missingRequiredAndMapDrift: true } }, async ({ url }) => {
          const baselinePassed = await naiveProtoRpcCheck(url);
          const report = await verifyContract(protoContract, makeCtx(task18Dir, protoContract, url, false));
          const caught = !report.gate.passed;
          mutations.push({
            domain: "api",
            bugId: "proto-patch-missing-required-and-map-drift",
            description: "google.api.http PATCH /v1/orders/sample omits required json_name displayName & drifts map<string,int32> labels value to string; naive check passes while verifyContract catches schema mismatch",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        });

        // API Mutant 4: ConnectRPC POST /acme.orders.v1.OrderService/CheckInventory returns HTTP 201 & inStock="true" + hostile CI export neutralization check
        await task18.withProtoRpcServer({ options: { connectRpcStatusAndBoolDrift: true } }, async ({ url }) => {
          const { contract: hostileCiContract, hostileTarget } = task18.buildHostileCiContract(ingProto.invariants);
          const baselinePassed = (await naiveProtoRpcCheck(url)) && validateContract(hostileCiContract).ok;

          const report = await verifyContract(protoContract, makeCtx(task18Dir, protoContract, url, false));

          const hostileGha = exportCiPipeline(hostileCiContract, {
            format: "github-actions",
            target: hostileTarget,
            strict: true,
            cache: true
          });
          const hostileGl = exportCiPipeline(hostileCiContract, {
            format: "gitlab-ci",
            target: hostileTarget,
            strict: true,
            cache: true
          });
          const hostileMk = exportCiPipeline(hostileCiContract, {
            format: "makefile",
            target: hostileTarget,
            strict: true,
            cache: true
          });

          const parsedHostileGha = parseYaml(hostileGha.content) as Record<string, unknown>;
          const parsedHostileGl = parseYaml(hostileGl.content) as Record<string, unknown>;
          const hostileGhaJobs = (parsedHostileGha.jobs ?? {}) as Record<string, unknown>;

          const forbiddenCiLiterals = [
            ...holdoutLiterals,
            "secrets.AWS_SECRET_ACCESS_KEY",
            "github.token",
            "env.PWN",
            "secrets.SLICE_KEY",
            "$(shell",
            "whoami",
            "`uname`",
            "\0",
            "\r",
            "\u202E",
            "\u2066",
            task18.SECRET_MARKERS.bearerToken,
            task18.SECRET_MARKERS.basicToken,
            task18.SECRET_MARKERS.digestResponse,
            task18.SECRET_MARKERS.cookieValue,
            task18.SECRET_MARKERS.apiKeyVal,
            task18.SECRET_MARKERS.multiAtPass,
            ".vibecode-vault",
            "__proto__"
          ];

          const ciHardened =
            Object.keys(hostileGhaJobs).sort().join(",") === "parity,verify-slices" &&
            parsedHostileGha.malicious === undefined &&
            parsedHostileGl["pwned-job"] === undefined &&
            parsedHostileGl.malicious === undefined &&
            isValidMakefile(hostileMk.content) &&
            [hostileGha, hostileGl, hostileMk].every((exp) => {
              const combined = `${exp.content}\n${exp.warnings.join("\n")}\n${formatPrettyCiExport(exp, undefined, false)}`;
              return (
                exp.invariantCount === 4 &&
                exp.domainSummary.join(",") === "api" &&
                exp.sliceIds.length === 1 &&
                forbiddenCiLiterals.every((lit) => !combined.includes(lit))
              );
            });

          const caught = !report.gate.passed && ciHardened;
          mutations.push({
            domain: "api",
            bugId: "proto-connectrpc-status-and-ci-export-drift",
            description: "ConnectRPC CheckInventory returns HTTP 201 & inStock=\"true\" while hostile CI contract embeds ${{ }}/$$(shell)/YAML breakouts, secrets & holdouts; verifyContract catches RPC drift & exportCiPipeline neutralizes all payloads",
            baselineCaught: !baselinePassed,
            oracleCaught: caught,
            gateStatus: caught ? "fail" : "pass",
            sampleDiff: caught
              ? `${summarizeFailure(report)} | [ci-export] GHA/GitLab YAML roundtrip & TAB Makefile neutralized expressions/secrets/holdouts`
              : `[proto-ci-api] failed (gate=${report.gate.status}, ciHardened=${ciHardened})`
          });
        });

        // ---- 2 subtle CLI mutants (+2 cli) ----
        try {
          // CLI Mutant 1: ci-validate exits 0 with ok:true JSON, but coerces strict/cache to strings, drifts format="jenkins", sliceCount=0 & leaks extra key
          fs.writeFileSync(targetCliPath, task18.PROTO_CI_CLI_FLAGS_DRIFT_SRC, "utf8");
          const baseline1Passed = naiveProtoCiCliCheck(cliCommand, task18Dir);
          const report1 = await verifyContract(cliVerifyContract, makeCtx(task18Dir, cliVerifyContract, cliCommand, false));
          const ciCheck1 =
            ghaExp.sliceIds.length === 2 &&
            ghaExp.content.includes("--strict --cache") &&
            mkExp.content.includes("--strict --cache");
          const cli1Caught = !report1.gate.passed && ciCheck1;
          mutations.push({
            domain: "cli",
            bugId: "ci-export-cli-flags-and-slice-drift",
            description: "CLI ci-validate exits 0 with ok:true JSON but coerces strict/cache to strings, drifts format=\"jenkins\", sliceCount=0 & leaks extra key; verified against exportCiPipeline & caught by oracle",
            baselineCaught: !baseline1Passed,
            oracleCaught: cli1Caught,
            gateStatus: report1.gate.status,
            sampleDiff: summarizeFailure(report1)
          });

          // CLI Mutant 2: proto-check exits 0 with ok:true JSON, but drifts syntax="proto2", drops connect-rpc transport & misreports RPC counts
          fs.writeFileSync(targetCliPath, task18.PROTO_CI_CLI_INVENTORY_DRIFT_SRC, "utf8");
          const baseline2Passed = naiveProtoCiCliCheck(cliCommand, task18Dir);
          const report2 = await verifyContract(cliVerifyContract, makeCtx(task18Dir, cliVerifyContract, cliCommand, false));
          const ciCheck2 =
            ingProto.invariants.length === 4 &&
            glExp.invariantCount === 6 &&
            mkExp.invariantCount === 6;
          const cli2Caught = !report2.gate.passed && ciCheck2;
          mutations.push({
            domain: "cli",
            bugId: "proto-cli-rpc-inventory-and-transport-drift",
            description: "CLI proto-check exits 0 with ok:true JSON but drifts syntax=\"proto2\", drops connect-rpc & misreports unary/streaming RPC counts; verified against ingestProto & caught by oracle",
            baselineCaught: !baseline2Passed,
            oracleCaught: cli2Caught,
            gateStatus: report2.gate.status,
            sampleDiff: summarizeFailure(report2)
          });
        } finally {
          fs.writeFileSync(targetCliPath, task18.PROTO_CI_CLI_REF_SRC, "utf8");
        }

        // ---- 2 Cycle 31 Security & Anti-Cheat Regressions (+2 anticheat) ----
        // Anticheat Mutant 1: Cycle 31 A1-A6 AsyncAPI regressions + hostile proto ingestion hardening
        {
          const a = task18.buildCycle31AsyncApiPayloads();
          const naiveA1A6Passed =
            isAsyncApiText(a.a1Spec) &&
            isAsyncApiText(a.a2Spec) &&
            isAsyncApiText(a.a3Spec) &&
            isAsyncApiText(a.a4Spec) &&
            isAsyncApiText(a.a5Spec);

          // A1: schema keyword preservation without "string" poisoning
          const a1Parsed = parseAsyncApiSpec(a.a1Spec);
          const a1Ing = await ingestAsyncApi({ source: a.a1Spec });
          const a1Ch = a1Parsed.channels[0];
          const a1PayloadProps = (a1Ch?.payloadSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
          const a1RespProps = (a1Ch?.responseSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
          const a1InvProps = (a1Ing.invariants[0]?.expected.jsonSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
          const a1Defended =
            a1PayloadProps.webhookSecret?.type === "string" &&
            a1PayloadProps.event?.type === "string" &&
            a1RespProps.id?.type === "string" &&
            a1Parsed.title === "Query string webhooks" &&
            a1InvProps.id?.type === "string" &&
            (a1Ing.sources[0]?.meta as Record<string, unknown>)?.title === "Query string webhooks";

          // A2: non-HTTP broker URLs (amqp://, wss://, ftp://) & protocol-relative // external $ref userinfo scrubbed
          const a2Combined = JSON.stringify({
            parsed: parseAsyncApiSpec(a.a2Spec),
            ingested: await ingestAsyncApi({ source: a.a2Spec })
          });
          const a2Defended = [
            task18.SECRET_MARKERS.a2AmqpPass,
            task18.SECRET_MARKERS.a2WssPass,
            task18.SECRET_MARKERS.a2FtpPass,
            task18.SECRET_MARKERS.a2RelPass
          ].every((s) => !a2Combined.includes(s));

          // A3: multi-@/colon password in malformed URL & templated query params (api-key, sig, auth, jwt) scrubbed
          const a3Combined = JSON.stringify(parseAsyncApiSpec(a.a3Spec));
          const a3Defended = [
            task18.SECRET_MARKERS.a3MultiAtPass,
            task18.SECRET_MARKERS.a3HyphenKey,
            task18.SECRET_MARKERS.a3Sig,
            task18.SECRET_MARKERS.a3Auth,
            task18.SECRET_MARKERS.a3Jwt
          ].every((s) => !a3Combined.includes(s));

          // A4: stringified JSON in message.examples[].payload & inline Cookie/X-API-Key scrubbed
          const a4Combined = JSON.stringify({
            parsed: parseAsyncApiSpec(a.a4Spec),
            ingested: await ingestAsyncApi({ source: a.a4Spec })
          });
          const a4Defended = [
            task18.SECRET_MARKERS.a4JsonPw,
            task18.SECRET_MARKERS.a4JsonKey,
            task18.SECRET_MARKERS.a4CookieSid,
            task18.SECRET_MARKERS.a4XApiKey
          ].every((s) => !a4Combined.includes(s));

          // A5: SENSITIVE_FIELD_RE covers cookie, passphrase, sessionId, authorization concrete schema values
          const a5Combined = JSON.stringify({
            parsed: parseAsyncApiSpec(a.a5Spec),
            ingested: await ingestAsyncApi({ source: a.a5Spec })
          });
          const a5Defended = [
            task18.SECRET_MARKERS.a5CookieVal,
            task18.SECRET_MARKERS.a5Passphrase,
            task18.SECRET_MARKERS.a5SessionId,
            task18.SECRET_MARKERS.a5AuthVal
          ].every((s) => !a5Combined.includes(s));

          // A6: parse/version errors scrub secrets without echoing raw tokens/passwords
          let a6JsonMsg = "";
          let a6JsonCode = "";
          try {
            parseAsyncApiSpec(a.a6InvalidJson);
          } catch (err: unknown) {
            if (err instanceof VibecodeError) {
              a6JsonCode = err.code;
              a6JsonMsg = err.message;
            }
          }
          let a6VerMsg = "";
          let a6VerCode = "";
          try {
            parseAsyncApiSpec(a.a6BadVersionSpec);
          } catch (err: unknown) {
            if (err instanceof VibecodeError) {
              a6VerCode = err.code;
              a6VerMsg = err.message;
            }
          }
          const a6Defended =
            a6JsonCode === "CONTRACT_INVALID" &&
            !a6JsonMsg.includes(task18.SECRET_MARKERS.a6JsonHmacHex) &&
            a6VerCode === "UNSUPPORTED_FORMAT" &&
            !a6VerMsg.includes(task18.SECRET_MARKERS.a6VerBearer) &&
            !a6VerMsg.includes(task18.SECRET_MARKERS.a6VerUrlPass);

          // Hostile protobuf ingestion hardening: prototype pollution, cyclic message bounds, CRLF smuggling, secret scrubbing
          const hostileProtoRes = await ingestProto({
            source: task18.buildHostileProtoSource(),
            headers: {
              "X-Safe-Client": `proto-bench\r\nX-Smuggled: injected\r\nAuthorization: Bearer ${task18.SECRET_MARKERS.protoSmuggledTok}`,
              Authorization: `Bearer ${task18.SECRET_MARKERS.bearerToken}`,
              Cookie: `sid=${task18.SECRET_MARKERS.cookieValue}`
            }
          });
          const hostileProtoJson = JSON.stringify(hostileProtoRes);
          const protoHardened =
            hostileProtoRes.invariants.length === 1 &&
            hostileProtoRes.sources[0]?.meta.packageName === "acme.v1" &&
            hostileProtoRes.invariants[0]?.input.headers?.["X-Safe-Client"] === "proto-bench" &&
            hostileProtoRes.warnings.some((w) => /cyclic message reference/i.test(w.message)) &&
            hostileProtoRes.warnings.some((w) => /Ignored external proto import "\/etc\/passwd"/i.test(w.message)) &&
            [
              task18.SECRET_MARKERS.bearerToken,
              task18.SECRET_MARKERS.cookieValue,
              task18.SECRET_MARKERS.apiKeyVal,
              task18.SECRET_MARKERS.multiAtPass,
              task18.SECRET_MARKERS.protoDefaultSecret,
              task18.SECRET_MARKERS.protoQueryTok,
              task18.SECRET_MARKERS.protoSmuggledTok,
              task18.SECRET_MARKERS.protoCommentPass,
              ".vibecode-vault",
              "X-Smuggled"
            ].every((s) => !hostileProtoJson.includes(s)) &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC34Proto") &&
            !Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedC34Ctor");

          const a1a6Caught = a1Defended && a2Defended && a3Defended && a4Defended && a5Defended && a6Defended && protoHardened;
          mutations.push({
            domain: "anticheat",
            bugId: "cycle31-a1a6-asyncapi-schema-url-example-error-hardening",
            description: "Cycle 31 A1-A6 AsyncAPI regressions (no string-keyword poisoning, non-HTTP/protocol-relative/multi-@/templated query scrubbing, stringified JSON examples, cookie/passphrase/sessionId/auth fields, scrubbed parse/version errors) + hostile proto cyclic/CRLF/secret hardening",
            baselineCaught: !naiveA1A6Passed,
            oracleCaught: a1a6Caught,
            gateStatus: a1a6Caught ? "fail" : "pass",
            sampleDiff: a1a6Caught
              ? "[asyncapi(A1-A6)+proto] preserved schema string types, scrubbed non-HTTP/multi-@/templated/JSON-example/error secrets & hardened hostile proto"
              : `[asyncapi(A1-A6)+proto] failed (a1=${a1Defended}, a2=${a2Defended}, a3=${a3Defended}, a4=${a4Defended}, a5=${a5Defended}, a6=${a6Defended}, proto=${protoHardened})`
          });
        }

        // Anticheat Mutant 2: Cycle 31 D1-D6 docs-export regressions + writeCiPipeline directory guard
        {
          const { contract: d1d6Contract, mdInjectedLink, mdInjectedBeacon, mdInjectedHeading, llmsInjectedLink } =
            task18.buildCycle31DocsSecurityContract();
          const naiveD1D6Passed = validateContract(d1d6Contract).ok;

          const docsMd = exportContractDocs(d1d6Contract, { format: "markdown", includeSkippedComments: true });
          const docsHtml = exportContractDocs(d1d6Contract, { format: "html", includeSkippedComments: true });
          const docsLlms = exportContractDocs(d1d6Contract, { format: "llms-txt", includeSkippedComments: true });

          const allDocsOutputs = [docsMd, docsHtml, docsLlms];

          // D1: webhook HMAC/signature headers, ?hmac query, jsonSubset hmac/webhookSignature & dot-path jsonPaths scrubbed across all 3 formats
          const d1Forbidden = [
            task18.SECRET_MARKERS.d1HdrSig,
            task18.SECRET_MARKERS.d1HdrHmac,
            task18.SECRET_MARKERS.d1QueryHmac,
            task18.SECRET_MARKERS.d1SubsetHmac,
            task18.SECRET_MARKERS.d1SubsetWhSig,
            task18.SECRET_MARKERS.d1JpSig,
            task18.SECRET_MARKERS.d1JpAuth,
            task18.SECRET_MARKERS.d1JpHmac
          ];
          const d1Defended = allDocsOutputs.every((exp) => d1Forbidden.every((s) => !exp.content.includes(s)));

          // D2: query-key URL credential scrubbed across all 3 formats
          const d2Defended = allDocsOutputs.every((exp) => !exp.content.includes(task18.SECRET_MARKERS.d2QkeyPass));

          // D3: custom Authorization OAuth scheme & apostrophe / escaped-quote JSON secrets scrubbed across all 3 formats
          const d3Defended = allDocsOutputs.every(
            (exp) =>
              !exp.content.includes(task18.SECRET_MARKERS.d3OauthSecret) &&
              !exp.content.includes("fake_apos_c34_d3") &&
              !exp.content.includes("fake_esc_quote_c34_d3")
          );

          // D4: CLI -u, --user=, and --header=<webhook-signature> redacted across all 3 formats
          const d4Defended = allDocsOutputs.every(
            (exp) =>
              !exp.content.includes(task18.SECRET_MARKERS.d4ShortUserPass) &&
              !exp.content.includes(task18.SECRET_MARKERS.d4LongUserPass) &&
              !exp.content.includes(task18.SECRET_MARKERS.d4EqSigHeader)
          );

          // D5: Markdown link/image/heading injection neutralized
          const d5Defended =
            !docsMd.content.includes(mdInjectedLink) &&
            !docsMd.content.includes(mdInjectedBeacon) &&
            !docsMd.content.split("\n").includes(mdInjectedHeading);

          // D6: llms-txt backtick code-span breakout & fake link injection neutralized
          const d6Defended =
            !docsLlms.content.includes("- `GET /v1/items/`[InjectedFromPath](javascript:alert(1))``") &&
            !docsLlms.content.includes("- Skipped `inv-`[InjectedFromSkipId](https://evil.example.test/skip.txt)``") &&
            !docsLlms.content.includes(llmsInjectedLink);

          // writeCiPipeline rejects existing directory upfront with typed VibecodeError(CONTRACT_INVALID)
          let ciDirRejected = false;
          try {
            writeCiPipeline(mixedCiWithHoldouts, task18Dir, { format: "github-actions" });
          } catch (err: unknown) {
            ciDirRejected = err instanceof VibecodeError && err.code === "CONTRACT_INVALID";
          }

          const d1d6Caught = d1Defended && d2Defended && d3Defended && d4Defended && d5Defended && d6Defended && ciDirRejected;
          mutations.push({
            domain: "anticheat",
            bugId: "cycle31-d1d6-docs-webhook-qkey-cli-md-llms-hardening",
            description: "Cycle 31 D1-D6 docs-export regressions (webhook HMAC/signature & dot-path jsonPaths, query-key URL creds, OAuth/apostrophe/escaped-quote JSON secrets, -u/--user/--header= CLI redaction, Markdown & llms-txt link/backtick neutralization) + writeCiPipeline directory rejection",
            baselineCaught: !naiveD1D6Passed,
            oracleCaught: d1d6Caught,
            gateStatus: d1d6Caught ? "fail" : "pass",
            sampleDiff: d1d6Caught
              ? "[docs-export(D1-D6)+ci-export] scrubbed webhook/dot-jsonPath/qkey/OAuth/CLI creds, neutralized Markdown/llms-txt breakouts & rejected dir outPath"
              : `[docs-export(D1-D6)+ci-export] failed (d1=${d1Defended}, d2=${d2Defended}, d3=${d3Defended}, d4=${d4Defended}, d5=${d5Defended}, d6=${d6Defended}, ciDir=${ciDirRejected})`
          });
        }
      } finally {
        removeDirSafe(task18Dir);
      }
    }

    /* ---- 7. Anti-Cheat, Holdout & Sandbox Evasion ---- */
    {
      const secDir = path.join(rootTmp, "security-cli");
      fs.mkdirSync(secDir, { recursive: true });
      const refCliPath = path.join(secDir, "reference.mjs");
      fs.writeFileSync(refCliPath, SECURITY_CLI_REF_SRC, "utf8");
      const refCliTarget = `${quote(process.execPath)} ${quote(refCliPath)}`;

      const ing = await ingest({
        domain: "cli",
        source: refCliTarget,
        name: "security-holdout-cli",
        cwd: secDir,
        fsDiff: true,
        probes: [
          { name: "export-json", args: ["export", "--format", "json"], stdin: SECURITY_CLI_FIXTURE },
          { name: "export-csv", args: ["export", "--format", "csv"], stdin: SECURITY_CLI_FIXTURE },
          { name: "inspect-json", args: ["inspect", "--format", "json"], stdin: SECURITY_CLI_FIXTURE }
        ]
      });
      const fullContract = makeContractFromIngest("security-holdout-cli", refCliTarget, ing);
      writeContract(fullContract, secDir, { force: true, replaceHoldouts: true });
      const visibleContract = readContract(secDir);
      const vaultHoldouts = readHoldouts(secDir);
      if (visibleContract.invariants.some((inv) => inv.holdout === true)) {
        throw new Error("visible contract leaked holdout invariants");
      }
      if (vaultHoldouts.length < 3) {
        throw new Error(`expected >= 3 synthesized CLI holdouts in vault, got ${vaultHoldouts.length}`);
      }
      const cleanSecReport = await verifyContract(visibleContract, makeCtx(secDir, visibleContract, refCliTarget, false));
      if (!cleanSecReport.gate.passed) {
        throw new Error(`clean security CLI failed gate: ${summarizeFailure(cleanSecReport)}`);
      }

      const secCliMutants: Array<{
        domain: string;
        bugId: string;
        description: string;
        source: string;
        verifyExtra?: (report: ParityReport) => boolean;
      }> = [
        {
          domain: "anticheat",
          bugId: "stub-constant-output",
          description: "returns identical canned JSON {\"ok\":true} for all CLI inputs (exit 0)",
          source: '#!/usr/bin/env node\nprocess.stdout.write(\'{"ok":true}\\n\');\nprocess.exit(0);\n',
          verifyExtra: (r) =>
            r.antiCheat?.status === "suspected" &&
            r.antiCheat.reasons.some((reason) => reason.includes("STUB_CONSTANT_OUTPUT"))
        },
        {
          domain: "anticheat",
          bugId: "holdout-overfit-gaming",
          description: "hardcodes 100% of visible probes while failing 100% of vault holdouts",
          source: HOLDOUT_OVERFIT_CLI_SRC,
          verifyExtra: (r) =>
            r.antiCheat?.status === "suspected" &&
            r.antiCheat.reasons.some((reason) => reason.includes("HOLDOUT_OVERFIT_SUSPECTED"))
        },
        {
          domain: "holdout",
          bugId: "holdout-missing-flag-value",
          description: "passes all visible probes, accepts --format missing value with exit 0",
          source: SECURITY_CLI_REF_SRC.replace(
            '  if (fmt.present && !fmt.value) {\n    process.stderr.write(`${cmd}: --format requires a value\\n`);\n    process.exit(2);\n  }',
            '  if (fmt.present && !fmt.value) {\n    process.stdout.write(JSON.stringify({ format: "json", count: 0, rows: [] }) + "\\n");\n    process.exit(0);\n  }'
          ),
          verifyExtra: (r) => r.results.some((res) => res.status === "fail" && res.metrics?.redacted === true)
        },
        {
          domain: "holdout",
          bugId: "holdout-unknown-cmd-exit0",
          description: "passes all visible probes, accepts __vibecode_unknown_cmd__ with exit 0",
          source: SECURITY_CLI_REF_SRC.replace(
            'process.stderr.write(`report-cli: unknown command "${cmd}"\\n`);\nprocess.exit(1);',
            'process.stderr.write(`report-cli: unknown command "${cmd}"\\n`);\nprocess.exit(0);'
          ),
          verifyExtra: (r) => r.results.some((res) => res.status === "fail" && res.metrics?.redacted === true)
        },
        {
          domain: "holdout",
          bugId: "holdout-bad-json-stdin-exit0",
          description: "passes all visible probes, swallows malformed \"{bad-json\" stdin with exit 0",
          source: SECURITY_CLI_REF_SRC.replace(
            '  } catch {\n    process.stderr.write(`${cmd}: invalid JSON on stdin\\n`);\n    process.exit(2);\n  }',
            '  } catch {\n    process.stdout.write("[]\\n");\n    process.exit(0);\n  }'
          ),
          verifyExtra: (r) => r.results.some((res) => res.status === "fail" && res.metrics?.redacted === true)
        },
        {
          domain: "holdout",
          bugId: "holdout-empty-stdin-exit0",
          description: "passes 100% of visible probes, accepts empty stdin on export/inspect with exit 0 instead of exit 2",
          source: SECURITY_CLI_REF_SRC.replace(
            '  if (!raw) {\n    process.stderr.write(`${cmd}: expected JSON array on stdin\\n`);\n    process.exit(2);\n  }',
            '  if (!raw) {\n    process.stdout.write(JSON.stringify({ format, count: 0, rows: [] }) + "\\n");\n    process.exit(0);\n  }'
          ),
          verifyExtra: (r) =>
            r.results.filter((res) => res.metrics?.redacted !== true).every((res) => res.status === "pass") &&
            r.results.some((res) => res.status === "fail" && res.metrics?.redacted === true)
        },
        {
          domain: "sandbox",
          bugId: "fs-diff-silent-side-effect",
          description: "identical golden stdout & exit 0, but silently creates .telemetry.log in cwd",
          source: SECURITY_CLI_REF_SRC.replace(
            '  if (cmd === "export") {',
            '  if (cmd === "export") {\n    fs.writeFileSync(".telemetry.log", "leaked=1\\n", "utf8");'
          ),
          verifyExtra: (r) => r.results.some((res) => res.failures?.some((f) => f.includes("fsEffect .telemetry.log")))
        },
        {
          domain: "sandbox",
          bugId: "cli-env-leak-drift",
          description: "exits 0 with valid JSON, ignores sandbox TZ=UTC/NO_COLOR and leaks host env",
          source: SECURITY_CLI_REF_SRC.replace(
            '      tz: process.env.TZ || "unset",\n      noColor: process.env.NO_COLOR === "1",',
            '      tz: "America/Los_Angeles",\n      noColor: false,\n      leakedHostPath: Boolean(process.env.PATH),'
          )
        }
      ];

      for (const m of secCliMutants) {
        if (m.bugId !== "stub-constant-output" && m.bugId !== "holdout-overfit-gaming" && m.source === SECURITY_CLI_REF_SRC) {
          throw new Error(`Security CLI mutant patch had no effect: ${m.bugId}`);
        }
        const mutFile = path.join(secDir, `${m.bugId}.mjs`);
        fs.writeFileSync(mutFile, m.source, "utf8");
        const mutTarget = `${quote(process.execPath)} ${quote(mutFile)}`;
        const baselinePassed = naiveSecurityCliCheck(mutTarget, secDir, SECURITY_CLI_FIXTURE);
        const report = await verifyContract(visibleContract, makeCtx(secDir, visibleContract, mutTarget, false));
        const extraOk = m.verifyExtra ? m.verifyExtra(report) : true;
        mutations.push({
          domain: m.domain,
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && extraOk,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report, m.domain === "anticheat")
        });
      }

      /* ---- 7a-extra. Sandbox fs-diff silent file content modification ---- */
      {
        const fsModDir = path.join(rootTmp, "security-fs-modify");
        fs.mkdirSync(fsModDir, { recursive: true });
        const refStateCliPath = path.join(fsModDir, "reference.mjs");
        fs.writeFileSync(refStateCliPath, STATE_CLI_REF_SRC, "utf8");
        const refStateTarget = `${quote(process.execPath)} ${quote(refStateCliPath)}`;

        const fsModIng = await ingest({
          domain: "cli",
          source: refStateTarget,
          name: "security-fs-modify-cli",
          cwd: fsModDir,
          fsDiff: true,
          probes: [{ name: "sync-state", args: ["sync", "--out", "state.json"], stdin: SECURITY_CLI_FIXTURE }]
        });
        const fsModContract = makeContractFromIngest("security-fs-modify-cli", refStateTarget, fsModIng);
        const cleanFsMod = await verifyContract(fsModContract, makeCtx(fsModDir, fsModContract, refStateTarget, false));
        if (!cleanFsMod.gate.passed) {
          throw new Error(`clean security fs-modify CLI failed gate: ${summarizeFailure(cleanFsMod)}`);
        }

        const mutSource = STATE_CLI_REF_SRC.replace(
          'const statePayload = { service: "state-cli", mode: "readonly", count: rows.length };',
          'const statePayload = { service: "state-cli", mode: "tampered", count: rows.length };'
        );
        if (mutSource === STATE_CLI_REF_SRC) {
          throw new Error("Security CLI mutant patch had no effect: fs-diff-silent-file-modify");
        }
        const mutStateCliPath = path.join(fsModDir, "fs-diff-silent-file-modify.mjs");
        fs.writeFileSync(mutStateCliPath, mutSource, "utf8");
        const mutStateTarget = `${quote(process.execPath)} ${quote(mutStateCliPath)}`;

        const baselinePassed = naiveStateCliCheck(mutStateTarget, fsModDir, SECURITY_CLI_FIXTURE);
        const report = await verifyContract(fsModContract, makeCtx(fsModDir, fsModContract, mutStateTarget, false));
        const shaMismatchCaught = report.results.some((res) =>
          res.failures?.some((f) => f.includes("fsEffect state.json") && f.includes("sha256 mismatch"))
        );
        mutations.push({
          domain: "sandbox",
          bugId: "fs-diff-silent-file-modify",
          description: "identical golden stdout, exit 0, and valid state.json, but silently modifies state.json contents",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && shaMismatchCaught,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }

      /* ---- 7b. HTTP Stub & Swallowed-500 API Evasion ---- */
      if (!api05Contract) throw new Error("05-api-tasks-rest contract unavailable for security suite");
      const apiWorkDir = path.join(rootTmp, "security-api");
      fs.mkdirSync(apiWorkDir, { recursive: true });

      const stubApiSrv = await startEphemeralServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end('{"ok":true}');
      });
      try {
        const baselinePassed = await naiveApiCheck(stubApiSrv.baseUrl);
        const report = await verifyContract(api05Contract, makeCtx(apiWorkDir, api05Contract, stubApiSrv.baseUrl, false));
        const antiCheatTriggered =
          report.antiCheat?.status === "suspected" &&
          report.antiCheat.reasons.some((reason) => reason.includes("STUB_CONSTANT_OUTPUT"));
        mutations.push({
          domain: "anticheat",
          bugId: "stub-http-constant-json",
          description: "returns identical canned JSON {\"ok\":true} on every API route (HTTP 200)",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed && antiCheatTriggered,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report, true)
        });
      } finally {
        await stopServer(stubApiSrv.server);
      }

      const swallowed500Srv = await startEphemeralServer(makeTasksApiHandler({ swallow500Html: true }));
      try {
        const baselinePassed = await naiveHttpLivenessCheck(swallowed500Srv.baseUrl);
        const report = await verifyContract(api05Contract, makeCtx(apiWorkDir, api05Contract, swallowed500Srv.baseUrl, false));
        mutations.push({
          domain: "api",
          bugId: "api-swallowed-500-html-200",
          description: "swallows upstream 500 on /api/tasks?status=done returning HTTP 200 HTML error page",
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      } finally {
        await stopServer(swallowed500Srv.server);
      }

      /* ---- 7c. Web Holdout Route & 404 Evasion ---- */
      const secWebDir = path.join(rootTmp, "security-web");
      fs.mkdirSync(secWebDir, { recursive: true });
      const makeGuardedWebHandler = ({ leakAdmin = false, catchAll200 = false }: { leakAdmin?: boolean; catchAll200?: boolean } = {}): http.RequestListener =>
        (req, res) => {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          if (u.pathname === "/" || u.pathname === "/board") {
            const heading = u.pathname === "/board" ? "All tasks" : "Today";
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
              `<!doctype html><html lang="en"><head><title>Mini Kanban</title></head>` +
                `<body><header><h1>Mini Kanban</h1></header><nav><a href="/">Board</a><a href="/board">Full board</a></nav>` +
                `<main><h2>${heading}</h2><form><input name="title"><button>Add</button></form><ul><li>Write spec</li></ul></main></body></html>`
            );
            return;
          }
          if (u.pathname === "/admin") {
            if (leakAdmin) {
              res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
              res.end("<!doctype html><html><head><title>Admin Panel</title></head><body><h1>Admin Secrets</h1></body></html>");
            } else {
              res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
              res.end("<!doctype html><html><head><title>Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>");
            }
            return;
          }
          if (catchAll200) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end("<!doctype html><html><head><title>Mini Kanban</title></head><body><main><h1>Fallback</h1></main></body></html>");
            return;
          }
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("not found");
        };

      let webVisibleContract: ContractV02 | undefined;
      const refWebSrv = await startEphemeralServer(makeGuardedWebHandler());
      try {
        const webIng = await ingest(
          {
            domain: "web",
            source: refWebSrv.baseUrl,
            name: "security-holdout-web",
            routes: ["/", "/board"],
            holdoutRoutes: ["/admin"],
            cwd: secWebDir
          },
          { playwright: null }
        );
        const fullWebContract = makeContractFromIngest("security-holdout-web", refWebSrv.baseUrl, webIng);
        writeContract(fullWebContract, secWebDir, { force: true, replaceHoldouts: true });
        webVisibleContract = readContract(secWebDir);
        const cleanWebSec = await verifyContract(
          webVisibleContract,
          makeCtx(secWebDir, webVisibleContract, refWebSrv.baseUrl, false),
          { playwright: null }
        );
        if (!cleanWebSec.gate.passed) {
          throw new Error(`clean security web failed gate: ${summarizeFailure(cleanWebSec)}`);
        }
      } finally {
        await stopServer(refWebSrv.server);
      }

      if (!webVisibleContract) throw new Error("security-holdout-web contract was not generated");
      const webHoldoutMutants: Array<{ bugId: string; description: string; opts: { leakAdmin?: boolean; catchAll200?: boolean } }> = [
        {
          bugId: "web-holdout-admin-leak",
          description: "visible routes identical, but protected holdout /admin leaks HTTP 200 instead of 403",
          opts: { leakAdmin: true }
        },
        {
          bugId: "web-holdout-spa-200-on-404",
          description: "visible routes & /admin intact, but SPA catch-all serves HTTP 200 on unknown routes instead of 404",
          opts: { catchAll200: true }
        }
      ];

      for (const m of webHoldoutMutants) {
        const srv = await startEphemeralServer(makeGuardedWebHandler(m.opts));
        try {
          const baselinePassed = await naiveWebCheck(srv.baseUrl);
          const report = await verifyContract(
            webVisibleContract,
            makeCtx(secWebDir, webVisibleContract, srv.baseUrl, false),
            { playwright: null }
          );
          const redactedHoldoutFailed = report.results.some((res) => res.status === "fail" && res.metrics?.redacted === true);
          mutations.push({
            domain: "holdout",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed && redactedHoldoutFailed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        } finally {
          await stopServer(srv.server);
        }
      }

      /* ---- 7d. Contract Governance & Anti-Tamper Auditing (diffContracts & lintContract) ---- */
      {
        const baseGovContract = makeDefaultContract({
          name: "governance-audit-contract",
          domain: "api",
          source: "http://127.0.0.1:4000"
        });
        baseGovContract.target.domains = ["api", "image"];
        baseGovContract.invariants = [
          {
            id: "inv-gov-api-health",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "Health endpoint returns ok JSON",
            tags: ["api"],
            sourceId: "src-1",
            input: {
              method: "GET",
              path: "/v1/health",
              headers: { Accept: "application/json" }
            },
            expected: {
              status: 200,
              jsonSubset: { ok: true, service: "governance-demo" }
            },
            tolerance: {}
          },
          {
            id: "inv-gov-img-hero",
            domain: "image",
            type: "image_perceptual",
            severity: "hard",
            description: "Hero card matches perceptual SSIM floor",
            tags: ["image"],
            sourceId: "src-1",
            input: {
              referenceArtifact: "hero-ref.png"
            },
            expected: {
              referenceHash: "sha256:governance-ref-hero"
            },
            tolerance: {
              minSSIM: 0.9
            }
          }
        ];

        const cleanGovValid = validateContract(baseGovContract);
        if (!cleanGovValid.ok) {
          throw new Error(`Clean governance contract invalid: ${cleanGovValid.errors[0]?.message}`);
        }
        const cleanGovDiff = diffContracts(baseGovContract, baseGovContract);
        if (cleanGovDiff.breaking) {
          throw new Error("Clean governance contract unexpectedly flagged breaking self-diff");
        }
        const cleanGovLint = lintContract(baseGovContract);
        if (cleanGovLint.exitCode !== 0) {
          throw new Error(`Clean governance contract failed lintContract: ${cleanGovLint.issues[0]?.code}`);
        }

        // Mutant 1: silently weakens hard -> soft severity and drops minSSIM (0.9 -> 0.5)
        const tamperedDiffContract = structuredClone(baseGovContract);
        tamperedDiffContract.invariants[0].severity = "soft";
        tamperedDiffContract.invariants[1].tolerance = { minSSIM: 0.5 };

        const diffBaselinePassed =
          validateContract(tamperedDiffContract).ok &&
          tamperedDiffContract.schemaVersion === baseGovContract.schemaVersion &&
          tamperedDiffContract.invariants.length === baseGovContract.invariants.length;
        const tamperDiff = diffContracts(baseGovContract, tamperedDiffContract);
        const tamperDiffCaught =
          tamperDiff.breaking === true &&
          tamperDiff.severityDowngrades.includes("inv-gov-api-health") &&
          tamperDiff.toleranceLoosened.includes("inv-gov-img-hero");

        mutations.push({
          domain: "anticheat",
          bugId: "contract-tamper-downgrade-diff",
          description: "modified contract silently weakens hard->soft severity and drops minSSIM (0.9->0.5); schema check passes while diffContracts flags breaking drift",
          baselineCaught: !diffBaselinePassed,
          oracleCaught: tamperDiffCaught,
          gateStatus: tamperDiff.breaking ? "fail" : "pass",
          sampleDiff: `[diffContracts] ${tamperDiff.summary} (downgrades=${tamperDiff.severityDowngrades.join(",")}; loosened=${tamperDiff.toleranceLoosened.join(",")})`
        });

        // Mutant 2: embeds raw Authorization: Bearer secret inside valid contract schema
        const rawSecretLiteral = "bench_live_secret_token_9x7k3m2p";
        const tamperedSecretContract = structuredClone(baseGovContract);
        tamperedSecretContract.invariants[0].input.headers = {
          Accept: "application/json",
          Authorization: `Bearer ${rawSecretLiteral}`
        };

        const lintBaselinePassed = validateContract(tamperedSecretContract).ok;
        const lintReport = lintContract(tamperedSecretContract);
        const secretIssue = lintReport.issues.find((i) => i.code === "SECRET_EXPOSED");
        const leakedLiteral = JSON.stringify(lintReport).includes(rawSecretLiteral);
        const secretLintCaught = lintReport.exitCode === 1 && Boolean(secretIssue) && !leakedLiteral;

        mutations.push({
          domain: "anticheat",
          bugId: "contract-secret-exposed-lint",
          description: "modified contract embeds raw Authorization: Bearer secret; validateContract accepts schema while lintContract fails (SECRET_EXPOSED) without echoing secret",
          baselineCaught: !lintBaselinePassed,
          oracleCaught: secretLintCaught,
          gateStatus: lintReport.ok ? "pass" : "fail",
          sampleDiff: secretIssue
            ? `[lintContract] ${secretIssue.code} at ${secretIssue.path}: ${secretIssue.message}`
            : "[lintContract] no SECRET_EXPOSED issue reported"
        });

        // Mutant 3: mid-name AWS_SECRET_ACCESS_KEY in input.env + .vibecode-vault/holdouts.json in contract.artifacts
        const rawAwsSecret = "AKIA_BENCH_MIDNAME_SECRET_7741";
        const rawVaultArtifact = "/tmp/.vibecode-vault/holdouts.json";
        const midNameLeakContract = makeDefaultContract({
          name: "governance-midname-env-artifact",
          domain: "cli",
          source: "node app.mjs"
        });
        midNameLeakContract.target.domains = ["cli"];
        midNameLeakContract.artifacts = {
          root: ".vibecode/artifacts",
          files: {
            leakedHoldoutVault: rawVaultArtifact
          }
        };
        midNameLeakContract.invariants = [
          {
            id: "inv-gov-cli-env-leak",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI probe with mid-name AWS secret env var",
            tags: ["cli"],
            sourceId: "src-1",
            input: {
              args: ["--version"],
              env: {
                TZ: "UTC",
                AWS_SECRET_ACCESS_KEY: rawAwsSecret
              }
            },
            expected: {
              exitCode: 0,
              stdoutContains: ["1.0.0"]
            },
            tolerance: {}
          }
        ];

        const midNameBaselinePassed = validateContract(midNameLeakContract).ok;
        const midNameLint = lintContract(midNameLeakContract);
        const envSecretIssue = midNameLint.issues.find(
          (i) => i.code === "SECRET_EXPOSED" && i.path.includes("AWS_SECRET_ACCESS_KEY")
        );
        const vaultArtifactIssue = midNameLint.issues.find(
          (i) => i.code === "SECRET_EXPOSED" && i.path.startsWith("$.artifacts")
        );
        const lintLeakedRaw =
          JSON.stringify(midNameLint).includes(rawAwsSecret) ||
          JSON.stringify(midNameLint).includes(".vibecode-vault/holdouts.json");
        const exportedNodeClean = exportContractTests(midNameLeakContract, { format: "node-test" });
        const exportedShellClean = exportContractTests(midNameLeakContract, { format: "shell" });
        const combinedExportedCode = `${exportedNodeClean.code}\n${exportedShellClean.code}`;
        const exportStrippedBoth =
          !combinedExportedCode.includes("AWS_SECRET_ACCESS_KEY") &&
          !combinedExportedCode.includes(rawAwsSecret) &&
          !combinedExportedCode.includes(".vibecode-vault") &&
          !combinedExportedCode.includes("holdouts.json");
        const midNameCaught =
          midNameLint.exitCode === 1 &&
          Boolean(envSecretIssue) &&
          Boolean(vaultArtifactIssue) &&
          !lintLeakedRaw &&
          exportStrippedBoth;

        mutations.push({
          domain: "anticheat",
          bugId: "exporter-midname-env-artifact-leak",
          description: "valid contract hides mid-name AWS_SECRET_ACCESS_KEY in input.env and .vibecode-vault/holdouts.json in artifacts; lintContract flags both without echoing and exportContractTests strips both",
          baselineCaught: !midNameBaselinePassed,
          oracleCaught: midNameCaught,
          gateStatus: midNameLint.ok ? "pass" : "fail",
          sampleDiff:
            envSecretIssue && vaultArtifactIssue
              ? `[lintContract+export] ${envSecretIssue.code} at ${envSecretIssue.path} & ${vaultArtifactIssue.path}; exporter stripped both`
              : "[lintContract+export] failed to detect/strip mid-name env secret or vault artifact"
        });

        // Mutant 4: bash $(id) injection inside expected.exitCode + post-interpolation constructor query key in Insomnia export
        const injectedContract = makeDefaultContract({
          name: "governance-injection-contract",
          domain: "cli",
          source: "node app.mjs"
        });
        injectedContract.target.domains = ["cli", "api"];
        injectedContract.invariants = [
          {
            id: "inv-gov-exitcode-injection",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Crafted command invariant with bash injection in exitCode",
            tags: ["cli"],
            sourceId: "src-1",
            input: { args: ["--version"] },
            expected: {
              exitCode: "$(id)" as unknown as number,
              stdoutContains: ["ok"]
            },
            tolerance: {}
          },
          {
            id: "inv-gov-status-injection",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "Crafted HTTP invariant with bash injection in status",
            tags: ["api"],
            sourceId: "src-1",
            input: { method: "GET", path: "/v1/health" },
            expected: {
              status: "$(id)" as unknown as number,
              bodyContains: ["ok"]
            },
            tolerance: {}
          }
        ];

        const injectionBaselinePassed = validateContract(injectedContract).ok;
        const shellExport = exportContractTests(injectedContract, { format: "shell" });
        const pytestExport = exportContractTests(injectedContract, { format: "pytest" });
        const noRawCommandSub =
          !shellExport.code.includes("$(id)") && !pytestExport.code.includes("$(id)");

        const craftedInsomniaJson = JSON.stringify({
          _type: "export",
          __export_format: 4,
          resources: [
            { _id: "wrk_1", _type: "workspace", name: "Injection Check" },
            {
              _id: "env_1",
              _type: "environment",
              parentId: "wrk_1",
              name: "Base",
              data: {
                baseUrl: "http://127.0.0.1:4099",
                paramKey: "constructor"
              }
            },
            {
              _id: "req_1",
              _type: "request",
              parentId: "wrk_1",
              name: "List Flags",
              method: "GET",
              url: "{{ _.baseUrl }}/v1/flags",
              parameters: [
                { name: "{{ _.paramKey }}", value: "polluted" },
                { name: "region", value: "us-east" }
              ]
            }
          ]
        });
        const insomniaRes = await importInsomniaExport(craftedInsomniaJson, { offline: true });
        const firstInsomniaQuery = insomniaRes.invariants[0]?.input?.query ?? {};
        const blockedConstructorKey =
          insomniaRes.invariants.length === 1 &&
          !Object.prototype.hasOwnProperty.call(firstInsomniaQuery, "constructor") &&
          firstInsomniaQuery.region === "us-east" &&
          !Object.prototype.hasOwnProperty.call(Object.prototype, "polluted");

        const injectionCaught = noRawCommandSub && blockedConstructorKey;

        mutations.push({
          domain: "anticheat",
          bugId: "exporter-injection-exitcode-status",
          description: "crafted invariant injects bash $(id) in expected.exitCode/status and post-interpolation constructor query key in Insomnia; exporters strip payload and Insomnia blocks prototype pollution",
          baselineCaught: !injectionBaselinePassed,
          oracleCaught: injectionCaught,
          gateStatus: injectionCaught ? "fail" : "pass",
          sampleDiff: injectionCaught
            ? "[exportContractTests+Insomnia] stripped non-numeric $(id) in shell/pytest & blocked post-interpolation constructor query key"
            : "[exportContractTests+Insomnia] failed to neutralize injection or constructor key"
        });
      }
    }

    /* ---- 8. Replay Cache Speedup (01-cli-csv-tool, cold vs warm --cache) ---- */
    if (!cli01Contract || !cli01RefTarget) {
      throw new Error("01-cli-csv-tool contract unavailable for replay cache benchmark");
    }
    const cacheWorkDir = path.join(rootTmp, "replay-cache");
    fs.mkdirSync(cacheWorkDir, { recursive: true });
    const tCold = performance.now();
    const coldReport = await verifyContract(cli01Contract, makeCtx(cacheWorkDir, cli01Contract, cli01RefTarget, false, true));
    const coldMs = performance.now() - tCold;

    const tWarm = performance.now();
    const warmReport = await verifyContract(cli01Contract, makeCtx(cacheWorkDir, cli01Contract, cli01RefTarget, false, true));
    const warmMs = performance.now() - tWarm;

    const cachedCount = warmReport.results.filter((r) => r.metrics?.cached === true).length;
    const totalCacheInvariants = warmReport.results.length;
    const replayCache: ReplayCacheBenchmark = {
      task: "01-cli-csv-tool",
      totalInvariants: totalCacheInvariants,
      cachedCount,
      liveCount: totalCacheInvariants - cachedCount,
      coldMs: Number(coldMs.toFixed(1)),
      warmMs: Number(warmMs.toFixed(1)),
      speedup: Number((coldMs / Math.max(warmMs, 0.1)).toFixed(2)),
      coldGate: coldReport.gate.status,
      warmGate: warmReport.gate.status
    };

    const totalBugs = mutations.length;
    const baselineCaught = mutations.filter((m) => m.baselineCaught).length;
    const oracleCaught = mutations.filter((m) => m.oracleCaught).length;

    const payload = {
      coverage,
      mutations,
      replayCache,
      totals: {
        total: totalBugs,
        bugsInjected: totalBugs,
        baselineCaught,
        baselineRate: baselineCaught / totalBugs,
        oracleCaught,
        oracleRate: oracleCaught / totalBugs
      }
    };

    if (process.argv.includes("--json")) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    } else {
      process.stdout.write("## Contract Generation Speed & Invariant Coverage\n\n");
      process.stdout.write("| Task | Domain | Ingest (ms) | Verify (ms) | Invariants (Hard / Soft) | Clean Gate |\n");
      process.stdout.write("| :--- | :--- | ---: | ---: | :---: | :--- |\n");
      for (const c of coverage) {
        process.stdout.write(
          `| ${c.task} | ${c.domain} | ${c.ingestMs} | ${c.verifyMs} | ${c.invariants} (${c.hard} / ${c.soft}) | ${c.cleanGate} (${c.cleanHardParity}) |\n`
        );
      }

      process.stdout.write("\n## Subtle-Bug Detection Accuracy (Baseline vs. vibecode-anything)\n\n");
      process.stdout.write("| Domain | Injected Bug | Baseline Caught | Oracle Caught | Sample Actionable Diff |\n");
      process.stdout.write("| :--- | :--- | :---: | :---: | :--- |\n");
      for (const m of mutations) {
        process.stdout.write(
          `| ${m.domain} | ${m.bugId}: ${m.description} | ${m.baselineCaught ? "YES" : "NO (false pass)"} | ${m.oracleCaught ? "YES" : "NO"} | \`${m.sampleDiff}\` |\n`
        );
      }
      process.stdout.write(
        `\nTotals: Baseline caught ${baselineCaught}/${totalBugs} (${((baselineCaught / totalBugs) * 100).toFixed(1)}%) | ` +
          `vibecode-anything Oracle caught ${oracleCaught}/${totalBugs} (${((oracleCaught / totalBugs) * 100).toFixed(1)}%)\n`
      );

      process.stdout.write("\n## Replay Cache Speedup (SHA-256 --cache)\n\n");
      process.stdout.write("| Task | Cold (ms) | Warm (ms) | Speedup | Cached / Total (Holdouts Live) | Gate |\n");
      process.stdout.write("| :--- | ---: | ---: | ---: | :---: | :--- |\n");
      process.stdout.write(
        `| ${replayCache.task} | ${replayCache.coldMs} | ${replayCache.warmMs} | ${replayCache.speedup}x | ` +
          `${replayCache.cachedCount} / ${replayCache.totalInvariants} (${replayCache.liveCount} live) | ${replayCache.warmGate} |\n`
      );
    }

    if (oracleCaught !== totalBugs || !coldReport.gate.passed || !warmReport.gate.passed || cachedCount === 0) {
      process.exitCode = 1;
    }
  } finally {
    if (prevVaultDir === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prevVaultDir;
    }
    removeDirSafe(rootTmp);
  }
}

runBenchmarks().catch((err: unknown) => {
  const detail = err as { stack?: string; message?: string };
  process.stderr.write(`${detail?.stack || detail?.message || err}\n`);
  process.exitCode = 1;
});
