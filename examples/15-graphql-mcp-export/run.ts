#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  exportGraphqlSchema,
  exportMcpServer,
  ingest,
  ingestGraphql,
  isGraphqlIntrospectionDoc,
  makeDefaultContract,
  parseGraphqlSchema,
  readContract,
  readHoldouts,
  writeContract,
  type ContractV02,
  type Domain
} from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  holdouts?: number;
  addedInvariants?: number;
  mergedDomains?: string[];
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface McpToolCallEnvelope {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

interface HttpToolPayload {
  ok?: boolean;
  status?: number;
  body?: Record<string, unknown>;
}

interface CliToolPayload {
  ok?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
}

const ANSI_RE = /\x1b\[[0-9;]*m/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const OPENAPI_SPEC = path.join(HERE, "openapi.yaml");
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

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startReleaseHubMockServer(expectedAuthHeader: string): Promise<{
  url: string;
  port: number;
  requests: Array<{ method: string; url: string; auth: string | undefined }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string; auth: string | undefined }> = [];
  const catalog = [
    {
      id: "11111111-1111-4111-8111-111111111142",
      tag: "v2.4.0",
      name: "Equinox",
      channel: "stable",
      published: true
    },
    {
      id: "11111111-1111-4111-8111-111111111143",
      tag: "v2.5.0-beta.1",
      name: "Solstice Preview",
      channel: "beta",
      published: false
    }
  ];

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const rawUrl = req.url ?? "/";
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      requests.push({ method, url: rawUrl, auth });

      const sendJson = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (method === "GET" && parsed.pathname === "/health") {
        sendJson(200, { ok: true, service: "release-hub", version: "1.4.0" });
        return;
      }

      if (method === "GET" && parsed.pathname === "/v1/releases") {
        if (auth !== expectedAuthHeader) {
          sendJson(401, { error: "unauthorized" });
          return;
        }
        const channel = parsed.searchParams.get("channel") ?? "stable";
        const limit = Number.parseInt(parsed.searchParams.get("limit") ?? "5", 10);
        const filtered = catalog.filter((r) => r.channel === channel).slice(0, Number.isFinite(limit) ? limit : 5);
        sendJson(200, { channel, total: filtered.length, items: filtered });
        return;
      }

      if (method === "GET" && parsed.pathname === "/v1/releases/42") {
        sendJson(200, catalog[0]);
        return;
      }

      if (method === "POST" && parsed.pathname === "/v1/releases") {
        if (auth !== expectedAuthHeader) {
          sendJson(401, { error: "unauthorized" });
          return;
        }
        const bodyText = await readRequestBody(req);
        const payload = JSON.parse(bodyText) as { name?: string; tag?: string; channel?: string };
        sendJson(201, {
          id: "22222222-2222-4222-8222-222222222299",
          tag: payload.tag ?? "v2.5.0",
          name: payload.name ?? "Solstice",
          channel: payload.channel ?? "stable",
          published: true
        });
        return;
      }

      sendJson(404, { error: "not_found", path: parsed.pathname });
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
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

function startSpawnedMcpServer(scriptPath: string, env: Record<string, string | undefined> = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
    windowsHide: true
  });

  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const strayStdoutLines: string[] = [];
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
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        strayStdoutLines.push(line);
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
        reject(new Error(`Timed out waiting for ${method}; stderr=${stderr}`));
      }, 20000);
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
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n"
    );
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "close").catch(() => {});
    }
  }

  return {
    request,
    notify,
    close,
    stderr: () => stderr,
    strayStdoutLines: () => strayStdoutLines
  };
}

function parseToolPayload<T>(rpc: RpcResponse): { envelope: McpToolCallEnvelope; data: T } {
  assert.equal(rpc.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(rpc.error)}`);
  const envelope = rpc.result as McpToolCallEnvelope;
  assert.ok(Array.isArray(envelope.content) && envelope.content.length >= 1, "expected MCP text content");
  const text = envelope.content[0]?.text ?? "";
  return { envelope, data: JSON.parse(text) as T };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex15-"));
const vaultDir = path.join(workDir, "vault");
const cliDir = path.join(workDir, "cli-ws");
const exportDir = path.join(workDir, "exports");
const gqlRoundtripDir = path.join(workDir, "gql-roundtrip");
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(cliDir, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });
fs.mkdirSync(gqlRoundtripDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // 1. Ingest OpenAPI 3.0.3 (GET + POST, auth headers stripped) + ingest CLI -> merge unified contract
  const apiIngested = await ingest({
    source: OPENAPI_SPEC,
    domain: "api",
    includeMutating: true,
    offline: true,
    headers: { Authorization: "Bearer demo-secret-token-999" },
    cwd: workDir
  });
  assert.equal(apiIngested.domain, "api");
  assert.equal(apiIngested.invariants.length, 4, "expected 3 GET + 1 POST OpenAPI invariants");

  const apiBase = makeDefaultContract({
    name: "release-hub",
    domain: "api",
    source: OPENAPI_SPEC
  });
  const apiContract: ContractV02 = {
    ...apiBase,
    target: {
      name: "release-hub",
      domains: ["api"] as Domain[],
      sources: apiIngested.sources
    },
    artifacts: apiIngested.artifacts,
    invariants: apiIngested.invariants
  };
  writeContract(apiContract, workDir, { force: true, replaceHoldouts: true });

  const cliCommand = `${quote(process.execPath)} ${quote(CLI_TOOL)}`;
  const cliIngestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      cliCommand,
      "--probe",
      "list --channel stable --json",
      "--probe",
      "check --tag v2.4.0 --json",
      "--name",
      "release-cli",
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
    ["merge", "--with", cliContractPath, "--name", "release-hub"],
    workDir,
    vaultDir
  );
  assert.equal(
    mergeRes.status,
    0,
    `merge failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`
  );
  assert.equal(mergeRes.json?.ok, true);
  assert.equal(mergeRes.json?.addedInvariants, cliVisible.invariants.length);

  const unifiedContract = readContract(workDir);
  const httpCount = unifiedContract.invariants.filter((i) => i.type === "http").length;
  const cliCount = unifiedContract.invariants.filter((i) => i.type === "command").length;
  assert.equal(httpCount, 4);
  assert.equal(cliCount, cliVisible.invariants.length);
  assert.ok(unifiedContract.target.domains.includes("api"));
  assert.ok(unifiedContract.target.domains.includes("cli"));

  const unifiedJson = JSON.stringify(unifiedContract);
  assert.equal(unifiedJson.includes("demo-secret-token-999"), false, "Authorization secret must be stripped");
  assert.equal(unifiedJson.includes("rh_live_demo_secret_key"), false, "X-API-Key secret must be stripped");

  console.log(
    `1. ingest openapi.yaml + cli-tool.mjs & merge -> ok (domains=${unifiedContract.target.domains.join(",")}, invariants=${unifiedContract.invariants.length}: ${httpCount} http + ${cliCount} cli, cliHoldouts=${cliHoldouts.length})`
  );

  // 2. export-graphql (sdl + introspection) -> lossless roundtrip via parseGraphqlSchema & ingestGraphql
  const sdlOutPath = path.join(exportDir, "release-hub.graphql");
  const introOutPath = path.join(exportDir, "release-hub.introspection.json");

  const sdlCliRes = await runVibecode(
    [
      "export-graphql",
      "--format",
      "sdl",
      "--out",
      sdlOutPath,
      "--name",
      "Release Hub GraphQL",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(sdlCliRes.status, 0, `export-graphql sdl failed:\n${sdlCliRes.stdout}\n${sdlCliRes.stderr}`);
  assert.match(sdlCliRes.stdout, /\[GRAPHQL EXPORT\] GraphQL SDL/);
  assert.equal(ANSI_RE.test(sdlCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const introCliRes = await runVibecode(
    [
      "export-graphql",
      "--format",
      "introspection",
      "--out",
      introOutPath,
      "--name",
      "Release Hub GraphQL",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    introCliRes.status,
    0,
    `export-graphql introspection failed:\n${introCliRes.stdout}\n${introCliRes.stderr}`
  );
  assert.match(introCliRes.stdout, /\[GRAPHQL EXPORT\] GraphQL Introspection JSON/);
  assert.equal(ANSI_RE.test(introCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const sdlRaw = fs.readFileSync(sdlOutPath, "utf8");
  const introRaw = fs.readFileSync(introOutPath, "utf8");

  const sdkSdl = exportGraphqlSchema(unifiedContract, { format: "sdl", title: "Release Hub GraphQL" });
  const sdkIntro = exportGraphqlSchema(unifiedContract, {
    format: "introspection",
    title: "Release Hub GraphQL"
  });
  assert.equal(sdlRaw, sdkSdl.content);
  assert.equal(introRaw, sdkIntro.content);
  assert.equal(sdkSdl.exportedCount, 4);
  assert.equal(sdkSdl.skippedCount, cliCount);
  assert.deepEqual(sdkSdl.queryFields, ["health", "releases", "releases42"]);
  assert.deepEqual(sdkSdl.mutationFields, ["createReleases"]);
  assert.deepEqual(sdkIntro.queryFields, sdkSdl.queryFields);
  assert.deepEqual(sdkIntro.mutationFields, sdkSdl.mutationFields);

  for (const secret of ["demo-secret-token-999", "rh_live_demo_secret_key", ".vibecode-vault"]) {
    assert.equal(sdlRaw.includes(secret), false, `SDL leaked secret ${secret}`);
    assert.equal(introRaw.includes(secret), false, `Introspection leaked secret ${secret}`);
  }

  const introDoc = JSON.parse(introRaw) as Record<string, unknown>;
  assert.equal(isGraphqlIntrospectionDoc(introDoc), true);

  const parsedSdl = parseGraphqlSchema(sdlRaw);
  const parsedIntro = parseGraphqlSchema(introRaw);
  assert.deepEqual(
    parsedSdl.queries.map((q) => q.name),
    ["health", "releases", "releases42"]
  );
  assert.deepEqual(
    parsedIntro.queries.map((q) => q.name),
    parsedSdl.queries.map((q) => q.name)
  );
  assert.deepEqual(
    parsedSdl.mutations.map((m) => m.name),
    ["createReleases"]
  );
  assert.deepEqual(
    parsedIntro.mutations.map((m) => m.name),
    parsedSdl.mutations.map((m) => m.name)
  );
  assert.ok(parsedSdl.inputs["CreateReleasesInput"], "expected CreateReleasesInput input object");
  assert.ok(parsedIntro.inputs["CreateReleasesInput"], "expected CreateReleasesInput in introspection");

  const roundtripSdl = await ingestGraphql({
    source: sdlOutPath,
    includeMutating: true,
    offline: true,
    cwd: gqlRoundtripDir
  });
  const roundtripIntro = await ingestGraphql({
    source: introOutPath,
    includeMutating: true,
    offline: true,
    cwd: gqlRoundtripDir
  });
  assert.equal(roundtripSdl.invariants.length, 4);
  assert.equal(roundtripIntro.invariants.length, 4);
  assert.deepEqual(
    roundtripIntro.invariants.map((i) => i.id),
    roundtripSdl.invariants.map((i) => i.id)
  );

  console.log(
    `2. export-graphql (sdl, introspection) & lossless roundtrip -> ok (queries=${parsedSdl.queries.length}, mutations=${parsedSdl.mutations.length}, types=${sdkSdl.typeNames.length}, roundtrip=${roundtripSdl.invariants.length}/${roundtripIntro.invariants.length} invariants)`
  );

  // 3. export-mcp (node-mjs + ts) -> live ephemeral HTTP mock server + stdio JSON-RPC 2.0 HTTP & CLI tools/call
  const runtimeAuthHeader = "Bearer live-mcp-runtime-token";
  const mockServer = await startReleaseHubMockServer(runtimeAuthHeader);

  try {
    const mcpMjsPath = path.join(exportDir, "release-hub-mcp.mjs");
    const mcpTsPath = path.join(exportDir, "release-hub-mcp.ts");

    const mjsCliRes = await runVibecode(
      [
        "export-mcp",
        "--format",
        "node-mjs",
        "--out",
        mcpMjsPath,
        "--name",
        "Release Hub MCP",
        "--base-url",
        mockServer.url,
        "--pretty"
      ],
      workDir,
      vaultDir
    );
    assert.equal(mjsCliRes.status, 0, `export-mcp node-mjs failed:\n${mjsCliRes.stdout}\n${mjsCliRes.stderr}`);
    assert.match(mjsCliRes.stdout, /\[MCP SERVER\] node-mjs/);
    assert.equal(ANSI_RE.test(mjsCliRes.stdout), false, "piped --pretty must emit zero ANSI");

    const tsCliRes = await runVibecode(
      [
        "export-mcp",
        "--format",
        "ts",
        "--out",
        mcpTsPath,
        "--name",
        "Release Hub MCP",
        "--base-url",
        mockServer.url,
        "--pretty"
      ],
      workDir,
      vaultDir
    );
    assert.equal(tsCliRes.status, 0, `export-mcp ts failed:\n${tsCliRes.stdout}\n${tsCliRes.stderr}`);
    assert.match(tsCliRes.stdout, /\[MCP SERVER\] ts/);
    assert.equal(ANSI_RE.test(tsCliRes.stdout), false, "piped --pretty must emit zero ANSI");

    const mjsRaw = fs.readFileSync(mcpMjsPath, "utf8");
    const tsRaw = fs.readFileSync(mcpTsPath, "utf8");
    const sdkMjs = exportMcpServer(unifiedContract, {
      format: "node-mjs",
      title: "Release Hub MCP",
      baseUrl: mockServer.url
    });
    const sdkTs = exportMcpServer(unifiedContract, {
      format: "ts",
      title: "Release Hub MCP",
      baseUrl: mockServer.url
    });
    assert.equal(mjsRaw, sdkMjs.content);
    assert.equal(tsRaw, sdkTs.content);
    assert.equal(sdkMjs.exportedCount, httpCount + cliCount);
    assert.equal(sdkMjs.skippedCount, 0);
    assert.deepEqual(sdkTs.toolNames, sdkMjs.toolNames);
    assert.equal(/shell\s*:\s*true/i.test(mjsRaw), false, "generated MCP server must never use shell: true");
    assert.equal(/shell\s*:\s*true/i.test(tsRaw), false, "generated TS MCP server must never use shell: true");

    for (const secret of ["demo-secret-token-999", "rh_live_demo_secret_key", ".vibecode-vault"]) {
      assert.equal(mjsRaw.includes(secret), false, `node-mjs MCP leaked secret ${secret}`);
      assert.equal(tsRaw.includes(secret), false, `ts MCP leaked secret ${secret}`);
    }

    const syntaxCheck = spawnSync(process.execPath, ["--check", mcpMjsPath], {
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(syntaxCheck.status, 0, `node --check failed:\n${syntaxCheck.stderr}`);

    // Spawn generated node-mjs stdio MCP server and run live JSON-RPC 2.0 session
    const mcpMjs = startSpawnedMcpServer(mcpMjsPath, {
      MCP_TARGET_URL: mockServer.url,
      MCP_AUTH_HEADER: runtimeAuthHeader
    });

    try {
      const initRes = (await mcpMjs.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ex15-runner", version: "1.0.0" }
      })) as {
        jsonrpc: string;
        result: {
          protocolVersion: string;
          capabilities: { tools: { listChanged: boolean } };
          serverInfo: { name: string; version: string };
        };
      };
      assert.equal(initRes.jsonrpc, "2.0");
      assert.equal(initRes.result.protocolVersion, "2025-06-18");
      assert.deepEqual(initRes.result.capabilities.tools, { listChanged: false });
      assert.equal(initRes.result.serverInfo.name, "release-hub");

      mcpMjs.notify("notifications/initialized");
      const pingRes = await mcpMjs.request("ping");
      assert.deepEqual(pingRes.result, {});

      const listRes = (await mcpMjs.request("tools/list")) as {
        result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> };
      };
      const listedNames = listRes.result.tools.map((t) => t.name);
      assert.deepEqual(listedNames, sdkMjs.toolNames);

      const getReleasesTool = listedNames.find((n) => n === "get_v1_releases");
      const postReleasesTool = listedNames.find((n) => n === "post_v1_releases");
      const cliListTool = listedNames.find((n) => n.startsWith("cli_") && n.includes("list"));
      const cliCheckTool = listedNames.find((n) => n.startsWith("cli_") && n.includes("check"));
      assert.ok(getReleasesTool, `expected get_v1_releases in ${listedNames.join(", ")}`);
      assert.ok(postReleasesTool, `expected post_v1_releases in ${listedNames.join(", ")}`);
      assert.ok(cliListTool, `expected CLI list tool in ${listedNames.join(", ")}`);
      assert.ok(cliCheckTool, `expected CLI check tool in ${listedNames.join(", ")}`);

      // Live HTTP GET tool call with runtime auth header + query override
      const httpGetRpc = await mcpMjs.request("tools/call", {
        name: getReleasesTool,
        arguments: { query: { channel: "beta", limit: 2 } }
      });
      const httpGet = parseToolPayload<HttpToolPayload>(httpGetRpc);
      assert.equal(httpGet.envelope.isError, undefined);
      assert.equal(httpGet.data.ok, true);
      assert.equal(httpGet.data.status, 200);
      assert.equal(httpGet.data.body?.channel, "beta");
      assert.equal(httpGet.data.body?.total, 1);

      // Live HTTP POST tool call with JSON body returning 201
      const httpPostRpc = await mcpMjs.request("tools/call", {
        name: postReleasesTool,
        arguments: {
          body: { name: "Aurora", tag: "v2.5.0", channel: "stable" }
        }
      });
      const httpPost = parseToolPayload<HttpToolPayload>(httpPostRpc);
      assert.equal(httpPost.envelope.isError, undefined);
      assert.equal(httpPost.data.ok, true);
      assert.equal(httpPost.data.status, 201);
      assert.equal(httpPost.data.body?.name, "Aurora");
      assert.equal(httpPost.data.body?.tag, "v2.5.0");
      assert.equal(httpPost.data.body?.published, true);

      // Live CLI tools/call (list with dynamic --channel beta override + check with --tag v3.1.0)
      const cliListRpc = await mcpMjs.request("tools/call", {
        name: cliListTool,
        arguments: { flags: { channel: "beta" } }
      });
      const cliList = parseToolPayload<CliToolPayload>(cliListRpc);
      assert.equal(cliList.envelope.isError, undefined);
      assert.equal(cliList.data.ok, true);
      assert.equal(cliList.data.exitCode, 0);
      const cliListJson = JSON.parse(cliList.data.stdout ?? "{}") as {
        ok?: boolean;
        channel?: string;
        count?: number;
      };
      assert.equal(cliListJson.ok, true);
      assert.equal(cliListJson.channel, "beta");
      assert.equal(cliListJson.count, 1);

      const cliCheckRpc = await mcpMjs.request("tools/call", {
        name: cliCheckTool,
        arguments: { flags: { tag: "v3.1.0" } }
      });
      const cliCheck = parseToolPayload<CliToolPayload>(cliCheckRpc);
      assert.equal(cliCheck.envelope.isError, undefined);
      assert.equal(cliCheck.data.ok, true);
      assert.equal(cliCheck.data.exitCode, 0);
      const cliCheckJson = JSON.parse(cliCheck.data.stdout ?? "{}") as {
        ok?: boolean;
        tag?: string;
        major?: number;
        minor?: number;
      };
      assert.equal(cliCheckJson.ok, true);
      assert.equal(cliCheckJson.tag, "v3.1.0");
      assert.equal(cliCheckJson.major, 3);
      assert.equal(cliCheckJson.minor, 1);

      assert.deepEqual(mcpMjs.strayStdoutLines(), [], "MCP stdout must contain only JSON-RPC frames");
      assert.equal(mcpMjs.stderr(), "", "expected clean stderr on node-mjs MCP server");
    } finally {
      await mcpMjs.close();
    }

    // Also prove generated TypeScript MCP server runs natively on Node 24
    const mcpTs = startSpawnedMcpServer(mcpTsPath, {
      MCP_TARGET_URL: mockServer.url,
      MCP_AUTH_HEADER: runtimeAuthHeader
    });
    try {
      const tsInit = (await mcpTs.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ex15-ts-runner", version: "1.0.0" }
      })) as { result: { serverInfo: { name: string } } };
      assert.equal(tsInit.result.serverInfo.name, "release-hub");

      const tsList = (await mcpTs.request("tools/list")) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        tsList.result.tools.map((t) => t.name),
        sdkTs.toolNames
      );
      assert.deepEqual(mcpTs.strayStdoutLines(), []);
    } finally {
      await mcpTs.close();
    }

    console.log(
      `3. export-mcp (node-mjs, ts) & live stdio JSON-RPC 2.0 -> ok (tools=${sdkMjs.exportedCount}: ${httpCount} http + ${cliCount} cli, live=GET 200 / POST 201 / CLI exit 0, mockHits=${mockServer.requests.length})`
    );
  } finally {
    await mockServer.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(workDir);
}
