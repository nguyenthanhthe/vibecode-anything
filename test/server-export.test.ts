import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exportServerScaffold,
  formatPrettyServerExport,
  writeServerScaffold
} from "../dist/core/server-export.js";
import type { ServerExportFormat } from "../dist/core/server-export.js";
import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateJsonSchema } from "../dist/core/schema.js";
import { verifyContract } from "../dist/oracles/index.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeContract(invariants: Invariant[], name = "scaffold-suite"): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api", source: "http://127.0.0.1" });
  return {
    ...base,
    target: {
      name,
      domains: ["api", "web"],
      sources: [{ id: "src-1", kind: "api", ref: "http://127.0.0.1", meta: {} }]
    },
    invariants
  };
}

function makeTempDir(prefix = "vibecode-server-export-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function detectPythonCommand(): string | null {
  for (const cmd of ["python3", "python"]) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0 && /Python 3\./i.test(`${res.stdout}${res.stderr}`)) {
      return cmd;
    }
  }
  return null;
}

interface SpawnedServer {
  url: string;
  close(): Promise<void>;
}

async function spawnScaffoldProcess(
  command: string,
  args: string[],
  env: Record<string, string | undefined> = {}
): Promise<SpawnedServer> {
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stdoutBuf = "";
  let stderrBuf = "";

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Timed out waiting for scaffold startup. stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 10000);

    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(
        new Error(
          `Scaffold exited before listening (code=${String(code)}, signal=${String(signal)}). stdout=${stdoutBuf} stderr=${stderrBuf}`
        )
      );
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf += chunk;
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed) as { ok?: boolean; url?: string };
          if (parsed.ok === true && typeof parsed.url === "string" && parsed.url.startsWith("http://127.0.0.1:")) {
            cleanup();
            resolve(parsed.url);
            return;
          }
        } catch {
          // wait for full line
        }
      }
    });

    child.once("error", onError);
    child.once("exit", onExit);
  });

  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(forceTimer);
        resolve();
      });
      try {
        child.kill();
      } catch {
        clearTimeout(forceTimer);
        resolve();
      }
    });

  return { url, close };
}

test("live spawned node-http server passes 100% verifyContract() parity, path params, query overlap, web_route, and 404", async () => {
  const itemPostSchema: JsonSchema = {
    $defs: {
      TagMeta: {
        type: "object",
        required: ["label"],
        properties: {
          label: { type: "string", minLength: 2 }
        }
      }
    },
    type: "object",
    additionalProperties: false,
    required: ["id", "email", "createdDate", "updatedAt", "homepage", "clientIp", "quantity", "tags", "tagMeta", "meta"],
    properties: {
      id: { type: "string", format: "uuid" },
      email: { type: "string", format: "email" },
      createdDate: { type: "string", format: "date" },
      updatedAt: { type: "string", format: "date-time" },
      homepage: { type: "string", format: "uri" },
      clientIp: { type: "string", format: "ipv4" },
      quantity: { type: "integer", minimum: 10, maximum: 100, multipleOf: 5 },
      tags: {
        type: "array",
        minItems: 3,
        uniqueItems: true,
        items: { type: "string", minLength: 3, maxLength: 16 }
      },
      tagMeta: { $ref: "#/$defs/TagMeta" },
      meta: {
        allOf: [
          {
            type: "object",
            required: ["version"],
            properties: {
              version: { type: "integer", minimum: 1 }
            }
          },
          {
            type: "object",
            required: ["status", "code"],
            properties: {
              status: { type: "string", enum: ["created", "queued"] },
              code: { type: "string", pattern: "^OK-[0-9]+$" }
            }
          }
        ]
      }
    }
  };

  const contract = makeContract([
    {
      id: "inv-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/health returns ok JSON",
      tags: ["api"],
      input: { method: "GET", path: "/v1/health" },
      expected: {
        status: 200,
        headers: { "x-service": "scaffold-demo" },
        jsonSubset: { status: "ok", healthy: true }
      },
      tolerance: {}
    },
    {
      id: "inv-items-all",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Generic GET /v1/items fallback",
      tags: ["api"],
      input: { method: "GET", path: "/v1/items" },
      expected: { status: 200, jsonSubset: { bucket: "all" } },
      tolerance: {}
    },
    {
      id: "inv-items-active",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/items?status=active returns active list",
      tags: ["api"],
      input: { method: "GET", path: "/v1/items", query: { status: "active" } },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["filter", "items"],
          properties: {
            filter: { type: "string" },
            items: {
              type: "array",
              minItems: 2,
              uniqueItems: true,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "name"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  name: { type: "string", minLength: 2 }
                }
              }
            }
          }
        },
        jsonSubset: { filter: "active" },
        jsonPaths: [
          { path: "$.filter", equals: "active" },
          { path: "$.items[0].id", matches: "^[0-9a-f-]{36}$" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-items-done",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/items?status=done returns done bucket",
      tags: ["api"],
      input: { method: "GET", path: "/v1/items?status=done" },
      expected: { status: 200, jsonSubset: { bucket: "done" } },
      tolerance: {}
    },
    {
      id: "inv-user-me",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Static GET /v1/users/me takes precedence over :id",
      tags: ["api"],
      input: { method: "GET", path: "/v1/users/me" },
      expected: { status: 200, jsonSubset: { role: "self" } },
      tolerance: {}
    },
    {
      id: "inv-user-by-id",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Parameterized GET /v1/users/:id",
      tags: ["api"],
      input: { method: "GET", path: "/v1/users/:id" },
      expected: { status: 200, jsonSubset: { role: "member" } },
      tolerance: {}
    },
    {
      id: "inv-org-member",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Braced param GET /v1/orgs/{orgId}/members/{memberId}",
      tags: ["api"],
      input: { method: "GET", path: "/v1/orgs/{orgId}/members/{memberId}" },
      expected: { status: 200, jsonSubset: { orgScoped: true } },
      tolerance: {}
    },
    {
      id: "inv-items-create",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/items returns strict Draft 2020-12 payload",
      tags: ["api"],
      input: {
        method: "POST",
        path: "/v1/items",
        body: { title: "Demo item", count: 3 }
      },
      expected: {
        status: [201, 200],
        jsonSchema: itemPostSchema,
        jsonSubset: {
          meta: {
            version: 2,
            status: "created"
          }
        },
        jsonPaths: [
          { path: "$.meta.version", equals: 2 },
          { path: "$.meta.code", matches: "^OK-[0-9]+$" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-raw-text",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/raw returns exact plain text",
      tags: ["api"],
      input: { method: "GET", path: "/v1/raw" },
      expected: { status: 200, bodyExact: "PLAIN_OK_RESPONSE" },
      tolerance: {}
    },
    {
      id: "inv-delete-item",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "DELETE /v1/items/:id returns 204",
      tags: ["api"],
      input: { method: "DELETE", path: "/v1/items/:id" },
      expected: { status: 204 },
      tolerance: {}
    },
    {
      id: "inv-web-dashboard",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET /dashboard renders HTML landmarks and interactive controls",
      tags: ["web"],
      input: { path: "/dashboard" },
      expected: {
        status: 200,
        titleContains: "Operations Dashboard",
        landmarks: [
          { tag: "header", required: true, textContains: "Top Bar" },
          { tag: "nav", required: true, textContains: "Primary Navigation" },
          { tag: "h1", required: true, textContains: "Operations Overview" },
          { tag: "main", required: true, textContains: "Live Metrics" },
          { tag: "footer", required: true, textContains: "Copyright 2026" }
        ],
        interactiveLandmarks: [
          { role: "button", tag: "button", name: "Create Item" },
          { role: "link", tag: "a", name: "View Settings" },
          { role: "textbox", tag: "input", name: "Search items" }
        ],
        visibleText: ["System nominal"],
        hiddenText: ["NEVER_RENDER_HIDDEN_BANNER"]
      },
      tolerance: {}
    }
  ]);

  const tmpDir = makeTempDir();
  const serverPath = path.join(tmpDir, "server.mjs");
  try {
    const written = writeServerScaffold(contract, serverPath, { format: "node-http" });
    assert.equal(written.format, "node-http");
    assert.equal(written.fileExtension, ".mjs");
    assert.equal(written.defaultFileName, "server.mjs");
    assert.equal(written.routeCount, 11);
    assert.equal(written.httpCount, 10);
    assert.equal(written.webCount, 1);
    assert.equal(written.skippedInvariants.length, 0);
    assert.equal(written.outPath, path.resolve(serverPath));

    const spawned = await spawnScaffoldProcess(process.execPath, [serverPath], { PORT: "0" });
    try {
      const report = await verifyContract(contract, { target: spawned.url }, { playwright: null });
      assert.equal(
        report.gate.passed,
        true,
        `Expected 100% gate pass, got failures: ${JSON.stringify(report.results.filter((r) => r.status !== "pass"))}`
      );
      assert.equal(report.hard.parity, 1);
      assert.equal(report.hard.passed, 11);
      assert.equal(report.hard.failed, 0);
      assert.equal(report.antiCheat?.status, "clean");

      // Concrete path param matching + static precedence
      const meJson = (await (await fetch(`${spawned.url}/v1/users/me`)).json()) as { role: string };
      assert.equal(meJson.role, "self");
      const user42Json = (await (await fetch(`${spawned.url}/v1/users/42`)).json()) as { role: string };
      assert.equal(user42Json.role, "member");
      const orgMemberJson = (await (await fetch(`${spawned.url}/v1/orgs/acme/members/u-9`)).json()) as {
        orgScoped: boolean;
      };
      assert.equal(orgMemberJson.orgScoped, true);

      // Query-overlap matching
      const activeJson = (await (await fetch(`${spawned.url}/v1/items?status=active`)).json()) as { filter: string };
      assert.equal(activeJson.filter, "active");
      const doneJson = (await (await fetch(`${spawned.url}/v1/items?status=done`)).json()) as { bucket: string };
      assert.equal(doneJson.bucket, "done");
      const allJson = (await (await fetch(`${spawned.url}/v1/items`)).json()) as { bucket: string };
      assert.equal(allJson.bucket, "all");

      // Strict Draft 2020-12 POST response verification
      const postRes = await fetch(`${spawned.url}/v1/items`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Demo item", count: 3 })
      });
      assert.equal(postRes.status, 201);
      const postJson = await postRes.json();
      assert.deepEqual(validateJsonSchema(postJson, itemPostSchema), []);
      assert.equal((postJson as { tagMeta?: { label?: string } }).tagMeta?.label, "sample");

      // 204 empty body
      const delRes = await fetch(`${spawned.url}/v1/items/999`, { method: "DELETE" });
      assert.equal(delRes.status, 204);
      assert.equal(await delRes.text(), "");

      // Web route HTML + hiddenText exclusion
      const dashRes = await fetch(`${spawned.url}/dashboard`);
      assert.equal(dashRes.status, 200);
      assert.match(dashRes.headers.get("content-type") ?? "", /text\/html/i);
      const html = await dashRes.text();
      assert.match(html, /<!DOCTYPE html>/i);
      assert.ok(html.includes("<title>Operations Dashboard</title>"));
      assert.ok(html.includes("System nominal"));
      assert.ok(!html.includes("NEVER_RENDER_HIDDEN_BANNER"));

      // Unknown route returns 404 JSON
      const notFoundRes = await fetch(`${spawned.url}/v1/does-not-exist`);
      assert.equal(notFoundRes.status, 404);
      assert.match(notFoundRes.headers.get("content-type") ?? "", /application\/json/i);
      const notFoundJson = (await notFoundRes.json()) as { error: string; path: string };
      assert.equal(notFoundJson.error, "not_found");
      assert.equal(notFoundJson.path, "/v1/does-not-exist");
    } finally {
      await spawned.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("strict mode, custom port, and custom title in live node-http scaffold enforce JSON body validation", async () => {
  const contract = makeContract([
    {
      id: "inv-create-order",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Create order requires title and amount",
      tags: ["api"],
      input: {
        method: "POST",
        path: "/v1/orders",
        body: { title: "Widget", amount: 42 }
      },
      expected: {
        status: 201,
        jsonSubset: { created: true }
      },
      tolerance: {}
    }
  ]);

  const tmpDir = makeTempDir();
  const serverPath = path.join(tmpDir, "strict-server.mjs");
  try {
    const res = writeServerScaffold(contract, serverPath, {
      format: "node-http",
      strict: true,
      port: 4567,
      title: "Strict Orders API"
    });
    assert.ok(res.content.includes("const DEFAULT_PORT = 4567;"));
    assert.ok(res.content.includes("const STRICT_MODE = true;"));
    assert.ok(res.content.includes('"Strict Orders API"'));

    const spawned = await spawnScaffoldProcess(process.execPath, [serverPath], { PORT: "0" });
    try {
      // verifyContract still passes 100% in strict mode!
      const report = await verifyContract(contract, { target: spawned.url }, { playwright: null });
      assert.equal(report.gate.passed, true);
      assert.equal(report.hard.parity, 1);

      // Missing body -> 400
      const emptyRes = await fetch(`${spawned.url}/v1/orders`, { method: "POST" });
      assert.equal(emptyRes.status, 400);
      const emptyJson = (await emptyRes.json()) as { error: string };
      assert.equal(emptyJson.error, "invalid_request_body");

      // Invalid JSON -> 400
      const malformedRes = await fetch(`${spawned.url}/v1/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{broken-json"
      });
      assert.equal(malformedRes.status, 400);

      // Missing required field -> 400
      const missingFieldRes = await fetch(`${spawned.url}/v1/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Widget" })
      });
      assert.equal(missingFieldRes.status, 400);
      const missingFieldJson = (await missingFieldRes.json()) as { details: string[] };
      assert.ok(missingFieldJson.details.some((d) => d.includes("amount")));

      // Wrong type -> 400
      const wrongTypeRes = await fetch(`${spawned.url}/v1/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Widget", amount: "not-a-number" })
      });
      assert.equal(wrongTypeRes.status, 400);

      // Valid payload -> 201
      const okRes = await fetch(`${spawned.url}/v1/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Widget", amount: 99 })
      });
      assert.equal(okRes.status, 201);
      const okJson = (await okRes.json()) as { created: boolean };
      assert.equal(okJson.created, true);
    } finally {
      await spawned.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("express-ts scaffold generates strict TypeScript handlers, normalized :params, static-first ordering, and strict middleware", () => {
  const contract = makeContract([
    {
      id: "inv-user-param",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Get user by id",
      tags: ["api"],
      input: { method: "GET", path: "/v1/users/{userId}" },
      expected: { status: 200, jsonSubset: { ok: true } },
      tolerance: {}
    },
    {
      id: "inv-user-me",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Get current user",
      tags: ["api"],
      input: { method: "GET", path: "/v1/users/me" },
      expected: { status: 200, jsonSubset: { me: true } },
      tolerance: {}
    },
    {
      id: "inv-create-item",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Create item",
      tags: ["api"],
      input: { method: "POST", path: "/v1/items", body: { name: "Alpha" } },
      expected: { status: 201, jsonSubset: { id: "1" } },
      tolerance: {}
    },
    {
      id: "inv-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Home page",
      tags: ["web"],
      input: { urlPath: "/" },
      expected: { status: 200, titleContains: "Acme Home" },
      tolerance: {}
    }
  ]);

  const res = exportServerScaffold(contract, {
    format: "express-ts",
    title: "Acme Express API",
    port: 8080,
    strict: true
  });

  assert.equal(res.format, "express-ts");
  assert.equal(res.fileExtension, ".ts");
  assert.equal(res.defaultFileName, "server.ts");
  assert.equal(res.routeCount, 4);
  assert.equal(res.httpCount, 3);
  assert.equal(res.webCount, 1);

  assert.ok(res.content.includes('import express from "express";'));
  assert.ok(res.content.includes('import type { NextFunction, Request, RequestHandler, Response } from "express";'));
  assert.ok(res.content.includes('const HOST = "127.0.0.1";'));
  assert.ok(res.content.includes("const DEFAULT_PORT = 8080;"));
  assert.ok(res.content.includes("export function validateRequestBody("));
  assert.ok(res.content.includes('"/v1/users/:userId"'));
  assert.ok(res.content.includes("res.status(404).json("));

  // Static route /v1/users/me registered before parameterized /v1/users/:userId
  const meIdx = res.content.indexOf('"/v1/users/me"');
  const paramIdx = res.content.indexOf('"/v1/users/:userId"');
  assert.ok(meIdx > 0 && paramIdx > 0 && meIdx < paramIdx, "Static route should precede parameterized route");

  // No non-erasable TS constructs
  assert.doesNotMatch(res.content, /\benum\s+\w+/);
  assert.doesNotMatch(res.content, /\bnamespace\s+\w+/);
});

test("python-http scaffold generates zero-dep ThreadingHTTPServer with valid Python 3 syntax and live parity", async () => {
  const contract = makeContract([
    {
      id: "inv-py-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Health endpoint",
      tags: ["api"],
      input: { method: "GET", path: "/health" },
      expected: { status: 200, headers: { "x-runtime": "python" }, jsonSubset: { ok: true } },
      tolerance: {}
    },
    {
      id: "inv-py-create",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Create record",
      tags: ["api"],
      input: { method: "POST", path: "/records", body: { name: "alpha" } },
      expected: { status: 201, jsonSubset: { saved: true } },
      tolerance: {}
    },
    {
      id: "inv-py-page",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Status page",
      tags: ["web"],
      input: { path: "/status" },
      expected: {
        status: 200,
        titleContains: "Python Status",
        landmarks: [{ tag: "h1", required: true, textContains: "Service Up" }]
      },
      tolerance: {}
    }
  ]);

  const res = exportServerScaffold(contract, {
    format: "python-http",
    title: "Python Demo Server",
    port: 9090,
    strict: true
  });

  assert.equal(res.format, "python-http");
  assert.equal(res.fileExtension, ".py");
  assert.equal(res.defaultFileName, "server.py");
  assert.equal(res.routeCount, 3);
  assert.equal(res.httpCount, 2);
  assert.equal(res.webCount, 1);
  assert.ok(res.content.includes("from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer"));
  assert.ok(res.content.includes('HOST = "127.0.0.1"'));
  assert.ok(res.content.includes("DEFAULT_PORT = 9090"));
  assert.ok(res.content.includes("STRICT_MODE = True"));

  const pythonCmd = detectPythonCommand();
  if (!pythonCmd) return;

  const tmpDir = makeTempDir();
  const pyPath = path.join(tmpDir, "server.py");
  try {
    writeServerScaffold(contract, pyPath, {
      format: "python-http",
      title: "Python Demo Server",
      port: 9090,
      strict: true
    });

    const compileRes = spawnSync(pythonCmd, ["-m", "py_compile", pyPath], { encoding: "utf8", timeout: 30000 });
    assert.equal(compileRes.status, 0, `py_compile failed: ${compileRes.stderr}`);

    const spawned = await spawnScaffoldProcess(pythonCmd, [pyPath], { PORT: "0" });
    try {
      const report = await verifyContract(contract, { target: spawned.url }, { playwright: null });
      assert.equal(report.gate.passed, true);
      assert.equal(report.hard.parity, 1);

      const badPost = await fetch(`${spawned.url}/records`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad"
      });
      assert.equal(badPost.status, 400);

      const nf = await fetch(`${spawned.url}/missing-route`);
      assert.equal(nf.status, 404);
      const nfJson = (await nf.json()) as { error: string };
      assert.equal(nfJson.error, "not_found");
    } finally {
      await spawned.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("100% holdout invisibility across all 3 formats, skippedInvariants, warnings, formatPrettyServerExport, and live 404", async () => {
  const contract = makeContract([
    {
      id: "inv-public-ping",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Public ping",
      tags: ["api"],
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, jsonSubset: { pong: true } },
      tolerance: {}
    },
    {
      id: "inv-cli-skipped",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Visible skipped CLI invariant",
      tags: ["cli"],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-holdout-api",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      holdoutHint: "HOLDOUT_HINT_NEVER_EMIT",
      description: "Secret holdout endpoint",
      tags: ["api", "holdout"],
      input: { method: "GET", path: "/internal/holdout-vault" },
      expected: { status: 200, jsonSubset: { flag: "HOLDOUT_FLAG_NEVER_LEAK" } },
      tolerance: {}
    },
    {
      id: "inv-holdout-bad-method",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "Holdout invalid method must not warn or skip",
      tags: ["api", "holdout"],
      input: { method: "CONNECT", path: "/internal/holdout-connect" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-holdout-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: "Secret holdout page",
      tags: ["web", "holdout"],
      input: { urlPath: "/internal/holdout-admin" },
      expected: {
        status: 200,
        titleContains: "HOLDOUT_ADMIN_TITLE",
        landmarks: [{ tag: "h1", required: true, textContains: "HOLDOUT_H1_TEXT" }]
      },
      tolerance: {}
    },
    {
      id: "inv-holdout-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Secret holdout cli",
      tags: ["cli", "holdout"],
      input: { args: ["--holdout-only"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const forbiddenTokens = [
    "inv-holdout-api",
    "inv-holdout-bad-method",
    "inv-holdout-web",
    "inv-holdout-cli",
    "HOLDOUT_HINT_NEVER_EMIT",
    "HOLDOUT_FLAG_NEVER_LEAK",
    "HOLDOUT_ADMIN_TITLE",
    "HOLDOUT_H1_TEXT",
    "holdout-vault",
    "holdout-connect",
    "holdout-admin",
    "--holdout-only",
    "holdout"
  ];

  const formats: ServerExportFormat[] = ["node-http", "express-ts", "python-http"];
  for (const format of formats) {
    const res = exportServerScaffold(contract, { format });
    assert.equal(res.routeCount, 1);
    assert.equal(res.httpCount, 1);
    assert.equal(res.webCount, 0);
    assert.equal(res.skippedInvariants.length, 1);
    assert.equal(res.skippedInvariants[0].id, "inv-cli-skipped");

    const pretty = formatPrettyServerExport(res, `/tmp/out${res.fileExtension}`, false);
    const combined = [
      res.content,
      pretty,
      JSON.stringify(res.skippedInvariants),
      JSON.stringify(res.warnings)
    ].join("\n");

    for (const token of forbiddenTokens) {
      assert.ok(
        !combined.toLowerCase().includes(token.toLowerCase()),
        `Holdout token "${token}" leaked in ${format} output`
      );
    }
  }

  // Live node-http returns 404 on holdout routes
  const tmpDir = makeTempDir();
  const serverPath = path.join(tmpDir, "server.mjs");
  try {
    writeServerScaffold(contract, serverPath, { format: "node-http" });
    const spawned = await spawnScaffoldProcess(process.execPath, [serverPath], { PORT: "0" });
    try {
      const holdoutRes = await fetch(`${spawned.url}/internal/holdout-vault`);
      assert.equal(holdoutRes.status, 404);
      const body = await holdoutRes.text();
      assert.ok(!body.includes("HOLDOUT_FLAG_NEVER_LEAK"));
    } finally {
      await spawned.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Day-1 security scrubbing strips headers, HMAC, Cookie, query, $defs/$ref, nested/stringified JSON, multi-@ URLs, #hash, env vars, and vault paths", () => {
  const contract = makeContract([
    {
      id: "inv-sec-1",
      domain: "api",
      type: "http",
      severity: "hard",
      tags: ["api"],
      description: [
        "Auth: Authorization: Bearer example_bearer_secret_1111",
        "Basic: Basic ZXhhbXBsZTpzZWNyZXQ=",
        "Tok: Token example_tok_secret_2222",
        "Key: ApiKey example_apikey_secret_3333",
        'Digest: Digest username="alice", realm="api", nonce="abc123", response="example_digest_4444"',
        "Cookie: a=1; session=example_cookie_5555; csrf=example_csrf_6666",
        "HMAC: X-Hub-Signature-256: sha256=example_hmac_7777",
        "Env: AWS_SECRET_ACCESS_KEY=example_aws_secret_8888",
        "MultiAt: https://alice:p@ss@w0rd_9999@internal.test/v1?api_key=example_url_key_1010&page=2#access_token=example_hash_1212",
        "Malformed: https://bob:s@cr@t_1313@bad.host.test:99999/v1?token=example_malformed_1414&sort=asc#secret=example_hash_1515",
        "VaultUnix: /home/dev/.vibecode-vault/holdouts.json",
        "VaultWin: C:\\Users\\dev\\.vibecode-vault\\prod.key",
        "ProtoRel: //alice:example_protorel_3232@internal.test/secret"
      ].join(" | "),
      input: {
        method: "POST",
        path: "https://svc:p@ss@word_1616@api.test/v1/profile?access_token=example_inline_q_1717&redirect=https%3A%2F%2Fadmin%3Aexample_pct_3333%40internal.test%2Fcb&tab=info#token=example_path_hash_1818",
        query: {
          client_secret: "example_struct_q_1919",
          note: "Bearer example_qval_bearer_2020",
          safe: "visible"
        },
        body: {
          password: "example_req_pw_2121",
          title: "safe-title"
        }
      },
      expected: {
        status: 200,
        headers: {
          Authorization: "Bearer example_hdr_bearer_2222",
          Cookie: "session=example_hdr_cookie_2323",
          "X-API-Key": "example_stripe_secret_9876",
          "X-Hub-Signature-256": "sha256=example_hdr_hmac_2424",
          "X-Webhook-Secret": "example_hdr_whsec_2525",
          "X-Custom-Auth": "Basic ZXhhbXBsZTpzZWNyZXQy",
          "X-Vault-Path": "/var/app/.vibecode-vault/secret.json",
          "X-Safe-Header": "visible-ok"
        },
        jsonSchema: {
          $defs: {
            SecretCredential: {
              type: "string",
              const: "example_defs_secret_2626"
            },
            PublicInfo: {
              type: "object",
              required: ["label"],
              properties: {
                label: { type: "string" }
              }
            }
          },
          type: "object",
          properties: {
            publicInfo: { $ref: "#/$defs/PublicInfo" },
            secretRef: { $ref: "#/$defs/SecretCredential" },
            api_key: { type: "string", const: "example_schema_const_2727", example: "example_schema_ex_2828" },
            nestedPayload: { type: "string" }
          }
        },
        jsonSubset: {
          safe: "ok",
          credentials: {
            innerKey: "example_nested_cred_2929"
          },
          nestedPayload: JSON.stringify({
            password: "example_stringified_pw_3030",
            nested: JSON.stringify({ api_secret: "example_deep_stringified_3131", ok: true }),
            ok: true
          }),
          vaultLink: "/home/user/.vibecode-vault/keys.json"
        }
      },
      tolerance: {}
    }
  ]);

  const secretNeedles = [
    "example_bearer_secret_1111",
    "ZXhhbXBsZTpzZWNyZXQ=",
    "example_tok_secret_2222",
    "example_apikey_secret_3333",
    "example_digest_4444",
    "example_cookie_5555",
    "example_csrf_6666",
    "example_hmac_7777",
    "example_aws_secret_8888",
    "w0rd_9999",
    "example_url_key_1010",
    "example_hash_1212",
    "s@cr@t_1313",
    "example_malformed_1414",
    "example_hash_1515",
    "word_1616",
    "example_inline_q_1717",
    "example_path_hash_1818",
    "example_struct_q_1919",
    "example_qval_bearer_2020",
    "example_req_pw_2121",
    "example_hdr_bearer_2222",
    "example_hdr_cookie_2323",
    "example_stripe_secret_9876",
    "example_hdr_hmac_2424",
    "example_hdr_whsec_2525",
    "ZXhhbXBsZTpzZWNyZXQy",
    "example_defs_secret_2626",
    "example_schema_const_2727",
    "example_schema_ex_2828",
    "example_nested_cred_2929",
    "example_stringified_pw_3030",
    "example_deep_stringified_3131",
    "example_protorel_3232",
    "example_pct_3333",
    ".vibecode-vault"
  ];

  const formats: ServerExportFormat[] = ["node-http", "express-ts", "python-http"];
  for (const format of formats) {
    const res = exportServerScaffold(contract, { format, strict: true });
    for (const needle of secretNeedles) {
      assert.ok(!res.content.includes(needle), `Secret "${needle}" leaked in ${format} scaffold`);
    }
    assert.ok(res.content.includes("visible-ok"), `Safe header should be preserved in ${format}`);
    assert.ok(res.content.includes("/v1/profile"), `Safe pathname should be preserved in ${format}`);
  }
});

test("code/template/JS/Python injection, prototype pollution, circular schemas, and depth/budget caps are hardened", async () => {
  // Prototype pollution payloads
  const pollutedHeaders = JSON.parse(
    '{"__proto__":"bad","constructor":"bad","prototype":"bad","x-ok":"clean"}'
  ) as Record<string, string>;
  const pollutedSubset = JSON.parse(
    '{"__proto__":{"pollutedServerKey":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":"yes"}'
  ) as unknown;

  // Circular schema + deeply nested schema (> 12 levels)
  const circularSchema: JsonSchema = { type: "object", properties: { name: { type: "string" } } };
  (circularSchema.properties as Record<string, JsonSchema>).self = circularSchema;

  let deepSchema: JsonSchema = { type: "string" };
  for (let i = 0; i < 20; i++) {
    deepSchema = { type: "object", required: ["child"], properties: { child: deepSchema } };
  }

  // Circular $ref schema
  const circularRefSchema: JsonSchema = {
    $defs: {
      Node: {
        type: "object",
        required: ["id", "next"],
        properties: {
          id: { type: "string" },
          next: { $ref: "#/$defs/Node" }
        }
      }
    },
    $ref: "#/$defs/Node"
  };

  const injectionTitle =
    'Evil */ process.exit(1); /* `${process.exit(1)}` """\nimport os; os.system("pwn")\n"""\u2028\u2029\0\r\n';

  const contract = makeContract([
    {
      id: 'inv-inj-`);process.exit(1);//"""',
      domain: "api",
      type: "http",
      severity: "hard",
      description: 'Breakout */ globalThis.pwned = true; /* """\nraise RuntimeError()\n"""\u2028\r\n',
      tags: ["api"],
      input: { method: "GET", path: "/v1/safe-inj" },
      expected: {
        status: 200,
        headers: pollutedHeaders,
        jsonSubset: pollutedSubset
      },
      tolerance: {}
    },
    {
      id: "inv-circular",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular object schema",
      tags: ["api"],
      input: { method: "GET", path: "/v1/circular" },
      expected: { status: 200, jsonSchema: circularSchema },
      tolerance: {}
    },
    {
      id: "inv-deep",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Deeply nested schema > 12",
      tags: ["api"],
      input: { method: "GET", path: "/v1/deep" },
      expected: { status: 200, jsonSchema: deepSchema },
      tolerance: {}
    },
    {
      id: "inv-circular-ref",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular $ref schema",
      tags: ["api"],
      input: { method: "GET", path: "/v1/circular-ref" },
      expected: { status: 200, jsonSchema: circularRefSchema },
      tolerance: {}
    },
    {
      id: "inv-xss-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "XSS web route",
      tags: ["web"],
      input: { path: "/xss" },
      expected: {
        status: 200,
        titleContains: '</title><script>alert("xss")</script>',
        landmarks: [
          { tag: "h1", required: true, textContains: '<img src=x onerror="alert(1)">' },
          { tag: "script", required: true, textContains: "alert(2)" }
        ]
      },
      tolerance: {}
    }
  ]);

  const formats: ServerExportFormat[] = ["node-http", "express-ts", "python-http"];
  for (const format of formats) {
    const res = exportServerScaffold(contract, { format, title: injectionTitle });
    assert.equal(({} as Record<string, unknown>).pollutedServerKey, undefined);
    assert.ok(!res.content.includes("\0"), `NUL byte found in ${format}`);
    assert.ok(!res.content.includes("\u2028"), `Raw U+2028 found in ${format}`);
    assert.ok(!res.content.includes("\u2029"), `Raw U+2029 found in ${format}`);
    assert.ok(!res.content.includes("pollutedServerKey"), `Prototype pollution leaked in ${format}`);
    assert.ok(!res.content.includes('"__proto__"'), `__proto__ key leaked in ${format}`);
    assert.ok(!res.content.includes('"constructor"'), `constructor key leaked in ${format}`);
    assert.ok(!res.content.includes('"prototype"'), `prototype key leaked in ${format}`);
    assert.ok(res.warnings.length > 0, `Expected cycle/depth warnings for ${format}`);
  }

  // Spawn node-http with all adversarial payloads and verify it runs cleanly without code execution!
  const tmpDir = makeTempDir();
  const serverPath = path.join(tmpDir, "inj-server.mjs");
  const pyPath = path.join(tmpDir, "inj-server.py");
  try {
    writeServerScaffold(contract, serverPath, { format: "node-http", title: injectionTitle });
    const spawned = await spawnScaffoldProcess(process.execPath, [serverPath], { PORT: "0" });
    try {
      const safeRes = await fetch(`${spawned.url}/v1/safe-inj`);
      assert.equal(safeRes.status, 200);
      assert.equal(safeRes.headers.get("x-ok"), "clean");
      const safeJson = (await safeRes.json()) as Record<string, unknown>;
      assert.equal(safeJson.safe, "yes");

      const circRes = await fetch(`${spawned.url}/v1/circular`);
      assert.equal(circRes.status, 200);
      const deepRes = await fetch(`${spawned.url}/v1/deep`);
      assert.equal(deepRes.status, 200);
      const refRes = await fetch(`${spawned.url}/v1/circular-ref`);
      assert.equal(refRes.status, 200);

      // Verify XSS is escaped in web_route HTML
      const xssRes = await fetch(`${spawned.url}/xss`);
      assert.equal(xssRes.status, 200);
      const xssHtml = await xssRes.text();
      assert.ok(!xssHtml.includes("<script>alert"));
      assert.ok(!xssHtml.includes("<img src=x"));
      assert.ok(xssHtml.includes("&lt;script&gt;alert"));
      assert.ok(xssHtml.includes("&lt;img src=x"));
    } finally {
      await spawned.close();
    }

    // Verify python-http passes py_compile even under severe quote/newline injection payloads
    const pythonCmd = detectPythonCommand();
    if (pythonCmd) {
      writeServerScaffold(contract, pyPath, { format: "python-http", title: injectionTitle });
      const compileRes = spawnSync(pythonCmd, ["-m", "py_compile", pyPath], { encoding: "utf8", timeout: 30000 });
      assert.equal(compileRes.status, 0, `Python injection py_compile failed: ${compileRes.stderr}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("upfront validation errors: invalid contract, format, port, empty/whitespace/NUL/directory outPath", () => {
  const validContract = makeContract([]);

  // null options gracefully falls back to defaults instead of throwing TypeError
  const nullOptRes = exportServerScaffold(validContract, null as unknown as undefined);
  assert.equal(nullOptRes.format, "node-http");

  assert.throws(
    () => exportServerScaffold(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  assert.throws(
    () => exportServerScaffold(validContract, { format: "ruby-sinatra" as unknown as ServerExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  for (const badPort of [-1, 65536, 3.14, Number.NaN, Number.POSITIVE_INFINITY, "3000" as unknown as number]) {
    assert.throws(
      () => exportServerScaffold(validContract, { port: badPort }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for port=${String(badPort)}`
    );
  }

  const tmpDir = makeTempDir();
  try {
    for (const badPath of ["", "   ", "\t\n", path.join(tmpDir, "bad\0server.mjs"), tmpDir]) {
      assert.throws(
        () => writeServerScaffold(validContract, badPath),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `Expected CONTRACT_INVALID for outPath=${JSON.stringify(badPath)}`
      );
    }

    // Atomic write to nested directory leaves zero .tmp files
    const nestedPath = path.join(tmpDir, "nested", "dir", "server.mjs");
    const written = writeServerScaffold(validContract, nestedPath);
    assert.equal(written.outPath, path.resolve(nestedPath));
    assert.ok(fs.existsSync(nestedPath));
    const siblings = fs.readdirSync(path.dirname(nestedPath));
    assert.deepEqual(siblings, ["server.mjs"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("empty contracts emit warning and runnable 404 server; formatPrettyServerExport renders plain and colored summaries", async () => {
  const emptyContract = makeContract([]);
  const res = exportServerScaffold(emptyContract, { format: "node-http" });
  assert.equal(res.routeCount, 0);
  assert.equal(res.httpCount, 0);
  assert.equal(res.webCount, 0);
  assert.ok(res.warnings.length > 0);

  // Plain format (no ANSI)
  const plain = formatPrettyServerExport(res, "/tmp/out/server.mjs", false);
  assert.ok(plain.includes("[SERVER EXPORT]"));
  assert.ok(plain.includes("Node.js HTTP (.mjs)"));
  assert.ok(plain.includes("Output:"));
  assert.ok(plain.includes("/tmp/out/server.mjs"));
  assert.ok(plain.includes("0 routes, 0 HTTP, 0 Web"));
  assert.ok(plain.includes("Warnings:"));
  assert.doesNotMatch(plain, ANSI_RE);

  // Colored format (has ANSI)
  const colored = formatPrettyServerExport(
    {
      ...res,
      format: "express-ts",
      fileExtension: ".ts",
      routeCount: 1,
      httpCount: 1,
      skippedInvariants: [{ id: "inv-skip", reason: "Unsupported" }],
      warnings: Array.from({ length: 12 }, (_, idx) => `Warning #${idx + 1}`)
    },
    undefined,
    true
  );
  assert.match(colored, ANSI_RE);
  const strippedColored = colored.replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(strippedColored.includes("[SERVER EXPORT]"));
  assert.ok(strippedColored.includes("Express TypeScript (.ts)"));
  assert.ok(strippedColored.includes("1 route, 1 HTTP, 0 Web, 1 skipped"));
  assert.ok(strippedColored.includes("... and 2 more"));

  // Python label
  const pyPretty = formatPrettyServerExport(
    exportServerScaffold(emptyContract, { format: "python-http" }),
    undefined,
    false
  );
  assert.ok(pyPretty.includes("Python HTTP (.py)"));

  // Empty node-http server still spawns cleanly and returns 404 JSON
  const tmpDir = makeTempDir();
  const serverPath = path.join(tmpDir, "empty-server.mjs");
  try {
    writeServerScaffold(emptyContract, serverPath, { format: "node-http" });
    const spawned = await spawnScaffoldProcess(process.execPath, [serverPath], { PORT: "0" });
    try {
      const r = await fetch(`${spawned.url}/`);
      assert.equal(r.status, 404);
      const j = (await r.json()) as { error: string };
      assert.equal(j.error, "not_found");
    } finally {
      await spawned.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
