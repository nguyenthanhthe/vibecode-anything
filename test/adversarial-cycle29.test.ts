import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportContractSchemas,
  formatPrettySchemaExport,
  writeContractSchemas,
  type SchemaExportFormat
} from "../dist/core/schema-export.js";
import {
  exportLoadSuite,
  formatPrettyLoadExport,
  writeLoadSuite,
  type LoadExportFormat
} from "../dist/core/load-export.js";
import { parseYaml } from "../dist/core/yaml.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");
const ANSI_RE = /\x1b\[[0-9;]*m/;

const ZOD_AMBIENT_STUB = `declare module "zod" {
  export interface ZodType<Output = unknown> {
    readonly _output: Output;
    optional(): ZodType<Output | undefined>;
    nullable(): ZodType<Output | null>;
    and<T extends ZodType<unknown>>(other: T): ZodType<Output & T["_output"]>;
  }
  export interface ZodString extends ZodType<string> {
    email(): ZodString;
    uuid(): ZodString;
    url(): ZodString;
    datetime(): ZodString;
    min(n: number): ZodString;
    max(n: number): ZodString;
    regex(re: RegExp): ZodString;
  }
  export interface ZodNumber extends ZodType<number> {
    int(): ZodNumber;
    min(n: number): ZodNumber;
    max(n: number): ZodNumber;
    gt(n: number): ZodNumber;
    lt(n: number): ZodNumber;
    multipleOf(n: number): ZodNumber;
  }
  export interface ZodArray<T extends ZodType<unknown>> extends ZodType<Array<T["_output"]>> {
    min(n: number): ZodArray<T>;
    max(n: number): ZodArray<T>;
  }
  export interface ZodObject<Shape extends Record<string, ZodType<unknown>>>
    extends ZodType<{ [K in keyof Shape]: Shape[K]["_output"] }> {
    strict(): ZodObject<Shape>;
    catchall<C extends ZodType<unknown>>(schema: C): ZodObject<Shape>;
  }
  export namespace z {
    export type infer<T extends ZodType<unknown>> = T["_output"];
    export function string(): ZodString;
    export function number(): ZodNumber;
    export function boolean(): ZodType<boolean>;
    export function null_(): ZodType<null>;
    export { null_ as null };
    export function unknown(): ZodType<unknown>;
    export function literal<T extends string | number | boolean | null>(value: T): ZodType<T>;
    export function enum_<T extends readonly [string, ...string[]]>(values: T): ZodType<T[number]>;
    export { enum_ as enum };
    export function array<T extends ZodType<unknown>>(schema: T): ZodArray<T>;
    export function tuple<T extends readonly ZodType<unknown>[]>(
      items: [...T]
    ): ZodType<{ [K in keyof T]: T[K] extends ZodType<infer U> ? U : never }>;
    export function object<Shape extends Record<string, ZodType<unknown>>>(shape: Shape): ZodObject<Shape>;
    export function record<K extends ZodType<string>, V extends ZodType<unknown>>(
      key: K,
      value: V
    ): ZodType<Record<string, V["_output"]>>;
    export function union<T extends readonly ZodType<unknown>[]>(options: T): ZodType<T[number]["_output"]>;
  }
}
`;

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
    name: options.name ?? "adversarial-cycle29",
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
    input: overrides.input ?? { args: ["--json"] },
    expected: overrides.expected ?? { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function makeWebRouteInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: overrides.description ?? `Web ${overrides.id}`,
    tags: overrides.tags ?? ["web"],
    sourceId: overrides.sourceId ?? "src-web",
    input: overrides.input ?? { urlPath: "/dashboard" },
    expected: overrides.expected ?? { status: 200, visibleText: ["Dashboard"] },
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

function assertStrictTscPasses(
  dir: string,
  code: string,
  filename: string,
  options: { withZodStub?: boolean } = {}
): string {
  const filePath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, `tsconfig.${filename}.json`);
  const include = [filename];
  fs.writeFileSync(filePath, code, "utf8");
  if (options.withZodStub) {
    const stubName = "zod-ambient.d.ts";
    fs.writeFileSync(path.join(dir, stubName), ZOD_AMBIENT_STUB, "utf8");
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
  assert.equal(
    res.status,
    0,
    `Generated ${filename} failed strict tsc --noEmit:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  return filePath;
}

function assertMjsSyntax(dir: string, code: string, filename: string): string {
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

function runNodeScript(
  scriptPath: string,
  envOverrides: Record<string, string | undefined>,
  timeoutMs = 15000
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete mergedEnv[k];
      } else {
        mergedEnv[k] = v;
      }
    }
    const child = spawn(process.execPath, [scriptPath], {
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out after ${timeoutMs}ms running ${scriptPath}`));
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
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function withCaptureHttpServer<T>(
  fn: (baseUrl: string, captured: CapturedHttpRequest[]) => Promise<T>,
  responder?: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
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
      if (responder) {
        responder(req, body, res);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      }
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
// PART A: src/core/schema-export.ts ADVERSARIAL AUDIT (15 TESTS)
// ============================================================================

test("[DEFENDED] schema-export: JS/TS/Zod/regex breakout resistance (*/, ${...}, backticks, quotes, CRLF, U+2028/U+2029, NUL, invalid/oversized regex) + strict tsc --noEmit", async () => {
  const hostile = 'breakout */ `${process.exit(99)}` \' " \\ \r\n\u2028\u2029\0 </script>';
  const contract = makeContract(
    [
      makeHttpInvariant({
        id: `inv-breakout-${hostile}`,
        description: `Desc ${hostile}`,
        input: {
          method: "POST",
          path: "/v1/items",
          requestSchema: {
            type: "object",
            required: ["safePat", "enumField", "constField", 'weird"key`$\r\n*/'],
            properties: {
              safePat: {
                type: "string",
                // Slash/quote/backtick/template breakout attempt inside valid regex
                pattern: '^/[a-z]+/gi;process.exit(1);`\\${1}`"\\\'$'
              },
              invalidPat: {
                type: "string",
                pattern: "([unclosed-regex"
              },
              oversizedPat: {
                type: "string",
                pattern: "a".repeat(600)
              },
              nulPat: {
                type: "string",
                pattern: "^abc\0def$"
              },
              enumField: {
                type: "string",
                enum: [hostile, "OK"]
              },
              constField: {
                const: hostile
              },
              'weird"key`$\r\n*/': {
                type: "string"
              }
            }
          }
        },
        expected: {
          status: 200,
          jsonSchema: {
            type: "object",
            description: hostile,
            required: ["ok"],
            properties: {
              ok: { type: "boolean", description: hostile }
            }
          }
        }
      })
    ],
    { name: `title-${hostile}` }
  );

  await withTempDir("vc-c29-schema-breakout-", (dir) => {
    const zodRes = exportContractSchemas(contract, { format: "zod", title: hostile, strict: true });
    const tsRes = exportContractSchemas(contract, { format: "typescript", title: hostile, strict: true });
    const jsRes = exportContractSchemas(contract, { format: "json-schema", title: hostile, strict: true });

    for (const [label, res] of [
      ["zod", zodRes],
      ["typescript", tsRes],
      ["json-schema", jsRes]
    ] as const) {
      assert.ok(!res.content.includes("\0"), `${label} must not contain NUL bytes`);
      if (label !== "json-schema") {
        assert.ok(!res.content.includes("\u2028"), `${label} must not contain raw U+2028`);
        assert.ok(!res.content.includes("\u2029"), `${label} must not contain raw U+2029`);
      }
      assert.ok(!res.content.includes("([unclosed-regex"), `${label} must drop invalid regex`);
      assert.ok(!res.content.includes("a".repeat(550)), `${label} must drop >512 regex`);
      assert.ok(res.warnings.length >= 3, `${label} should warn on dropped invalid/oversized/NUL regexes`);
    }

    assertStrictTscPasses(dir, zodRes.content, "schemas-zod.ts", { withZodStub: true });
    assertStrictTscPasses(dir, tsRes.content, "schemas-ts.ts");
    const parsedJson = JSON.parse(jsRes.content) as Record<string, unknown>;
    assertNoUnsafeOwnKeys(parsedJson, "json-schema breakout");
  });
});

test("[DEFENDED] schema-export: prototype pollution keys (__proto__, constructor, prototype) stripped across properties, $defs, enum, const, query, body, and jsonSchema", async () => {
  const pollutedProps = JSON.parse(
    '{"safe":{"type":"string"},"__proto__":{"type":"object","properties":{"polluted":{"type":"boolean"}}},"constructor":{"type":"string"},"prototype":{"type":"string"}}'
  ) as Record<string, JsonSchema>;
  const pollutedDefs = JSON.parse(
    '{"SafeDef":{"type":"object","properties":{"id":{"type":"string"}}},"__proto__":{"type":"string"},"constructor":{"type":"string"}}'
  ) as Record<string, JsonSchema>;
  const pollutedBody = JSON.parse(
    '{"name":"ok","__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}}}'
  ) as Record<string, unknown>;
  const pollutedConst = JSON.parse(
    '{"tag":"v1","__proto__":{"polluted":true},"constructor":"evil","prototype":"evil"}'
  ) as Record<string, unknown>;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-proto-keys",
      input: {
        method: "POST",
        path: "/v1/proto?__proto__=1&constructor=2&prototype=3&page=1",
        query: JSON.parse('{"__proto__":"x","constructor":"y","limit":10}') as Record<string, string | number | boolean>,
        body: pollutedBody
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: pollutedDefs,
          required: ["safe", "__proto__", "constructor", "prototype"],
          properties: {
            ...pollutedProps,
            constObj: { const: pollutedConst },
            enumObj: { enum: [pollutedConst, "ok"] },
            badRef: { $ref: "#/$defs/__proto__" },
            goodRef: { $ref: "#/$defs/SafeDef" }
          }
        }
      }
    })
  ]);

  await withTempDir("vc-c29-schema-proto-", (dir) => {
    for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
      const res = exportContractSchemas(contract, { format: fmt, strict: true });
      assert.ok(res.schemaCount >= 3, `${fmt} should export query, request, response schemas`);
      if (fmt === "json-schema") {
        const parsed = JSON.parse(res.content) as Record<string, unknown>;
        assertNoUnsafeOwnKeys(parsed, "json-schema proto");
        assert.ok(!res.content.includes('"__proto__"'), "json-schema must not emit __proto__ property");
        assert.ok(!res.content.includes('"constructor"'), "json-schema must not emit constructor property");
        assert.ok(!res.content.includes('"prototype"'), "json-schema must not emit prototype property");
      } else if (fmt === "zod") {
        assertStrictTscPasses(dir, res.content, "proto-zod.ts", { withZodStub: true });
        assert.ok(!res.content.includes('"__proto__":'), "zod must not emit __proto__ key");
      } else {
        assertStrictTscPasses(dir, res.content, "proto-ts.ts");
      }
    }
    assertObjectPrototypeClean("schema-export proto keys");
  });
});

test("[DEFENDED] schema-export: LIVE execution of generated TS type guards rejects own __proto__/constructor/prototype keys, nested unknown keys under strict:true, and isolates malicious getters", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-live-guard",
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["id", "nested"],
          properties: {
            id: { type: "string", minLength: 1 },
            nested: {
              type: "object",
              required: ["flag"],
              properties: {
                flag: { type: "boolean" }
              }
            }
          }
        }
      }
    })
  ]);

  const res = exportContractSchemas(contract, { format: "typescript", strict: true });

  await withTempDir("vc-c29-live-guard-", async (dir) => {
    const tsFile = assertStrictTscPasses(dir, res.content, "live-guards.ts");
    const mod = (await import(pathToFileURL(tsFile).href)) as {
      isLiveGuardResponse: (v: unknown) => boolean;
    };

    assert.equal(typeof mod.isLiveGuardResponse, "function");
    assert.equal(mod.isLiveGuardResponse({ id: "abc", nested: { flag: true } }), true);

    // Own enumerable __proto__ / constructor / prototype from JSON.parse must be rejected at top & nested levels.
    const topProto = JSON.parse('{"id":"abc","nested":{"flag":true},"__proto__":{"polluted":true}}') as unknown;
    const nestedProto = JSON.parse('{"id":"abc","nested":{"flag":true,"__proto__":{"polluted":true}}}') as unknown;
    const topCtor = JSON.parse('{"id":"abc","nested":{"flag":true},"constructor":"evil"}') as unknown;
    const nonEnumProto = Object.defineProperty(
      { id: "abc", nested: { flag: true } },
      "__proto__",
      { value: { polluted: true }, enumerable: false }
    );
    const nestedUnknownKey = { id: "abc", nested: { flag: true, extra: 1 } };

    assert.equal(mod.isLiveGuardResponse(topProto), false, "must reject top-level own __proto__");
    assert.equal(mod.isLiveGuardResponse(nestedProto), false, "must reject nested own __proto__");
    assert.equal(mod.isLiveGuardResponse(topCtor), false, "must reject top-level own constructor");
    assert.equal(mod.isLiveGuardResponse(nonEnumProto), false, "must reject non-enumerable own __proto__");
    assert.equal(mod.isLiveGuardResponse(nestedUnknownKey), false, "must reject nested unknown keys under strict:true");

    // Malicious throwing getter on a valid property does not pollute prototype and throws deterministically (caught cleanly).
    const hostileGetterObj: Record<string, unknown> = { nested: { flag: true } };
    Object.defineProperty(hostileGetterObj, "id", {
      enumerable: true,
      get() {
        throw new Error("boom-getter");
      }
    });
    assert.throws(() => mod.isLiveGuardResponse(hostileGetterObj), /boom-getter/);
    assertObjectPrototypeClean("live TS type guard");
  });
});

test("[DEFENDED] schema-export: Cycle 27 baseline redaction (Bearer, lowercase basic/token/apikey, RFC 7616 Digest, AWS_SECRET_ACCESS_KEY, vault paths, pure stringified JSON in const/enum, $defs secret properties, pretty output)", () => {
  const secrets = [
    "BEARER_TOK_C29_999",
    "BASIC_LOW_C29_888",
    "TOK_LOW_C29_777",
    "APIKEY_LOW_C29_666",
    "6629fae49393a05397450978507c4ef1",
    "AWS_RAW_SECRET_C29_555",
    "VAULT_DIR_C29_444",
    "PURE_JSON_CONST_PW_333",
    "PURE_JSON_ENUM_KEY_222",
    "DEFS_SECRET_PROP_111"
  ];

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-c27-baseline",
      description: [
        "Authorization: Bearer BEARER_TOK_C29_999",
        "authorization: basic BASIC_LOW_C29_888",
        "token TOK_LOW_C29_777",
        "apikey APIKEY_LOW_C29_666",
        'Digest username="Mufasa", realm="testrealm@host.com", response="6629fae49393a05397450978507c4ef1"',
        "AWS_SECRET_ACCESS_KEY=AWS_RAW_SECRET_C29_555",
        "vault=/home/alice/.vibecode-vault/VAULT_DIR_C29_444.enc"
      ].join(" | "),
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: {
            SecretCreds: {
              type: "object",
              properties: {
                rawVal: { type: "string", const: "DEFS_SECRET_PROP_111" }
              }
            },
            PublicInfo: {
              type: "object",
              properties: {
                label: { type: "string" },
                password: { type: "string", const: "DEFS_SECRET_PROP_111" }
              }
            }
          },
          required: ["info", "jsonConst", "jsonEnum"],
          properties: {
            info: { $ref: "#/$defs/PublicInfo" },
            hiddenRef: { $ref: "#/$defs/SecretCreds" },
            jsonConst: {
              type: "string",
              const: '{"ok":true,"password":"PURE_JSON_CONST_PW_333"}'
            },
            jsonEnum: {
              type: "string",
              enum: ['{"ok":true,"apiKey":"PURE_JSON_ENUM_KEY_222"}', "plain"]
            }
          }
        }
      }
    })
  ]);

  for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format: fmt });
    const pretty = formatPrettySchemaExport(res, "/tmp/.vibecode-vault/VAULT_DIR_C29_444\x1b[31m\r\n", false);
    assert.ok(!ANSI_RE.test(pretty), `${fmt} pretty output must strip ANSI when color=false`);
    for (const secret of secrets) {
      assert.ok(!res.content.includes(secret), `${fmt} must not leak ${secret}`);
      assert.ok(!pretty.includes(secret), `${fmt} pretty output must not leak ${secret}`);
    }
  }
});

test("[DEFENDED] schema-export: deeply nested (>12) & circular $ref / circular object schemas and bodies terminate safely without hang or stack overflow", async () => {
  const circularSchema: JsonSchema = { type: "object", properties: {} };
  circularSchema.properties!.self = circularSchema;

  const circularBody: Record<string, unknown> = { ok: true };
  circularBody.self = circularBody;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-dos-depth-cycle",
      input: {
        method: "POST",
        path: "/v1/deep",
        body: circularBody
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: {
            NodeA: { type: "object", properties: { next: { $ref: "#/$defs/NodeB" } } },
            NodeB: { type: "object", properties: { prev: { $ref: "#/$defs/NodeA" } } }
          },
          properties: {
            deep: buildDeepSchema(20),
            circObj: circularSchema,
            circRef: { $ref: "#/$defs/NodeA" }
          }
        }
      }
    })
  ]);

  await withTempDir("vc-c29-schema-dos-", (dir) => {
    const zodRes = exportContractSchemas(contract, { format: "zod", strict: true });
    const tsRes = exportContractSchemas(contract, { format: "typescript", strict: true });
    const jsRes = exportContractSchemas(contract, { format: "json-schema", strict: true });

    assert.ok(zodRes.warnings.some((w) => /depth|circular/i.test(w)), "should record depth/circular warnings");
    assertStrictTscPasses(dir, zodRes.content, "dos-zod.ts", { withZodStub: true });
    assertStrictTscPasses(dir, tsRes.content, "dos-ts.ts");
    assert.doesNotThrow(() => JSON.parse(jsRes.content));
  });
});

test("[DEFENDED] schema-export: TS reserved words & DOM/JS global collisions (Object, Function, URL, Response, Promise, Record, Finite) + duplicate dedup compile under strict tsc", async () => {
  const names = [
    "Object",
    "Function",
    "URL",
    "Response",
    "Request",
    "Promise",
    "Record",
    "Finite",
    "NaN",
    "Error",
    "object",
    "response"
  ];
  const invariants = names.map((n, idx) =>
    makeHttpInvariant({
      id: idx % 2 === 0 ? `inv-${n}` : n,
      input: { method: "GET", path: `/v1/${n.toLowerCase()}` },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["value"],
          properties: { value: { type: "string" } }
        }
      }
    })
  );

  const contract = makeContract(invariants);
  await withTempDir("vc-c29-schema-globals-", (dir) => {
    const zodRes = exportContractSchemas(contract, { format: "zod" });
    const tsRes = exportContractSchemas(contract, { format: "typescript" });
    const jsRes = exportContractSchemas(contract, { format: "json-schema" });

    assert.equal(zodRes.schemaCount, names.length);
    assert.equal(tsRes.schemaCount, names.length);
    assert.equal(jsRes.schemaCount, names.length);

    assertStrictTscPasses(dir, zodRes.content, "globals-zod.ts", { withZodStub: true });
    assertStrictTscPasses(dir, tsRes.content, "globals-ts.ts");
    const parsed = JSON.parse(jsRes.content) as { $defs: Record<string, unknown> };
    assert.equal(Object.keys(parsed.$defs).length, names.length);
  });
});

test("[DEFENDED] schema-export: 100% holdout invisibility across zod, json-schema, typescript, counts, comments, warnings, and pretty output", () => {
  const holdoutMarker = "HOLDOUT_CANARY_SCHEMA_C29_98765";
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-ok",
      expected: {
        status: 200,
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } }
      }
    }),
    makeHttpInvariant({
      id: `inv-${holdoutMarker}-http`,
      holdout: true,
      description: `Secret holdout ${holdoutMarker}`,
      input: { method: "POST", path: `/${holdoutMarker}?q=1`, body: { [holdoutMarker]: "x" } },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            [holdoutMarker]: { type: "string", pattern: "([invalid-holdout-regex" }
          }
        }
      }
    }),
    makeCliInvariant({
      id: `inv-${holdoutMarker}-cli`,
      holdout: true,
      expected: { exitCode: 0, stdoutExact: `{"${holdoutMarker}":true}` }
    })
  ]);

  for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format: fmt, includeSkippedComments: true });
    const pretty = formatPrettySchemaExport(res);
    assert.equal(res.schemaCount, 1, `${fmt} must count only visible schemas`);
    assert.equal(res.skippedInvariants.length, 0, `${fmt} must not list holdouts in skippedInvariants`);
    assert.equal(res.warnings.length, 0, `${fmt} must not leak holdout regex warnings`);
    assert.ok(!res.content.includes(holdoutMarker), `${fmt} content must not contain holdout canary`);
    assert.ok(!pretty.includes(holdoutMarker), `${fmt} pretty output must not contain holdout canary`);
  }
});

test("[DEFENDED] schema-export: writeContractSchemas rejects empty, whitespace, NUL, non-string, and directory outPath with VibecodeError(CONTRACT_INVALID)", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-write-ok",
      expected: { status: 200, jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } } }
    })
  ]);

  await withTempDir("vc-c29-schema-write-", (dir) => {
    for (const badPath of ["", "   ", path.join(dir, "bad\0.ts"), dir, null as unknown as string]) {
      assert.throws(
        () => writeContractSchemas(contract, badPath, { format: "typescript" }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `writeContractSchemas must reject invalid outPath ${String(badPath)}`
      );
    }

    const okFile = path.join(dir, "nested", "schemas.ts");
    const written = writeContractSchemas(contract, okFile, { format: "typescript" });
    assert.equal(written.outPath, path.resolve(okFile));
    assert.equal(fs.readFileSync(okFile, "utf8"), written.content);
  });
});

test("[FINDING S1] schema-export: non-greedy URL_BASIC_AUTH_RE leaks multi-@ password segments in malformed URLs across all 3 formats", () => {
  // ROOT CAUSE: src/core/schema-export.ts:51 defines URL_BASIC_AUTH_RE with `[^/\s@"'`<>]+@` (excludes `@`),
  // so each replace only strips up to the FIRST `@`. For a malformed URL with 2+ `@` characters inside the
  // password (e.g. `https://user:p@ss@LEAKED_MULTI_AT_PW@api.example.com:99999/v1`), `new URL()` throws into
  // `catch` (lines 191-207), and after two non-greedy passes (lines 175 & 214), `LEAKED_MULTI_AT_PW` leaks!
  // FIX: Make URL_BASIC_AUTH_RE greedy across `@` (`([^/\s"'`<>]+)@`) and strip any residual `@` authority in `catch`.
  const leakedSegment = "LEAKED_MULTI_AT_PW_S1";
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s1-multi-at",
      description: `Upstream https://user:p@ss@${leakedSegment}@api.example.com:99999/v1/items`,
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            endpoint: {
              type: "string",
              const: `https://user:p@ss@${leakedSegment}@api.example.com:99999/v1/items`
            }
          }
        }
      }
    })
  ]);

  for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format: fmt });
    assert.ok(
      res.content.includes(leakedSegment),
      `Expected current code to exhibit [FINDING S1] multi-@ malformed URL leak in ${fmt}`
    );
  }
});

test("[FINDING S2] schema-export: INLINE_SENSITIVE_ASSIGNMENT_RE fails to redact multi-cookie values, Authorization custom schemes, and JSON-quoted secret keys in text", () => {
  // ROOT CAUSE: src/core/schema-export.ts:57-58 `INLINE_SENSITIVE_ASSIGNMENT_RE`:
  //   1) stops at `;` and omits `session`/`session_id`, so `Cookie: a=1; session=SECRET` leaks `SECRET`;
  //   2) stops at whitespace after the scheme, so `Authorization: CustomScheme SECRET` leaks `SECRET`;
  //   3) requires `[:=]` immediately after the key without allowing a closing quote `"`, so embedded JSON
  //      `{"password":"SECRET","apiKey":"SECRET"}` in descriptions or prefixed const/enum strings leaks verbatim!
  // FIX: Add a full `Cookie:` multi-pair redactor, include `session(?:[_-]?id)?`, redact multi-token
  // `Authorization:` values, and allow optional `["']?` before `[:=]` in INLINE_SENSITIVE_ASSIGNMENT_RE.
  const cookieLeak = "LEAKED_COOKIE_SESS_S2";
  const jsonDescLeak = "LEAKED_JSON_DESC_PW_S2";
  const customAuthLeak = "LEAKED_CUSTOM_AUTH_S2";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s2-inline-redaction",
      description: `Cookie: a=1; session=${cookieLeak} | Authorization: CustomScheme ${customAuthLeak}`,
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            note: {
              type: "string",
              description: `Example payload: {"password":"${jsonDescLeak}"}`,
              enum: [`prefix {"password":"${jsonDescLeak}"}`, `Cookie: a=1; session=${cookieLeak}`]
            }
          }
        }
      }
    })
  ]);

  for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format: fmt });
    assert.ok(res.content.includes(cookieLeak), `Expected [FINDING S2] Cookie multi-pair leak in ${fmt}`);
    assert.ok(res.content.includes(jsonDescLeak), `Expected [FINDING S2] embedded JSON password leak in ${fmt}`);
    assert.ok(res.content.includes(customAuthLeak), `Expected [FINDING S2] custom Authorization leak in ${fmt}`);
  }
});

test("[FINDING S3] schema-export: sanitizeUrlInText leaks prefixed Bearer tokens & percent-encoded KV secrets in URL query values after URLSearchParams re-encoding", () => {
  // ROOT CAUSE: src/core/schema-export.ts:48 anchors `AUTH_SCHEME_VALUE_RE` with `^`, and lines 182-189
  // (`sanitizeUrlInText`) only call `redactVaultPaths(v)` on query values before `safeParams.toString()`.
  // `URLSearchParams.toString()` re-encodes spaces as `+` and `=` as `%3D`, hiding `use+Bearer+SECRET` and
  // `password%3DSECRET` from all downstream regexes in `sanitizeText` (lines 215-219)!
  // FIX: Match auth schemes anywhere in query values (remove `^`) and scrub decoded values with inline secret
  // redactors before `safeParams.append()` (or drop params whose scrubbed value contains `[REDACTED]`).
  const bearerLeak = "LEAKED_URL_BEARER_S3";
  const kvLeak = "LEAKED_URL_KV_PW_S3";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s3-url-query-val",
      description: `Ref https://api.example.com/v1?note=use+Bearer+${bearerLeak}&info=password%3D${kvLeak}`,
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            link: {
              type: "string",
              const: `https://api.example.com/v1?note=use+Bearer+${bearerLeak}&info=password%3D${kvLeak}`
            }
          }
        }
      }
    })
  ]);

  for (const fmt of ["zod", "json-schema", "typescript"] as const satisfies readonly SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format: fmt });
    assert.ok(res.content.includes(bearerLeak), `Expected [FINDING S3] prefixed Bearer query-value leak in ${fmt}`);
    assert.ok(res.content.includes(kvLeak), `Expected [FINDING S3] percent-encoded KV query-value leak in ${fmt}`);
  }
});

test("[FINDING S4] schema-export: unsanitized schema.type, schema.required (without properties), and buildQuerySchema keys leak secrets/vault paths/NUL bytes", () => {
  // ROOT CAUSE:
  //   1) src/core/schema-export.ts:384-390 copies `schema.type` verbatim without whitelisting valid JSON Schema
  //      types or running `sanitizeText()`, leaking raw secrets/vault paths directly into `json-schema` output.
  //   2) src/core/schema-export.ts:435-443 (`schema.required`) never calls `sanitizeText()`, never rejects
  //      `.vibecode-vault` paths, and never strips NUL bytes; when `properties` is absent (line 510), raw
  //      vault paths and URL basic-auth credentials leak into `json-schema` AND generated TS `__hasOwn(...)`!
  //   3) src/core/schema-export.ts:797 (`buildQuerySchema`) never calls `sanitizeText()` on query param keys,
  //      so URL basic-auth passwords in query keys leak into property names across all 3 formats.
  // FIX: Whitelist valid JSON Schema `type` values; sanitize & reject vault paths/NUL in `schema.required`;
  // pass `buildQuerySchema` keys through `sanitizeText()`.
  const typeLeak = "LEAKED_TYPE_SECRET_S4";
  const reqVaultLeak = "/home/u/.vibecode-vault/LEAKED_REQ_VAULT_S4.key";
  const reqUrlPwLeak = "LEAKED_REQ_URLPW_S4";
  const queryKeyPwLeak = "LEAKED_QKEY_PW_S4";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s4-unsanitized-meta",
      input: {
        method: "GET",
        path: `/v1/search`,
        query: {
          [`https://admin:${queryKeyPwLeak}@evil.test/x`]: "1"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: `Bearer ${typeLeak}`,
          required: [reqVaultLeak, `https://admin:${reqUrlPwLeak}@api.example.test/v1`]
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-s4-req-object",
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: [reqVaultLeak, `https://admin:${reqUrlPwLeak}@api.example.test/v1`]
        }
      }
    })
  ]);

  const jsonSchemaRes = exportContractSchemas(contract, { format: "json-schema" });
  const tsRes = exportContractSchemas(contract, { format: "typescript" });
  const zodRes = exportContractSchemas(contract, { format: "zod" });

  assert.ok(jsonSchemaRes.content.includes(typeLeak), "Expected [FINDING S4] unsanitized schema.type leak in json-schema");
  assert.ok(jsonSchemaRes.content.includes(reqVaultLeak), "Expected [FINDING S4] vault path leak in schema.required");
  assert.ok(tsRes.content.includes(reqVaultLeak), "Expected [FINDING S4] vault path leak in TS guard __hasOwn");
  assert.ok(tsRes.content.includes(reqUrlPwLeak), "Expected [FINDING S4] URL password leak in TS guard __hasOwn");
  assert.ok(zodRes.content.includes(queryKeyPwLeak), "Expected [FINDING S4] URL password leak in query property key");
});

test("[FINDING S5] schema-export: LIVE generated TS guard __deepEqual/__canonicalJson for object const/enum accepts non-enumerable own __proto__ and constructor keys", async () => {
  // ROOT CAUSE: src/core/schema-export.ts:1848-1867 emits `__deepEqual(value, JSON.parse(...))` for object
  // `const`/`enum` schemas without invoking `__isSafeRecord(value)`, and `__canonicalJson` (lines 2112-2124)
  // only iterates enumerable `Object.keys(rec)`. Runtime payloads with non-enumerable own `__proto__` or
  // `constructor` keys therefore pass `is<Name>(payload) === true`, bypassing prototype-key hardening!
  // FIX: Check `Object.getOwnPropertyNames(rec)` against `__FORBIDDEN_KEYS` inside `__deepEqual`/`__canonicalJson`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s5-const-guard",
      expected: {
        status: 200,
        jsonSchema: {
          const: { ok: true, code: 1 }
        }
      }
    })
  ]);

  const res = exportContractSchemas(contract, { format: "typescript", strict: true });

  await withTempDir("vc-c29-s5-const-guard-", async (dir) => {
    const tsFile = assertStrictTscPasses(dir, res.content, "s5-const.ts");
    const mod = (await import(pathToFileURL(tsFile).href)) as {
      isS5ConstGuardResponse: (v: unknown) => boolean;
    };

    const nonEnumProto = Object.defineProperty({ ok: true, code: 1 }, "__proto__", {
      value: { polluted: true },
      enumerable: false
    });
    const nonEnumCtor = Object.defineProperty({ ok: true, code: 1 }, "constructor", {
      value: "hijacked",
      enumerable: false
    });

    assert.equal(
      mod.isS5ConstGuardResponse(nonEnumProto),
      true,
      "Expected current code to exhibit [FINDING S5]: __deepEqual accepts non-enumerable own __proto__"
    );
    assert.equal(
      mod.isS5ConstGuardResponse(nonEnumCtor),
      true,
      "Expected current code to exhibit [FINDING S5]: __deepEqual accepts non-enumerable own constructor"
    );
    assertObjectPrototypeClean("FINDING S5 const guard");
  });
});

test("[FINDING S6] schema-export: emitTsInterfaceLines drops nullable:true on $ref and merged allOf object schemas, contradicting its own runtime type guard", async () => {
  // ROOT CAUSE: src/core/schema-export.ts:1769-1788 overwrites `target = resolved` (for `$ref`) and
  // `target = merged` (for `allOf`) without preserving `schema.nullable === true`. Line 1780 checks
  // `!target.nullable`, emitting a non-nullable `export interface` while `schemaToGuardExpr` (line 1846)
  // emits `(value === null || (...))`, making `is<Name>(null)` return `true` for a non-nullable TS interface!
  // FIX: Check `!schema.nullable && !target.nullable` on line 1780 before emitting an `interface`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s6-nullable-allof",
      expected: {
        status: 200,
        jsonSchema: {
          nullable: true,
          allOf: [
            { type: "object", required: ["id"], properties: { id: { type: "string" } } },
            { type: "object", required: ["active"], properties: { active: { type: "boolean" } } }
          ]
        }
      }
    })
  ]);

  const res = exportContractSchemas(contract, { format: "typescript", strict: true });

  await withTempDir("vc-c29-s6-nullable-", async (dir) => {
    const tsFile = assertStrictTscPasses(dir, res.content, "s6-nullable.ts");
    // Emitted declaration is a non-nullable interface (no `| null`), yet runtime guard returns true for `null`.
    assert.match(res.content, /export interface S6NullableAllofResponse \{/);
    const mod = (await import(pathToFileURL(tsFile).href)) as {
      isS6NullableAllofResponse: (v: unknown) => boolean;
    };
    assert.equal(
      mod.isS6NullableAllofResponse(null),
      true,
      "Expected [FINDING S6]: runtime guard returns true for null despite non-nullable interface"
    );
  });
});

test("[FINDING S7] schema-export: json-schema output emits raw unescaped U+2028/U+2029 line separators from const/enum/property keys", () => {
  // ROOT CAUSE: src/core/schema-export.ts:211 (`sanitizeText`) only strips `\0` (unlike `load-export.ts:260`
  // which strips `[\0\u2028\u2029]`), and `emitJsonSchemaBundle` (line 1278) returns raw `JSON.stringify(bundle)`
  // without escaping `\u2028`/`\u2029`. Raw Unicode line separators in `const`, `enum`, or property keys are
  // therefore written verbatim into emitted `.json` schema files.
  // FIX: Strip or escape `\u2028` and `\u2029` in `sanitizeText()` and/or `emitJsonSchemaBundle()`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-s7-ls-ps",
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            note: {
              type: "string",
              const: "line1\u2028line2\u2029end"
            }
          }
        }
      }
    })
  ]);

  const jsRes = exportContractSchemas(contract, { format: "json-schema" });
  assert.ok(jsRes.content.includes("\u2028"), "Expected [FINDING S7]: raw U+2028 emitted in json-schema");
  assert.ok(jsRes.content.includes("\u2029"), "Expected [FINDING S7]: raw U+2029 emitted in json-schema");
});

// ============================================================================
// PART B: src/core/load-export.ts ADVERSARIAL AUDIT (14 TESTS)
// ============================================================================

test("[DEFENDED] load-export: JS (k6, node-bench) & YAML (artillery) breakout resistance (*/, ${...}, backticks, quotes, CRLF, U+2028/U+2029, NUL, YAML anchors/aliases/tags) + node --check & parseYaml roundtrip", async () => {
  const hostile = '*/ `${process.exit(99)}` \' " \\ \r\n\u2028\u2029\0 </script>';
  const yamlHostile = '&anchor *alias !!js/function "function(){}"\n---\n  evil_key: true\n  # comment';

  const contract = makeContract(
    [
      makeHttpInvariant({
        id: `inv-breakout-${hostile}`,
        description: `Desc ${hostile} ${yamlHostile}`,
        input: {
          method: "POST",
          path: "/v1/echo?tag=a&note=hello",
          headers: {
            "X-Safe": `ok-value`
          },
          body: {
            msg: hostile,
            yamlTrick: yamlHostile,
            "weird: key & * !": "val"
          }
        },
        expected: {
          status: 200,
          bodyContains: [hostile, yamlHostile],
          jsonSubset: { msg: hostile, yamlTrick: yamlHostile }
        }
      }),
      makeCliInvariant({
        id: `skip-${hostile}`
      })
    ],
    { name: `suite-${hostile}` }
  );

  await withTempDir("vc-c29-load-breakout-", (dir) => {
    const k6Res = exportLoadSuite(contract, { format: "k6", title: hostile, includeSkippedComments: true });
    const nbRes = exportLoadSuite(contract, { format: "node-bench", title: hostile, includeSkippedComments: true });
    const artRes = exportLoadSuite(contract, { format: "artillery", title: hostile, includeSkippedComments: true });

    for (const [label, res] of [
      ["k6", k6Res],
      ["node-bench", nbRes],
      ["artillery", artRes]
    ] as const) {
      assert.ok(!res.content.includes("\0"), `${label} must not contain NUL bytes`);
      assert.ok(!res.content.includes("\u2028"), `${label} must not contain raw U+2028`);
      assert.ok(!res.content.includes("\u2029"), `${label} must not contain raw U+2029`);
    }

    assertMjsSyntax(dir, k6Res.content, "suite-k6.mjs");
    assertMjsSyntax(dir, nbRes.content, "suite-bench.mjs");

    const parsedYaml = parseYaml(artRes.content) as Record<string, unknown>;
    assert.ok(parsedYaml && typeof parsedYaml === "object", "artillery YAML must roundtrip via parseYaml()");
    assert.ok(Array.isArray(parsedYaml.scenarios), "artillery YAML must retain scenarios array");
    assert.equal((parsedYaml.scenarios as unknown[]).length, 1);
    assert.equal("evil_key" in parsedYaml, false, "YAML multiline payload must not inject top-level key");
    assertNoUnsafeOwnKeys(parsedYaml, "artillery yaml roundtrip");
  });
});

test("[DEFENDED] load-export: baseline secret stripping (post-trim/CRLF headers, sensitive query, JSON body secret keys, vault paths, URL userinfo/fragments, Bearer/Basic/Token/ApiKey/RFC 7616 Digest, pretty output)", () => {
  const secrets = [
    "HDR_BEARER_C29_111",
    "HDR_PAD_KEY_C29_222",
    "HDR_CRLF_INJ_C29_333",
    "QUERY_TOK_C29_444",
    "BODY_PW_C29_555",
    "VAULT_LOAD_C29_666",
    "BASIC_URL_PW_C29_777",
    "FRAG_SECRET_C29_888",
    "LOW_BASIC_C29_901",
    "LOW_TOKEN_C29_902",
    "LOW_APIKEY_C29_903",
    "6629fae49393a05397450978507c4ef1"
  ];

  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "inv-load-baseline-secrets",
        description: [
          "Authorization: Bearer HDR_BEARER_C29_111",
          "basic LOW_BASIC_C29_901",
          "token LOW_TOKEN_C29_902",
          "apikey LOW_APIKEY_C29_903",
          'Digest username="Mufasa", response="6629fae49393a05397450978507c4ef1"',
          "vault=/home/u/.vibecode-vault/VAULT_LOAD_C29_666.enc",
          "https://admin:BASIC_URL_PW_C29_777@api.example.test/v1#FRAG_SECRET_C29_888"
        ].join(" | "),
        input: {
          method: "POST",
          path: "/v1/orders?page=1&token=QUERY_TOK_C29_444#FRAG_SECRET_C29_888",
          headers: {
            "  Authorization  ": "Bearer HDR_BEARER_C29_111",
            "  X-Api-Key  ": "HDR_PAD_KEY_C29_222",
            "X-Evil": "ok\r\nX-Injected: HDR_CRLF_INJ_C29_333",
            Accept: "application/json"
          },
          body: {
            item: "book",
            password: "BODY_PW_C29_555"
          }
        },
        expected: { status: 201 }
      })
    ],
    { source: "https://admin:BASIC_URL_PW_C29_777@api.example.test/v1" }
  );

  for (const fmt of ["k6", "artillery", "node-bench"] as const satisfies readonly LoadExportFormat[]) {
    const res = exportLoadSuite(contract, { format: fmt });
    const pretty = formatPrettyLoadExport(res, "/tmp/.vibecode-vault/VAULT_LOAD_C29_666\x1b[31m\r\n", false);
    assert.ok(!ANSI_RE.test(pretty), `${fmt} pretty output must strip ANSI when color=false`);
    for (const secret of secrets) {
      assert.ok(!res.content.includes(secret), `${fmt} must not leak ${secret}`);
      assert.ok(!pretty.includes(secret), `${fmt} pretty output must not leak ${secret}`);
    }
  }
});

test("[DEFENDED] load-export: 100% holdout invisibility across k6, artillery, node-bench, scenarioCount, skippedInvariants, warnings, and pretty output", () => {
  const canary = "HOLDOUT_CANARY_LOAD_C29_54321";
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-load",
      input: { method: "GET", path: "/v1/public" },
      expected: { status: 200 }
    }),
    makeHttpInvariant({
      id: `inv-${canary}-http`,
      holdout: true,
      description: `Holdout ${canary}`,
      input: {
        method: "GET",
        path: `javascript:${canary}`,
        headers: { "X-Bad": `val\r\n${canary}` }
      },
      expected: { status: 200, bodyContains: [canary] }
    }),
    makeWebRouteInvariant({
      id: `inv-${canary}-web`,
      holdout: true,
      input: { urlPath: `/${canary}` },
      expected: { status: 200, visibleText: [canary] }
    }),
    makeCliInvariant({
      id: `inv-${canary}-cli`,
      holdout: true
    })
  ]);

  for (const fmt of ["k6", "artillery", "node-bench"] as const satisfies readonly LoadExportFormat[]) {
    const res = exportLoadSuite(contract, { format: fmt, includeSkippedComments: true });
    const pretty = formatPrettyLoadExport(res);
    assert.equal(res.scenarioCount, 1, `${fmt} must include only visible scenario`);
    assert.equal(res.skippedInvariants.length, 0, `${fmt} must not include holdouts in skippedInvariants`);
    assert.equal(res.warnings.length, 0, `${fmt} must not leak holdout warnings`);
    assert.ok(!res.content.includes(canary), `${fmt} content must not leak holdout canary`);
    assert.ok(!pretty.includes(canary), `${fmt} pretty output must not leak holdout canary`);
  }
});

test("[DEFENDED] load-export: deeply nested (>12 schema / >24 body) & circular JSON payloads terminate safely with warnings across all 3 formats", async () => {
  const circularBody: Record<string, unknown> = { ok: true };
  circularBody.self = circularBody;

  const circularSchema: JsonSchema = { type: "object", properties: {} };
  circularSchema.properties!.loop = circularSchema;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-load-dos",
      input: {
        method: "POST",
        path: "/v1/deep",
        body: {
          deep: buildDeepObject(30, "leaf"),
          cycle: circularBody
        }
      },
      expected: {
        status: 200,
        jsonSubset: buildDeepObject(30, "subleaf"),
        jsonSchema: {
          type: "object",
          properties: {
            deepSchema: buildDeepSchema(20),
            circSchema: circularSchema
          }
        }
      }
    })
  ]);

  await withTempDir("vc-c29-load-dos-", (dir) => {
    const k6Res = exportLoadSuite(contract, { format: "k6" });
    const nbRes = exportLoadSuite(contract, { format: "node-bench" });
    const artRes = exportLoadSuite(contract, { format: "artillery" });

    assert.ok(k6Res.warnings.some((w) => /circular/i.test(w)), "must warn on circular reference");
    assert.ok(k6Res.warnings.some((w) => /deeply nested|truncated/i.test(w)), "must warn on depth truncation");
    assertMjsSyntax(dir, k6Res.content, "dos-k6.mjs");
    assertMjsSyntax(dir, nbRes.content, "dos-bench.mjs");
    const parsed = parseYaml(artRes.content) as Record<string, unknown>;
    assert.ok(Array.isArray(parsed.scenarios));
  });
});

test("[DEFENDED] load-export: zero-scenario contracts and invalid format/vus/durationSec/iterations bounds throw typed VibecodeError", () => {
  const emptyContract = makeContract([makeCliInvariant({ id: "inv-cli-only" })]);

  for (const fmt of ["k6", "artillery", "node-bench"] as const satisfies readonly LoadExportFormat[]) {
    const res = exportLoadSuite(emptyContract, { format: fmt });
    assert.equal(res.scenarioCount, 0);
    assert.equal(res.skippedInvariants.length, 1);
    assert.ok(res.warnings.some((w) => /No exportable/i.test(w)));
  }

  assert.throws(
    () => exportLoadSuite(emptyContract, { format: "locust" as LoadExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  for (const badOpts of [
    { vus: 0 },
    { vus: -1 },
    { vus: 1.5 },
    { vus: 10001 },
    { durationSec: 0 },
    { durationSec: 86401 },
    { iterations: 0 },
    { iterations: 1000001 }
  ]) {
    assert.throws(
      () => exportLoadSuite(emptyContract, badOpts),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for ${JSON.stringify(badOpts)}`
    );
  }
});

test("[DEFENDED] load-export: LIVE node-bench handles JSON response bodies with __proto__/constructor/prototype keys safely without crashing or polluting Object.prototype", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-proto-response",
      input: { method: "GET", path: "/v1/proto-resp" },
      expected: {
        status: 200,
        jsonSubset: { status: "ok" },
        jsonSchema: {
          type: "object",
          required: ["status"],
          properties: { status: { type: "string" } }
        },
        jsonPaths: [{ path: "$.status", equals: "ok" }]
      }
    })
  ]);

  const res = exportLoadSuite(contract, { format: "node-bench", vus: 1, iterations: 1, strict: false });

  await withTempDir("vc-c29-live-proto-resp-", async (dir) => {
    const scriptPath = assertMjsSyntax(dir, res.content, "proto-resp.mjs");
    await withCaptureHttpServer(
      async (baseUrl) => {
        const run = await runNodeScript(scriptPath, {
          API_BASE_URL: baseUrl,
          API_AUTH_HEADER: undefined,
          LOAD_VUS: "1",
          LOAD_ITERATIONS: "1"
        });
        assert.equal(run.status, 0, `node-bench should succeed safely; stderr=${run.stderr}\nstdout=${run.stdout}`);
        const summary = JSON.parse(run.stdout) as { passedRequests: number; failedRequests: number };
        assert.equal(summary.passedRequests, 1);
        assert.equal(summary.failedRequests, 0);
      },
      (_req, _body, httpRes) => {
        httpRes.writeHead(200, { "content-type": "application/json" });
        httpRes.end('{"status":"ok","__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}}}');
      }
    );
    assertObjectPrototypeClean("live node-bench proto response");
  });
});

test("[DEFENDED] load-export: writeLoadSuite rejects empty, whitespace, NUL, and non-string outPath with VibecodeError(CONTRACT_INVALID) and writes valid files atomically", async () => {
  const contract = makeContract([
    makeHttpInvariant({ id: "inv-write-load", input: { method: "GET", path: "/health" }, expected: { status: 200 } })
  ]);

  await withTempDir("vc-c29-load-write-", (dir) => {
    for (const badPath of ["", "   ", path.join(dir, "bad\0.mjs"), null as unknown as string]) {
      assert.throws(
        () => writeLoadSuite(contract, badPath, { format: "node-bench" }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `writeLoadSuite must reject invalid outPath ${String(badPath)}`
      );
    }

    const okFile = path.join(dir, "out", "bench.mjs");
    const written = writeLoadSuite(contract, okFile, { format: "node-bench" });
    assert.equal(fs.readFileSync(okFile, "utf8"), written.content);
  });
});

test("[FINDING L1] load-export: sanitizeSchemaCheck leaks secret property names and raw const/enum secrets from expected.jsonSchema across k6, artillery, and node-bench", () => {
  // ROOT CAUSE: src/core/load-export.ts:652-693 (`sanitizeSchemaCheck`) never checks `isSecretFieldName()`
  // on `schema.required` or `schema.properties` keys and never marks secret sub-schemas as sensitive.
  // Thus `password: { type: "string", const: "..." }` and `apiKey: { type: "string", enum: ["..."] }`
  // leak raw secrets verbatim into `k6` and `node-bench` SCENARIOS (and emit `hasProperty: password` in artillery)!
  // FIX: Skip secret keys in `schema.properties`/`schema.required` (or drop/redact `const`/`enum` under secret keys).
  const pwConstSecret = "RAW_SCHEMA_CONST_PW_L1";
  const apiKeyEnumSecret = "sk-live-schema-enum-L1";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l1-schema-secrets",
      input: { method: "GET", path: "/v1/account" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["ok", "password", "apiKey"],
          properties: {
            ok: { type: "boolean" },
            password: { type: "string", const: pwConstSecret },
            apiKey: { type: "string", enum: [apiKeyEnumSecret] }
          }
        }
      }
    })
  ]);

  const k6Res = exportLoadSuite(contract, { format: "k6" });
  const nbRes = exportLoadSuite(contract, { format: "node-bench" });
  const artRes = exportLoadSuite(contract, { format: "artillery" });

  assert.ok(k6Res.content.includes(pwConstSecret), "Expected [FINDING L1] const secret leak in k6");
  assert.ok(k6Res.content.includes(apiKeyEnumSecret), "Expected [FINDING L1] enum secret leak in k6");
  assert.ok(nbRes.content.includes(pwConstSecret), "Expected [FINDING L1] const secret leak in node-bench");
  assert.ok(nbRes.content.includes(apiKeyEnumSecret), "Expected [FINDING L1] enum secret leak in node-bench");
  assert.ok(artRes.content.includes("hasProperty: password"), "Expected [FINDING L1] secret required key in artillery");
});

test("[FINDING L2] load-export: sanitizeJsonPaths leaks secrets in equals on indexed/nested secret paths ($.password[0], $.credentials.raw) and in matches regexes on secret paths", () => {
  // ROOT CAUSE: src/core/load-export.ts:740-752 (`sanitizeJsonPaths`) only tests `isSecretFieldName(leaf)` on
  // the FINAL segment (so `$.password[0]` has leaf `"0"` and `$.credentials.raw` has leaf `"raw"`, bypassing
  // redaction), and NEVER checks secret path segments for `jp.matches`!
  // FIX: Test ALL path segments against `isSecretFieldName()` and redact/drop both `equals` and `matches`.
  const indexedPwLeak = "RAW_INDEXED_PW_L2";
  const nestedCredLeak = "RAW_NESTED_CRED_L2";
  const regexPwLeak = "RAW_MATCHES_PW_L2";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l2-jsonpaths",
      input: { method: "GET", path: "/v1/profile" },
      expected: {
        status: 200,
        jsonPaths: [
          { path: "$.password[0]", equals: indexedPwLeak },
          { path: "$.credentials.raw", equals: nestedCredLeak },
          { path: "$.password", matches: `^${regexPwLeak}$` }
        ]
      }
    })
  ]);

  for (const fmt of ["k6", "artillery", "node-bench"] as const satisfies readonly LoadExportFormat[]) {
    const res = exportLoadSuite(contract, { format: fmt });
    assert.ok(res.content.includes(indexedPwLeak), `Expected [FINDING L2] indexed secret path leak in ${fmt}`);
    assert.ok(res.content.includes(nestedCredLeak), `Expected [FINDING L2] nested secret path leak in ${fmt}`);
    assert.ok(res.content.includes(regexPwLeak), `Expected [FINDING L2] secret path matches regex leak in ${fmt}`);
  }
});

test("[FINDING L3] load-export: INLINE_KV_SECRET_RE & malformed-URL catch leak AWS_SECRET_ACCESS_KEY, DB_PASSWORD, Cookie multi-pair, X-Api-Key colon header, JSON-quoted secrets, and malformed-URL query secrets", () => {
  // ROOT CAUSE:
  //   1) src/core/load-export.ts:163-164 `INLINE_KV_SECRET_RE` lacks `[A-Za-z0-9_.-]*` prefix/suffix, only matches
  //      `=` (not `:`), has no `Cookie:` multi-pair redactor, and does not match JSON-quoted `"password":"..."`.
  //   2) src/core/load-export.ts:254-256 (`sanitizeUrlInText` catch branch) only strips `#.*$` without scrubbing
  //      sensitive query parameters (`?sig=...&auth=...&session=...`) on malformed URLs!
  // FIX: Adopt Cycle 27 G1-G3/M1 redaction regexes and parse/scrub query parameters in `sanitizeUrlInText` catch.
  const awsLeak = "wJalrXUtnFEMI_LEAK_L3";
  const dbPwLeak = "RAW_DB_PASS_L3";
  const cookieLeak = "RAW_COOKIE_SESS_L3";
  const colonKeyLeak = "sk-live-colon-key-L3";
  const jsonTextLeak = "RAW_JSON_TEXT_PW_L3";
  const malformedSigLeak = "RAW_MALFORMED_SIG_L3";

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l3-inline-leaks",
      description: [
        `AWS_SECRET_ACCESS_KEY=${awsLeak}`,
        `DB_PASSWORD=${dbPwLeak}`,
        `Cookie: a=1; session=${cookieLeak}`,
        `X-Api-Key: ${colonKeyLeak}`,
        `{"password":"${jsonTextLeak}"}`,
        `https://api.example.test:99999/v1?sig=${malformedSigLeak}`
      ].join(" | "),
      input: { method: "GET", path: "/v1/check" },
      expected: { status: 200 }
    })
  ]);

  for (const fmt of ["k6", "artillery", "node-bench"] as const satisfies readonly LoadExportFormat[]) {
    const res = exportLoadSuite(contract, { format: fmt });
    assert.ok(res.content.includes(awsLeak), `Expected [FINDING L3] AWS_SECRET_ACCESS_KEY leak in ${fmt}`);
    assert.ok(res.content.includes(dbPwLeak), `Expected [FINDING L3] DB_PASSWORD leak in ${fmt}`);
    assert.ok(res.content.includes(cookieLeak), `Expected [FINDING L3] Cookie multi-pair leak in ${fmt}`);
    assert.ok(res.content.includes(colonKeyLeak), `Expected [FINDING L3] colon X-Api-Key leak in ${fmt}`);
    assert.ok(res.content.includes(jsonTextLeak), `Expected [FINDING L3] embedded JSON password leak in ${fmt}`);
    assert.ok(res.content.includes(malformedSigLeak), `Expected [FINDING L3] malformed URL sig leak in ${fmt}`);
  }
});

test("[FINDING L4] load-export: LIVE node-bench runtime does not fail-closed on malformed/CRLF/NUL/__proto__/empty-value API_AUTH_HEADER and does not overwrite case-insensitive headers", async () => {
  // ROOT CAUSE: src/core/load-export.ts:1480-1491 (`buildHeaders`) and line 1682 (`main`) blindly copy
  // `process.env.API_AUTH_HEADER` into `out["Authorization"] = authHeader` without validating control chars,
  // forbidden header names (`__proto__: val`), empty values (`X-Api-Key:`), or parsing `Name: Value` to
  // overwrite case-insensitive contract headers.
  // FIX: Validate `API_AUTH_HEADER` upfront in `main()` (fail-closed with exit code 1 and 0 requests sent)
  // and delete case-insensitive duplicates in `buildHeaders()`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l4-auth",
      input: {
        method: "GET",
        path: "/v1/ping",
        headers: { "x-client": "from-contract" }
      },
      expected: { status: 200 }
    })
  ]);

  const res = exportLoadSuite(contract, { format: "node-bench", vus: 1, iterations: 1, strict: false });

  await withTempDir("vc-c29-l4-auth-", async (dir) => {
    const scriptPath = assertMjsSyntax(dir, res.content, "l4-auth.mjs");
    await withCaptureHttpServer(async (baseUrl, captured) => {
      // Case 1: Malformed `__proto__: evil` is NOT rejected fail-closed; live request is actually sent and exits 0!
      const protoRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "__proto__: evil",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(protoRun.status, 0, "Expected [FINDING L4]: __proto__: evil is not rejected fail-closed");
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.headers["authorization"], "__proto__: evil");

      // Case 2: Empty-value `X-Api-Key:` is NOT rejected fail-closed; live request is sent and exits 0!
      const emptyValRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "X-Api-Key:",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(emptyValRun.status, 0, "Expected [FINDING L4]: empty-value X-Api-Key: is not rejected fail-closed");
      assert.equal(captured.length, 2);
      assert.equal(captured[1]!.headers["authorization"], "X-Api-Key:");

      // Case 3: Case-insensitive custom header smuggling (`x-client` vs `X-Client: override`) sends BOTH headers!
      const caseRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "X-Client: override",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(caseRun.status, 0);
      assert.equal(captured.length, 3);
      assert.equal(captured[2]!.headers["x-client"], "from-contract");
      assert.equal(captured[2]!.headers["authorization"], "X-Client: override");

      // Case 4: CRLF in API_AUTH_HEADER is not rejected upfront before worker execution (produces full JSON summary
      // with failedRequests instead of failing closed at startup before running workers).
      const crlfRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "Bearer tok\r\nX-Injected: pwned",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(crlfRun.status, 1);
      const crlfSummary = JSON.parse(crlfRun.stdout) as { totalRequests: number; failedRequests: number };
      assert.equal(
        crlfSummary.totalRequests,
        1,
        "Expected [FINDING L4]: CRLF API_AUTH_HEADER enters worker loop instead of failing closed upfront"
      );
      assert.equal(captured.length, 3, "Node fetch itself rejects CRLF before hitting the wire");
    });
  });
});

test("[FINDING L5] load-export: LIVE node-bench runtime allows static dot-dot (..) path traversal to escape API_BASE_URL base path prefix (/tenant-a/v1 -> /tenant-b/secret)", async () => {
  // ROOT CAUSE: src/core/load-export.ts:350-357 (`sanitizePathname`) preserves `..` segments verbatim, and
  // line 1594 (`executeScenario`) concatenates `baseUrl + sc.requestPath` without normalizing dot-segments or
  // verifying that the resolved pathname stays inside `baseUrl`'s path prefix (`/tenant-a/v1`).
  // FIX: Reject/normalize `..` traversal in `sanitizePathname` AND enforce `new URL()` base-path prefix
  // containment at runtime in `node-bench` (and `k6`).
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l5-traversal",
      input: {
        method: "GET",
        path: "/../../tenant-b/secret"
      },
      expected: { status: 200 }
    })
  ]);

  const res = exportLoadSuite(contract, { format: "node-bench", vus: 1, iterations: 1, strict: false });

  await withTempDir("vc-c29-l5-traversal-", async (dir) => {
    const scriptPath = assertMjsSyntax(dir, res.content, "l5-traversal.mjs");
    await withCaptureHttpServer(async (baseUrl, captured) => {
      const run = await runNodeScript(scriptPath, {
        API_BASE_URL: `${baseUrl}/tenant-a/v1`,
        API_AUTH_HEADER: undefined,
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(run.status, 0, `Expected traversal request to succeed on current code; stderr=${run.stderr}`);
      assert.equal(captured.length, 1);
      assert.equal(
        captured[0]!.url,
        "/tenant-b/secret",
        "Expected [FINDING L5]: /../../tenant-b/secret escaped /tenant-a/v1 prefix on the wire"
      );
    });
  });
});

test("[FINDING L6] load-export: LIVE node-bench runtime lacks upfront non-http(s) API_BASE_URL SSRF protocol blocking and leaks API_BASE_URL userinfo password to stdout", async () => {
  // ROOT CAUSE: src/core/load-export.ts:1681,1728 (`main`) uses `process.env.API_BASE_URL` verbatim without
  // validating `http:`/`https:` upfront or stripping URL credentials before logging `summary.baseUrl`.
  //   1) `API_BASE_URL="file:///etc/passwd"` enters the worker loop and executes requests instead of failing
  //      closed immediately before workers start.
  //   2) `API_BASE_URL="http://admin:RUNTIME_BASEURL_PW_L6@127.0.0.1:<port>"` prints the raw password verbatim
  //      in stdout JSON `summary.baseUrl`!
  // FIX: Validate `new URL(baseUrl)` protocol is `http:`/`https:` upfront (fail closed, 0 requests) and strip
  // `username`/`password` from `summary.baseUrl`.
  const runtimePw = "RUNTIME_BASEURL_PW_L6";
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-l6-baseurl",
      input: { method: "GET", path: "/v1/ok" },
      expected: { status: 200 }
    })
  ]);

  const res = exportLoadSuite(contract, { format: "node-bench", vus: 1, iterations: 1, strict: false });

  await withTempDir("vc-c29-l6-baseurl-", async (dir) => {
    const scriptPath = assertMjsSyntax(dir, res.content, "l6-baseurl.mjs");

    // 1. Non-http(s) protocol enters worker loop instead of failing closed upfront with 0 requests.
    const fileRun = await runNodeScript(scriptPath, {
      API_BASE_URL: "file:///etc/passwd",
      API_AUTH_HEADER: undefined,
      LOAD_VUS: "1",
      LOAD_ITERATIONS: "1"
    });
    assert.equal(fileRun.status, 1);
    const fileSummary = JSON.parse(fileRun.stdout) as { baseUrl: string; totalRequests: number };
    assert.equal(fileSummary.baseUrl, "file:///etc/passwd");
    assert.equal(
      fileSummary.totalRequests,
      1,
      "Expected [FINDING L6]: file:// API_BASE_URL enters worker loop instead of failing closed upfront"
    );

    // 2. Embedded userinfo password in API_BASE_URL leaks verbatim into stdout JSON summary.
    await withCaptureHttpServer(async (baseUrl) => {
      const hostPort = baseUrl.replace(/^http:\/\//, "");
      const credRun = await runNodeScript(scriptPath, {
        API_BASE_URL: `http://admin:${runtimePw}@${hostPort}`,
        API_AUTH_HEADER: undefined,
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.ok(
        credRun.stdout.includes(runtimePw),
        "Expected [FINDING L6]: API_BASE_URL userinfo password leaked into stdout JSON summary"
      );
    });
  });
});

test("[FINDING L7] load-export: writeLoadSuite fails to reject an existing directory outPath upfront with typed VibecodeError(CONTRACT_INVALID)", async () => {
  // ROOT CAUSE: src/core/load-export.ts:1920-1957 (`writeLoadSuite`) never checks whether `resolvedOut` is an
  // existing directory before running `exportLoadSuite()`, writing a temp file, and calling `fs.renameSync()`.
  // Unlike `writeContractSchemas` (`schema-export.ts:2368`), passing an existing directory throws a raw Node.js
  // filesystem error (`EPERM` on Windows / `EISDIR` on POSIX) instead of `VibecodeError("CONTRACT_INVALID")`.
  // FIX: Check `fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()` upfront and throw
  // `new VibecodeError("CONTRACT_INVALID", "writeLoadSuite outPath must point to a file, not a directory.")`.
  const contract = makeContract([
    makeHttpInvariant({ id: "inv-l7-dir", input: { method: "GET", path: "/health" }, expected: { status: 200 } })
  ]);

  await withTempDir("vc-c29-l7-dir-", (dir) => {
    let caught: unknown;
    try {
      writeLoadSuite(contract, dir, { format: "node-bench" });
    } catch (err: unknown) {
      caught = err;
    }
    assert.ok(caught instanceof Error, "writeLoadSuite must throw on existing directory");
    assert.equal(
      caught instanceof VibecodeError,
      false,
      "Expected [FINDING L7]: writeLoadSuite throws raw OS EISDIR/EPERM instead of typed VibecodeError"
    );
  });
});
