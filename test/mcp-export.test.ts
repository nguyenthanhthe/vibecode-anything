import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { startContractMockServer } from "../dist/core/mock-server.js";
import {
  exportMcpServer,
  writeMcpServer,
  formatPrettyMcpExport,
  type McpExportFormat
} from "../dist/core/mcp-export.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");
const ANSI_RE = /\x1b\[[0-9;]*m/;
const TOOL_NAME_RE = /^[a-z0-9_-]{1,64}$/;

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

function quoteCmd(s: string): string {
  return `"${s}"`;
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-api",
    input: { method: "GET", path: "/v1/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeCliInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `CLI ${overrides.id}`,
    tags: ["cli"],
    sourceId: "src-cli",
    input: { args: ["greet"] },
    expected: { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function makeMixedContract(cliCommand = "node demo-cli.mjs"): ContractV02 {
  const base = makeDefaultContract({
    name: "Catalog Service",
    domain: "api",
    source: "https://api.example.com/root"
  });
  return {
    ...base,
    target: {
      name: "Catalog Service",
      domains: ["api", "cli"],
      sources: [
        { id: "src-api", kind: "api", ref: "https://api.example.com", meta: { baseUrl: "https://api.example.com" } },
        { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }
      ]
    },
    invariants: [
      makeHttpInvariant({
        id: "inv-health",
        description: "Check service health status",
        input: { method: "GET", path: "/v1/health" },
        expected: {
          status: 200,
          jsonSubset: { status: "ok", version: "1.0.0" }
        }
      }),
      makeHttpInvariant({
        id: "inv-list-items",
        description: "List catalog items with filter",
        input: {
          method: "GET",
          path: "/v1/items?category=books",
          query: { status: "active", limit: 10 },
          headers: { Accept: "application/json", "X-Client-Version": "2.0" }
        },
        expected: {
          status: 200,
          jsonSubset: { ok: true, items: [{ id: "item-1", title: "Book" }] }
        }
      }),
      makeHttpInvariant({
        id: "inv-get-item",
        description: "Fetch a single item by id",
        input: {
          method: "GET",
          path: "/v1/items/{id}"
        },
        expected: { status: 200 }
      }),
      makeHttpInvariant({
        id: "inv-create-item",
        description: "Create a new catalog item",
        input: {
          method: "POST",
          path: "/v1/items",
          body: { title: "Widget", price: 19.99, tags: ["featured"] }
        },
        expected: {
          status: [201, 200],
          jsonSubset: { created: true, title: "Widget" }
        }
      }),
      makeCliInvariant({
        id: "inv-cli-greet",
        description: "Run greeting subcommand",
        input: { args: ["greet", "--mode", "json"] },
        expected: { exitCode: 0 }
      }),
      {
        id: "inv-web-home",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Home page route (non-exported)",
        tags: ["web"],
        input: { path: "/" },
        expected: { titleContains: "Catalog" },
        tolerance: {}
      },
      makeHttpInvariant({
        id: "inv-bad-method",
        description: "Unsupported method invariant",
        input: { method: "TRACE", path: "/v1/debug" },
        expected: { status: 200 }
      })
    ]
  };
}

function checkMjsSyntax(dir: string, code: string, filename = "mcp-server.mjs"): void {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, code, "utf8");
  const res = spawnSync(process.execPath, ["--check", filePath], {
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(
    res.status,
    0,
    `Generated ${filename} failed node --check:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

function typecheckGeneratedTs(dir: string, code: string, filename = "mcp-server.ts"): void {
  const filePath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, `tsconfig.${filename}.json`);
  fs.writeFileSync(filePath, code, "utf8");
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
        include: [filename]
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
  assert.equal(
    res.status,
    0,
    `Generated ${filename} failed strict tsc --noEmit:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

function startSpawnedMcpServer(
  scriptPath: string,
  env: Record<string, string | undefined> = {}
) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
    windowsHide: true
  });

  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const strayStdoutLines: string[] = [];
  const rawResponses: RpcResponse[] = [];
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
      rawResponses.push(msg);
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

  function sendRawLine(rawLine: string, waitForNullId = false): Promise<RpcResponse | null> {
    if (!waitForNullId) {
      child.stdin.write(rawLine + "\n");
      return Promise.resolve(null);
    }
    const beforeLen = rawResponses.length;
    child.stdin.write(rawLine + "\n");
    return new Promise<RpcResponse>((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (rawResponses.length > beforeLen) {
          clearInterval(poll);
          resolve(rawResponses[rawResponses.length - 1]!);
        } else if (Date.now() - started > 10000) {
          clearInterval(poll);
          reject(new Error(`Timed out waiting for raw line response; stderr=${stderr}`));
        }
      }, 15);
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
    sendRawLine,
    close,
    stderr: () => stderr,
    strayStdoutLines: () => strayStdoutLines
  };
}

test("exportMcpServer emits clean standalone node-mjs and ts servers for mixed HTTP + CLI contracts", async () => {
  const contract = makeMixedContract();

  await withTempDir("vibecode-mcp-export-clean-", (dir) => {
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    assert.equal(mjs.format, "node-mjs");
    assert.equal(mjs.suggestedFilename, "mcp-server.mjs");
    assert.equal(mjs.exportedCount, 5);
    assert.equal(mjs.skippedCount, 2); // web_route + TRACE
    assert.equal(mjs.baseUrl, "https://api.example.com");
    assert.equal(mjs.toolNames.length, 5);
    for (const toolName of mjs.toolNames) {
      assert.match(toolName, TOOL_NAME_RE);
    }
    assert.ok(mjs.warnings.some((w) => w.includes("inv-bad-method")));
    assert.ok(!mjs.content.includes("vibecode-anything/"));
    assert.ok(!/from\s+["'][^"']*vibecode-anything/i.test(mjs.content));
    assert.ok(!/shell\s*:\s*true/i.test(mjs.content));
    assert.ok(mjs.content.includes('import readline from "node:readline";'));
    assert.ok(mjs.content.includes('import { spawnSync } from "node:child_process";'));
    assert.ok(mjs.content.includes("MCP_TARGET_URL"));
    assert.ok(mjs.content.includes("MCP_AUTH_HEADER"));
    assert.ok(mjs.content.includes("inv-web-home")); // skipped comment included by default
    checkMjsSyntax(dir, mjs.content, "clean-server.mjs");

    const ts = exportMcpServer(contract, { format: "ts", serverName: "My Catalog MCP" });
    assert.equal(ts.format, "ts");
    assert.equal(ts.suggestedFilename, "mcp-server.ts");
    assert.equal(ts.exportedCount, 5);
    assert.equal(ts.skippedCount, 2);
    assert.deepEqual(ts.toolNames, mjs.toolNames);
    assert.ok(!/shell\s*:\s*true/i.test(ts.content));
    assert.ok(ts.content.includes('const SERVER_NAME = "my-catalog-mcp";'));
    typecheckGeneratedTs(dir, ts.content, "clean-server.ts");
  });
});

test("exportMcpServer respects includeHttp, includeCli, includeSkippedComments toggles and validates inputs", async () => {
  const contract = makeMixedContract();

  await withTempDir("vibecode-mcp-export-toggles-", (dir) => {
    const httpOnly = exportMcpServer(contract, {
      format: "ts",
      includeCli: false,
      includeSkippedComments: false
    });
    assert.equal(httpOnly.exportedCount, 4);
    assert.equal(httpOnly.skippedCount, 3); // cli + web_route + TRACE
    assert.ok(!httpOnly.content.includes('import { spawnSync } from "node:child_process";'));
    assert.ok(!httpOnly.content.includes("Skipped non-exported invariants"));
    typecheckGeneratedTs(dir, httpOnly.content, "http-only.ts");

    const cliOnly = exportMcpServer(contract, {
      format: "ts",
      includeHttp: false
    });
    assert.equal(cliOnly.exportedCount, 1);
    assert.equal(cliOnly.skippedCount, 6);
    assert.ok(cliOnly.content.includes('import { spawnSync } from "node:child_process";'));
    typecheckGeneratedTs(dir, cliOnly.content, "cli-only.ts");

    const empty = exportMcpServer(contract, {
      format: "ts",
      includeHttp: false,
      includeCli: false
    });
    assert.equal(empty.exportedCount, 0);
    assert.equal(empty.skippedCount, 7);
    assert.ok(empty.warnings.some((w) => w.includes("empty MCP server scaffold")));
    typecheckGeneratedTs(dir, empty.content, "empty-server.ts");
    checkMjsSyntax(
      dir,
      exportMcpServer(contract, { format: "node-mjs", includeHttp: false, includeCli: false }).content,
      "empty-server.mjs"
    );
  });

  assert.throws(
    () => exportMcpServer(contract, { format: "python" as McpExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );
  assert.throws(
    () => exportMcpServer(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("exportMcpServer enforces zero holdout leakage and hardens against secrets, vault paths, prototype pollution, and code injection", async () => {
  const protoPollutedHeaders = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","Authorization":"Bearer SECRET_BEARER_999","Cookie":"sid=SECRET_COOKIE_888","Set-Cookie":"s=SECRET_SETCOOKIE_777","X-API-Key":"SECRET_APIKEY_666","X-CSRF-Token":"SECRET_CSRF_555","X-XSRF-Token":"SECRET_XSRF_444","X-Safe-Header":"ok-value","X-Vault":"~/.vibecode-vault/h.json"}'
  ) as Record<string, string>;

  const protoPollutedQuery = JSON.parse(
    '{"__proto__":"bad","constructor":"bad","access_token":"SECRET_QTOKEN_333","api_key":"SECRET_QKEY_222","csrf_token":"SECRET_QCSRF_111","filter":"books"}'
  ) as Record<string, string>;

  const protoPollutedBody = JSON.parse(
    '{"__proto__":{"evil":1},"constructor":"evil","title":"Widget","password":"SECRET_BODY_PASS_123","apiKey":"SECRET_BODY_KEY_456"}'
  ) as Record<string, unknown>;

  const tortureContract: ContractV02 = {
    ...makeDefaultContract({
      name: 'evil */ ; process.exit(99); `${process.exit(98)}` ~/.vibecode-vault/name.json',
      domain: "api",
      source: "https://admin:SECRET_BASE_PASS_777@api.example.com/v1?token=SECRET_BASE_TOK#SECRET_BASE_HASH"
    }),
    target: {
      name: 'evil */ ; process.exit(99); `${process.exit(98)}` ~/.vibecode-vault/name.json',
      domains: ["api", "cli"],
      sources: [
        {
          id: "src-api",
          kind: "api",
          ref: "https://admin:SECRET_BASE_PASS_777@api.example.com/v1?token=SECRET_BASE_TOK#SECRET_BASE_HASH",
          meta: {}
        },
        {
          id: "src-cli",
          kind: "cli",
          ref: "node ./tool.mjs --token SECRET_CLI_SRC_TOK_999 --safe-flag ok",
          meta: { command: "node ./tool.mjs --token SECRET_CLI_SRC_TOK_999 --safe-flag ok" }
        }
      ]
    },
    invariants: [
      // Holdouts MUST be completely invisible everywhere
      makeHttpInvariant({
        id: "inv-holdout-http-SECRET_HOLDOUT_ID_111",
        holdout: true,
        description: "HOLDOUT_HTTP_SENTINEL_AAA",
        input: { method: "GET", path: "/v1/holdout-secret-route" },
        expected: { status: 200 }
      }),
      makeCliInvariant({
        id: "inv-holdout-cli-SECRET_HOLDOUT_ID_222",
        holdout: true,
        description: "HOLDOUT_CLI_SENTINEL_BBB",
        input: { args: ["holdout-secret-subcmd"] },
        expected: { exitCode: 0 }
      }),
      // Adversarial visible HTTP invariant
      makeHttpInvariant({
        id: 'inv-http-inject-*/`${process.exit(97)}`\r\n\u2028\u2029\0',
        description:
          'Fetch */ ; process.exit(96); `${process.exit(95)}` "quote" \'single\' \r\n\u2028\u2029\0 Bearer INLINE_BEARER_SECRET_321 https://u:URL_PW_SECRET_654@host.test/p?api_key=URL_Q_SECRET#URL_HASH_SECRET C:\\Users\\me\\.vibecode-vault\\secret.json',
        input: {
          method: "POST",
          path: "/v1/items/{id}?token=INLINE_Q_SECRET_987&page=1#PATH_HASH_SECRET_876",
          headers: protoPollutedHeaders,
          query: protoPollutedQuery,
          body: protoPollutedBody
        },
        expected: {
          status: 201,
          jsonSchema: {
            type: "object",
            properties: {
              secretToken: {
                type: "string",
                default: "SCHEMA_DEFAULT_SECRET_543",
                example: "SCHEMA_EXAMPLE_SECRET_210"
              }
            }
          }
        }
      }),
      // Adversarial visible CLI invariant
      makeCliInvariant({
        id: "__proto__",
        description: "Run CLI with ~/.vibecode-vault/holdouts.json and Basic dXNlcjpzZWNyZXQ=",
        input: {
          args: [
            "run",
            "--api-key",
            "CLI_ARG_APIKEY_SECRET_111",
            "--csrf-token=CLI_ARG_CSRF_SECRET_222",
            "-H",
            "Authorization: Bearer CLI_HEADER_PAIR_SECRET_777",
            "X-API-Key: CLI_HEADER_ARG_SECRET_333",
            "https://alice:CLI_URL_PASS_444@svc.local/x?token=CLI_URL_TOK_555#CLI_URL_HASH_666",
            "~/.vibecode-vault/vault-arg.json",
            "safe-arg"
          ]
        },
        expected: { exitCode: 0 }
      })
    ]
  };

  const forbiddenSecrets = [
    "SECRET_HOLDOUT_ID_111",
    "SECRET_HOLDOUT_ID_222",
    "HOLDOUT_HTTP_SENTINEL_AAA",
    "HOLDOUT_CLI_SENTINEL_BBB",
    "holdout-secret-route",
    "holdout-secret-subcmd",
    "SECRET_BEARER_999",
    "SECRET_COOKIE_888",
    "SECRET_SETCOOKIE_777",
    "SECRET_APIKEY_666",
    "SECRET_CSRF_555",
    "SECRET_XSRF_444",
    "SECRET_QTOKEN_333",
    "SECRET_QKEY_222",
    "SECRET_QCSRF_111",
    "SECRET_BODY_PASS_123",
    "SECRET_BODY_KEY_456",
    "SECRET_BASE_PASS_777",
    "SECRET_BASE_TOK",
    "SECRET_BASE_HASH",
    "SECRET_CLI_SRC_TOK_999",
    "INLINE_BEARER_SECRET_321",
    "URL_PW_SECRET_654",
    "URL_Q_SECRET",
    "URL_HASH_SECRET",
    "INLINE_Q_SECRET_987",
    "PATH_HASH_SECRET_876",
    "SCHEMA_DEFAULT_SECRET_543",
    "SCHEMA_EXAMPLE_SECRET_210",
    "CLI_ARG_APIKEY_SECRET_111",
    "CLI_ARG_CSRF_SECRET_222",
    "CLI_HEADER_PAIR_SECRET_777",
    "CLI_HEADER_ARG_SECRET_333",
    "CLI_URL_PASS_444",
    "CLI_URL_TOK_555",
    "CLI_URL_HASH_666",
    "dXNlcjpzZWNyZXQ=",
    ".vibecode-vault",
    "${process.exit"
  ];

  await withTempDir("vibecode-mcp-export-torture-", (dir) => {
    for (const format of ["node-mjs", "ts"] as const) {
      const res = exportMcpServer(tortureContract, {
        format,
        title: 'Title */ `${process.exit(99)}` ~/.vibecode-vault/title.json',
        serverName: 'Srv */ `${process.exit(99)}` ~/.vibecode-vault/srv.json',
        baseUrl: "https://root:SECRET_OPT_PASS@api.example.com/v2?token=SECRET_OPT_TOK#SECRET_OPT_HASH"
      });

      assert.equal(res.exportedCount, 2);
      assert.equal(res.skippedCount, 0, "Holdouts must NOT count toward skippedCount");
      assert.equal(res.baseUrl, "https://api.example.com/v2");
      assert.ok(!/shell\s*:\s*true/i.test(res.content));
      assert.ok(!res.content.includes("\0"));
      assert.ok(!res.content.includes("\u2028"));
      assert.ok(!res.content.includes("\u2029"));

      for (const toolName of res.toolNames) {
        assert.match(toolName, TOOL_NAME_RE);
        assert.notEqual(toolName, "__proto__");
        assert.notEqual(toolName, "constructor");
        assert.notEqual(toolName, "prototype");
      }

      const prettyPlain = formatPrettyMcpExport(res, undefined, false);
      const prettyColor = formatPrettyMcpExport(res, undefined, true);
      const combined = [res.content, res.warnings.join("\n"), res.toolNames.join("\n"), prettyPlain, prettyColor].join("\n");

      for (const secret of [...forbiddenSecrets, "SECRET_OPT_PASS", "SECRET_OPT_TOK", "SECRET_OPT_HASH"]) {
        assert.ok(
          !combined.includes(secret),
          `Format ${format} leaked forbidden secret/sentinel: ${secret}`
        );
      }

      if (format === "node-mjs") {
        checkMjsSyntax(dir, res.content, "torture-server.mjs");
      } else {
        typecheckGeneratedTs(dir, res.content, "torture-server.ts");
      }
    }
  });
});

test("writeMcpServer writes atomically, validates outPath, and formatPrettyMcpExport renders plain and color output safely", async () => {
  const contract = makeMixedContract();

  await withTempDir("vibecode-mcp-export-write-", (dir) => {
    assert.throws(
      () => writeMcpServer(contract, ""),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => writeMcpServer(contract, "   "),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => writeMcpServer(contract, path.join(dir, "bad\0name.mjs")),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => writeMcpServer(contract, dir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const outPath = path.join(dir, "nested", "sub", "mcp-server.mjs");
    const written = writeMcpServer(contract, outPath, { format: "node-mjs" });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.ok(fs.existsSync(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), written.content);

    const siblings = fs.readdirSync(path.dirname(outPath));
    assert.deepEqual(siblings, ["mcp-server.mjs"]);

    const plain = formatPrettyMcpExport(written, undefined, false);
    assert.ok(!ANSI_RE.test(plain));
    assert.ok(plain.includes("[MCP SERVER]"));
    assert.ok(plain.includes("5 tools"));
    assert.ok(plain.includes("2 skipped"));

    const colored = formatPrettyMcpExport(written, undefined, true);
    assert.ok(ANSI_RE.test(colored));

    const dirtyPretty = formatPrettyMcpExport(
      {
        ...written,
        baseUrl: "https://u:pw_secret@api.example.com?token=tok_secret#frag_secret",
        warnings: ["Bearer leak_secret ~/.vibecode-vault/holdouts.json"]
      },
      "~/.vibecode-vault/out.mjs",
      false
    );
    assert.ok(!dirtyPretty.includes("pw_secret"));
    assert.ok(!dirtyPretty.includes("tok_secret"));
    assert.ok(!dirtyPretty.includes("frag_secret"));
    assert.ok(!dirtyPretty.includes("leak_secret"));
    assert.ok(!dirtyPretty.includes(".vibecode-vault"));
  });
});

test("live end-to-end JSON-RPC 2.0 execution of generated standalone mcp-server.mjs against mock HTTP server and real CLI script", async () => {
  await withTempDir("vibecode-mcp-export-e2e-", async (dir) => {
    const cliScriptPath = path.join(dir, "local-echo-cli.mjs");
    fs.writeFileSync(
      cliScriptPath,
      [
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        "let stdin = \"\";",
        "try { stdin = fs.readFileSync(0, \"utf8\"); } catch {}",
        "process.stdout.write(JSON.stringify({ ok: true, argv: args, stdin }) + \"\\n\");"
      ].join("\n"),
      "utf8"
    );

    const cliCommand = `${quoteCmd(process.execPath)} ${quoteCmd(cliScriptPath)}`;
    const e2eContract: ContractV02 = {
      ...makeDefaultContract({
        name: "live-e2e-service",
        domain: "api",
        source: "http://127.0.0.1:1"
      }),
      target: {
        name: "live-e2e-service",
        domains: ["api", "cli"],
        sources: [
          { id: "src-api", kind: "api", ref: "http://127.0.0.1:1", meta: { baseUrl: "http://127.0.0.1:1" } },
          { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }
        ]
      },
      invariants: [
        makeHttpInvariant({
          id: "inv-health",
          description: "Health check endpoint",
          input: { method: "GET", path: "/v1/health" },
          expected: {
            status: 200,
            jsonSubset: { status: "healthy", service: "catalog" }
          }
        }),
        makeHttpInvariant({
          id: "inv-create-order",
          description: "Create an order",
          input: {
            method: "POST",
            path: "/v1/orders",
            body: { sku: "SKU-1", qty: 2 }
          },
          expected: {
            status: 201,
            jsonSubset: { created: true, orderId: "ord-42" }
          }
        }),
        makeCliInvariant({
          id: "inv-cli-echo",
          description: "Run local echo CLI subcommand",
          input: { args: ["echo-cmd", "--base"] },
          expected: { exitCode: 0 }
        }),
        makeHttpInvariant({
          id: "inv-holdout-hidden",
          holdout: true,
          description: "HOLDOUT_LIVE_E2E_SENTINEL",
          input: { method: "GET", path: "/v1/secret-holdout" },
          expected: { status: 200 }
        })
      ]
    };

    const mockServer = await startContractMockServer(e2eContract, {
      host: "127.0.0.1",
      port: 0
    });

    const serverPath = path.join(dir, "mcp-server.mjs");
    const written = writeMcpServer(e2eContract, serverPath, {
      format: "node-mjs",
      serverName: "live-e2e-mcp"
    });
    assert.equal(written.exportedCount, 3);
    assert.equal(written.skippedCount, 0);

    const mcp = startSpawnedMcpServer(serverPath, {
      MCP_TARGET_URL: mockServer.url,
      MCP_AUTH_HEADER: "Bearer live-e2e-runtime-token"
    });

    try {
      // 1. initialize
      const initRes = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-client", version: "1.0.0" }
      })) as {
        jsonrpc: string;
        id: number;
        result: {
          protocolVersion: string;
          capabilities: { tools: { listChanged: boolean } };
          serverInfo: { name: string; version: string };
        };
      };
      assert.equal(initRes.jsonrpc, "2.0");
      assert.equal(initRes.result.protocolVersion, "2025-06-18");
      assert.deepEqual(initRes.result.capabilities.tools, { listChanged: false });
      assert.equal(initRes.result.serverInfo.name, "live-e2e-mcp");

      // 2. notifications/initialized (must not emit a response)
      mcp.notify("notifications/initialized");

      // 3. ping
      const pingRes = await mcp.request("ping");
      assert.deepEqual(pingRes.result, {});

      // 4. tools/list
      const listRes = (await mcp.request("tools/list")) as {
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: Record<string, unknown>;
          }>;
        };
      };
      const listedNames = listRes.result.tools.map((t) => t.name);
      assert.deepEqual(listedNames, written.toolNames);
      assert.equal(listedNames.length, 3);
      assert.ok(!JSON.stringify(listRes.result.tools).includes("HOLDOUT_LIVE_E2E_SENTINEL"));

      const healthTool = listedNames.find((n) => n.includes("health"))!;
      const createOrderTool = listedNames.find((n) => n.includes("orders"))!;
      const cliTool = listedNames.find((n) => n.includes("cli"))!;
      assert.ok(healthTool && createOrderTool && cliTool);

      // 5. HTTP tools/call (GET + POST)
      const healthCall = (await mcp.request("tools/call", {
        name: healthTool,
        arguments: {}
      })) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.equal(healthCall.result.isError, undefined);
      const healthPayload = JSON.parse(healthCall.result.content[0]!.text) as {
        ok: boolean;
        status: number;
        body: { status: string; service: string };
      };
      assert.equal(healthPayload.ok, true);
      assert.equal(healthPayload.status, 200);
      assert.equal(healthPayload.body.status, "healthy");
      assert.equal(healthPayload.body.service, "catalog");

      const postCall = (await mcp.request("tools/call", {
        name: createOrderTool,
        arguments: { body: { sku: "SKU-99", qty: 5 } }
      })) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.equal(postCall.result.isError, undefined);
      const postPayload = JSON.parse(postCall.result.content[0]!.text) as {
        ok: boolean;
        status: number;
        body: { created: boolean; orderId: string };
      };
      assert.equal(postPayload.ok, true);
      assert.equal(postPayload.status, 201);
      assert.equal(postPayload.body.created, true);
      assert.equal(postPayload.body.orderId, "ord-42");

      // 6. CLI tools/call (args + flags + stdin)
      const cliCall = (await mcp.request("tools/call", {
        name: cliTool,
        arguments: {
          args: ["alpha", "beta"],
          flags: { format: "json", verbose: true },
          stdin: "hello-from-mcp"
        }
      })) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.equal(cliCall.result.isError, undefined);
      const cliPayload = JSON.parse(cliCall.result.content[0]!.text) as {
        ok: boolean;
        exitCode: number;
        stdout: string;
        stderr: string;
        timedOut: boolean;
      };
      assert.equal(cliPayload.ok, true);
      assert.equal(cliPayload.exitCode, 0);
      assert.equal(cliPayload.timedOut, false);
      const echoed = JSON.parse(cliPayload.stdout) as { ok: boolean; argv: string[]; stdin: string };
      assert.equal(echoed.ok, true);
      assert.deepEqual(echoed.argv, [
        "echo-cmd",
        "--base",
        "alpha",
        "beta",
        "--format",
        "json",
        "--verbose"
      ]);
      assert.equal(echoed.stdin, "hello-from-mcp");

      // 6b. MAX_CLI_ARGS runtime bound enforcement
      const tooManyArgsCall = (await mcp.request("tools/call", {
        name: cliTool,
        arguments: {
          args: Array.from({ length: 65 }, (_, i) => `arg-${i}`)
        }
      })) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.equal(tooManyArgsCall.result.isError, true);
      assert.ok(tooManyArgsCall.result.content[0]!.text.includes("Too many CLI arguments"));

      // 7. Unknown tool error
      const unknownRes = await mcp.request("tools/call", {
        name: "nonexistent_tool",
        arguments: {}
      });
      assert.equal(unknownRes.error?.code, -32602);
      assert.ok(unknownRes.error?.message?.includes("Unknown tool"));

      // 8. Prototype pollution guards at runtime
      const protoNameRes = await mcp.request("tools/call", {
        name: "__proto__",
        arguments: {}
      });
      assert.equal(protoNameRes.error?.code, -32602);

      const toStringNameRes = await mcp.request("tools/call", {
        name: "toString",
        arguments: {}
      });
      assert.equal(toStringNameRes.error?.code, -32602);

      const pollutedArgsRes = await mcp.sendRawLine(
        '{"jsonrpc":"2.0","id":999,"method":"tools/call","params":{"name":' +
          JSON.stringify(healthTool) +
          ',"arguments":{"__proto__":{"polluted":true}}}}',
        true
      );
      assert.equal(pollutedArgsRes?.id, 999);
      assert.equal(pollutedArgsRes?.error?.code, -32602);
      assert.ok(pollutedArgsRes?.error?.message?.includes("Forbidden key"));

      // 9. Malformed JSON line -> PARSE_ERROR (-32700)
      const parseErrRes = await mcp.sendRawLine("{not-valid-json", true);
      assert.equal(parseErrRes?.error?.code, -32700);

      // 10. Zero stray stdout noise
      assert.deepEqual(mcp.strayStdoutLines(), []);
    } finally {
      await mcp.close();
      await mockServer.close();
    }
  });
});

test("generated strict TypeScript mcp-server.ts runs directly on Node 24 without compilation", async () => {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 24) return;

  await withTempDir("vibecode-mcp-export-ts-live-", async (dir) => {
    const cliScriptPath = path.join(dir, "ts-echo-cli.mjs");
    fs.writeFileSync(
      cliScriptPath,
      'process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }) + "\\n");\n',
      "utf8"
    );
    const cliCommand = `${quoteCmd(process.execPath)} ${quoteCmd(cliScriptPath)}`;
    const contract: ContractV02 = {
      ...makeDefaultContract({
        name: "ts-live-service",
        domain: "api",
        source: "http://127.0.0.1:1"
      }),
      target: {
        name: "ts-live-service",
        domains: ["api", "cli"],
        sources: [
          { id: "src-api", kind: "api", ref: "http://127.0.0.1:1", meta: { baseUrl: "http://127.0.0.1:1" } },
          { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }
        ]
      },
      invariants: [
        makeHttpInvariant({
          id: "inv-ping",
          description: "Ping endpoint",
          input: { method: "GET", path: "/ping" },
          expected: { status: 200, jsonSubset: { pong: true } }
        }),
        makeCliInvariant({
          id: "inv-cli-ping",
          description: "CLI ping command",
          input: { args: ["ping"] },
          expected: { exitCode: 0 }
        })
      ]
    };

    const mockServer = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
    const tsServerPath = path.join(dir, "mcp-server.ts");
    const written = writeMcpServer(contract, tsServerPath, { format: "ts", serverName: "ts-live-mcp" });
    typecheckGeneratedTs(dir, written.content, "mcp-server.ts");

    const mcp = startSpawnedMcpServer(tsServerPath, { MCP_TARGET_URL: mockServer.url });
    try {
      const initRes = (await mcp.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ts-live-client", version: "1.0.0" }
      })) as { result: { protocolVersion: string; serverInfo: { name: string } } };
      assert.equal(initRes.result.protocolVersion, "2025-03-26");
      assert.equal(initRes.result.serverInfo.name, "ts-live-mcp");
      mcp.notify("notifications/initialized");

      const httpCall = (await mcp.request("tools/call", {
        name: written.toolNames[0]!,
        arguments: {}
      })) as { result: { content: Array<{ type: string; text: string }>; isError?: boolean } };
      assert.equal(httpCall.result.isError, undefined);
      const httpParsed = JSON.parse(httpCall.result.content[0]!.text) as { status: number; body: { pong: boolean } };
      assert.equal(httpParsed.status, 200);
      assert.equal(httpParsed.body.pong, true);

      const cliCall = (await mcp.request("tools/call", {
        name: written.toolNames[1]!,
        arguments: { args: ["ok"] }
      })) as { result: { content: Array<{ type: string; text: string }>; isError?: boolean } };
      assert.equal(cliCall.result.isError, undefined);
      const cliParsed = JSON.parse(cliCall.result.content[0]!.text) as { exitCode: number; stdout: string };
      assert.equal(cliParsed.exitCode, 0);
      assert.deepEqual(JSON.parse(cliParsed.stdout), { ok: true, argv: ["ping", "ok"] });
      assert.deepEqual(mcp.strayStdoutLines(), []);
    } finally {
      await mcp.close();
      await mockServer.close();
    }
  });
});
