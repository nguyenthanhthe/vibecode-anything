import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportGraphqlSchema,
  formatPrettyGraphqlExport,
  writeGraphqlSchema
} from "../dist/core/graphql-export.js";
import {
  exportMcpServer,
  formatPrettyMcpExport,
  writeMcpServer
} from "../dist/core/mcp-export.js";
import {
  isGraphqlIntrospectionDoc,
  parseGraphqlSchema
} from "../dist/ingestors/graphql.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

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

function makeContract(
  invariants: Invariant[],
  options: { name?: string; domain?: "api" | "web" | "cli"; source?: string } = {}
): ContractV02 {
  const base = makeDefaultContract({
    name: options.name ?? "adversarial-cycle27",
    domain: options.domain ?? "api",
    source: options.source ?? "https://api.example.test"
  });
  return {
    ...base,
    invariants
  };
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: overrides.description ?? `HTTP ${overrides.id}`,
    tags: overrides.tags ?? ["api", "http"],
    sourceId: overrides.sourceId ?? "src-api",
    input: overrides.input ?? { method: "GET", path: "/v1/health" },
    expected: overrides.expected ?? { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeCliInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: overrides.description ?? `CLI ${overrides.id}`,
    tags: overrides.tags ?? ["cli"],
    sourceId: overrides.sourceId ?? "src-cli",
    input: overrides.input ?? { args: ["hello"] },
    expected: overrides.expected ?? { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted leaked (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned leaked (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function assertNoUnsafeOwnKeys(value: unknown, context: string, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoUnsafeOwnKeys(value[i], `${context}[${i}]`, seen);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    assert.notEqual(key, "__proto__", `unsafe own key __proto__ at ${context}`);
    assert.notEqual(key, "constructor", `unsafe own key constructor at ${context}`);
    assert.notEqual(key, "prototype", `unsafe own key prototype at ${context}`);
    assertNoUnsafeOwnKeys(obj[key], `${context}.${key}`, seen);
  }
}

function buildDeepSchema(depth: number): JsonSchema {
  let curr: JsonSchema = { type: "string" };
  for (let i = 0; i < depth; i++) {
    curr = {
      type: "object",
      required: [`n${i}`],
      properties: { [`n${i}`]: curr }
    };
  }
  return curr;
}

function buildDeepObject(depth: number, leaf: unknown = "leaf"): Record<string, unknown> {
  let curr: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    curr = { [`lvl_${i}`]: curr };
  }
  return curr as Record<string, unknown>;
}

function assertMjsSyntax(dir: string, code: string, filename = "mcp-server.mjs"): string {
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
  return filePath;
}

function assertStrictTscPasses(dir: string, code: string, filename = "mcp-server.ts"): string {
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
  return filePath;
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

  const pending = new Map<string, { resolve: (msg: RpcResponse) => void }>();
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
      if (msg && (typeof msg.id === "number" || typeof msg.id === "string")) {
        const key = `${typeof msg.id}:${String(msg.id)}`;
        if (pending.has(key)) {
          pending.get(key)!.resolve(msg);
          pending.delete(key);
        }
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown, customId?: string | number): Promise<RpcResponse> {
    const id = customId !== undefined ? customId : nextId++;
    const key = `${typeof id}:${String(id)}`;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(new Error(`Timed out waiting for ${method}; stderr=${stderr}`));
      }, 20000);
      pending.set(key, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function sendRawLine(rawLine: string, waitForResponse = true): Promise<RpcResponse | null> {
    if (!waitForResponse) {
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
        } else if (Date.now() - started > 15000) {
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
    responseCount: () => rawResponses.length,
    stderr: () => stderr,
    strayStdoutLines: () => strayStdoutLines
  };
}

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function withCaptureHttpServer<T>(
  fn: (baseUrl: string, captured: CapturedHttpRequest[]) => Promise<T>
): Promise<T> {
  const captured: CapturedHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      captured.push({
        method: req.method || "GET",
        url: req.url || "/",
        headers: { ...req.headers },
        body
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, url: req.url, headers: req.headers }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ============================================================================
// PART A: src/core/graphql-export.ts ADVERSARIAL AUDIT (14 TESTS)
// ============================================================================

test("[DEFENDED] graphql-export: SDL breakout resistance (triple-quote, trailing backslash, CRLF, U+2028/U+2029, NUL) + parseGraphqlSchema roundtrip", () => {
  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "inv-sdl-breakout",
        description:
          'Breakout """\ntype Evil { pwn: String }\n""" trailing\\ \r\n\u2028\u2029\0 # injected',
        input: {
          method: "GET",
          path: "/v1/articles/{articleId}"
        },
        expected: {
          status: 200,
          jsonSchema: {
            type: "object",
            title: 'Article"""\ntype Spoofed { x: Int }\n"""\\',
            description: 'Obj desc """\r\n\u2028\u2029\0 end\\',
            required: ["id", "status"],
            properties: {
              id: { type: "string", description: 'ID desc """ \\ \r\n\u2028\u2029\0' },
              status: {
                type: "string",
                description: 'Enum desc """\\',
                enum: ["ACTIVE", 'WAIT"""\ntype BadEnum { a: Int }', "DONE\\\r\n\u2028\u2029\0"]
              },
              'bad"field"""\r\nname\\': {
                type: "string",
                description: 'Field desc """ trailing\\'
              }
            }
          }
        }
      }),
      {
        id: 'skip-id\r\ntype CommentBreakout { hacked: Boolean }\u2028\u2029\0"""\\',
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Skipped non-HTTP",
        tags: ["cli"],
        input: { args: ["--help"] },
        expected: { exitCode: 0 },
        tolerance: {}
      }
    ],
    { name: 'Title\r\ntype TitleBreakout { pwn: ID }\u2028\u2029\0"""\\' }
  );

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  assert.equal(sdl.content.includes("\0"), false, "SDL must not contain NUL");
  assert.equal(sdl.content.includes("\r"), false, "SDL must not contain raw CR");
  assert.equal(sdl.content.includes("\u2028"), false, "SDL must not contain raw U+2028");
  assert.equal(sdl.content.includes("\u2029"), false, "SDL must not contain raw U+2029");
  assert.equal(/^type\s+(?:Evil|Spoofed|BadEnum|CommentBreakout|TitleBreakout)\b/m.test(sdl.content), false);

  // Roundtrip through parseGraphqlSchema must succeed without throwing or registering spoofed types
  const parsed = parseGraphqlSchema(sdl.content);
  assert.equal(parsed.queries.length, 1);
  assert.equal(parsed.types.Evil, undefined);
  assert.equal(parsed.types.Spoofed, undefined);
  assert.equal(parsed.types.CommentBreakout, undefined);
  assert.equal(parsed.types.TitleBreakout, undefined);
});

test("[DEFENDED] graphql-export: introspection reserved names (__Schema, __Type, __Field, __typename), GraphQL keywords, and duplicate type collisions", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-reserved-1",
      input: { method: "GET", path: "/v1/alpha" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          title: "__Schema",
          properties: {
            __typename: { type: "string" },
            __Field: { type: "string" },
            normal: {
              type: "object",
              title: "Query",
              properties: {
                id: { type: "string" },
                kind: { type: "string", enum: ["true", "false", "null"] }
              }
            }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-reserved-2",
      input: { method: "GET", path: "/v1/beta" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          title: "__Schema",
          properties: {
            __Type: { type: "string" },
            differentField: { type: "integer" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-reserved-gql",
      input: {
        method: "POST",
        path: "/graphql",
        body: {
          query: "query Check($t: __Type!, $q: Query!) { __typename __schema { types { name } } ping(t: $t, q: $q) }"
        }
      },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  // No emitted user type or field may start with `__`
  for (const typeName of sdl.typeNames) {
    assert.equal(typeName.startsWith("__"), false, `User type must not start with __: ${typeName}`);
  }
  for (const qField of sdl.queryFields) {
    assert.equal(qField.startsWith("__"), false, `Query field must not start with __: ${qField}`);
  }

  // Colliding structurally different __Schema objects must get distinct names (Schema vs Schema2)
  assert.equal(new Set(sdl.typeNames).size, sdl.typeNames.length, "All emitted typeNames must be unique");
  assert.ok(sdl.typeNames.includes("QueryPayload"), "Reserved title Query must be renamed to QueryPayload");

  // Both SDL and Introspection JSON must roundtrip cleanly
  const parsedSdl = parseGraphqlSchema(sdl.content);
  assert.ok(parsedSdl.queries.length >= 3);

  const introDoc = JSON.parse(intro.content) as Record<string, unknown>;
  assert.equal(isGraphqlIntrospectionDoc(introDoc), true);
  const parsedIntro = parseGraphqlSchema(intro.content);
  assert.ok(parsedIntro.queries.length >= 3);
});

test("[DEFENDED] graphql-export: deeply nested (>12) & circular schemas/subsets and $ref/$defs secret invisibility", () => {
  const circularSchema: Record<string, unknown> = {
    type: "object",
    title: "Node",
    properties: {
      id: { type: "string" }
    }
  };
  (circularSchema.properties as Record<string, unknown>).self = circularSchema;

  const circularAllOf: Record<string, unknown> = { allOf: [] as unknown[] };
  (circularAllOf.allOf as unknown[]).push(circularAllOf, {
    type: "object",
    properties: { name: { type: "string" } }
  });

  const circularSubset: Record<string, unknown> = { id: "root" };
  circularSubset.parent = circularSubset;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-deep-schema",
      input: { method: "GET", path: "/v1/deep" },
      expected: {
        status: 200,
        jsonSchema: buildDeepSchema(20)
      }
    }),
    makeHttpInvariant({
      id: "inv-circular-schema",
      input: { method: "GET", path: "/v1/circ" },
      expected: {
        status: 200,
        jsonSchema: circularSchema as JsonSchema
      }
    }),
    makeHttpInvariant({
      id: "inv-circular-allof",
      input: { method: "GET", path: "/v1/allof" },
      expected: {
        status: 200,
        jsonSchema: circularAllOf as JsonSchema
      }
    }),
    makeHttpInvariant({
      id: "inv-circular-subset",
      input: { method: "GET", path: "/v1/subset" },
      expected: {
        status: 200,
        jsonSubset: circularSubset
      }
    }),
    makeHttpInvariant({
      id: "inv-refs-defs",
      input: { method: "GET", path: "/v1/refs" },
      expected: {
        status: 200,
        jsonSchema: {
          $ref: "#/$defs/SecretHolder",
          $defs: {
            SecretHolder: {
              type: "object",
              description: "Defs secret DEFS_DESC_SECRET_999",
              properties: {
                password: { type: "string", enum: ["DEFS_ENUM_SECRET_888"], const: "DEFS_CONST_777" }
              }
            }
          },
          definitions: {
            LegacySecret: {
              type: "string",
              enum: ["DEFINITIONS_ENUM_SECRET_666"]
            }
          }
        } as unknown as JsonSchema
      }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  assert.ok(sdl.warnings.some((w) => /maximum nesting depth/i.test(w)));
  assert.ok(sdl.warnings.some((w) => /Circular schema reference/i.test(w)));
  for (const secret of [
    "DEFS_DESC_SECRET_999",
    "DEFS_ENUM_SECRET_888",
    "DEFS_CONST_777",
    "DEFINITIONS_ENUM_SECRET_666"
  ]) {
    assert.equal(sdl.content.includes(secret), false, `SDL leaked $defs/$ref secret: ${secret}`);
    assert.equal(intro.content.includes(secret), false, `Introspection leaked $defs/$ref secret: ${secret}`);
  }

  const parsed = parseGraphqlSchema(sdl.content);
  assert.equal(parsed.queries.length, 5);
});

test("[DEFENDED] graphql-export: prototype pollution keys (__proto__, constructor, prototype) across schemas, queries, variables, and introspection JSON", () => {
  const pollutedSchema = JSON.parse(
    '{"type":"object","required":["__proto__","constructor","prototype","ok"],"properties":{"__proto__":{"type":"object","properties":{"polluted":{"type":"boolean"}}},"constructor":{"type":"string"},"prototype":{"type":"string"},"ok":{"type":"boolean"}}}'
  ) as JsonSchema;
  const pollutedQuery = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","limit":10}'
  ) as Record<string, string | number | boolean>;
  const pollutedVars = JSON.parse(
    '{"__proto__":{"pwned":true},"constructor":"bad","prototype":"bad","input":{"__proto__":{"polluted":1},"constructor":"bad","title":"Safe"}}'
  ) as Record<string, unknown>;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-proto-rest",
      input: {
        method: "GET",
        path: "/v1/__proto__/items",
        query: pollutedQuery
      },
      expected: { status: 200, jsonSchema: pollutedSchema }
    }),
    makeHttpInvariant({
      id: "inv-proto-gql",
      input: {
        method: "POST",
        path: "/graphql",
        body: {
          query: `
            fragment constructor on Item { id }
            mutation Mut($__proto__: String, $constructor: String, $input: SafeInput!) {
              __proto__
              constructor
              prototype
              saveItem(__proto__: "bad", constructor: "bad", prototype: "bad", input: $input) {
                __proto__
                constructor
                prototype
                id
              }
            }
          `,
          variables: pollutedVars
        }
      },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  assertObjectPrototypeClean("graphql-export");
  const introDoc = JSON.parse(intro.content) as unknown;
  assertNoUnsafeOwnKeys(introDoc, "graphql-introspection");
  assert.equal(/\b(?:__proto__|constructor|prototype)\s*[:(]/.test(sdl.content), false);
  const parsed = parseGraphqlSchema(sdl.content);
  assert.ok(parsed.queries.length >= 1);
  assert.ok(parsed.mutations.length >= 1);
});

test("[DEFENDED] graphql-export: complete holdout invisibility across SDL, Introspection JSON, counts, comments, warnings, and pretty formatter", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-pub",
      description: "Visible public query",
      input: { method: "GET", path: "/v1/public" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "inv-holdout-rest-999",
      holdout: true,
      description: "HOLDOUT_REST_DESC_SECRET_999",
      input: { method: "POST", path: "/v1/holdoutSecretEndpoint" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          title: "HoldoutSecretType",
          properties: { holdoutSecretField: { type: "string" } }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-holdout-gql-malformed-888",
      holdout: true,
      description: "HOLDOUT_GQL_DESC_888",
      input: {
        method: "POST",
        path: "/graphql",
        body: { query: "subscription HoldoutSub { holdoutSubField }" }
      },
      expected: { status: 200 }
    }),
    {
      id: "inv-holdout-cli-777",
      holdout: true,
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "HOLDOUT_CLI_777",
      tags: ["cli"],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  const pretty = formatPrettyGraphqlExport(sdl, undefined, false);

  assert.equal(sdl.exportedCount, 1);
  assert.equal(sdl.skippedCount, 0, "Holdouts must not increment skippedCount");
  assert.deepEqual(sdl.mutationFields, []);
  for (const blob of [sdl.content, intro.content, pretty, sdl.warnings.join("\n")]) {
    for (const marker of [
      "inv-holdout",
      "HOLDOUT_REST",
      "holdoutSecret",
      "HoldoutSecretType",
      "HoldoutSub",
      "HOLDOUT_GQL",
      "HOLDOUT_CLI"
    ]) {
      assert.equal(blob.includes(marker), false, `Holdout marker leaked: ${marker}`);
    }
  }
});

test("[DEFENDED] graphql-export: vault paths, URL #fragments, padded sensitive query/header keys, secret-field enums, and writeGraphqlSchema NUL/empty rejection", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-secrets-defended",
      description:
        "Loads ~/.vibecode-vault/creds.json and C:\\Users\\me\\.vibecode-vault\\k.json from https://api.example.com/v1?api_key=QKEY_111#access_token=FRAG_SECRET_222",
      input: {
        method: "GET",
        path: "/v1/profile?%20Authorization%20=PAD_AUTH_333&aws_secret_access_key=QAWS_444#hash_token=PATH_FRAG_555",
        query: {
          "  Authorization\r\n ": "PADDED_HDR_666",
          safeFilter: "active"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            password: { type: "string", enum: ["PASS_ENUM_777"], description: "PASS_DESC_777" },
            aws_secret_access_key: { type: "string", enum: ["AWS_ENUM_888"], description: "AWS_DESC_888" },
            displayName: { type: "string" }
          }
        }
      }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  for (const secret of [
    ".vibecode-vault",
    "creds.json",
    "QKEY_111",
    "FRAG_SECRET_222",
    "PAD_AUTH_333",
    "QAWS_444",
    "PATH_FRAG_555",
    "PADDED_HDR_666",
    "PASS_ENUM_777",
    "PASS_DESC_777",
    "AWS_ENUM_888",
    "AWS_DESC_888"
  ]) {
    assert.equal(sdl.content.includes(secret), false, `SDL leaked defended secret: ${secret}`);
    assert.equal(intro.content.includes(secret), false, `Introspection leaked defended secret: ${secret}`);
  }

  for (const badPath of ["", "   ", "schema\0.graphql"]) {
    assert.throws(
      () => writeGraphqlSchema(contract, badPath),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  await withTempDir("vibecode-gql-atomic-", (dir) => {
    const outFile = path.join(dir, "nested", "schema.graphql");
    const written = writeGraphqlSchema(contract, outFile, { format: "sdl" });
    assert.equal(written.outPath, path.resolve(outFile));
    assert.equal(fs.readFileSync(outFile, "utf8"), sdl.content);
    const leftovers = fs.readdirSync(path.dirname(outFile)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

test("[DEFENDED] graphql-export: formatPrettyGraphqlExport strips ANSI/newlines/vault paths and caps output lists", () => {
  const result = {
    format: "sdl" as const,
    suggestedFilename: "vibecode-schema.graphql",
    content: "type Query { ok: Boolean }\n",
    exportedCount: 25,
    skippedCount: 1,
    warnings: Array.from({ length: 15 }, (_, i) => `Warn ${i}\r\n~/.vibecode-vault/w${i}.json`),
    queryFields: Array.from({ length: 25 }, (_, i) => `q${i}`),
    mutationFields: [],
    typeNames: Array.from({ length: 25 }, (_, i) => `T${i}`)
  };

  const pretty = formatPrettyGraphqlExport(result, "~/.vibecode-vault/out.graphql\r\ninjected", false);
  assert.equal(ANSI_RE.test(pretty), false, "color=false output must have zero ANSI escapes");
  assert.equal(pretty.includes(".vibecode-vault"), false, "vault path must be redacted");
  assert.ok(pretty.includes("(+5 more)"), "lists exceeding MAX_PRETTY_ITEMS must be capped");
  assert.ok(pretty.includes("... and 5 more"), "warnings exceeding MAX_PRETTY_WARNINGS must be capped");
});

test("[FINDING G1] graphql-export: INLINE_SENSITIVE_HEADER_RE consumes auth-scheme prefix before token redactors run, leaking Bearer/Basic/Digest/Cookie secrets", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:100-101, 261-265):
  // In sanitizeText(), INLINE_SENSITIVE_HEADER_RE runs at line 261 BEFORE INLINE_BEARER_TOKEN_RE,
  // INLINE_BASIC_TOKEN_RE, INLINE_SCHEME_TOKEN_RE, and INLINE_DIGEST_TOKEN_RE (lines 262-265).
  // Because INLINE_SENSITIVE_HEADER_RE matches only one non-whitespace token (`[^\s,;]+`),
  // "Authorization: Bearer LIVE_JWT_G1_999" is rewritten to "Authorization: [REDACTED] LIVE_JWT_G1_999",
  // deleting "Bearer" so line 262 can no longer recognize and redact the actual secret token!
  // Similarly, "Cookie: a=1; session=COOKIE_G1_999" stops at `;`, leaving `session=COOKIE_G1_999` raw.
  // FIX: Run scheme redactors (Bearer/Basic/Token/ApiKey/Digest) BEFORE INLINE_SENSITIVE_HEADER_RE
  // and extend INLINE_SENSITIVE_HEADER_RE to redact `<scheme> <credential>` and multi-pair Cookie values.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g1-header-order",
      description:
        'Calls with Authorization: Bearer LIVE_JWT_G1_999 and Authorization: Basic dXNlcjpwYXNzRzE= and Authorization: Digest username="u", response="DIGEST_G1_999" and Cookie: a=1; session=COOKIE_G1_999',
      input: { method: "GET", path: "/v1/g1" },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  // Reproduces the exact leak on current code:
  assert.equal(sdl.content.includes("LIVE_JWT_G1_999"), true);
  assert.equal(sdl.content.includes("dXNlcjpwYXNzRzE="), true);
  assert.equal(sdl.content.includes("DIGEST_G1_999"), true);
  assert.equal(sdl.content.includes("COOKIE_G1_999"), true);
  assert.equal(intro.content.includes("LIVE_JWT_G1_999"), true);
});

test("[FINDING G2] graphql-export: case-sensitive Basic/Token/ApiKey regexes and missing env-var KV redaction leak lowercase scheme tokens & AWS_SECRET_ACCESS_KEY", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:94-97, 251-266):
  // 1) INLINE_BASIC_TOKEN_RE (`Basic|BASIC`) and INLINE_SCHEME_TOKEN_RE (`Token|TOKEN|ApiKey|APIKEY|apiKey`)
  //    omit the `/i` regex flag, so lowercase `basic ...`, `token ...`, `apikey ...` bypass sanitizeText().
  // 2) sanitizeText() has no generic sensitive `KEY=VALUE` redactor for mid-name env secrets like
  //    `AWS_SECRET_ACCESS_KEY=...` or `DB_PASSWORD=...` outside URL query strings.
  // FIX: Make INLINE_BASIC_TOKEN_RE and INLINE_SCHEME_TOKEN_RE case-insensitive (`/gi`) and add
  // a sensitive `KEY=VALUE` redactor matching SECRET_FIELD_NAME_RE-style env/config keys.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g2-case-and-env",
      description:
        "Uses basic dXNlcjpwYXNzRzI= and token ghp_secretG2_999 and apikey sk_live_G2_999 with AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI_G2_SECRET",
      input: { method: "GET", path: "/v1/g2" },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  // Reproduces all 4 leaks on current code:
  assert.equal(sdl.content.includes("dXNlcjpwYXNzRzI="), true);
  assert.equal(sdl.content.includes("ghp_secretG2_999"), true);
  assert.equal(sdl.content.includes("sk_live_G2_999"), true);
  assert.equal(sdl.content.includes("wJalrXUtnFEMI_G2_SECRET"), true);
  assert.equal(intro.content.includes("wJalrXUtnFEMI_G2_SECRET"), true);
});

test("[FINDING G3] graphql-export: multi-@ malformed URL userinfo leaks raw passwords into GraphQL field names and descriptions", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:92, 228-266, 2174-2202):
  // URL_BASIC_AUTH_RE uses `([^/\s@"'`<>]+)@`, which stops at the FIRST `@`.
  // 1) In parseAndSanitizeRestPath() (line 2175), a single `.replace(URL_BASIC_AUTH_RE, "$1")` on a
  //    malformed multi-@ URL (`http://user@corp:PASS_G3_PATH@host:99999/items`) strips only `user@`;
  //    `new URL()` then throws on port 99999 and the catch fallback leaves `corp:PASS_G3_PATH@` inside
  //    `pathname`, which deriveRestFieldName() embeds directly into the GraphQL query field name!
  // 2) In sanitizeText(), two regex passes still leave the password in a 3-@ malformed URL.
  // FIX: Match up to the LAST `@` in URL authority (`([^/\s"'`<>]+)@`) and strip `^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*`
  // in parseAndSanitizeRestPath()'s catch branch before deriving pathname.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g3-multi-at",
      description: "Fallback http://u1@u2@corp:PASS_G3_DESC@host:99999/v1",
      input: {
        method: "GET",
        path: "http://user@corp:PASS_G3_PATH@host:99999/items"
      },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });

  // Reproduces password leak in GraphQL field name (SDL + Introspection) AND Introspection description on current code:
  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  assert.equal(
    sdl.queryFields.some((f) => /passg3path/i.test(f)),
    true,
    `Expected field name leak reproducing G3, got: ${sdl.queryFields.join(", ")}`
  );
  assert.equal(intro.content.includes("PASS_G3_DESC"), true);
});

test("[FINDING G4] graphql-export: stringified JSON in enum values on non-secret fields leaks embedded secrets into GraphQL enum identifiers", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:366-394, 1708-1741):
  // On a non-secret field (`config`), convertJsonSchemaToTypeRef() passes each string enum item
  // directly to sanitizeEnumValueIdentifier(), which strips punctuation and uppercases the string
  // without checking for stringified JSON or secret key-value pairs — emitting the raw secret
  // verbatim as a GraphQL enum value in both SDL and Introspection JSON!
  // FIX: Reject stringified JSON objects/arrays or values containing secret key names/tokens in
  // sanitizeEnumValueIdentifier() so the field degrades safely to `String`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g4-json-enum",
      input: { method: "GET", path: "/v1/config" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            config: {
              type: "string",
              enum: ['{"apiKey":"SK_LIVE_G4_SECRET_999"}']
            }
          }
        }
      }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  // Reproduces enum secret leak on current code:
  assert.equal(sdl.content.includes("SK_LIVE_G4_SECRET_999"), true);
  assert.equal(intro.content.includes("SK_LIVE_G4_SECRET_999"), true);
});

test("[FINDING G5] graphql-export: ensureReferencedInputTypeDefined reuses existing OBJECT type as mutation argument type (spec-invalid GraphQL)", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:1436-1508):
  // Line 1443 checks `if (BUILTIN_SCALARS.has(typeName) || builder.types.has(typeName)) return;`
  // without verifying that the existing type is a valid GraphQL input type (SCALAR, ENUM, or
  // INPUT_OBJECT). When a query first registers `type User { ... }` (OBJECT) and a mutation
  // references `$user: User!`, the exporter emits `updateUser(user: User!)` where `User` is an
  // OBJECT type — invalid under GraphQL spec Section 3.6/3.10.
  // FIX: When `builder.types.get(typeName)?.kind === "OBJECT"`, register a separate INPUT_OBJECT
  // (e.g., `${typeName}Input`) and rewrite the argument's GqlTypeRef to reference it.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g5-query-user",
      input: {
        method: "POST",
        path: "/graphql",
        body: { query: "query GetUser { user { id name } }" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            data: {
              type: "object",
              properties: {
                user: {
                  type: "object",
                  title: "User",
                  properties: { id: { type: "string" }, name: { type: "string" } }
                }
              }
            }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-g5-mutate-user",
      input: {
        method: "POST",
        path: "/graphql",
        body: {
          query: "mutation UpdateUser($user: User!) { updateUser(user: $user) { ok } }",
          variables: { user: { id: "u1", name: "Ada" } }
        }
      },
      expected: { status: 200 }
    })
  ]);

  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  const doc = JSON.parse(intro.content) as {
    __schema: {
      types: Array<{
        kind: string;
        name: string;
        fields?: Array<{ name: string; args: Array<{ name: string; type: { kind: string; ofType?: { kind: string; name: string } } }> }>;
      }>;
    };
  };

  const userType = doc.__schema.types.find((t) => t.name === "User");
  const mutationType = doc.__schema.types.find((t) => t.name === "Mutation");
  const updateUserArg = mutationType?.fields?.find((f) => f.name === "updateUser")?.args?.[0];

  // Reproduces the GraphQL spec violation: argument type points directly to OBJECT `User`!
  assert.equal(userType?.kind, "OBJECT");
  assert.equal(updateUserArg?.type.ofType?.name, "User");
  assert.equal(updateUserArg?.type.ofType?.kind, "OBJECT");
});

test("[FINDING G6] graphql-export: deeply nested GraphQL selection set (>12) causes parser desync and drops valid operation as malformed", () => {
  // ROOT CAUSE (src/core/graphql-export.ts:922-925):
  // `children = depth < MAX_SCHEMA_DEPTH ? parseSelectionSet(depth + 1) : [];`
  // When `depth >= MAX_SCHEMA_DEPTH`, the parser leaves the nested `{ ... }` tokens unconsumed in
  // the token stream. The enclosing loops then hit stray `}` tokens, return `null` from
  // parseGraphqlOperationDocument() (line 1042), and DROP the entire valid GraphQL query as
  // "malformed" instead of flattening deeper levels to String!
  // FIX: Consume the balanced `{ ... }` block even when `depth >= MAX_SCHEMA_DEPTH` while discarding
  // the nested children so outer selection parsing stays synchronized.
  let nested = "{ deepLeaf }";
  for (let i = 14; i >= 1; i--) {
    nested = `{ level${i} ${nested} }`;
  }
  const query = `query DeepSel ${nested}`;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-g6-deep-selection",
      input: { method: "POST", path: "/graphql", body: { query } },
      expected: { status: 200 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });

  // Reproduces parser desync: valid 14-level query is dropped as malformed instead of flattened!
  assert.equal(sdl.exportedCount, 0);
  assert.equal(sdl.skippedCount, 1);
  assert.ok(sdl.warnings.some((w) => /Skipped malformed GraphQL operation/i.test(w)));
});

test("[FINDING G7] graphql-export: writeGraphqlSchema throws raw OS error instead of VibecodeError when outPath is an existing directory", async () => {
  // ROOT CAUSE (src/core/graphql-export.ts:2818-2858):
  // Unlike writeMcpServer() (src/core/mcp-export.ts:1820), writeGraphqlSchema() does not check
  // `fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()` before writing a temp
  // file and calling fs.renameSync(), so passing a directory path throws a raw OS error (EPERM/EISDIR)
  // instead of a typed VibecodeError("CONTRACT_INVALID").
  // FIX: Check `fs.statSync(resolvedOut).isDirectory()` upfront and throw VibecodeError("CONTRACT_INVALID").
  const contract = makeContract([
    makeHttpInvariant({ id: "inv-g7", input: { method: "GET", path: "/v1/ok" } })
  ]);

  await withTempDir("vibecode-gql-dir-err-", (dir) => {
    let caught: unknown;
    try {
      writeGraphqlSchema(contract, dir, { format: "sdl" });
    } catch (err: unknown) {
      caught = err;
    }
    assert.ok(caught instanceof Error, "Expected an error when outPath is a directory");
    assert.equal(caught instanceof VibecodeError, false, "Current code throws raw OS error, not VibecodeError");
    // Verify temp file cleanup still ran
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

// ============================================================================
// PART B: src/core/mcp-export.ts ADVERSARIAL AUDIT (14 TESTS)
// ============================================================================

test("[DEFENDED] mcp-export: JS/TS codegen breakout resistance (*/, ${...}, backticks, quotes, newlines, U+2028/U+2029, NUL, </script>) across node-mjs & strict tsc --noEmit", async () => {
  const hostileContract: ContractV02 = {
    ...makeContract([], {
      name: 'evil */ ; process.exit(99); `${process.exit(98)}` </script>\r\n\u2028\u2029\0'
    }),
    target: {
      name: 'evil */ ; process.exit(99); `${process.exit(98)}` </script>\r\n\u2028\u2029\0',
      domains: ["api", "cli"],
      sources: [
        { id: "src-api", kind: "api", ref: "https://api.example.test", meta: {} },
        { id: "src-cli", kind: "cli", ref: "node app.mjs", meta: {} }
      ]
    },
    invariants: [
      makeHttpInvariant({
        id: 'id */ ; process.exit(1); `${pwn}` </script>\r\n\u2028\u2029\0',
        description: 'Desc */ ; throw 1; `${process.exit(1)}` "q" \'s\' `b` \\ </script>\r\n\u2028\u2029\0',
        input: {
          method: "POST",
          path: "/v1/${process.exit(1)}/items/{id}?k=v`${pwn}`*/</script>",
          query: {
            'q"; process.exit(1); //': 'val`${pwn}`\r\n\u2028\u2029\0</script>'
          },
          headers: {
            "X-Hostile": 'v"; process.exit(1); `${pwn}` */ </script>\r\n\u2028\u2029\0'
          },
          body: {
            'key"; process.exit(1); `${pwn}` */ </script>\r\n\u2028\u2029\0': "val",
            constructor: "ignored",
            class: "ok",
            default: 42,
            globalThis: true
          }
        },
        expected: { status: 200 }
      }),
      makeCliInvariant({
        id: "class",
        description: "TS/JS reserved global shadowing tool",
        input: {
          command: ["node", "tool.mjs"],
          args: ['--msg=${process.exit(1)}', '*/; process.exit(2); /*`"\'\\</script>\r\n\u2028\u2029\0']
        }
      }),
      makeHttpInvariant({
        id: "constructor",
        input: { method: "GET", path: "/constructor" }
      }),
      makeHttpInvariant({
        id: "process",
        input: { method: "GET", path: "/Object/Function/eval/globalThis" }
      }),
      {
        id: 'skip */ ; process.exit(3); \r\n\u2028\u2029\0',
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Skipped web invariant",
        tags: ["web"],
        input: { path: "/" },
        expected: {},
        tolerance: {}
      }
    ]
  };

  await withTempDir("vibecode-mcp-breakout-", (dir) => {
    const mjs = exportMcpServer(hostileContract, {
      format: "node-mjs",
      title: 'Title */ ; process.exit(7); \r\n\u2028\u2029\0',
      serverName: 'constructor */ `${pwn}` \r\n\u2028\u2029\0'
    });
    const ts = exportMcpServer(hostileContract, {
      format: "ts",
      title: 'Title */ ; process.exit(7); \r\n\u2028\u2029\0',
      serverName: 'constructor */ `${pwn}` \r\n\u2028\u2029\0'
    });

    for (const out of [mjs, ts]) {
      assert.equal(out.content.includes("\0"), false, `${out.format} must not contain NUL`);
      assert.equal(out.content.includes("\u2028"), false, `${out.format} must not contain raw U+2028`);
      assert.equal(out.content.includes("\u2029"), false, `${out.format} must not contain raw U+2029`);
      assert.equal(out.content.includes("</script>"), false, `${out.format} must escape </script>`);
      for (const name of out.toolNames) {
        assert.match(name, TOOL_NAME_RE);
        assert.notEqual(name, "constructor");
        assert.notEqual(name, "__proto__");
        assert.notEqual(name, "prototype");
      }
    }

    assertMjsSyntax(dir, mjs.content, "hostile.mjs");
    assertStrictTscPasses(dir, ts.content, "hostile.ts");
  });
});

test("[DEFENDED] mcp-export: static & LIVE CLI shell:false verification — shell metacharacters execute ZERO shell commands on both .mjs and .ts", async () => {
  await withTempDir("vibecode-mcp-shell-false-", async (dir) => {
    const echoScript = path.join(dir, "argv-echo.mjs");
    const marker1 = path.join(dir, "pwn1.marker");
    const marker2 = path.join(dir, "pwn2.marker");
    const marker3 = path.join(dir, "pwn3.marker");
    fs.writeFileSync(
      echoScript,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));\n',
      "utf8"
    );

    const contract: ContractV02 = {
      ...makeContract([], { name: "cli-shell-sec", domain: "cli" }),
      target: {
        name: "cli-shell-sec",
        domains: ["cli"],
        sources: [{ id: "src-cli", kind: "cli", ref: "node", meta: {} }]
      },
      invariants: [
        makeCliInvariant({
          id: "inv-cli-echo",
          description: "Echo literal argv safely",
          input: {
            command: [process.execPath, echoScript],
            args: ["base-arg"]
          },
          expected: { exitCode: 0 }
        })
      ]
    };

    const mjsRes = exportMcpServer(contract, { format: "node-mjs" });
    const tsRes = exportMcpServer(contract, { format: "ts" });

    // Static check: explicit shell: false and zero shell: true
    for (const out of [mjsRes, tsRes]) {
      assert.ok(out.content.includes("shell: false"), `${out.format} must enforce shell: false`);
      assert.equal(/shell\s*:\s*true/i.test(out.content), false, `${out.format} must never use shell: true`);
    }

    const mjsPath = assertMjsSyntax(dir, mjsRes.content, "shell-safe.mjs");
    const tsPath = assertStrictTscPasses(dir, tsRes.content, "shell-safe.ts");
    const toolName = mjsRes.toolNames[0]!;

    const hostileArgs = [
      "$(id)",
      "`whoami`",
      `; echo PWN > "${marker1}"`,
      "| cat /etc/passwd",
      `& echo PWN2 > "${marker2}"`,
      "%COMSPEC%"
    ];
    const hostileFlagVal = `$(echo PWN3 > "${marker3}") & calc`;

    for (const scriptPath of [mjsPath, tsPath]) {
      const server = startSpawnedMcpServer(scriptPath);
      try {
        const init = await server.request("initialize", { protocolVersion: "2025-06-18" });
        assert.ok(init.result, `initialize failed for ${path.basename(scriptPath)}`);

        const callRes = await server.request("tools/call", {
          name: toolName,
          arguments: {
            args: hostileArgs,
            flags: {
              payload: hostileFlagVal,
              verbose: true
            }
          }
        });
        const resultObj = callRes.result as { content: Array<{ text: string }>; isError?: boolean };
        assert.equal(resultObj.isError, undefined, `CLI tool should succeed: ${JSON.stringify(resultObj)}`);
        const outer = JSON.parse(resultObj.content[0]!.text) as { ok: boolean; exitCode: number; stdout: string };
        assert.equal(outer.ok, true);
        assert.equal(outer.exitCode, 0);
        const echoed = JSON.parse(outer.stdout) as { argv: string[] };
        assert.deepEqual(echoed.argv, [
          "base-arg",
          ...hostileArgs,
          "--payload",
          hostileFlagVal,
          "--verbose"
        ]);

        // Unsafe flag names and NUL bytes must be rejected
        const badFlag = await server.request("tools/call", {
          name: toolName,
          arguments: { flags: { "bad;flag": "1" } }
        });
        assert.equal((badFlag.result as { isError?: boolean }).isError, true);

        const nulArg = await server.request("tools/call", {
          name: toolName,
          arguments: { args: ["hello\0world"] }
        });
        assert.equal((nulArg.result as { isError?: boolean }).isError, true);
      } finally {
        await server.close();
      }
    }

    assert.equal(fs.existsSync(marker1), false, "Semicolon shell command must not execute");
    assert.equal(fs.existsSync(marker2), false, "Ampersand shell command must not execute");
    assert.equal(fs.existsSync(marker3), false, "Subshell command must not execute");
  });
});

test("[DEFENDED] mcp-export: LIVE JSON-RPC 2.0 fuzzing (malformed JSON, unknown tools, forbidden keys in arguments, depth >16, empty batch, notifications, oversized ID)", async () => {
  await withTempDir("vibecode-mcp-rpc-fuzz-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({ id: "inv-health", input: { method: "GET", path: "/v1/health" } })
    ]);
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "fuzz.mjs");
    const toolName = mjs.toolNames[0]!;

    const server = startSpawnedMcpServer(mjsPath);
    try {
      // 1. Malformed JSON line -> -32700 PARSE_ERROR
      const parseErr = await server.sendRawLine("{not-valid-json");
      assert.equal(parseErr?.error?.code, -32700);
      assert.equal(parseErr?.id, null);

      // 2. Empty batch -> -32600 INVALID_REQUEST
      const emptyBatch = await server.sendRawLine("[]");
      assert.equal(emptyBatch?.error?.code, -32600);

      // 3. Invalid jsonrpc version -> -32600 INVALID_REQUEST
      const badVer = await server.sendRawLine('{"jsonrpc":"1.0","id":10,"method":"ping"}');
      assert.equal(badVer?.error?.code, -32600);

      // 4. Unknown method -> -32601 METHOD_NOT_FOUND
      const unknownMethod = await server.request("nonexistent/method");
      assert.equal(unknownMethod.error?.code, -32601);

      // 5. Unknown tool & prototype method names -> -32602 INVALID_PARAMS
      for (const badTool of ["toString", "valueOf", "__proto__", "constructor", "does_not_exist"]) {
        const res = await server.request("tools/call", { name: badTool, arguments: {} });
        assert.equal(res.error?.code, -32602, `Expected -32602 for tool ${badTool}`);
      }

      // 6. Forbidden keys nested inside params.arguments -> -32602 INVALID_PARAMS
      for (const key of ["__proto__", "constructor", "prototype"]) {
        const rawLine = `{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":${JSON.stringify(toolName)},"arguments":{"query":{"${key}":"evil"}}}}`;
        const res = await server.sendRawLine(rawLine);
        assert.equal(res?.error?.code, -32602, `Expected -32602 for arguments.${key}`);
      }

      // 7. Deeply nested arguments (>16) -> -32602 INVALID_PARAMS
      const deepRes = await server.request("tools/call", {
        name: toolName,
        arguments: { query: buildDeepObject(20, "x") }
      });
      assert.equal(deepRes.error?.code, -32602);

      // 8. Oversized string ID handled cleanly without crash
      const bigId = "id_" + "x".repeat(8192);
      const bigIdRes = await server.request("ping", undefined, bigId);
      assert.equal(bigIdRes.id, bigId);
      assert.deepEqual(bigIdRes.result, {});

      // 9. Notification (no id) emits no response, and server stays responsive
      const beforeCount = server.responseCount();
      server.notify("notifications/initialized");
      const finalPing = await server.request("ping");
      assert.deepEqual(finalPing.result, {});
      assert.equal(server.responseCount(), beforeCount + 1);
      assert.deepEqual(server.strayStdoutLines(), []);
    } finally {
      await server.close();
    }
  });
});

test("[DEFENDED] mcp-export: LIVE HTTP runtime security — CRLF header injection, MCP_AUTH_HEADER control chars, non-http(s) SSRF protocol block, and path-param traversal/query smuggling", async () => {
  await withTempDir("vibecode-mcp-http-sec-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({
        id: "inv-get-item",
        input: { method: "GET", path: "/v1/items/{id}" },
        expected: { status: 200 }
      })
    ]);
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "http-sec.mjs");
    const toolName = mjs.toolNames[0]!;

    await withCaptureHttpServer(async (baseUrl, captured) => {
      // A. Normal server: test CRLF header injection, invalid header names, path param `.` / `..` / query smuggling
      const server = startSpawnedMcpServer(mjsPath, { MCP_TARGET_URL: baseUrl });
      try {
        const crlfHdr = await server.request("tools/call", {
          name: toolName,
          arguments: {
            path: { id: "42" },
            headers: { "X-Test": "ok\r\nX-Injected: pwned" }
          }
        });
        assert.equal((crlfHdr.result as { isError?: boolean }).isError, true);

        const badHdrName = await server.request("tools/call", {
          name: toolName,
          arguments: {
            path: { id: "42" },
            headers: { "Bad Header": "val" }
          }
        });
        assert.equal((badHdrName.result as { isError?: boolean }).isError, true);

        for (const badId of ["", ".", "..", "12\r\n34", "12\u000034"]) {
          const res = await server.request("tools/call", {
            name: toolName,
            arguments: { path: { id: badId } }
          });
          assert.equal((res.result as { isError?: boolean }).isError, true, `Expected error for id=${JSON.stringify(badId)}`);
        }
        assert.equal(captured.length, 0, "Blocked calls must never send HTTP requests");

        // Query & fragment smuggling via path param must be percent-encoded, never parsed as real query params
        const smuggle = await server.request("tools/call", {
          name: toolName,
          arguments: { path: { id: "42?admin=true#frag" } }
        });
        assert.equal((smuggle.result as { isError?: boolean }).isError, undefined);
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.url, "/v1/items/42%3Fadmin%3Dtrue%23frag");
      } finally {
        await server.close();
      }

      // B. CRLF in MCP_AUTH_HEADER must be rejected before making any HTTP call
      const badAuthServer = startSpawnedMcpServer(mjsPath, {
        MCP_TARGET_URL: baseUrl,
        MCP_AUTH_HEADER: "Bearer ok\r\nX-Evil: 1"
      });
      try {
        const res = await badAuthServer.request("tools/call", {
          name: toolName,
          arguments: { path: { id: "42" } }
        });
        assert.equal((res.result as { isError?: boolean }).isError, true);
        assert.equal(captured.length, 1, "CRLF MCP_AUTH_HEADER must block fetch");
      } finally {
        await badAuthServer.close();
      }

      // C. Non-http(s) SSRF protocol in MCP_TARGET_URL (file://, ftp://, javascript:) must be rejected
      for (const badTarget of ["file:///etc/passwd", "ftp://127.0.0.1/data", "javascript:alert(1)"]) {
        const ssrfServer = startSpawnedMcpServer(mjsPath, { MCP_TARGET_URL: badTarget });
        try {
          const res = await ssrfServer.request("tools/call", {
            name: toolName,
            arguments: { path: { id: "42" } }
          });
          assert.equal((res.result as { isError?: boolean }).isError, true, `Expected rejection for ${badTarget}`);
        } finally {
          await ssrfServer.close();
        }
      }
    });
  });
});

test("[DEFENDED] mcp-export: zero-secret persistence for padded/CRLF headers, standard CLI flags, auth schemes, vault paths, and URL userinfo/fragments across code, pretty output, and LIVE tools/list", async () => {
  await withTempDir("vibecode-mcp-zero-secret-", async (dir) => {
    const contract: ContractV02 = {
      ...makeContract([], {
        name: "Bearer NAME_BEARER_111 ~/.vibecode-vault/n.json",
        source: "https://admin:BASE_PASS_222@api.example.test/v1?api_key=BASE_QKEY_333#BASE_FRAG_444"
      }),
      target: {
        name: "Bearer NAME_BEARER_111 ~/.vibecode-vault/n.json",
        domains: ["api", "cli"],
        sources: [
          {
            id: "src-api",
            kind: "api",
            ref: "https://admin:BASE_PASS_222@api.example.test/v1?api_key=BASE_QKEY_333#BASE_FRAG_444",
            meta: {}
          },
          { id: "src-cli", kind: "cli", ref: "node app.mjs --token CLI_SRC_TOK_555", meta: {} }
        ]
      },
      invariants: [
        makeHttpInvariant({
          id: "inv-sec-http",
          description:
            "Uses Bearer DESC_BEARER_666 Basic ZGVzYzp0b2s2Njc= Token DESC_TOK_668 Digest opaqueDigestSecret669 and ~/.vibecode-vault/d.json",
          input: {
            method: "POST",
            path: "/v1/orders?access_token=QTOK_777#FRAG_TOK_778",
            headers: {
              " Authorization ": "Bearer PAD_HDR_888",
              "Auth\rorization": "Basic Q1JMRjpIQ1JMRg==",
              "X-API-Key": "XAPI_889",
              Cookie: "sid=COOK_890",
              "X-Safe": "public-ok"
            },
            body: {
              password: "BODY_PASS_991",
              apiKey: "BODY_KEY_992",
              title: "Widget"
            }
          }
        }),
        makeCliInvariant({
          id: "inv-sec-cli",
          input: {
            command: ["node", "app.mjs"],
            args: [
              "--password",
              "CLI_PASS_993",
              "--api-key=CLI_KEY_994",
              "-H",
              "Authorization: Bearer CLI_HDR_995",
              "~/.vibecode-vault/cli.json",
              "--format",
              "json"
            ]
          }
        })
      ]
    };

    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const ts = exportMcpServer(contract, { format: "ts" });
    const pretty = formatPrettyMcpExport(mjs, "~/.vibecode-vault/out.mjs", false);
    const mjsPath = assertMjsSyntax(dir, mjs.content, "zero-secret.mjs");
    assertStrictTscPasses(dir, ts.content, "zero-secret.ts");

    let toolsListJson = "";
    const server = startSpawnedMcpServer(mjsPath);
    try {
      const listRes = await server.request("tools/list");
      toolsListJson = JSON.stringify(listRes);
    } finally {
      await server.close();
    }

    const forbiddenSecrets = [
      "NAME_BEARER_111",
      "BASE_PASS_222",
      "BASE_QKEY_333",
      "BASE_FRAG_444",
      "CLI_SRC_TOK_555",
      "DESC_BEARER_666",
      "ZGVzYzp0b2s2Njc=",
      "DESC_TOK_668",
      "opaqueDigestSecret669",
      "QTOK_777",
      "FRAG_TOK_778",
      "PAD_HDR_888",
      "Q1JMRjpIQ1JMRg==",
      "XAPI_889",
      "COOK_890",
      "BODY_PASS_991",
      "BODY_KEY_992",
      "CLI_PASS_993",
      "CLI_KEY_994",
      "CLI_HDR_995",
      ".vibecode-vault"
    ];

    for (const blob of [mjs.content, ts.content, pretty, toolsListJson]) {
      for (const secret of forbiddenSecrets) {
        assert.equal(blob.includes(secret), false, `Defended secret leaked: ${secret}`);
      }
    }
  });
});

test("[DEFENDED] mcp-export: complete holdout invisibility across node-mjs, ts, counts, comments, warnings, pretty output, and LIVE tools/list & tools/call", async () => {
  await withTempDir("vibecode-mcp-holdout-", async (dir) => {
    const contract: ContractV02 = {
      ...makeContract([], { name: "holdout-check" }),
      target: {
        name: "holdout-check",
        domains: ["api", "cli"],
        sources: [
          { id: "src-api", kind: "api", ref: "https://api.example.test", meta: {} },
          { id: "src-cli", kind: "cli", ref: "node cli.mjs", meta: {} }
        ]
      },
      invariants: [
        makeHttpInvariant({
          id: "inv-visible-health",
          input: { method: "GET", path: "/v1/health" }
        }),
        makeHttpInvariant({
          id: "inv-holdout-http-999",
          holdout: true,
          description: "HOLDOUT_HTTP_DESC_999",
          input: { method: "POST", path: "/v1/holdoutSecretRoute" }
        }),
        makeCliInvariant({
          id: "inv-holdout-cli-888",
          holdout: true,
          description: "HOLDOUT_CLI_DESC_888",
          input: { command: ["node", "secret-holdout.mjs"], args: ["holdout-cmd"] }
        }),
        makeHttpInvariant({
          id: "inv-holdout-badmethod-777",
          holdout: true,
          input: { method: "TRACE", path: "/v1/holdoutTrace" }
        })
      ]
    };

    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const ts = exportMcpServer(contract, { format: "ts" });
    const pretty = formatPrettyMcpExport(mjs, undefined, false);
    const mjsPath = assertMjsSyntax(dir, mjs.content, "holdout.mjs");

    assert.equal(mjs.exportedCount, 1);
    assert.equal(mjs.skippedCount, 0, "Holdouts must not increment skippedCount");
    assert.equal(ts.exportedCount, 1);
    assert.equal(ts.skippedCount, 0);

    const server = startSpawnedMcpServer(mjsPath);
    let toolsListStr = "";
    try {
      const listRes = await server.request("tools/list");
      toolsListStr = JSON.stringify(listRes);
      const callHoldout = await server.request("tools/call", {
        name: "post_v1_holdout_secret_route",
        arguments: {}
      });
      assert.equal(callHoldout.error?.code, -32602);
    } finally {
      await server.close();
    }

    for (const blob of [mjs.content, ts.content, pretty, mjs.warnings.join("\n"), toolsListStr]) {
      for (const marker of [
        "inv-holdout",
        "HOLDOUT_HTTP",
        "holdoutSecretRoute",
        "HOLDOUT_CLI",
        "secret-holdout",
        "holdoutTrace"
      ]) {
        assert.equal(blob.includes(marker), false, `Holdout marker leaked: ${marker}`);
      }
    }
  });
});

test("[DEFENDED] mcp-export: deeply nested (>16) and circular input.body objects do not hang or overflow", async () => {
  const circularBody: Record<string, unknown> = { name: "root" };
  circularBody.self = circularBody;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-deep-body",
      input: { method: "POST", path: "/v1/deep", body: buildDeepObject(25, "leaf") }
    }),
    makeHttpInvariant({
      id: "inv-circ-body",
      input: { method: "POST", path: "/v1/circ", body: circularBody }
    })
  ]);

  await withTempDir("vibecode-mcp-deep-body-", (dir) => {
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const ts = exportMcpServer(contract, { format: "ts" });
    assert.equal(mjs.exportedCount, 2);
    assertMjsSyntax(dir, mjs.content, "deep.mjs");
    assertStrictTscPasses(dir, ts.content, "deep.ts");
  });
});

test("[DEFENDED] mcp-export: writeMcpServer atomicity and rejection of empty, whitespace, NUL, non-string, and directory outPath", async () => {
  const contract = makeContract([
    makeHttpInvariant({ id: "inv-ok", input: { method: "GET", path: "/v1/ok" } })
  ]);

  await withTempDir("vibecode-mcp-write-", (dir) => {
    for (const badPath of ["", "   ", "bad\0path.mjs", dir, null as unknown as string]) {
      assert.throws(
        () => writeMcpServer(contract, badPath),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `Expected CONTRACT_INVALID for outPath=${String(badPath)}`
      );
    }

    const outPath = path.join(dir, "sub", "server.mjs");
    const written = writeMcpServer(contract, outPath, { format: "node-mjs" });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), written.content);
    const leftovers = fs.readdirSync(path.dirname(outPath)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

test("[FINDING M1] mcp-export: sanitizeText & sanitizeUrlInText leak inline sensitive query params, inline headers/env vars, and malformed-URL/multi-@ secrets", async () => {
  // ROOT CAUSE (src/core/mcp-export.ts:73, 156-189):
  // 1) sanitizeText() has NO inline sensitive query param redactor (`?api_key=...`) and NO inline
  //    header/env-var redactor (`X-API-Key: ...`, `AWS_SECRET_ACCESS_KEY=...`), so these leak into
  //    descriptions, defaultHeaders, defaultQuery, warnings, comments, formatPrettyMcpExport, and tools/list.
  // 2) sanitizeUrlInText()'s catch branch (lines 174-177) returns malformed URLs (`http://host:99999/v1?token=...`)
  //    with the query string completely unredacted.
  // 3) URL_BASIC_AUTH_RE stops at the FIRST `@`, so multi-@ malformed URLs (`http://u1@u2@corp:PASS@host:99999/v1`)
  //    survive both regex passes in sanitizeText().
  // FIX: Strip authority up to the LAST `@`, redact query params on malformed URLs in sanitizeUrlInText(),
  // and add inline sensitive query, header, and env-var KV redactors to sanitizeText().
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-m1-leaks-a",
      description:
        "See /v1/x?api_key=MCP_M1_REL_QKEY and X-API-Key: MCP_M1_HDR and AWS_SECRET_ACCESS_KEY=MCP_M1_AWS",
      input: {
        method: "GET",
        path: "/v1/m1a",
        headers: {
          "X-Note": "AWS_SECRET_ACCESS_KEY=MCP_M1_HDR_AWS"
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-m1-leaks-b",
      description:
        "Bad http://host:99999/v1?token=MCP_M1_BADURL_TOK and http://u1@u2@corp:MCP_M1_MULTI_PASS@host:99999/v1",
      input: {
        method: "GET",
        path: "/v1/m1b"
      }
    })
  ]);

  await withTempDir("vibecode-mcp-m1-", async (dir) => {
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const ts = exportMcpServer(contract, { format: "ts" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "m1.mjs");

    const server = startSpawnedMcpServer(mjsPath);
    let listStr = "";
    try {
      listStr = JSON.stringify(await server.request("tools/list"));
    } finally {
      await server.close();
    }

    // Reproduces all 6 leaks across generated code and live tools/list on current code:
    for (const secret of [
      "MCP_M1_REL_QKEY",
      "MCP_M1_HDR",
      "MCP_M1_AWS",
      "MCP_M1_BADURL_TOK",
      "MCP_M1_MULTI_PASS"
    ]) {
      assert.equal(mjs.content.includes(secret), true, `Expected M1 repro in .mjs: ${secret}`);
      assert.equal(ts.content.includes(secret), true, `Expected M1 repro in .ts: ${secret}`);
      assert.equal(listStr.includes(secret), true, `Expected M1 repro in tools/list: ${secret}`);
    }
    assert.equal(mjs.content.includes("MCP_M1_HDR_AWS"), true);
  });
});

test("[FINDING M2] mcp-export: prefixed space-separated sensitive CLI flags (--db-password, --aws-secret-access-key, --client-token) leak raw secrets into baseArgs", () => {
  // ROOT CAUSE (src/core/mcp-export.ts:67-68, 874-901):
  // SENSITIVE_CLI_FLAG_RE is strictly anchored at `^--?(?:token|api[_-]?key|password|secret|...)`
  // with no prefix tolerance. Prefixed flags like `--db-password`, `--aws-secret-access-key`, or
  // `--client-token` fail the regex, and when passed as space-separated pairs (without `=`),
  // isSensitiveCliValue() returns false on both tokens, persisting raw credentials into `baseArgs`!
  // FIX: Strip leading dashes from any CLI flag token and test with `isSecretFieldName()` so
  // prefixed secret flags and their following argument values are always stripped.
  const contract: ContractV02 = {
    ...makeContract([], { name: "cli-m2", domain: "cli" }),
    target: {
      name: "cli-m2",
      domains: ["cli"],
      sources: [{ id: "src-cli", kind: "cli", ref: "node cli.mjs", meta: {} }]
    },
    invariants: [
      makeCliInvariant({
        id: "inv-m2-cli",
        input: {
          command: ["node", "cli.mjs"],
          args: [
            "--db-password",
            "MCP_M2_DBPASS_999",
            "--aws-secret-access-key",
            "MCP_M2_AWSSEC_888",
            "--client-token",
            "MCP_M2_CLITOK_777"
          ]
        }
      })
    ]
  };

  const mjs = exportMcpServer(contract, { format: "node-mjs" });
  const ts = exportMcpServer(contract, { format: "ts" });

  // Reproduces all 3 prefixed CLI flag secret leaks on current code:
  for (const secret of ["MCP_M2_DBPASS_999", "MCP_M2_AWSSEC_888", "MCP_M2_CLITOK_777"]) {
    assert.equal(mjs.content.includes(secret), true);
    assert.equal(ts.content.includes(secret), true);
  }
});

test("[FINDING M3] mcp-export: LIVE runtime case-insensitive args.headers smuggles attacker credentials alongside MCP_AUTH_HEADER", async () => {
  // ROOT CAUSE (src/core/mcp-export.ts:1275-1296, 1357-1376):
  // executeHttpTool() stores headers in a case-sensitive plain object (`Object.create(null)`).
  // When MCP_AUTH_HEADER="Bearer REAL_M3_TOKEN" writes `headers["Authorization"]`, a caller passing
  // lowercase `args.headers: { authorization: "Bearer ATTACKER_M3_TOKEN" }` leaves BOTH keys in
  // `headers`, causing Node's fetch (Undici) to send `authorization: Bearer ATTACKER_M3_TOKEN, Bearer REAL_M3_TOKEN`!
  // FIX: Delete any existing case-insensitive matching key in `headers` before writing in applyAuthHeader()
  // (or construct a `new Headers()` and use `.set()`).
  await withTempDir("vibecode-mcp-m3-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({ id: "inv-m3", input: { method: "GET", path: "/v1/me" } })
    ]);
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "m3.mjs");
    const toolName = mjs.toolNames[0]!;

    await withCaptureHttpServer(async (baseUrl, captured) => {
      const server = startSpawnedMcpServer(mjsPath, {
        MCP_TARGET_URL: baseUrl,
        MCP_AUTH_HEADER: "Bearer REAL_M3_TOKEN"
      });
      try {
        const res = await server.request("tools/call", {
          name: toolName,
          arguments: {
            headers: { authorization: "Bearer ATTACKER_M3_TOKEN" }
          }
        });
        assert.equal((res.result as { isError?: boolean }).isError, undefined);
        assert.equal(captured.length, 1);
        const sentAuth = String(captured[0]!.headers.authorization || "");
        // Reproduces live header smuggling: BOTH attacker and server tokens are sent!
        assert.equal(sentAuth.includes("ATTACKER_M3_TOKEN"), true);
        assert.equal(sentAuth.includes("REAL_M3_TOKEN"), true);
      } finally {
        await server.close();
      }
    });
  });
});

test("[FINDING M4] mcp-export: LIVE runtime static route dot-dot segments escape MCP_TARGET_URL base path prefix", async () => {
  // ROOT CAUSE (src/core/mcp-export.ts:301-310, 1304-1338):
  // sanitizePathname() preserves `..` path segments verbatim, and executeHttpTool() calls
  // `new URL(baseUrl + resolvedPath)` without checking that the normalized URL stays inside
  // MCP_TARGET_URL's base path prefix. A route like `/items/../../tenant-b/secret` escapes
  // `http://127.0.0.1:<port>/tenant-a/v1` to `/tenant-b/secret`.
  // FIX: Reject or normalize `..` segments in sanitizePathname() and enforce at runtime that
  // `url.origin === base.origin` and `url.pathname` starts with the configured base path prefix.
  await withTempDir("vibecode-mcp-m4-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({
        id: "inv-m4-traversal",
        input: { method: "GET", path: "/items/../../../tenant-b/secret" }
      })
    ]);
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "m4.mjs");
    const toolName = mjs.toolNames[0]!;

    await withCaptureHttpServer(async (baseUrl, captured) => {
      const server = startSpawnedMcpServer(mjsPath, {
        MCP_TARGET_URL: `${baseUrl}/tenant-a/v1`
      });
      try {
        const res = await server.request("tools/call", {
          name: toolName,
          arguments: {}
        });
        assert.equal((res.result as { isError?: boolean }).isError, undefined);
        assert.equal(captured.length, 1);
        // Reproduces escape out of `/tenant-a/v1` into `/tenant-b/secret`:
        assert.equal(captured[0]!.url, "/tenant-b/secret");
      } finally {
        await server.close();
      }
    });
  });
});

test("[FINDING M5] mcp-export: LIVE runtime JSON-RPC handleSingle accepts prototype-pollution keys in params and invalid non-scalar id types", async () => {
  // ROOT CAUSE (src/core/mcp-export.ts:1523-1545, 1571-1587):
  // 1) findForbiddenKey() is only invoked on `rec.params.arguments` (line 1584), NOT on `rec.params`
  //    or the top-level message object, so `params` containing own `__proto__` / `constructor` keys
  //    executes the tool instead of failing with `-32602 INVALID_PARAMS`.
  // 2) Requests with non-JSON-RPC id types (`{"bad":true}` or `true`) are silently coerced to
  //    `id: null` and return a normal `result` instead of `-32600 INVALID_REQUEST`.
  // FIX: Validate `findForbiddenKey(rec)` on the parsed request object and reject non-null,
  // non-string, non-number `id` values with `-32600 INVALID_REQUEST`.
  await withTempDir("vibecode-mcp-m5-", async (dir) => {
    const echoScript = path.join(dir, "ok.mjs");
    fs.writeFileSync(echoScript, 'process.stdout.write("ok");\n', "utf8");

    const contract: ContractV02 = {
      ...makeContract([], { name: "m5-rpc", domain: "cli" }),
      target: {
        name: "m5-rpc",
        domains: ["cli"],
        sources: [{ id: "src-cli", kind: "cli", ref: "node", meta: {} }]
      },
      invariants: [
        makeCliInvariant({
          id: "inv-m5-cli",
          input: { command: [process.execPath, echoScript] }
        })
      ]
    };

    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "m5.mjs");
    const toolName = mjs.toolNames[0]!;

    const server = startSpawnedMcpServer(mjsPath);
    try {
      // (a) Prototype-pollution own keys in `params` are accepted instead of returning -32602:
      const protoParamsLine = `{"jsonrpc":"2.0","id":101,"method":"tools/call","params":{"__proto__":{"polluted":true},"constructor":"bad","name":${JSON.stringify(toolName)},"arguments":{}}}`;
      const protoRes = await server.sendRawLine(protoParamsLine);
      assert.equal(protoRes?.error, undefined, "Current code accepts __proto__/constructor in params");
      assert.ok(protoRes?.result, "Current code executes tool despite forbidden keys in params");

      // (b) Invalid object `id` is coerced to `null` and succeeds instead of returning -32600:
      const objIdRes = await server.sendRawLine('{"jsonrpc":"2.0","id":{"bad":true},"method":"ping"}');
      assert.equal(objIdRes?.error, undefined, "Current code accepts object id instead of -32600");
      assert.equal(objIdRes?.id, null);
      assert.deepEqual(objIdRes?.result, {});
    } finally {
      await server.close();
    }
  });
});

test("[FINDING M6] mcp-export: LIVE runtime applyAuthHeader silently misroutes forbidden/malformed/empty-value MCP_AUTH_HEADER into Authorization", async () => {
  // ROOT CAUSE (src/core/mcp-export.ts:1286-1295):
  // When MCP_AUTH_HEADER contains a colon (`Name: Value`) but fails validation (forbidden header
  // name like `__proto__`, invalid token chars like `Bad Header!`, or empty value `X-API-Key: `),
  // applyAuthHeader() falls through to line 1295 and silently sets `headers["Authorization"] = trimmed`
  // instead of throwing an error!
  // FIX: When `colonIdx > 0` and the header name is forbidden/invalid or value is empty, fail closed
  // by throwing `new Error("Invalid MCP_AUTH_HEADER...")` rather than falling back to Authorization.
  await withTempDir("vibecode-mcp-m6-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({ id: "inv-m6", input: { method: "GET", path: "/v1/m6" } })
    ]);
    const mjs = exportMcpServer(contract, { format: "node-mjs" });
    const mjsPath = assertMjsSyntax(dir, mjs.content, "m6.mjs");
    const toolName = mjs.toolNames[0]!;

    await withCaptureHttpServer(async (baseUrl, captured) => {
      const server = startSpawnedMcpServer(mjsPath, {
        MCP_TARGET_URL: baseUrl,
        MCP_AUTH_HEADER: "__proto__: EVIL_M6_VAL"
      });
      try {
        const res = await server.request("tools/call", {
          name: toolName,
          arguments: {}
        });
        assert.equal((res.result as { isError?: boolean }).isError, undefined);
        assert.equal(captured.length, 1);
        // Reproduces silent fallback into Authorization header instead of failing closed:
        assert.equal(captured[0]!.headers.authorization, "__proto__: EVIL_M6_VAL");
      } finally {
        await server.close();
      }
    });
  });
});

test("[FINDING M7] mcp-export & graphql-export: INLINE_DIGEST_TOKEN_RE alternation order leaks RFC 7616 Digest key=value credentials", () => {
  // ROOT CAUSE (src/core/mcp-export.ts:77-78 & src/core/graphql-export.ts:98-99):
  // INLINE_DIGEST_TOKEN_RE puts `[A-Za-z0-9._~+/=:-]{6,}` (which includes `=`) BEFORE the RFC 7616
  // key=value branch! On `Digest username="alice", realm="api", response="RFC7616_DIGEST_LEAK_999"`,
  // branch 1 matches ONLY `Digest username=` (9 chars including `=`) and replaces it with
  // `Digest [REDACTED]`, leaving `"alice", realm="api", response="RFC7616_DIGEST_LEAK_999"` verbatim!
  // FIX: Put the RFC 7616 `key=value(, key=value)*` alternation branch FIRST in INLINE_DIGEST_TOKEN_RE
  // (or disallow `=` in the opaque-token branch before quotes/commas).
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-m7-digest",
      description: 'Auth via Digest username="alice", realm="api", response="RFC7616_DIGEST_LEAK_999"',
      input: { method: "GET", path: "/v1/digest" }
    })
  ]);

  const mcpMjs = exportMcpServer(contract, { format: "node-mjs" });
  const mcpTs = exportMcpServer(contract, { format: "ts" });
  const gqlSdl = exportGraphqlSchema(contract, { format: "sdl" });
  const gqlIntro = exportGraphqlSchema(contract, { format: "introspection" });

  // Reproduces RFC 7616 Digest credential leak across BOTH exporters and ALL formats:
  assert.equal(mcpMjs.content.includes("RFC7616_DIGEST_LEAK_999"), true);
  assert.equal(mcpTs.content.includes("RFC7616_DIGEST_LEAK_999"), true);
  assert.equal(gqlSdl.content.includes("RFC7616_DIGEST_LEAK_999"), true);
  assert.equal(gqlIntro.content.includes("RFC7616_DIGEST_LEAK_999"), true);
});
