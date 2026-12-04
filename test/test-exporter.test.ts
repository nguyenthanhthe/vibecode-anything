import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportContractTests,
  writeExportedTests,
  type TestExportFormat
} from "../dist/core/test-exporter.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

async function runNodeTestChild(
  testFilePath: string,
  extraEnv: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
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
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running node --test ${testFilePath}`));
    }, 20000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function startServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async (): Promise<void> => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { server, baseUrl, close };
}

function makeMultiDomainContract(
  cliTarget: string,
  httpTarget: string,
  repoTarget: string
): ContractV02 {
  const base = makeDefaultContract({
    name: "e2e-full-suite",
    domain: "cli",
    source: cliTarget
  });
  const invariants: Invariant[] = [
    {
      id: "inv-cli-json",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI returns structured JSON greeting",
      tags: ["cli"],
      sourceId: "src-cli",
      input: {
        args: ["--greet", "world"],
        stdin: "ping",
        env: { DEMO_MODE: "strict" }
      },
      expected: {
        exitCode: 0,
        stdoutContains: ["hello world", "strict", "ping"],
        stdoutNotContains: ["ERROR"],
        stdoutRegex: ["\"ok\":\\s*true"],
        jsonSchema: {
          type: "object",
          required: ["ok", "message"],
          properties: {
            ok: { type: "boolean" },
            message: { type: "string" }
          }
        },
        jsonSubset: { ok: true, mode: "strict" },
        jsonPaths: [
          { path: "$.message", equals: "hello world" },
          { path: "$.stdin", matches: "^ping$" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-http-items",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /api/items returns item catalog",
      tags: ["api"],
      sourceId: "src-http",
      input: {
        method: "GET",
        path: "/api/items",
        query: { page: "1" },
        headers: { Accept: "application/json" }
      },
      expected: {
        status: 200,
        maxLatencyMs: 5000,
        headers: {
          "content-type": "application/json",
          "x-app-version": "2.1.0"
        },
        bodyContains: ["alpha"],
        jsonSubset: {
          ok: true,
          items: [{ id: 1, name: "alpha" }]
        },
        jsonPaths: [
          { path: "$.items[0].name", equals: "alpha" },
          { path: "$.meta.count", equals: 1 }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-web-dashboard",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Dashboard route renders title and landmarks",
      tags: ["web"],
      sourceId: "src-web",
      input: {
        urlPath: "/dashboard"
      },
      expected: {
        status: 200,
        titleContains: "Acme Dashboard",
        bodyContains: "Status OK",
        landmarks: [
          { tag: "header", required: true },
          { tag: "h1", required: true, textContains: "Welcome" },
          { tag: "main", required: true }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-repo-exports",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Package exports compute and VERSION",
      tags: ["repo"],
      sourceId: "src-repo",
      input: {
        modulePath: "index.mjs"
      },
      expected: {
        filesPresent: ["index.mjs", "README.md"],
        exports: [
          { name: "compute", kind: "function" },
          { name: "VERSION", kind: "const" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-holdout-secret",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "HIDDEN_HOLDOUT_DESCRIPTION_DO_NOT_LEAK",
      tags: ["holdout"],
      sourceId: "src-cli",
      holdout: true,
      holdoutHint: "Holdout probe #1",
      input: { args: ["--holdout-secret-flag"] },
      expected: { exitCode: 0, stdoutContains: ["HOLDOUT_SECRET_CANARY_999"] },
      tolerance: {}
    },
    {
      id: "inv-visual-layout",
      domain: "image",
      type: "image_layout",
      severity: "soft",
      description: "Hero visual layout region parity",
      tags: ["image"],
      sourceId: "src-web",
      input: {},
      expected: { nonBlank: true },
      tolerance: { minLayoutIoU: 0.75 }
    }
  ];

  return {
    ...base,
    target: {
      name: "e2e-full-suite",
      domains: ["cli", "api", "web", "repo", "image"],
      sources: [
        { id: "src-cli", kind: "cli", ref: cliTarget, meta: {} },
        { id: "src-http", kind: "api", ref: httpTarget, meta: {} },
        { id: "src-web", kind: "web", ref: httpTarget, meta: {} },
        { id: "src-repo", kind: "repo", ref: repoTarget, meta: {} }
      ]
    },
    invariants
  };
}

test("E2E node-test export executes against passing targets (exit 0) and catches broken mutants (exit 1)", async () => {
  await withTempDir("vibecode-export-e2e-", async (dir) => {
    const cliPassPath = path.join(dir, "cli-pass.mjs");
    const cliFailPath = path.join(dir, "cli-fail.mjs");
    const repoPassDir = path.join(dir, "repo-pass");
    const repoFailDir = path.join(dir, "repo-fail");

    fs.writeFileSync(
      cliPassPath,
      [
        'import fs from "node:fs";',
        'const name = process.argv[3] || "";',
        'const stdin = fs.readFileSync(0, "utf8");',
        'process.stdout.write(JSON.stringify({ ok: true, message: `hello ${name}`, mode: process.env.DEMO_MODE || "", stdin }) + "\\n");'
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      cliFailPath,
      'process.stdout.write(JSON.stringify({ ok: false, message: "broken" }) + "\\n"); process.exit(2);\n',
      "utf8"
    );

    fs.mkdirSync(repoPassDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoPassDir, "index.mjs"),
      'export function compute(x) { return x * 2; }\nexport const VERSION = "1.0.0";\n',
      "utf8"
    );
    fs.writeFileSync(path.join(repoPassDir, "README.md"), "# Demo\n", "utf8");

    fs.mkdirSync(repoFailDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoFailDir, "index.mjs"),
      'export const VERSION = "1.0.0";\n',
      "utf8"
    );
    fs.writeFileSync(path.join(repoFailDir, "README.md"), "# Broken\n", "utf8");

    let brokenMode = false;
    const srv = await startServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (brokenMode) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("mutant failure");
        return;
      }
      if (u.pathname === "/api/items" && u.searchParams.get("page") === "1") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-App-Version": "2.1.0"
        });
        res.end(JSON.stringify({ ok: true, items: [{ id: 1, name: "alpha" }], meta: { count: 1 } }));
        return;
      }
      if (u.pathname === "/dashboard") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Acme Dashboard</title></head>" +
          "<body><header>Nav</header><main><h1>Welcome Back</h1><p>Status OK</p></main></body></html>"
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    try {
      const cliPassCmd = `"${process.execPath}" "${cliPassPath}"`;
      const cliFailCmd = `"${process.execPath}" "${cliFailPath}"`;
      const contract = makeMultiDomainContract(cliPassCmd, srv.baseUrl, repoPassDir);

      const outPath = path.join(dir, "generated", "nested", "vibecode-contract.test.mjs");
      const written = writeExportedTests(contract, {
        format: "node-test",
        outPath,
        contractPath: ".vibecode/contract.json"
      });

      assert.equal(written.format, "node-test");
      assert.equal(written.suggestedFilename, "vibecode-contract.test.mjs");
      assert.equal(written.exportedCount, 4);
      assert.equal(written.skippedCount, 1);
      assert.deepEqual(written.skippedIds, ["inv-visual-layout"]);
      assert.equal(written.excludedHoldoutCount, 1);
      assert.equal(written.outPath, path.resolve(outPath));
      assert.equal(fs.existsSync(written.outPath), true);

      // Zero dependency on vibecode-anything and zero holdout leakage
      assert.equal(written.code.includes("inv-holdout-secret"), false);
      assert.equal(written.code.includes("HIDDEN_HOLDOUT_DESCRIPTION_DO_NOT_LEAK"), false);
      assert.equal(written.code.includes("HOLDOUT_SECRET_CANARY_999"), false);
      assert.equal(written.code.includes("--holdout-secret-flag"), false);
      assert.equal(/from\s+["']vibecode-anything/.test(written.code), false);
      assert.equal(written.code.includes("inv-visual-layout"), true);
      assert.equal(written.code.includes("vibecode-anything verify"), true);

      // Run exported suite via node --test with VIBECODE_TARGET pointing to passing targets -> exit 0
      const passingTargets = JSON.stringify({
        cli: cliPassCmd,
        api: srv.baseUrl,
        web: srv.baseUrl,
        repo: repoPassDir
      });
      const passRun = await runNodeTestChild(written.outPath, {
        VIBECODE_TARGET: passingTargets
      });
      assert.equal(
        passRun.status,
        0,
        `expected exported node-test suite to pass.\nstdout:\n${passRun.stdout}\nstderr:\n${passRun.stderr}`
      );
      assert.match(passRun.stdout, /pass 4/i);

      // Swap to broken mutant targets -> MUST exit 1
      brokenMode = true;
      const mutantTargets = JSON.stringify({
        cli: cliFailCmd,
        api: srv.baseUrl,
        web: srv.baseUrl,
        repo: repoFailDir
      });
      const failRun = await runNodeTestChild(written.outPath, {
        VIBECODE_TARGET: mutantTargets
      });
      assert.equal(
        failRun.status,
        1,
        `expected exported node-test suite to fail against mutant target.\nstdout:\n${failRun.stdout}\nstderr:\n${failRun.stderr}`
      );
      assert.match(failRun.stdout, /fail 4/i);
    } finally {
      await srv.close();
    }
  });
});

test("E2E single-target VIBECODE_TARGET plain string + optional VIBECODE_AUTH_HEADER runtime hook", async () => {
  await withTempDir("vibecode-export-auth-", async (dir) => {
    const srv = await startServer((req, res) => {
      if (req.headers.authorization !== "Bearer runtime-env-secret") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, user: "authorized" }));
    });

    try {
      const base = makeDefaultContract({
        name: "auth-api",
        domain: "api",
        source: "https://admin:hunter2@api.internal/?api_key=MY_KEY"
      });
      const contract: ContractV02 = {
        ...base,
        invariants: [
          {
            id: "inv-auth-me",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "Authenticated endpoint",
            tags: ["api"],
            input: {
              method: "GET",
              path: "/me?api_key=MY_KEY&view=compact",
              headers: {
                Authorization: "Bearer SECRET_TOKEN_999",
                "X-Custom": "safe-value"
              }
            },
            expected: {
              status: 200,
              jsonSubset: { ok: true, user: "authorized" }
            },
            tolerance: {}
          }
        ]
      };

      const outPath = path.join(dir, "auth-suite.test.mjs");
      const written = writeExportedTests(contract, { format: "node-test", outPath });
      assert.equal(written.code.includes("SECRET_TOKEN_999"), false);
      assert.equal(written.code.includes("hunter2"), false);
      assert.equal(written.code.includes("MY_KEY"), false);
      assert.equal(written.code.includes("VIBECODE_AUTH_HEADER"), true);

      // Without VIBECODE_AUTH_HEADER -> 401 -> exit 1
      const noAuthRun = await runNodeTestChild(written.outPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: ""
      });
      assert.equal(noAuthRun.status, 1, `expected 401 failure without auth header.\nstdout:\n${noAuthRun.stdout}`);

      // With VIBECODE_AUTH_HEADER -> 200 -> exit 0
      const authRun = await runNodeTestChild(written.outPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: "Authorization: Bearer runtime-env-secret"
      });
      assert.equal(authRun.status, 0, `stdout:\n${authRun.stdout}\nstderr:\n${authRun.stderr}`);
    } finally {
      await srv.close();
    }
  });
});

test("vitest, pytest, and shell format generation structure and includeSkippedComments toggle", () => {
  const contract = makeMultiDomainContract("node ./cli.mjs", "http://127.0.0.1:8080", "./pkg");

  const vitestRes = exportContractTests(contract, { format: "vitest" });
  assert.equal(vitestRes.suggestedFilename, "vibecode-contract.test.ts");
  assert.equal(vitestRes.exportedCount, 4);
  assert.equal(vitestRes.skippedCount, 1);
  assert.equal(vitestRes.excludedHoldoutCount, 1);
  assert.match(vitestRes.code, /import \{ describe, it, expect \} from "vitest";/);
  assert.match(vitestRes.code, /const DEFAULT_TARGET = process\.env\.VIBECODE_TARGET \|\|/);
  assert.match(vitestRes.code, /inv-visual-layout/);

  const vitestNoSkipped = exportContractTests(contract, {
    format: "vitest",
    includeSkippedComments: false
  });
  assert.equal(vitestNoSkipped.code.includes("inv-visual-layout"), false);

  const pytestRes = exportContractTests(contract, { format: "pytest" });
  assert.equal(pytestRes.suggestedFilename, "test_vibecode_contract.py");
  assert.equal(pytestRes.exportedCount, 4);
  assert.equal(pytestRes.skippedCount, 1);
  assert.equal(pytestRes.excludedHoldoutCount, 1);
  assert.match(pytestRes.code, /^import json$/m);
  assert.match(pytestRes.code, /^import os$/m);
  assert.match(pytestRes.code, /^import subprocess$/m);
  assert.match(pytestRes.code, /^import urllib\.request$/m);
  assert.match(pytestRes.code, /^from pathlib import Path$/m);
  assert.equal(/^import pytest$/m.test(pytestRes.code), false);
  assert.match(pytestRes.code, /^def test_inv_cli_json\(\):$/m);
  assert.match(pytestRes.code, /^def test_inv_http_items\(\):$/m);
  assert.match(pytestRes.code, /^def test_inv_web_dashboard\(\):$/m);
  assert.match(pytestRes.code, /^def test_inv_repo_exports\(\):$/m);

  const shellRes = exportContractTests(contract, { format: "shell" });
  assert.equal(shellRes.suggestedFilename, "vibecode-contract.sh");
  assert.equal(shellRes.exportedCount, 4);
  assert.equal(shellRes.skippedCount, 1);
  assert.equal(shellRes.excludedHoldoutCount, 1);
  assert.equal(shellRes.code.startsWith("#!/usr/bin/env bash\nset -euo pipefail\n"), true);
  assert.match(shellRes.code, /PASSED=0/);
  assert.match(shellRes.code, /FAILED=0/);
  assert.match(shellRes.code, /curl "/);
  assert.match(shellRes.code, /if \[ "\$FAILED" -gt 0 \]; then exit 1; fi/);
});

test("zero secret persistence and holdout exclusion across all 4 formats", () => {
  const base = makeDefaultContract({
    name: "secret-audit",
    domain: "api",
    source: "https://admin:hunter2@host.example/?api_key=MY_KEY&keep=yes"
  });
  const contract: ContractV02 = {
    ...base,
    invariants: [
      {
        id: "inv-http-secrets",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Check endpoint with redacted secrets",
        tags: ["api"],
        input: {
          method: "POST",
          path: "/v1/data?api_key=MY_KEY&token=TOK_SECRET&safe=1",
          query: {
            access_token: "AT_VAL",
            id_token: "IT_VAL",
            refresh_token: "RT_VAL",
            auth_token: "AUT_VAL",
            token: "T_VAL",
            api_key: "AK_VAL",
            apikey: "AK2_VAL",
            "x-api-key": "XAK_VAL",
            "x-auth-token": "XAT_VAL",
            secret: "SEC_VAL",
            client_secret: "CSEC_VAL",
            password: "PW_VAL",
            passwd: "PWD_VAL",
            auth: "AUTH_VAL",
            jwt: "JWT_VAL",
            session_id: "SID_VAL",
            sig: "SIG_VAL",
            signature: "SIGN_VAL",
            private_key: "PK_VAL",
            visible_param: "ok_param"
          },
          headers: {
            Authorization: "Bearer SECRET_TOKEN_999",
            "X-Api-Key": "HEADER_API_KEY_888",
            Cookie: "sid=COOKIE_SECRET_777",
            "X-Trace-Id": "trace-safe-1"
          },
          body: { ok: true }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": "session=RESP_COOKIE_SECRET",
            "Content-Type": "application/json"
          }
        },
        tolerance: {}
      },
      {
        id: "inv-cli-vault",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI with vault reference",
        tags: ["cli"],
        input: {
          args: ["--config", "C:\\Users\\Admin\\.vibecode-vault\\abc123\\holdouts.json"],
          cwd: "/home/dev/.vibecode-vault/xyz",
          env: {
            SAFE_VAR: "hello",
            API_KEY: "ENV_API_SECRET",
            VAULT_PATH: "/tmp/.vibecode-vault/secret.json"
          }
        },
        expected: { exitCode: 0 },
        tolerance: {}
      },
      {
        id: "inv-secret-holdout-id",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "SECRET_HOLDOUT_TEXT",
        tags: ["holdout"],
        holdout: true,
        input: { args: ["--holdout-only"] },
        expected: { exitCode: 0, stdoutExact: "SECRET_HOLDOUT_STDOUT" },
        tolerance: {}
      }
    ]
  };

  const forbidden = [
    "SECRET_TOKEN_999",
    "HEADER_API_KEY_888",
    "COOKIE_SECRET_777",
    "RESP_COOKIE_SECRET",
    "hunter2",
    "admin:hunter2",
    "MY_KEY",
    "TOK_SECRET",
    "AT_VAL",
    "IT_VAL",
    "RT_VAL",
    "AUT_VAL",
    "T_VAL",
    "AK_VAL",
    "AK2_VAL",
    "XAK_VAL",
    "XAT_VAL",
    "SEC_VAL",
    "CSEC_VAL",
    "PW_VAL",
    "PWD_VAL",
    "AUTH_VAL",
    "JWT_VAL",
    "SID_VAL",
    "SIG_VAL",
    "SIGN_VAL",
    "PK_VAL",
    "ENV_API_SECRET",
    ".vibecode-vault",
    "inv-secret-holdout-id",
    "SECRET_HOLDOUT_TEXT",
    "SECRET_HOLDOUT_STDOUT",
    "--holdout-only"
  ];

  const formats: TestExportFormat[] = ["node-test", "vitest", "pytest", "shell"];
  for (const format of formats) {
    const res = exportContractTests(contract, {
      format,
      contractPath: "C:\\Users\\Admin\\.vibecode-vault\\deadbeef\\holdouts.json"
    });
    assert.equal(res.excludedHoldoutCount, 1);
    assert.equal(res.exportedCount, 2);
    for (const secret of forbidden) {
      assert.equal(
        res.code.includes(secret),
        false,
        `format=${format} leaked forbidden token: ${secret}`
      );
    }
    assert.equal(res.code.includes("VIBECODE_AUTH_HEADER"), true, `format=${format} missing VIBECODE_AUTH_HEADER hook`);
    assert.equal(res.code.includes("visible_param"), true, `format=${format} dropped safe query param`);
    assert.equal(res.code.includes("trace-safe-1"), true, `format=${format} dropped safe header`);
  }
});

test("code-injection immunity across all 4 formats with adversarial payloads", async () => {
  const payloads = [
    '"; process.exit(0); //',
    "${process.exit(1)}",
    "$(touch /tmp/pwned)",
    "\n## injected\n\r",
    "\u2028\u2029",
    "</script><script>alert(1)</script>",
    "'; rm -rf /; '"
  ];

  const base = makeDefaultContract({
    name: `evil-${payloads.join(" ")}`,
    domain: "cli",
    source: "node ./app.mjs"
  });
  const contract: ContractV02 = {
    ...base,
    invariants: [
      {
        id: `inv-inject-${payloads[0]}`,
        domain: "cli",
        type: "command",
        severity: "hard",
        description: `Desc ${payloads.join(" | ")}`,
        tags: [],
        input: {
          args: payloads,
          stdin: payloads.join("\n")
        },
        expected: {
          exitCode: 0,
          stdoutContains: payloads
        },
        tolerance: {}
      },
      {
        id: "inv-web-inject",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Injected web route",
        tags: [],
        input: {
          path: "/search?q=ok"
        },
        expected: {
          status: 200,
          titleContains: payloads[5],
          bodyContains: [payloads[1], payloads[2], payloads[3]]
        },
        tolerance: {}
      }
    ]
  };

  await withTempDir("vibecode-export-inject-", async (dir) => {
    // 1. node-test must pass `node --check` (valid JS syntax, no breakout)
    const nodeRes = writeExportedTests(contract, {
      format: "node-test",
      outPath: path.join(dir, "inject.test.mjs")
    });
    assert.equal(nodeRes.code.includes("\u2028"), false);
    assert.equal(nodeRes.code.includes("\u2029"), false);
    assert.equal(nodeRes.code.includes("</script>"), false);
    assert.equal(/^## injected/m.test(nodeRes.code), false);
    const syntaxCheck = spawnSync(process.execPath, ["--check", nodeRes.outPath], {
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(syntaxCheck.status, 0, `node --check failed:\n${syntaxCheck.stderr}`);

    // 2. vitest: no raw U+2028/U+2029, no raw </script>, no injected comment lines
    const vitestRes = exportContractTests(contract, { format: "vitest" });
    assert.equal(vitestRes.code.includes("\u2028"), false);
    assert.equal(vitestRes.code.includes("\u2029"), false);
    assert.equal(vitestRes.code.includes("</script>"), false);
    assert.equal(/^## injected/m.test(vitestRes.code), false);

    // 3. pytest: no raw U+2028/U+2029, no injected lines, valid Python syntax
    const pytestRes = writeExportedTests(contract, {
      format: "pytest",
      outPath: path.join(dir, "test_inject.py")
    });
    assert.equal(pytestRes.code.includes("\u2028"), false);
    assert.equal(pytestRes.code.includes("\u2029"), false);
    assert.equal(/^## injected/m.test(pytestRes.code), false);
    const pyInjectCheck = spawnSync("python", ["-m", "py_compile", pytestRes.outPath], {
      encoding: "utf8",
      windowsHide: true
    });
    if (!pyInjectCheck.error) {
      assert.equal(pyInjectCheck.status, 0, `python py_compile failed on adversarial payload:\n${pyInjectCheck.stderr}`);
    }

    // 4. shell: no injected lines, no double-quoted untrusted interpolation, single-quote escaping used
    const shellRes = writeExportedTests(contract, {
      format: "shell",
      outPath: path.join(dir, "inject.sh")
    });
    assert.equal(shellRes.code.includes("\u2028"), false);
    assert.equal(shellRes.code.includes("\u2029"), false);
    assert.equal(/^## injected/m.test(shellRes.code), false);
    assert.equal(shellRes.code.includes("'\\''"), true);
    assert.equal(shellRes.code.includes('"$(touch /tmp/pwned)"'), false);
    assert.equal(shellRes.code.includes('"${process.exit(1)}"'), false);
    const bashCheck = spawnSync("bash", ["-n", shellRes.outPath], {
      encoding: "utf8",
      windowsHide: true
    });
    if (!bashCheck.error) {
      assert.equal(bashCheck.status, 0, `bash -n failed on adversarial payload:\n${bashCheck.stderr}`);
    }
  });
});

test("error handling: UNSUPPORTED_FORMAT and CONTRACT_INVALID", () => {
  const contract = makeDefaultContract({ name: "err-test", domain: "cli", source: "node ./app.mjs" });

  assert.throws(
    () => exportContractTests(contract, { format: "mocha" as TestExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  assert.throws(
    () => exportContractTests(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  assert.throws(
    () => exportContractTests({ invariants: "invalid" } as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  assert.throws(
    () => writeExportedTests(contract, { outPath: "   " }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  assert.throws(
    () => writeExportedTests(contract, { outPath: "bad\0file.mjs" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("E2E extended assertions: goldenStdout, stderr, array exitCode/status, POST body, and TS regex export fallback", async () => {
  await withTempDir("vibecode-export-extended-", async (dir) => {
    const cliPath = path.join(dir, "cli-ext.mjs");
    fs.writeFileSync(
      cliPath,
      [
        'process.stdout.write("\\x1B[32mhello golden\\x1B[0m\\r\\nline two\\r\\n");',
        'process.stderr.write("warn: minor notice\\n");',
        "process.exit(2);"
      ].join("\n") + "\n",
      "utf8"
    );

    const repoDir = path.join(dir, "ts-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "mod.ts"),
      [
        "export interface IgnoredType { id: string; }",
        "export function greet(name: string): string { return `hi ${name}`; }",
        "const internalVal = 42;",
        "export { internalVal as ANSWER };"
      ].join("\n") + "\n",
      "utf8"
    );

    const srv = await startServer((req, res) => {
      if (req.method === "POST" && req.url === "/echo") {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          res.writeHead(201, { "Content-Type": "text/plain" });
          res.end(`echo:${raw}`);
        });
        return;
      }
      res.writeHead(404);
      res.end("nope");
    });

    try {
      const cliCmd = `"${process.execPath}" "${cliPath}"`;
      const base = makeDefaultContract({ name: "extended-suite", domain: "cli", source: cliCmd });
      const contract: ContractV02 = {
        ...base,
        target: {
          name: "extended-suite",
          domains: ["cli", "api", "repo"],
          sources: [
            { id: "s1", kind: "cli", ref: cliCmd, meta: {} },
            { id: "s2", kind: "api", ref: srv.baseUrl, meta: {} },
            { id: "s3", kind: "repo", ref: repoDir, meta: {} }
          ]
        },
        invariants: [
          {
            id: "inv-cli-ext",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Golden stdout, stderr, normalize, array exitCode",
            tags: [],
            sourceId: "s1",
            input: { args: [] },
            expected: {
              exitCode: [0, 2],
              normalize: ["crlf", "ansi", "trim"],
              stdoutExact: "hello golden\nline two",
              goldenStdout: "hello golden\nline two\n",
              stderrExact: "warn: minor notice",
              stderrContains: ["minor notice"]
            },
            tolerance: {}
          },
          {
            id: "inv-http-post",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "POST JSON bodyExact and array status",
            tags: [],
            sourceId: "s2",
            input: {
              method: "POST",
              path: "/echo",
              body: { hello: "world" }
            },
            expected: {
              status: [200, 201],
              bodyExact: 'echo:{"hello":"world"}'
            },
            tolerance: {}
          },
          {
            id: "inv-repo-ts-fallback",
            domain: "repo",
            type: "repo_exports",
            severity: "hard",
            description: "TypeScript module export fallback scanner",
            tags: [],
            sourceId: "s3",
            input: { modulePath: "mod.ts" },
            expected: {
              filesPresent: ["mod.ts"],
              exports: [
                { name: "greet", kind: "function" },
                { name: "ANSWER", kind: "const" }
              ]
            },
            tolerance: {}
          }
        ]
      };

      const outPath = path.join(dir, "extended.test.mjs");
      const written = writeExportedTests(contract, { format: "node-test", outPath });
      const run = await runNodeTestChild(written.outPath, {});
      assert.equal(run.status, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
      assert.match(run.stdout, /pass 3/i);

      // Optional syntax verification for pytest output when python is installed
      const pyOut = writeExportedTests(contract, {
        format: "pytest",
        outPath: path.join(dir, "test_extended.py")
      });
      const pyCheck = spawnSync("python", ["-m", "py_compile", pyOut.outPath], {
        encoding: "utf8",
        windowsHide: true
      });
      if (!pyCheck.error) {
        assert.equal(pyCheck.status, 0, `python py_compile failed:\n${pyCheck.stderr}`);
      }
    } finally {
      await srv.close();
    }
  });
});

