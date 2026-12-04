#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02, Diagnostic, ParityReport } from "../../dist/core/types.js";
import { parseYaml } from "../../dist/core/yaml.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  warnings?: Diagnostic[];
  format?: string;
  endpointCount?: number;
  pathCount?: number;
  exportedCount?: number;
  skippedCount?: number;
  outPath?: string;
  gate?: { passed?: boolean; status?: string };
  hard?: { passed?: number; failed?: number; evaluated?: number; parity?: number };
  results?: ParityReport["results"];
}

interface ChildRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface CliRunResult extends ChildRunResult {
  json: CliJson | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const DEMO_SECRETS = [
  "PROJECTS_DEMO_BEARER_TOKEN_1101",
  "PROJECTS_DEMO_QUERY_KEY_1102",
  "PROJECTS_DEMO_BEARER_TOKEN_1103",
  "PROJECTS_DEMO_SESSION_COOKIE_1104",
  "PROJECTS_DEMO_BEARER_TOKEN_1105"
] as const;

const CLEAN_PROJECTS = [
  { id: "prj-101", name: "Apollo", status: "active", budgetCents: 125000, owner: "ada" },
  { id: "prj-102", name: "Boreal", status: "archived", budgetCents: 84000, owner: "grace" }
] as const;

function createProjectsServer(mutated: boolean): Server {
  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "projects-api", version: "1.0.0" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/v1/projects") {
      const statusFilter = reqUrl.searchParams.get("status");
      if (mutated) {
        // Still returns HTTP 200 valid JSON, but drifts numeric fields to strings
        // and drops the required `owner` key on project items.
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            filter: statusFilter || "all",
            total: "1",
            projects: [
              { id: "prj-101", name: "Apollo", status: "active", budgetCents: "125000" }
            ]
          })
        );
        return;
      }

      const items = statusFilter
        ? CLEAN_PROJECTS.filter((project) => project.status === statusFilter)
        : CLEAN_PROJECTS;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          filter: statusFilter || "all",
          total: items.length,
          projects: items
        })
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/projects") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let parsed: { name?: string; budgetCents?: number } = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            name?: string;
            budgetCents?: number;
          };
        } catch {
          parsed = {};
        }

        if (mutated) {
          res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: true,
              project: {
                id: "prj-103",
                name: parsed.name ?? "Untitled",
                status: "active",
                budgetCents: String(parsed.budgetCents ?? 0)
              }
            })
          );
          return;
        }

        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            project: {
              id: "prj-103",
              name: parsed.name ?? "Untitled",
              status: "active",
              budgetCents: typeof parsed.budgetCents === "number" ? parsed.budgetCents : 0,
              owner: "ada"
            }
          })
        );
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });
}

function listen(server: Server): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from HTTP server"));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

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

// Must use async spawn (never spawnSync) because the ephemeral HTTP servers run in this process.
function spawnNode(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): Promise<ChildRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running node ${args.join(" ")}`));
    }, 30_000);
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function runVibecode(args: string[], cwd: string): Promise<CliRunResult> {
  const res = await spawnNode([CLI, ...args], cwd);
  let json: CliJson | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as CliJson) : null;
  } catch {
    json = null;
  }
  return { ...res, json };
}

function assertNoSecretsLeaked(
  files: Array<{ label: string; content: string }>,
  secrets: readonly string[]
): void {
  for (const file of files) {
    for (const secret of secrets) {
      assert.equal(
        file.content.includes(secret),
        false,
        `${file.label} must never contain stripped secret "${secret}"`
      );
    }
  }
}

function buildMockPlaywrightModule(): string {
  return [
    'import assert from "node:assert/strict";',
    "",
    "const queue = [];",
    "",
    "const request = {",
    "  async fetch(url, opts = {}) {",
    "    const ctrl = new AbortController();",
    "    const timer = setTimeout(() => ctrl.abort(), opts.timeout ?? 10000);",
    "    try {",
    '      const body = opts.data === undefined ? undefined : (typeof opts.data === "string" ? opts.data : JSON.stringify(opts.data));',
    '      const res = await fetch(url, { method: opts.method || "GET", headers: opts.headers, body, signal: ctrl.signal });',
    "      const text = await res.text();",
    "      const headers = {};",
    "      res.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });",
    "      return {",
    "        status: () => res.status,",
    "        headers: () => headers,",
    "        text: async () => text,",
    "        json: async () => JSON.parse(text)",
    "      };",
    "    } finally {",
    "      clearTimeout(timer);",
    "    }",
    "  }",
    "};",
    "",
    "export const test = Object.assign(",
    "  (title, fn) => { queue.push({ title, fn }); },",
    "  {",
    "    describe: (_title, fn) => { fn(); },",
    "    use: (_opts) => {}",
    "  }",
    ");",
    "",
    "function makeMatchers(actual, negated) {",
    "  const check = (cond, msg) => {",
    "    if (negated ? cond : !cond) throw new Error(msg);",
    "  };",
    "  return {",
    "    toBe(expected) {",
    "      check(Object.is(actual, expected), `expected ${JSON.stringify(actual)} toBe ${JSON.stringify(expected)}`);",
    "    },",
    "    toEqual(expected) {",
    "      let eq = false;",
    "      try { assert.deepStrictEqual(actual, expected); eq = true; } catch { eq = false; }",
    "      check(eq, `expected ${JSON.stringify(actual)} toEqual ${JSON.stringify(expected)}`);",
    "    },",
    "    toContain(expected) {",
    "      const ok = Array.isArray(actual) ? actual.includes(expected) : String(actual).includes(String(expected));",
    "      check(ok, `expected ${JSON.stringify(actual)} toContain ${JSON.stringify(expected)}`);",
    "    },",
    "    toBeDefined() { check(actual !== undefined, 'expected value to be defined'); },",
    "    toBeGreaterThan(n) { check(Number(actual) > n, `expected ${actual} > ${n}`); },",
    "    toBeGreaterThanOrEqual(n) { check(Number(actual) >= n, `expected ${actual} >= ${n}`); },",
    "    toBeLessThan(n) { check(Number(actual) < n, `expected ${actual} < ${n}`); },",
    "    toBeLessThanOrEqual(n) { check(Number(actual) <= n, `expected ${actual} <= ${n}`); },",
    "    toMatch(re) {",
    "      const rx = re instanceof RegExp ? re : new RegExp(re);",
    "      check(rx.test(String(actual)), `expected ${JSON.stringify(actual)} to match ${rx}`);",
    "    }",
    "  };",
    "}",
    "",
    "export function expect(actual) {",
    "  return { ...makeMatchers(actual, false), not: makeMatchers(actual, true) };",
    "}",
    "",
    "export async function runAll() {",
    "  if (queue.length === 0) {",
    '    throw new Error("No Playwright tests were registered");',
    "  }",
    "  for (const item of queue) {",
    "    await item.fn({ request });",
    "  }",
    "  return queue.length;",
    "}",
    ""
  ].join("\n");
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex11-"));

try {
  const curlDir = path.join(workDir, "curl-workspace");
  const roundtripDir = path.join(workDir, "openapi-roundtrip-workspace");
  const harnessDir = path.join(workDir, "playwright-harness");
  fs.mkdirSync(curlDir, { recursive: true });
  fs.mkdirSync(roundtripDir, { recursive: true });
  fs.mkdirSync(harnessDir, { recursive: true });

  const tracesPath = path.join(curlDir, "traces.curl");
  fs.copyFileSync(path.join(HERE, "traces.curl"), tracesPath);

  const cleanApi = await listen(createProjectsServer(false));
  const brokenApi = await listen(createProjectsServer(true));

  try {
    const curlContractPath = path.join(curlDir, ".vibecode", "contract.json");
    const curlSpecPath = path.join(curlDir, ".vibecode", "SPEC.md");

    // 1. Zero-flag cURL ingest against the clean local server with automatic secret stripping
    const curlIngest = await runVibecode(
      ["ingest", "--source", tracesPath, "--base-url", cleanApi.url, "--force"],
      curlDir
    );
    assert.equal(
      curlIngest.status,
      0,
      `cURL ingest failed:\n${curlIngest.stdout}\n${curlIngest.stderr}`
    );
    assert.equal(curlIngest.json?.ok, true);
    assert.equal(curlIngest.json?.domain, "api");
    assert.equal(curlIngest.json?.invariants, 3, `expected 3 GET invariants, got ${curlIngest.json?.invariants}`);
    assert.ok(
      curlIngest.json?.warnings?.some((w) => /Skipped 1 mutating cURL request/i.test(w.message)),
      `expected skipped mutating POST warning, got ${JSON.stringify(curlIngest.json?.warnings)}`
    );
    assert.equal(fs.existsSync(curlContractPath), true, "expected .vibecode/contract.json");
    assert.equal(fs.existsSync(curlSpecPath), true, "expected .vibecode/SPEC.md");

    const curlContractRaw = fs.readFileSync(curlContractPath, "utf8");
    const curlSpecRaw = fs.readFileSync(curlSpecPath, "utf8");
    assertNoSecretsLeaked(
      [
        { label: "curl contract.json", content: curlContractRaw },
        { label: "curl SPEC.md", content: curlSpecRaw },
        { label: "curl ingest stdout", content: curlIngest.stdout },
        { label: "curl ingest stderr", content: curlIngest.stderr }
      ],
      DEMO_SECRETS
    );

    const curlContract = JSON.parse(curlContractRaw) as ContractV02;
    assert.equal(curlContract.target.sources[0]?.kind, "curl");
    assert.equal(curlContract.target.sources[0]?.meta?.redactedSecrets, true);

    console.log(
      `1. curl ingest -> ok (${curlIngest.json?.invariants} invariants, secrets stripped)`
    );

    // 2. Compile the ingested contract into OpenAPI 3.0.3 YAML
    const openApiPath = path.join(workDir, "openapi.yaml");
    const exportedOpenApi = await runVibecode(
      [
        "export-openapi",
        "--format",
        "yaml",
        "--out",
        openApiPath,
        "--name",
        "Projects API",
        "--base-url",
        cleanApi.url
      ],
      curlDir
    );
    assert.equal(
      exportedOpenApi.status,
      0,
      `export-openapi failed:\n${exportedOpenApi.stdout}\n${exportedOpenApi.stderr}`
    );
    assert.equal(exportedOpenApi.json?.ok, true);
    assert.equal(exportedOpenApi.json?.format, "yaml");
    assert.equal(exportedOpenApi.json?.endpointCount, 2);
    assert.equal(exportedOpenApi.json?.pathCount, 2);
    assert.equal(fs.existsSync(openApiPath), true, "expected openapi.yaml");

    const openApiRaw = fs.readFileSync(openApiPath, "utf8");
    assertNoSecretsLeaked(
      [
        { label: "openapi.yaml", content: openApiRaw },
        { label: "export-openapi stdout", content: exportedOpenApi.stdout },
        { label: "export-openapi stderr", content: exportedOpenApi.stderr }
      ],
      DEMO_SECRETS
    );

    const parsedOpenApi = parseYaml(openApiRaw) as Record<string, unknown>;
    assert.equal(parsedOpenApi.openapi, "3.0.3");
    assert.deepEqual(parsedOpenApi.info, { title: "Projects API", version: "1.0.0" });
    assert.deepEqual(parsedOpenApi.servers, [{ url: cleanApi.url }]);

    const paths = parsedOpenApi.paths as Record<string, Record<string, Record<string, unknown>>>;
    assert.ok("/health" in paths, "expected /health path in exported OpenAPI YAML");
    assert.ok("/v1/projects" in paths, "expected /v1/projects path in exported OpenAPI YAML");
    const projectsGet = paths["/v1/projects"].get;
    const projectsResp200 = (projectsGet.responses as Record<string, Record<string, unknown>>)["200"];
    const projectsSchema = (
      (projectsResp200.content as Record<string, Record<string, unknown>>)["application/json"]
    ).schema as Record<string, unknown>;
    assert.equal(projectsSchema.type, "object");
    assert.ok(Array.isArray(projectsSchema.required), "expected required keys in /v1/projects schema");

    console.log(
      `2. export-openapi yaml -> ok (${exportedOpenApi.json?.endpointCount} endpoints, ${exportedOpenApi.json?.pathCount} paths)`
    );

    // 3. Roundtrip ingest openapi.yaml into a second isolated workspace & verify clean vs broken server
    const roundtripIngest = await runVibecode(
      ["ingest", "--source", openApiPath, "--base-url", cleanApi.url, "--force"],
      roundtripDir
    );
    assert.equal(
      roundtripIngest.status,
      0,
      `OpenAPI roundtrip ingest failed:\n${roundtripIngest.stdout}\n${roundtripIngest.stderr}`
    );
    assert.equal(roundtripIngest.json?.ok, true);
    assert.equal(roundtripIngest.json?.domain, "api");
    assert.equal(roundtripIngest.json?.invariants, 2);

    const roundtripContractRaw = fs.readFileSync(
      path.join(roundtripDir, ".vibecode", "contract.json"),
      "utf8"
    );
    const roundtripSpecRaw = fs.readFileSync(
      path.join(roundtripDir, ".vibecode", "SPEC.md"),
      "utf8"
    );
    assertNoSecretsLeaked(
      [
        { label: "roundtrip contract.json", content: roundtripContractRaw },
        { label: "roundtrip SPEC.md", content: roundtripSpecRaw }
      ],
      DEMO_SECRETS
    );

    const cleanVerify = await runVibecode(
      ["verify", "--target", cleanApi.url, "--no-report"],
      roundtripDir
    );
    assert.equal(
      cleanVerify.status,
      0,
      `expected clean verify exit 0, got ${cleanVerify.status}\n${cleanVerify.stdout}\n${cleanVerify.stderr}`
    );
    assert.equal(cleanVerify.json?.gate?.passed, true);
    assert.equal(cleanVerify.json?.hard?.passed, 2);
    assert.equal(cleanVerify.json?.hard?.failed, 0);

    const brokenVerify = await runVibecode(
      ["verify", "--target", brokenApi.url, "--no-report"],
      roundtripDir
    );
    assert.equal(
      brokenVerify.status,
      1,
      `expected broken verify exit 1, got ${brokenVerify.status}\n${brokenVerify.stdout}\n${brokenVerify.stderr}`
    );
    assert.equal(brokenVerify.json?.gate?.passed, false);
    assert.equal(brokenVerify.json?.hard?.passed, 1);
    assert.equal(brokenVerify.json?.hard?.failed, 1);

    const failedInv = brokenVerify.json?.results?.find((r) => r.status === "fail");
    assert.ok(failedInv, "expected failing invariant on broken HTTP 200 schema drift");
    assert.ok(
      failedInv.failures?.some((msg) => /integer/i.test(msg) || /owner/i.test(msg)),
      `expected schema type or missing-key failure, got ${JSON.stringify(failedInv.failures)}`
    );

    console.log(
      `3. openapi roundtrip ingest & verify -> ok (clean=exit ${cleanVerify.status}, broken=exit ${brokenVerify.status})`
    );

    // 4. Export Playwright .spec.ts and execute the emitted HTTP tests in an isolated .mjs harness
    const playwrightOutPath = path.join(workDir, "projects.spec.ts");
    const exportedPlaywright = await runVibecode(
      [
        "export-tests",
        "--format",
        "playwright",
        "--out",
        playwrightOutPath,
        "--target",
        cleanApi.url
      ],
      roundtripDir
    );
    assert.equal(
      exportedPlaywright.status,
      0,
      `export-tests playwright failed:\n${exportedPlaywright.stdout}\n${exportedPlaywright.stderr}`
    );
    assert.equal(exportedPlaywright.json?.ok, true);
    assert.equal(exportedPlaywright.json?.format, "playwright");
    assert.equal(exportedPlaywright.json?.exportedCount, 2);
    assert.equal(exportedPlaywright.json?.skippedCount, 0);
    assert.equal(fs.existsSync(playwrightOutPath), true, "expected projects.spec.ts");

    const playwrightRaw = fs.readFileSync(playwrightOutPath, "utf8");
    assert.ok(
      playwrightRaw.includes('import { test, expect } from "@playwright/test";'),
      "expected @playwright/test import in generated projects.spec.ts"
    );
    assert.ok(
      playwrightRaw.includes("process.env.VIBECODE_TARGET"),
      "expected runtime VIBECODE_TARGET hook in generated projects.spec.ts"
    );
    assert.equal(
      /from\s+["']vibecode-anything/.test(playwrightRaw),
      false,
      "generated projects.spec.ts must have zero runtime dependency on vibecode-anything"
    );
    assertNoSecretsLeaked(
      [
        { label: "projects.spec.ts", content: playwrightRaw },
        { label: "export-tests stdout", content: exportedPlaywright.stdout },
        { label: "export-tests stderr", content: exportedPlaywright.stderr }
      ],
      DEMO_SECRETS
    );

    // Strip ONLY the @playwright/test import and wire in a minimal Node fetch-backed mock
    const mockPlaywrightPath = path.join(harnessDir, "mock-playwright.mjs");
    const liveSpecPath = path.join(harnessDir, "projects-live.spec.ts");
    const harnessEntryPath = path.join(harnessDir, "run-harness.mjs");

    fs.writeFileSync(mockPlaywrightPath, buildMockPlaywrightModule(), "utf8");
    const adaptedSpec = playwrightRaw.replace(
      'import { test, expect } from "@playwright/test";',
      'import { test, expect } from "./mock-playwright.mjs";'
    );
    assert.notEqual(adaptedSpec, playwrightRaw, "expected @playwright/test import replacement");
    fs.writeFileSync(liveSpecPath, adaptedSpec, "utf8");
    fs.writeFileSync(
      harnessEntryPath,
      [
        'import { runAll } from "./mock-playwright.mjs";',
        'import "./projects-live.spec.ts";',
        "",
        "const count = await runAll();",
        "console.log(`executed ${count} playwright tests`);",
        ""
      ].join("\n"),
      "utf8"
    );

    const passEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_TARGET: cleanApi.url };
    delete passEnv.NODE_TEST_CONTEXT;
    const passRun = await spawnNode([harnessEntryPath], harnessDir, passEnv);
    assert.equal(
      passRun.status,
      0,
      `expected exported Playwright HTTP tests to pass against clean server:\nstdout:\n${passRun.stdout}\nstderr:\n${passRun.stderr}`
    );

    const failEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_TARGET: brokenApi.url };
    delete failEnv.NODE_TEST_CONTEXT;
    const failRun = await spawnNode([harnessEntryPath], harnessDir, failEnv);
    assert.notEqual(
      failRun.status,
      0,
      `expected exported Playwright HTTP tests to fail against mutated server:\nstdout:\n${failRun.stdout}\nstderr:\n${failRun.stderr}`
    );

    console.log(
      `4. export-tests playwright & live http execution -> ok (exported ${exportedPlaywright.json?.exportedCount} tests, pass=ok, mutated=fail)`
    );
  } finally {
    await closeServer(cleanApi.server);
    await closeServer(brokenApi.server);
  }
} finally {
  removeDirSafe(workDir);
}
