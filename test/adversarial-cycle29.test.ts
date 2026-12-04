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

test("[HARDENED S1] schema-export: greedy URL_BASIC_AUTH_RE and catch cleanup scrub multi-@ password segments in malformed URLs across all 3 formats", () => {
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
    assert.equal(
      res.content.includes(leakedSegment),
      false,
      `Expected [HARDENED S1] multi-@ password stripped in ${fmt}`
    );
  }
});

test("[HARDENED S2] schema-export: INLINE_COOKIE_HEADER_RE, INLINE_AUTH_HEADER_RE, and quote-aware assignment redactor scrub cookies, custom auth schemes, and JSON-quoted secrets", () => {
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
    assert.equal(res.content.includes(cookieLeak), false, `Cookie multi-pair must not leak in ${fmt}`);
    assert.equal(res.content.includes(jsonDescLeak), false, `Embedded JSON password must not leak in ${fmt}`);
    assert.equal(res.content.includes(customAuthLeak), false, `Custom Authorization must not leak in ${fmt}`);
  }
});

test("[HARDENED S3] schema-export: sanitizeUrlInText scrubs prefixed Bearer tokens and percent-encoded KV secrets before URLSearchParams re-encoding", () => {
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
    assert.equal(res.content.includes(bearerLeak), false, `Prefixed Bearer query value must not leak in ${fmt}`);
    assert.equal(res.content.includes(kvLeak), false, `Percent-encoded KV query value must not leak in ${fmt}`);
  }
});

test("[HARDENED S4] schema-export: schema.type whitelist, schema.required sanitization, and buildQuerySchema key scrubbing block secret/vault leaks", () => {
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

  assert.equal(jsonSchemaRes.content.includes(typeLeak), false);
  assert.equal(jsonSchemaRes.content.includes(reqVaultLeak), false);
  assert.equal(tsRes.content.includes(reqVaultLeak), false);
  assert.equal(tsRes.content.includes(reqUrlPwLeak), false);
  assert.equal(zodRes.content.includes(queryKeyPwLeak), false);
});

test("[HARDENED S5] schema-export: LIVE generated TS guard __canonicalJson rejects non-enumerable own __proto__ and constructor keys on object const/enum", async () => {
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

    assert.equal(mod.isS5ConstGuardResponse(nonEnumProto), false);
    assert.equal(mod.isS5ConstGuardResponse(nonEnumCtor), false);
    assert.equal(mod.isS5ConstGuardResponse({ ok: true, code: 1 }), true);
    assertObjectPrototypeClean("HARDENED S5 const guard");
  });
});

test("[HARDENED S6] schema-export: emitTsInterfaceLines preserves nullable:true on $ref and merged allOf object schemas matching runtime guard", async () => {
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
    assert.equal(/export interface S6NullableAllofResponse\b/.test(res.content), false);
    assert.match(res.content, /export type S6NullableAllofResponse = [\s\S]*?\| null;/);
    const mod = (await import(pathToFileURL(tsFile).href)) as {
      isS6NullableAllofResponse: (v: unknown) => boolean;
    };
    assert.equal(mod.isS6NullableAllofResponse(null), true);
  });
});

test("[HARDENED S7] schema-export: json-schema output strips/escapes U+2028/U+2029 line separators cleanly", () => {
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
  assert.equal(jsRes.content.includes("\u2028"), false);
  assert.equal(jsRes.content.includes("\u2029"), false);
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

test("[HARDENED L1] load-export: sanitizeSchemaCheck omits secret property names and const/enum secrets from expected.jsonSchema", () => {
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

  assert.equal(k6Res.content.includes(pwConstSecret), false);
  assert.equal(k6Res.content.includes(apiKeyEnumSecret), false);
  assert.equal(nbRes.content.includes(pwConstSecret), false);
  assert.equal(nbRes.content.includes(apiKeyEnumSecret), false);
  assert.equal(artRes.content.includes("hasProperty: password"), false);
  assert.equal(artRes.content.includes("hasProperty: apiKey"), false);
});

test("[HARDENED L2] load-export: sanitizeJsonPaths redacts equals across indexed/nested secret paths and strips secret-path matches regexes", () => {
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
    assert.equal(res.content.includes(indexedPwLeak), false, `Indexed secret path must not leak in ${fmt}`);
    assert.equal(res.content.includes(nestedCredLeak), false, `Nested secret path must not leak in ${fmt}`);
    assert.equal(res.content.includes(regexPwLeak), false, `Secret path matches regex must not leak in ${fmt}`);
  }
});

test("[HARDENED L3] load-export: INLINE_KV_SECRET_RE, Cookie/header redactors, and catch query scrub block inline & malformed-URL secrets", () => {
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
    assert.equal(res.content.includes(awsLeak), false, `AWS secret must not leak in ${fmt}`);
    assert.equal(res.content.includes(dbPwLeak), false, `DB_PASSWORD must not leak in ${fmt}`);
    assert.equal(res.content.includes(cookieLeak), false, `Cookie must not leak in ${fmt}`);
    assert.equal(res.content.includes(colonKeyLeak), false, `Colon X-Api-Key must not leak in ${fmt}`);
    assert.equal(res.content.includes(jsonTextLeak), false, `JSON password must not leak in ${fmt}`);
    assert.equal(res.content.includes(malformedSigLeak), false, `Malformed URL sig must not leak in ${fmt}`);
  }
});

test("[HARDENED L4] load-export: LIVE node-bench runtime fails closed on invalid/CRLF/NUL/__proto__/empty API_AUTH_HEADER and overwrites case-insensitive headers", async () => {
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
      const protoRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "__proto__: evil",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(protoRun.status, 1);
      assert.equal(captured.length, 0);

      const emptyValRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "X-Api-Key:",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(emptyValRun.status, 1);
      assert.equal(captured.length, 0);

      const caseRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "X-Client: override",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(caseRun.status, 0);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.headers["x-client"], "override");
      assert.equal(captured[0]!.headers["authorization"], undefined);

      const crlfRun = await runNodeScript(scriptPath, {
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "Bearer tok\r\nX-Injected: pwned",
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(crlfRun.status, 1);
      assert.equal(captured.length, 1);
    });
  });
});

test("[HARDENED L5] load-export: LIVE node-bench runtime normalizes dot-dot segments and enforces API_BASE_URL base path containment", async () => {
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
      assert.equal(run.status, 0, run.stderr);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.url, "/tenant-a/v1/tenant-b/secret");
    });
  });
});

test("[HARDENED L6] load-export: LIVE node-bench runtime rejects non-http(s) API_BASE_URL upfront and strips userinfo credentials from stdout summary", async () => {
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

    const fileRun = await runNodeScript(scriptPath, {
      API_BASE_URL: "file:///etc/passwd",
      API_AUTH_HEADER: undefined,
      LOAD_VUS: "1",
      LOAD_ITERATIONS: "1"
    });
    assert.equal(fileRun.status, 1);
    assert.match(fileRun.stderr, /Invalid API_BASE_URL protocol/);

    await withCaptureHttpServer(async (baseUrl) => {
      const hostPort = baseUrl.replace(/^http:\/\//, "");
      const credRun = await runNodeScript(scriptPath, {
        API_BASE_URL: `http://admin:${runtimePw}@${hostPort}`,
        API_AUTH_HEADER: undefined,
        LOAD_VUS: "1",
        LOAD_ITERATIONS: "1"
      });
      assert.equal(credRun.status, 0, credRun.stderr);
      assert.equal(credRun.stdout.includes(runtimePw), false);
    });
  });
});

test("[HARDENED L7] load-export: writeLoadSuite rejects an existing directory outPath upfront with typed VibecodeError(CONTRACT_INVALID)", async () => {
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
    assert.ok(caught instanceof VibecodeError, "writeLoadSuite must throw typed VibecodeError on directory");
    assert.equal((caught as VibecodeError).code, "CONTRACT_INVALID");
  });
});
