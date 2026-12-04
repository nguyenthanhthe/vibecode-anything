import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateJsonSchema } from "../dist/core/schema.js";
import {
  exportContractSchemas,
  writeContractSchemas,
  formatPrettySchemaExport,
  type SchemaExportFormat
} from "../dist/core/schema-export.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");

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
    export function tuple<T extends readonly ZodType<unknown>[]>(items: [...T]): ZodType<{ [K in keyof T]: T[K] extends ZodType<infer U> ? U : never }>;
    export function object<Shape extends Record<string, ZodType<unknown>>>(shape: Shape): ZodObject<Shape>;
    export function record<K extends ZodType<string>, V extends ZodType<unknown>>(key: K, value: V): ZodType<Record<string, V["_output"]>>;
    export function union<T extends readonly ZodType<unknown>[]>(options: T): ZodType<T[number]["_output"]>;
  }
}
`;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(invariants: Invariant[], name = "sample-service"): ContractV02 {
  const base = makeDefaultContract({
    name,
    domain: "api",
    source: "https://api.example.com"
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
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-1",
    input: { method: "GET", path: "/health" },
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
    sourceId: "src-1",
    input: { args: ["--json"] },
    expected: { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function typecheckGeneratedTs(
  dir: string,
  code: string,
  filename: string,
  options: { withZodStub?: boolean } = {}
): void {
  const targetPath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, `tsconfig.${filename}.json`);
  const include: string[] = [filename];
  fs.writeFileSync(targetPath, code, "utf8");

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
}

function makeRichContract(): ContractV02 {
  const createItemSchema: JsonSchema = {
    type: "object",
    $defs: {
      TagInfo: {
        type: "object",
        required: ["label"],
        properties: {
          label: { type: "string", minLength: 1, maxLength: 32 },
          priority: { type: "integer", minimum: 1, maximum: 5 }
        }
      }
    },
    required: ["id", "email", "status", "meta", "tags", "payload"],
    properties: {
      id: { type: "string", format: "uuid" },
      email: { type: "string", format: "email" },
      status: { type: "string", enum: ["created", "queued", "failed"] },
      score: { type: ["number", "null"], minimum: 0, maximum: 100 },
      code: { type: "string", pattern: "^[A-Z]{2}-[0-9]{3}$" },
      tags: { type: "array", minItems: 1, items: { $ref: "#/$defs/TagInfo" } },
      coords: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }] },
      payload: {
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["kind", "count"],
            properties: {
              kind: { const: "batch" },
              count: { type: "integer", minimum: 1 }
            }
          }
        ]
      },
      meta: {
        allOf: [
          {
            type: "object",
            required: ["version"],
            properties: { version: { type: "integer", minimum: 1 } }
          },
          {
            type: "object",
            required: ["region"],
            properties: {
              region: { type: "string", enum: ["us-east", "eu-west"] },
              note: { type: "string" }
            }
          }
        ]
      }
    }
  };

  return makeContract([
    makeHttpInvariant({
      id: "inv-create-item",
      description: "Create catalog item",
      input: {
        method: "POST",
        path: "/v1/items?channel=web",
        query: { dryRun: false, limit: 10 },
        body: { title: "Widget", price: 19.99, tags: ["featured"] }
      },
      expected: {
        status: 201,
        jsonSchema: createItemSchema
      }
    }),
    makeCliInvariant({
      id: "inv-cli-transform",
      description: "Transform JSON payload via CLI",
      input: {
        args: ["transform", "--json"],
        stdin: JSON.stringify({ inputId: "doc-1", count: 3, enabled: true })
      },
      expected: {
        exitCode: 0,
        jsonSchema: {
          type: "object",
          required: ["ok", "processed"],
          properties: {
            ok: { const: true },
            processed: { type: "integer", minimum: 0 }
          }
        }
      }
    })
  ]);
}

test("zod export compiles strictly under tsc --noEmit and honors strict mode", async () => {
  await withTempDir("vba-schema-zod-", (dir) => {
    const contract = makeRichContract();

    const nonStrict = exportContractSchemas(contract, { format: "zod", strict: false });
    assert.equal(nonStrict.format, "zod");
    assert.equal(nonStrict.fileExtension, ".ts");
    assert.equal(nonStrict.schemaCount, 5); // Query, Request, Response, Stdin, Stdout
    assert.match(nonStrict.content, /^import \{ z \} from "zod";$/m);
    assert.match(nonStrict.content, /export const CreateItemQuerySchema = z\.object\(/);
    assert.match(nonStrict.content, /export const CreateItemRequestSchema = z\.object\(/);
    assert.match(nonStrict.content, /export const CreateItemResponseSchema = z\.object\(/);
    assert.match(nonStrict.content, /export const CliTransformStdinSchema = z\.object\(/);
    assert.match(nonStrict.content, /export const CliTransformStdoutSchema = z\.object\(/);
    assert.match(nonStrict.content, /export type CreateItemResponse = z\.infer<typeof CreateItemResponseSchema>;/);
    assert.equal(nonStrict.content.includes(".strict()"), false);
    typecheckGeneratedTs(dir, nonStrict.content, "schemas-nonstrict.ts", { withZodStub: true });

    const strictRes = exportContractSchemas(contract, { format: "zod", strict: true });
    assert.equal(strictRes.schemaCount, 5);
    assert.equal(strictRes.content.includes(".strict()"), true);
    typecheckGeneratedTs(dir, strictRes.content, "schemas-strict.ts", { withZodStub: true });
  });
});

test("typescript export compiles strictly and generated runtime type guards execute accurately", async () => {
  await withTempDir("vba-schema-ts-", async (dir) => {
    const contract = makeRichContract();

    const strictRes = exportContractSchemas(contract, { format: "typescript", strict: true });
    assert.equal(strictRes.format, "typescript");
    assert.equal(strictRes.fileExtension, ".ts");
    assert.equal(strictRes.schemaCount, 5);
    typecheckGeneratedTs(dir, strictRes.content, "guards-strict.ts");

    const nonStrictRes = exportContractSchemas(contract, { format: "typescript", strict: false });
    typecheckGeneratedTs(dir, nonStrictRes.content, "guards-nonstrict.ts");

    const strictMod = (await import(pathToFileURL(path.join(dir, "guards-strict.ts")).href)) as Record<
      string,
      (v: unknown) => boolean
    >;
    const nonStrictMod = (await import(pathToFileURL(path.join(dir, "guards-nonstrict.ts")).href)) as Record<
      string,
      (v: unknown) => boolean
    >;

    const validItem = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      email: "dev@example.com",
      status: "created",
      score: 95.5,
      code: "AB-123",
      tags: [{ label: "core", priority: 2 }],
      coords: [12.5, -4.2],
      payload: { kind: "batch", count: 4 },
      meta: { version: 2, region: "us-east" }
    };

    assert.equal(strictMod.isCreateItemResponse(validItem), true);
    assert.equal(nonStrictMod.isCreateItemResponse(validItem), true);

    // Invalid payloads rejected
    assert.equal(strictMod.isCreateItemResponse(null), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, id: "not-a-uuid" }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, email: "bad-email" }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, status: "deleted" }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, code: "bad" }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, tags: [] }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, payload: { kind: "batch", count: 0 } }), false);
    assert.equal(strictMod.isCreateItemResponse({ ...validItem, meta: { version: 2 } }), false);

    // Extra key rejected in strict mode, accepted in non-strict mode
    const withExtra = { ...validItem, unexpectedKey: "extra" };
    assert.equal(strictMod.isCreateItemResponse(withExtra), false);
    assert.equal(nonStrictMod.isCreateItemResponse(withExtra), true);

    // Nested extra key rejected in strict mode
    const withNestedExtra = { ...validItem, meta: { version: 2, region: "us-east", extra: 1 } };
    assert.equal(strictMod.isCreateItemResponse(withNestedExtra), false);

    // Prototype pollution input via JSON.parse MUST be rejected in BOTH strict and non-strict modes
    const protoPayload: unknown = JSON.parse(
      JSON.stringify(validItem).replace(/\}$/, ',"__proto__":{"polluted":true}}')
    );
    assert.equal(strictMod.isCreateItemResponse(protoPayload), false);
    assert.equal(nonStrictMod.isCreateItemResponse(protoPayload), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // CLI guards work too
    assert.equal(strictMod.isCliTransformStdin({ inputId: "a", count: 1, enabled: true }), true);
    assert.equal(strictMod.isCliTransformStdin({ inputId: "a", count: 1.5, enabled: true }), false);
    assert.equal(strictMod.isCliTransformStdout({ ok: true, processed: 7 }), true);
    assert.equal(strictMod.isCliTransformStdout({ ok: false, processed: 7 }), false);
    assert.equal(strictMod.isCliTransformStdout({ ok: true, processed: 7, bonus: 1 }), false);
  });
});

test("json-schema export emits Draft 2020-12 bundle compatible with validateJsonSchema()", () => {
  const contract = makeRichContract();

  const strictRes = exportContractSchemas(contract, { format: "json-schema", strict: true });
  assert.equal(strictRes.format, "json-schema");
  assert.equal(strictRes.fileExtension, ".json");
  assert.equal(strictRes.schemaCount, 5);

  const bundle = JSON.parse(strictRes.content) as {
    $schema: string;
    title: string;
    $defs: Record<string, JsonSchema>;
  };
  assert.equal(bundle.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.ok(bundle.$defs.CreateItemResponse);
  assert.ok(bundle.$defs.CreateItemRequest);
  assert.ok(bundle.$defs.CreateItemQuery);
  assert.ok(bundle.$defs.CliTransformStdin);
  assert.ok(bundle.$defs.CliTransformStdout);

  const validResponse = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    email: "dev@example.com",
    status: "queued",
    score: null,
    code: "XY-999",
    tags: [{ label: "v1", priority: 3 }],
    coords: [1, 2],
    payload: "raw-text",
    meta: { version: 1, region: "eu-west" }
  };
  assert.deepEqual(validateJsonSchema(validResponse, bundle.$defs.CreateItemResponse), []);

  // Strict mode rejects extra top-level and extra merged-allOf properties
  const extraTopErrors = validateJsonSchema(
    { ...validResponse, rogue: true },
    bundle.$defs.CreateItemResponse
  );
  assert.ok(extraTopErrors.length > 0);
  assert.match(extraTopErrors[0].message, /additional property/i);

  const extraMetaErrors = validateJsonSchema(
    { ...validResponse, meta: { version: 1, region: "eu-west", sneaky: "x" } },
    bundle.$defs.CreateItemResponse
  );
  assert.ok(extraMetaErrors.length > 0);

  // Non-strict mode allows extra properties
  const looseRes = exportContractSchemas(contract, { format: "json-schema", strict: false });
  const looseBundle = JSON.parse(looseRes.content) as { $defs: Record<string, JsonSchema> };
  assert.deepEqual(
    validateJsonSchema({ ...validResponse, rogue: true }, looseBundle.$defs.CreateItemResponse),
    []
  );

  // CLI schemas validate cleanly too
  assert.deepEqual(
    validateJsonSchema({ ok: true, processed: 4 }, bundle.$defs.CliTransformStdout),
    []
  );
  assert.ok(
    validateJsonSchema({ ok: true, processed: -1 }, bundle.$defs.CliTransformStdout).length > 0
  );
});

test("CLI stdoutExact, goldenStdout, jsonSubset, and skipped non-JSON / unsupported invariants", () => {
  const contract = makeContract([
    makeCliInvariant({
      id: "inv-cli-exact",
      input: { args: ["status"] },
      expected: {
        exitCode: 0,
        stdoutExact: JSON.stringify({ healthy: true, workers: 4 })
      }
    }),
    makeCliInvariant({
      id: "inv-cli-plain",
      input: { args: ["--version"] },
      expected: { exitCode: 0, stdoutContains: ["1.0.0"] }
    }),
    makeHttpInvariant({
      id: "inv-http-ping",
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, bodyContains: "pong" }
    }),
    {
      id: "inv-web-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Home page route",
      tags: ["web"],
      sourceId: "src-1",
      input: { path: "/" },
      expected: { titleContains: "Home" },
      tolerance: {}
    }
  ]);

  const withComments = exportContractSchemas(contract, {
    format: "typescript",
    includeSkippedComments: true
  });
  assert.equal(withComments.schemaCount, 1);
  assert.equal(withComments.skippedInvariants.length, 3);
  assert.deepEqual(
    withComments.skippedInvariants.map((s) => s.id),
    ["inv-cli-plain", "inv-http-ping", "inv-web-home"]
  );
  assert.match(withComments.content, /\/\/ Skipped visible invariants:/);
  assert.match(withComments.content, /inv-cli-plain/);
  assert.match(withComments.content, /inv-web-home/);

  const noComments = exportContractSchemas(contract, {
    format: "typescript",
    includeSkippedComments: false
  });
  assert.equal(noComments.content.includes("inv-cli-plain"), false);
  assert.equal(noComments.content.includes("inv-web-home"), false);
});

test("100% holdout invisibility across zod, json-schema, and typescript formats", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-health",
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "inv-secret-holdout-http",
      holdout: true,
      description: "HOLDOUT_SENTINEL_HTTP_DESC",
      input: {
        method: "POST",
        path: "/internal/holdout-secret-path?holdoutParam=1",
        body: { holdoutRequestField: "HOLDOUT_REQ_VAL" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["holdoutResponseField"],
          properties: { holdoutResponseField: { const: "HOLDOUT_RESP_VAL" } }
        }
      }
    }),
    makeCliInvariant({
      id: "inv-secret-holdout-cli",
      holdout: true,
      description: "HOLDOUT_SENTINEL_CLI_DESC",
      input: { args: ["--holdout-flag"], stdin: '{"holdoutStdinField":true}' },
      expected: { exitCode: 0, stdoutExact: '{"holdoutStdoutField":42}' }
    })
  ]);

  const forbiddenSentinels = [
    "inv-secret-holdout-http",
    "inv-secret-holdout-cli",
    "HOLDOUT_SENTINEL_HTTP_DESC",
    "HOLDOUT_SENTINEL_CLI_DESC",
    "holdout-secret-path",
    "holdoutParam",
    "holdoutRequestField",
    "HOLDOUT_REQ_VAL",
    "holdoutResponseField",
    "HOLDOUT_RESP_VAL",
    "holdoutStdinField",
    "holdoutStdoutField"
  ];

  const formats: SchemaExportFormat[] = ["zod", "json-schema", "typescript"];
  for (const format of formats) {
    const res = exportContractSchemas(contract, {
      format,
      strict: true,
      includeSkippedComments: true
    });
    assert.equal(res.schemaCount, 1, `Expected only 1 visible schema for ${format}`);
    assert.deepEqual(res.skippedInvariants, [], `Holdouts must not appear in skippedInvariants for ${format}`);
    const serialized = JSON.stringify(res);
    for (const sentinel of forbiddenSentinels) {
      assert.equal(
        serialized.includes(sentinel),
        false,
        `Holdout sentinel "${sentinel}" leaked in ${format} export`
      );
    }
  }
});

test("security hardening: scrubs secrets across $defs/$ref, headers, query, bodies, env, artifacts, and stringified JSON const/enum", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-secure-endpoint",
      description:
        "Calls https://alice:hunter2@api.internal/v1?api_key=QSECRET123#hash_tok_999 with Bearer BEARER_LEAK_1 Basic dXNlcjpwYXNz Token TOK_LEAK_2 ApiKey APIKEY_LEAK_3 Digest username=\"u\", response=\"DIGEST_LEAK_4\" vault=/home/user/.vibecode-vault/keys.json",
      input: {
        method: "POST",
        path: "https://bob:pw999@api.example.com/v1/orders?page=1&access_token=URL_TOK_5#fragSecret",
        query: { sort: "asc", client_secret: "QUERY_SEC_6", MY_API_SECRET_KEY: "MIDNAME_7" },
        headers: {
          Authorization: "Bearer HEADER_BEARER_8",
          "X-Api-Key": "HEADER_KEY_9",
          Accept: "application/json"
        },
        env: {
          APP_STRIPE_SECRET_LIVE: "ENV_SECRET_10",
          DB_PASSWORD_HASH: "ENV_PASS_11"
        },
        body: {
          orderId: "ord-1",
          password: "BODY_PASS_12",
          nested: {
            author: "Jane",
            private_key: "BODY_PRIV_13",
            SERVICE_TOKEN_VALUE: "BODY_MID_14"
          }
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: {
            SecretCreds: {
              type: "object",
              properties: { raw: { const: "DEFS_SECRET_15" } }
            },
            OrderInfo: {
              type: "object",
              required: ["id", "accessToken"],
              properties: {
                id: { type: "string" },
                accessToken: { type: "string", const: "DEFS_PROP_SECRET_16" }
              }
            }
          },
          required: ["order", "creds", "wrapped", "choice"],
          properties: {
            order: { $ref: "#/$defs/OrderInfo" },
            creds: { $ref: "#/$defs/SecretCreds" },
            wrapped: {
              const: JSON.stringify({
                ok: true,
                apiKey: "CONST_JSON_SECRET_17",
                note: "Bearer CONST_BEARER_18"
              })
            },
            choice: {
              enum: [
                JSON.stringify({ mode: "safe", password: "ENUM_JSON_PASS_19" }),
                "normal"
              ]
            },
            externalRef: { $ref: "https://u:EXT_PASS_20@evil.test/s.json?token=EXT_TOK_21" }
          }
        }
      }
    })
  ]);
  contract.artifacts.files = { secretDump: "/root/.vibecode-vault/dump-ARTIFACT_SECRET_22.json" };

  const leaks = [
    "hunter2", "QSECRET123", "hash_tok_999", "BEARER_LEAK_1", "dXNlcjpwYXNz",
    "TOK_LEAK_2", "APIKEY_LEAK_3", "DIGEST_LEAK_4", ".vibecode-vault",
    "pw999", "URL_TOK_5", "fragSecret", "QUERY_SEC_6", "MIDNAME_7",
    "HEADER_BEARER_8", "HEADER_KEY_9", "ENV_SECRET_10", "ENV_PASS_11",
    "APP_STRIPE_SECRET_LIVE", "DB_PASSWORD_HASH", "BODY_PASS_12",
    "BODY_PRIV_13", "BODY_MID_14", "DEFS_SECRET_15", "DEFS_PROP_SECRET_16",
    "CONST_JSON_SECRET_17", "CONST_BEARER_18", "ENUM_JSON_PASS_19",
    "EXT_PASS_20", "EXT_TOK_21", "ARTIFACT_SECRET_22",
    "accessToken", "SecretCreds", "client_secret", "MY_API_SECRET_KEY",
    "private_key", "SERVICE_TOKEN_VALUE"
  ];

  for (const format of ["zod", "json-schema", "typescript"] as SchemaExportFormat[]) {
    const res = exportContractSchemas(contract, { format, strict: true });
    assert.equal(res.schemaCount, 3); // Query, Request, Response
    // Normal domain word "author" must NOT be false-positively dropped
    assert.match(res.content, /author/);
    assert.match(res.content, /orderId/);
    for (const leak of leaks) {
      assert.equal(
        res.content.includes(leak),
        false,
        `Secret "${leak}" leaked in ${format} export`
      );
    }
  }
});

test("security hardening: breakout payloads, invalid regex, and TS reserved/global shadowing compile cleanly", async () => {
  await withTempDir("vba-schema-breakout-", (dir) => {
    const reservedIds = ["Promise", "Record", "URL", "Request", "Response", "Error", "Object", "Finite", "NaN"];
    const invariants: Invariant[] = reservedIds.map((id) =>
      makeHttpInvariant({
        id,
        description: `Hostile */ \`$\{process.exit(1)\}\` "quote" 'single'\r\n\u2028\u2029\0 line`,
        input: { method: "GET", path: `/${id.toLowerCase()}` },
        expected: {
          status: 200,
          jsonSchema: {
            type: "object",
            required: ["ok", "weird-key\u2028*/`"],
            properties: {
              ok: { type: "boolean" },
              "weird-key\u2028*/`": { type: "string", pattern: "^[a-z]+$" },
              badRegex: { type: "string", pattern: "[unclosed(" }
            }
          }
        }
      })
    );
    // Duplicate ID to test deduplication
    invariants.push(
      makeHttpInvariant({
        id: "Promise",
        input: { method: "GET", path: "/promise-dup" },
        expected: { status: 200, jsonSubset: { duplicated: true } }
      })
    );

    const contract = makeContract(invariants, "Title */ `breakout`\n\u2028\0");

    const tsRes = exportContractSchemas(contract, { format: "typescript", strict: true });
    assert.equal(tsRes.schemaCount, reservedIds.length + 1);
    assert.ok(tsRes.warnings.some((w) => /invalid regex/i.test(w)));
    assert.equal(tsRes.content.includes("export interface Promise "), false);
    assert.equal(tsRes.content.includes("export interface Response "), false);
    assert.equal(tsRes.content.includes("export function isFinite("), false);
    assert.equal(tsRes.content.includes("export function isNaN("), false);
    typecheckGeneratedTs(dir, tsRes.content, "breakout-ts.ts");

    const zodRes = exportContractSchemas(contract, { format: "zod", strict: true });
    assert.equal(zodRes.schemaCount, reservedIds.length + 1);
    typecheckGeneratedTs(dir, zodRes.content, "breakout-zod.ts", { withZodStub: true });

    const jsonRes = exportContractSchemas(contract, { format: "json-schema", strict: true });
    const parsed = JSON.parse(jsonRes.content) as { $defs: Record<string, unknown> };
    assert.equal(Object.keys(parsed.$defs).length, reservedIds.length + 1);
  });
});

test("security hardening: prototype pollution keys, circular schemas, cyclic $ref, and depth > 12", async () => {
  await withTempDir("vba-schema-cycles-", (dir) => {
    // 1. Direct JS circular schema object
    const circularObj: JsonSchema = {
      type: "object",
      properties: {
        name: { type: "string" }
      }
    };
    circularObj.properties!.self = circularObj;

    // 2. Cyclic $ref schema + prototype pollution keys parsed from JSON
    const cyclicRefSchema = JSON.parse(
      `{
        "type": "object",
        "$defs": {
          "Node": {
            "type": "object",
            "required": ["val", "__proto__"],
            "properties": {
              "val": { "type": "integer" },
              "__proto__": { "type": "object" },
              "constructor": { "type": "string" },
              "prototype": { "type": "string" },
              "next": { "$ref": "#/$defs/Node" }
            }
          }
        },
        "required": ["root"],
        "properties": {
          "root": { "$ref": "#/$defs/Node" }
        }
      }`
    ) as JsonSchema;

    // 3. 18-level deep nested object (> MAX_SCHEMA_DEPTH = 12)
    let deepSchema: JsonSchema = { type: "string" };
    for (let i = 0; i < 18; i++) {
      deepSchema = { type: "object", properties: { child: deepSchema }, required: ["child"] };
    }

    const contract = makeContract([
      makeHttpInvariant({
        id: "inv-circular-obj",
        expected: { status: 200, jsonSchema: circularObj }
      }),
      makeHttpInvariant({
        id: "inv-cyclic-ref",
        expected: { status: 200, jsonSchema: cyclicRefSchema }
      }),
      makeHttpInvariant({
        id: "inv-deep-nested",
        expected: { status: 200, jsonSchema: deepSchema }
      })
    ]);

    for (const format of ["zod", "json-schema", "typescript"] as SchemaExportFormat[]) {
      const res = exportContractSchemas(contract, { format, strict: true });
      assert.equal(res.schemaCount, 3);
      assert.ok(res.warnings.length > 0);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      if (format === "json-schema") {
        const parsed = JSON.parse(res.content) as { $defs: Record<string, JsonSchema> };
        const serializedDefs = JSON.stringify(parsed.$defs);
        assert.equal(serializedDefs.includes('"__proto__"'), false);
        assert.equal(serializedDefs.includes('"constructor"'), false);
        assert.equal(serializedDefs.includes('"prototype"'), false);
      } else if (format === "typescript") {
        typecheckGeneratedTs(dir, res.content, "cycles-ts.ts");
      } else {
        typecheckGeneratedTs(dir, res.content, "cycles-zod.ts", { withZodStub: true });
      }
    }
  });
});

test("writeContractSchemas atomic write, error validation, and formatPrettySchemaExport banner", async () => {
  await withTempDir("vba-schema-write-", (dir) => {
    const contract = makeRichContract();
    const outFile = path.join(dir, "nested", "dir", "contract-schemas.ts");

    const written = writeContractSchemas(contract, outFile, { format: "typescript", strict: true });
    assert.equal(written.outPath, path.resolve(outFile));
    assert.equal(fs.existsSync(outFile), true);
    assert.equal(fs.readFileSync(outFile, "utf8"), written.content);

    // Ensure no leftover .tmp files in target directory
    const dirEntries = fs.readdirSync(path.dirname(outFile));
    assert.deepEqual(dirEntries, ["contract-schemas.ts"]);

    // Overwrite existing file atomically
    const overwritten = writeContractSchemas(contract, outFile, { format: "zod", strict: false });
    assert.equal(fs.readFileSync(outFile, "utf8"), overwritten.content);

    // Invalid outPath rejections
    assert.throws(() => writeContractSchemas(contract, ""), VibecodeError);
    assert.throws(() => writeContractSchemas(contract, "   "), VibecodeError);
    assert.throws(() => writeContractSchemas(contract, path.join(dir, "bad\0path.ts")), VibecodeError);
    assert.throws(() => writeContractSchemas(contract, dir), VibecodeError);

    // Unsupported format and invalid contract rejections
    assert.throws(
      () => exportContractSchemas(contract, { format: "protobuf" as SchemaExportFormat }),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
    assert.throws(
      () => exportContractSchemas(null as unknown as ContractV02),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // Pretty formatter starts with [SCHEMA EXPORT] and scrubs vault paths
    const pretty = formatPrettySchemaExport(
      {
        ...written,
        warnings: ["Ignored /home/u/.vibecode-vault/secret.json with Bearer SECRET_PRETTY_1"]
      },
      outFile
    );
    assert.equal(pretty.startsWith("[SCHEMA EXPORT]"), true);
    assert.match(pretty, /typescript \(\.ts\)/);
    assert.match(pretty, /5 schemas/);
    assert.equal(pretty.includes("SECRET_PRETTY_1"), false);
    assert.equal(pretty.includes(".vibecode-vault"), false);
  });
});

test("empty or holdout-only contracts emit valid scaffolds and preserve clean URL regex patterns", async () => {
  await withTempDir("vba-schema-empty-", (dir) => {
    const emptyContract = makeContract([
      makeHttpInvariant({
        id: "inv-only-holdout",
        holdout: true,
        expected: { status: 200, jsonSubset: { secretOnly: true } }
      })
    ]);

    const zodEmpty = exportContractSchemas(emptyContract, { format: "zod" });
    assert.equal(zodEmpty.schemaCount, 0);
    assert.equal(zodEmpty.skippedInvariants.length, 0);
    assert.ok(zodEmpty.warnings.length > 0);
    typecheckGeneratedTs(dir, zodEmpty.content, "empty-zod.ts", { withZodStub: true });

    const tsEmpty = exportContractSchemas(emptyContract, { format: "typescript" });
    assert.equal(tsEmpty.schemaCount, 0);
    typecheckGeneratedTs(dir, tsEmpty.content, "empty-ts.ts");

    const jsonEmpty = exportContractSchemas(emptyContract, { format: "json-schema" });
    assert.equal(jsonEmpty.schemaCount, 0);
    const parsedEmpty = JSON.parse(jsonEmpty.content) as { $defs: Record<string, unknown> };
    assert.deepEqual(parsedEmpty.$defs, {});

    // Clean URL regex preserved, secret-bearing regex dropped
    const regexContract = makeContract([
      makeHttpInvariant({
        id: "inv-url-pattern",
        expected: {
          status: 200,
          jsonSchema: {
            type: "object",
            required: ["endpoint"],
            properties: {
              endpoint: { type: "string", pattern: "^https://api\\.example\\.com/v1/[0-9]+$" },
              leakyPattern: { type: "string", pattern: "^Bearer SECRET_IN_REGEX_99$" }
            }
          }
        }
      })
    ]);
    const regexJson = exportContractSchemas(regexContract, { format: "json-schema" });
    const regexBundle = JSON.parse(regexJson.content) as { $defs: Record<string, JsonSchema> };
    const endpointProp = regexBundle.$defs.UrlPatternResponse?.properties?.endpoint;
    assert.equal(endpointProp?.pattern, "^https://api\\.example\\.com/v1/[0-9]+$");
    assert.equal(regexJson.content.includes("SECRET_IN_REGEX_99"), false);
  });
});
