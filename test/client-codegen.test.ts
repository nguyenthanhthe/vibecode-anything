import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { startContractMockServer } from "../dist/core/mock-server.js";
import {
  exportClientCode,
  writeClientCode,
  formatPrettyClientExport,
  type ClientExportFormat
} from "../dist/core/client-codegen.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");
const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(invariants: Invariant[], source = "https://api.example.com", name = "sample-api"): ContractV02 {
  const base = makeDefaultContract({
    name,
    domain: "api",
    source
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

function typecheckGeneratedTs(dir: string, code: string, filename = "client.ts"): void {
  const clientPath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, `tsconfig.${filename}.json`);
  fs.writeFileSync(clientPath, code, "utf8");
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
    `Generated ts-fetch client failed strict tsc --noEmit:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

function makeRichContract(): ContractV02 {
  const createItemSchema: JsonSchema = {
    type: "object",
    required: ["id", "status", "meta", "tags", "payload"],
    properties: {
      id: { type: "string", format: "uuid" },
      status: { type: "string", enum: ["created", "queued", "failed"] },
      score: { type: ["number", "null"] },
      optionalNote: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      payload: {
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["code"],
            properties: {
              code: { type: "integer" }
            }
          }
        ]
      },
      meta: {
        allOf: [
          {
            type: "object",
            required: ["version"],
            properties: {
              version: { type: "integer" }
            }
          },
          {
            type: "object",
            required: ["region"],
            properties: {
              region: { type: "string", enum: ["us-east", "eu-west"] },
              traceLabel: { type: "string" }
            }
          }
        ]
      }
    }
  };

  return makeContract([
    makeHttpInvariant({
      id: "inv-health",
      description: "Service health probe",
      input: { method: "GET", path: "/v1/health" },
      expected: {
        status: 200,
        jsonSubset: { status: "ok", uptime: 42 }
      }
    }),
    makeHttpInvariant({
      id: "inv-list-items",
      description: "List active items",
      input: {
        method: "GET",
        path: "/v1/items?category=books",
        query: { status: "active", limit: 25 },
        headers: { Accept: "application/json", "X-Client-Version": "2.1" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["filter", "items"],
          properties: {
            filter: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "name"],
                properties: {
                  id: { type: "string" },
                  name: { type: "string" },
                  archived: { type: "boolean" }
                }
              }
            }
          }
        },
        jsonSubset: { filter: "active" }
      }
    }),
    makeHttpInvariant({
      id: "inv-create-item",
      description: "Create a catalog item",
      input: {
        method: "POST",
        path: "/v1/items",
        headers: { "X-Trace-Id": "trace-42" },
        body: { title: "Widget", price: 19.99, tags: ["featured"] }
      },
      expected: {
        status: [201, 200],
        jsonSchema: createItemSchema,
        jsonSubset: {
          status: "created",
          meta: { version: 2, region: "us-east" }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-delete-item",
      description: "Delete a catalog item",
      input: { method: "DELETE", path: "/v1/items/99" },
      expected: { status: 204 }
    }),
    {
      id: "inv-cli-help",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI help command",
      tags: ["cli"],
      input: { args: ["--help"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-web-home",
      domain: "web",
      type: "web_route",
      severity: "soft",
      description: "Web dashboard route",
      tags: ["web"],
      input: { path: "/dashboard" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);
}

test("generates clean typed clients for ts-fetch, python, and go with Draft 2020-12 schemas and skippedCount", async () => {
  const contract = makeRichContract();

  // 1. ts-fetch
  const tsRes = exportClientCode(contract, {
    format: "ts-fetch",
    title: "Catalog API",
    className: "CatalogClient",
    includeSkippedComments: true
  });
  assert.equal(tsRes.format, "ts-fetch");
  assert.equal(tsRes.suggestedFilename, "vibecode-client.ts");
  assert.equal(tsRes.exportedCount, 4);
  assert.equal(tsRes.skippedCount, 2);
  assert.equal(tsRes.className, "CatalogClient");
  assert.equal(tsRes.baseUrl, "https://api.example.com");
  assert.deepEqual(tsRes.methodNames, [
    "getV1Health",
    "getV1Items",
    "postV1Items",
    "deleteV1Items99"
  ]);
  assert.ok(tsRes.content.includes("export class CatalogClient"));
  assert.ok(tsRes.content.includes("export function createClient"));
  assert.ok(tsRes.content.includes("\"created\" | \"queued\" | \"failed\""));
  assert.ok(tsRes.content.includes("optionalNote?: string;"));
  assert.ok(tsRes.content.includes("score?: number | null;"));
  assert.ok(tsRes.content.includes("version: number;"));
  assert.ok(tsRes.content.includes("region: \"us-east\" | \"eu-west\";"));
  assert.ok(tsRes.content.includes("export type DeleteV1Items99Response = void;"));
  assert.ok(tsRes.content.includes("Skipped non-HTTP invariants (2): inv-cli-help, inv-web-home"));

  // 2. python
  const pyRes = exportClientCode(contract, {
    format: "python",
    title: "Catalog API",
    className: "CatalogClient",
    includeSkippedComments: true
  });
  assert.equal(pyRes.format, "python");
  assert.equal(pyRes.suggestedFilename, "vibecode_client.py");
  assert.equal(pyRes.exportedCount, 4);
  assert.equal(pyRes.skippedCount, 2);
  assert.deepEqual(pyRes.methodNames, [
    "get_v1_health",
    "get_v1_items",
    "post_v1_items",
    "delete_v1_items_99"
  ]);
  assert.ok(pyRes.content.includes("import urllib.request"));
  assert.ok(pyRes.content.includes("import urllib.error"));
  assert.ok(pyRes.content.includes("from dataclasses import dataclass"));
  assert.ok(pyRes.content.includes("class CatalogClient:"));
  assert.ok(pyRes.content.includes("Literal[\"created\", \"queued\", \"failed\"]"));
  assert.ok(pyRes.content.includes("def post_v1_items("));
  assert.ok(pyRes.content.includes("Skipped non-HTTP invariants (2): inv-cli-help, inv-web-home"));

  // 3. go
  const goRes = exportClientCode(contract, {
    format: "go",
    title: "Catalog API",
    className: "Catalog",
    packageName: "catalogsdk",
    includeSkippedComments: true
  });
  assert.equal(goRes.format, "go");
  assert.equal(goRes.suggestedFilename, "vibecode_client.go");
  assert.equal(goRes.exportedCount, 4);
  assert.equal(goRes.skippedCount, 2);
  assert.equal(goRes.packageName, "catalogsdk");
  assert.deepEqual(goRes.methodNames, [
    "GetV1Health",
    "GetV1Items",
    "PostV1Items",
    "DeleteV1Items99"
  ]);
  assert.ok(goRes.content.includes("package catalogsdk"));
  assert.ok(goRes.content.includes("\"net/http\""));
  assert.ok(goRes.content.includes("\"encoding/json\""));
  assert.ok(goRes.content.includes("\"context\""));
  assert.ok(goRes.content.includes("func NewCatalogClient(baseUrl string, headers map[string]string) *CatalogClient"));
  assert.ok(goRes.content.includes("func (c *CatalogClient) GetV1Items(ctx context.Context, opts *RequestOptions)"));
  assert.ok(goRes.content.includes("func (c *CatalogClient) DeleteV1Items99(ctx context.Context, opts *RequestOptions) error"));
  assert.ok(goRes.content.includes("`json:\"optionalNote,omitempty\"`"));

  // Verify strict tsc --noEmit passes on generated ts-fetch client
  await withTempDir("vca-client-tsc-clean-", (dir) => {
    typecheckGeneratedTs(dir, tsRes.content, "catalog-client.ts");

    // Also verify Python syntax if python3/python is installed
    const pyPath = path.join(dir, "catalog_client.py");
    fs.writeFileSync(pyPath, pyRes.content, "utf8");
    const pyCheck = spawnSync("python", ["-m", "py_compile", pyPath], {
      encoding: "utf8",
      windowsHide: true
    });
    if (pyCheck.error === undefined && pyCheck.status !== null) {
      assert.equal(pyCheck.status, 0, `Generated Python failed py_compile:\n${pyCheck.stderr}`);
    }
  });
});

test("holdout invariants are completely invisible across ts-fetch, python, go, counts, and pretty summary", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-public-ping",
      description: "Public ping",
      input: { method: "GET", path: "/public/ping" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    {
      id: "inv-visible-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Visible CLI check",
      tags: ["cli"],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    makeHttpInvariant({
      id: "inv-secret-holdout-http",
      holdout: true,
      holdoutHint: "hidden http probe #1",
      description: "HOLD_SENTINEL_DESC_HTTP",
      input: {
        method: "POST",
        path: "/internal/holdout-sentinel-route",
        query: { secretFlag: "HOLD_SENTINEL_QUERY" },
        headers: { "X-Holdout-Tag": "HOLD_SENTINEL_HEADER" },
        body: { secretField: "HOLD_SENTINEL_BODY" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            holdoutSentinelProp: { type: "string", enum: ["HOLD_SENTINEL_ENUM"] }
          }
        }
      }
    }),
    {
      id: "inv-secret-holdout-cli",
      holdout: true,
      holdoutHint: "hidden cli probe #2",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "HOLD_SENTINEL_DESC_CLI",
      tags: ["cli", "holdout"],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const forbiddenSentinels = [
    "inv-secret-holdout-http",
    "inv-secret-holdout-cli",
    "holdout-sentinel-route",
    "HOLD_SENTINEL_DESC_HTTP",
    "HOLD_SENTINEL_DESC_CLI",
    "HOLD_SENTINEL_QUERY",
    "HOLD_SENTINEL_HEADER",
    "HOLD_SENTINEL_BODY",
    "holdoutSentinelProp",
    "HOLD_SENTINEL_ENUM",
    "hidden http probe",
    "hidden cli probe",
    "holdout"
  ];

  const formats: ClientExportFormat[] = ["ts-fetch", "python", "go"];
  for (const format of formats) {
    const res = exportClientCode(contract, { format, includeSkippedComments: true });
    assert.equal(res.exportedCount, 1, `${format}: exportedCount must exclude holdout HTTP`);
    assert.equal(res.skippedCount, 1, `${format}: skippedCount must count ONLY visible non-HTTP, omitting holdout non-HTTP`);
    assert.equal(res.methodNames.length, 1);

    const pretty = formatPrettyClientExport(res, "out/client.txt", false);
    const combined = `${res.content}\n${res.warnings.join("\n")}\n${res.methodNames.join("\n")}\n${pretty}`.toLowerCase();

    for (const sentinel of forbiddenSentinels) {
      assert.equal(
        combined.includes(sentinel.toLowerCase()),
        false,
        `${format}: holdout sentinel "${sentinel}" leaked into output`
      );
    }
    assert.equal("excludedHoldoutCount" in res, false, "Result must not disclose excludedHoldoutCount");
  }
});

test("adversarial security: strips secrets, CSRF/XSRF, credentials, hash fragments, schema examples, vault paths, proto pollution, and code injection", async () => {
  // Build prototype-polluting schema and body via JSON.parse so __proto__ is an own enumerable property.
  const hostileSchema = JSON.parse(JSON.stringify({
    type: "object",
    required: ["safeField", "__proto__", "constructor", "prototype"],
    properties: {
      safeField: {
        type: "string",
        example: "SECRET_SCHEMA_EXAMPLE_LEAK",
        examples: ["SECRET_SCHEMA_EXAMPLES_LEAK"],
        default: "SECRET_SCHEMA_DEFAULT_LEAK"
      },
      apiKey: {
        type: "string",
        const: "sk-live-secret-const-999",
        enum: ["sk-live-secret-enum-888"],
        example: "sk-live-secret-ex-777",
        default: "sk-live-secret-def-666"
      },
      "weird`key\"\\${process.exit(1)}*/\nfoo": {
        type: "string",
        enum: [
          "normal",
          "\"; process.exit(1); //",
          "${process.exit(2)}",
          "*/ alert(1) /*",
          "Bearer SUPER_SECRET_JWT_TOKEN_12345"
        ]
      },
      "~/.vibecode-vault/secret-prop.json": { type: "string" }
    }
  })) as JsonSchema;
  Object.defineProperty(hostileSchema.properties!, "__proto__", {
    value: { type: "string", example: "PROTO_LEAK" },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(hostileSchema.properties!, "constructor", {
    value: { type: "string" },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(hostileSchema.properties!, "prototype", {
    value: { type: "string" },
    enumerable: true,
    configurable: true
  });

  // Add cyclic + deeply nested (>12) branches to test depth cap and cycle guard
  const cyclicNode: JsonSchema = {
    type: "object",
    properties: {
      label: { type: "string" }
    }
  };
  cyclicNode.properties!.self = cyclicNode;
  hostileSchema.properties!.cyclic = cyclicNode;

  let deepCursor: JsonSchema = { type: "string" };
  for (let i = 0; i < 18; i++) {
    deepCursor = { type: "object", properties: { nested: deepCursor } };
  }
  hostileSchema.properties!.veryDeep = deepCursor;

  const hostileHeaders = JSON.parse(
    '{"Authorization":"Bearer SECRET_AUTH_HEADER_1","Proxy-Authorization":"Basic c2VjcmV0OnBhc3M=","Cookie":"sid=SECRET_COOKIE_2","Set-Cookie":"sid=SECRET_SET_COOKIE_3","X-API-Key":"SECRET_API_KEY_4","X-Auth-Token":"SECRET_AUTH_TOKEN_5","X-CSRF-Token":"SECRET_CSRF_6","X-XSRF-Token":"SECRET_XSRF_7","X-Safe-Header":"Bearer SECRET_VALUE_IN_SAFE_HEADER","X-Vault":"~/.vibecode-vault/creds.json","X-Good":"ok-value","__proto__":"polluted","constructor":"polluted","prototype":"polluted"}'
  ) as Record<string, string>;

  const hostileQuery = JSON.parse(
    '{"token":"SECRET_Q_TOKEN","api_key":"SECRET_Q_APIKEY","password":"SECRET_Q_PASS","csrf_token":"SECRET_Q_CSRF","xsrf_token":"SECRET_Q_XSRF","vault":"C:\\\\Users\\\\Admin\\\\.vibecode-vault\\\\keys.json","safe":"hello","__proto__":"polluted","constructor":"polluted"}'
  ) as Record<string, string>;

  const hostileBody = JSON.parse(
    '{"title":"demo","password":"SECRET_BODY_PASSWORD","apiKey":"SECRET_BODY_APIKEY","csrfToken":"SECRET_BODY_CSRF","__proto__":{"polluted":true},"constructor":{"polluted":true}}'
  ) as Record<string, unknown>;

  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "inv-evil-\"\"\"`*/\r\n${process.exit(1)}",
        description:
          "Evil */ process.exit(1); \"\"\" + __import__('os').system('id') + \"\"\" https://bob:SUPERPASS@secret.local/a?token=Q_LEAK#HASH_SECRET ~/.vibecode-vault/private.key",
        input: {
          method: "POST",
          path: "https://alice:ALICE_PASS@api.example.com/v1/items?access_token=INLINE_SECRET_TOK&keep=yes#FRAGMENT_SECRET_999",
          query: hostileQuery,
          headers: hostileHeaders,
          body: hostileBody
        },
        expected: {
          status: 200,
          jsonSchema: hostileSchema
        }
      }),
      // Duplicate route + reserved keyword torture
      makeHttpInvariant({
        id: "class",
        description: "Duplicate route with reserved name",
        input: {
          method: "GET",
          path: "/constructor"
        },
        expected: {
          status: 200,
          jsonSubset: { ok: true }
        }
      })
    ],
    "https://root:ROOT_URL_PASS@api.example.com:8443/prefix?api_key=SOURCE_KEY#SOURCE_HASH"
  );

  const leakedSecrets = [
    "SECRET_AUTH_HEADER_1",
    "c2VjcmV0OnBhc3M=",
    "SECRET_COOKIE_2",
    "SECRET_SET_COOKIE_3",
    "SECRET_API_KEY_4",
    "SECRET_AUTH_TOKEN_5",
    "SECRET_CSRF_6",
    "SECRET_XSRF_7",
    "SECRET_VALUE_IN_SAFE_HEADER",
    "SECRET_Q_TOKEN",
    "SECRET_Q_APIKEY",
    "SECRET_Q_PASS",
    "SECRET_Q_CSRF",
    "SECRET_Q_XSRF",
    "INLINE_SECRET_TOK",
    "FRAGMENT_SECRET_999",
    "HASH_SECRET",
    "SOURCE_HASH",
    "SOURCE_KEY",
    "ALICE_PASS",
    "ROOT_URL_PASS",
    "SUPERPASS",
    "Q_LEAK",
    "SECRET_BODY_PASSWORD",
    "SECRET_BODY_APIKEY",
    "SECRET_BODY_CSRF",
    "SECRET_SCHEMA_EXAMPLE_LEAK",
    "SECRET_SCHEMA_EXAMPLES_LEAK",
    "SECRET_SCHEMA_DEFAULT_LEAK",
    "sk-live-secret-const-999",
    "sk-live-secret-enum-888",
    "sk-live-secret-ex-777",
    "sk-live-secret-def-666",
    "SUPER_SECRET_JWT_TOKEN_12345",
    ".vibecode-vault",
    "PROTO_LEAK"
  ];

  const adversarialOpts = {
    title: "Evil */ \r\n \"\"\" ${process.exit(1)} ~/.vibecode-vault/title",
    baseUrl: "https://user:BASE_URL_PASS@api.example.com/v2?token=BASE_TOK#BASE_FRAG",
    className: "123class; process.exit(1) \"\"\"`",
    packageName: "package; func init(){}//"
  };

  for (const format of ["ts-fetch", "python", "go"] as const) {
    const res = exportClientCode(contract, { ...adversarialOpts, format });
    assert.equal(res.baseUrl, "https://api.example.com/v2");
    assert.equal(res.exportedCount, 2);
    assert.equal(res.content.includes("\0"), false, `${format}: must not contain NUL bytes`);

    for (const secret of leakedSecrets) {
      assert.equal(
        res.content.includes(secret),
        false,
        `${format}: leaked secret "${secret}" in generated code`
      );
    }

    // Safe non-sensitive query/header must still survive
    assert.ok(res.content.includes("ok-value"), `${format}: safe header value should be preserved`);
    assert.ok(res.content.includes("hello"), `${format}: safe query value should be preserved`);
    assert.ok(res.content.includes("yes"), `${format}: safe inline query value should be preserved`);
  }

  // Prototype must never be polluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Strict tsc --noEmit MUST pass with 0 errors on the adversarial torture ts-fetch output!
  const tsTorture = exportClientCode(contract, { ...adversarialOpts, format: "ts-fetch" });
  const pyTorture = exportClientCode(contract, { ...adversarialOpts, format: "python" });
  const goTorture = exportClientCode(contract, { ...adversarialOpts, format: "go" });

  assert.match(goTorture.packageName ?? "", /^[a-z][a-z0-9]*$/);
  assert.ok(goTorture.content.includes(`package ${goTorture.packageName}`));
  assert.equal(goTorture.content.includes("func init()"), false);

  await withTempDir("vca-client-torture-", (dir) => {
    typecheckGeneratedTs(dir, tsTorture.content, "torture-client.ts");

    // Verify empty contract scaffold also passes strict tsc --noEmit
    const emptyTs = exportClientCode(makeContract([]), { format: "ts-fetch" });
    assert.equal(emptyTs.exportedCount, 0);
    assert.ok(emptyTs.warnings.length > 0);
    typecheckGeneratedTs(dir, emptyTs.content, "empty-client.ts");

    // Verify adversarial Python compiles cleanly under Python 3 if available
    const pyPath = path.join(dir, "torture_client.py");
    fs.writeFileSync(pyPath, pyTorture.content, "utf8");
    const pyCheck = spawnSync("python", ["-m", "py_compile", pyPath], {
      encoding: "utf8",
      windowsHide: true
    });
    if (pyCheck.error === undefined && pyCheck.status !== null) {
      assert.equal(pyCheck.status, 0, `Adversarial Python failed py_compile:\n${pyCheck.stderr}`);
    }
  });
});

test("writeClientCode writes atomically, validates outPath, and formatPrettyClientExport redacts secrets/vault paths", async () => {
  const contract = makeRichContract();

  assert.throws(
    () => writeClientCode(contract, "", { format: "ts-fetch" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeClientCode(contract, "bad\0path.ts", { format: "ts-fetch" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportClientCode(contract, { format: "ruby" as ClientExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );
  assert.throws(
    () => exportClientCode(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  await withTempDir("vca-client-write-", (dir) => {
    assert.throws(
      () => writeClientCode(contract, dir, { format: "ts-fetch" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const outPath = path.join(dir, "nested", "sdk", "client.ts");
    const written = writeClientCode(contract, outPath, {
      format: "ts-fetch",
      className: "ShopClient"
    });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(fs.existsSync(outPath), true);
    assert.equal(fs.readFileSync(outPath, "utf8"), written.content);

    // Ensure no leftover .tmp files in target parent directory
    const siblingFiles = fs.readdirSync(path.dirname(outPath));
    assert.deepEqual(siblingFiles, ["client.ts"]);

    // Verify plain ASCII output (no ANSI, redacts vault paths & credentials)
    const plain = formatPrettyClientExport(
      {
        ...written,
        baseUrl: "https://admin:SUPER_SECRET@api.example.com/v1?token=LEAK#FRAG",
        warnings: ["Found ~/.vibecode-vault/secret.json and Bearer TOPSECRET_TOK"]
      },
      "~/.vibecode-vault/out/client.ts",
      false
    );
    assert.equal(ANSI_RE.test(plain), false);
    assert.equal(plain.includes("SUPER_SECRET"), false);
    assert.equal(plain.includes("TOPSECRET_TOK"), false);
    assert.equal(plain.includes(".vibecode-vault"), false);
    assert.ok(plain.includes("[CLIENT SDK] ts-fetch (ShopClient)"));
    assert.ok(plain.includes("https://api.example.com/v1"));

    // Verify colorized ANSI output
    const colored = formatPrettyClientExport(written, outPath, true);
    assert.equal(ANSI_RE.test(colored), true);
    assert.ok(colored.includes("ShopClient"));
  });
});

test("live end-to-end execution: generated ts-fetch client talks to startContractMockServer and validates typed 200 & failing status", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-health",
      description: "Health endpoint",
      input: { method: "GET", path: "/v1/health" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["status", "healthy"],
          properties: {
            status: { type: "string" },
            healthy: { type: "boolean" }
          }
        },
        jsonSubset: { status: "ok", healthy: true }
      }
    }),
    makeHttpInvariant({
      id: "inv-items-list",
      description: "List active items",
      input: {
        method: "GET",
        path: "/v1/items",
        query: { status: "active" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["filter", "items"],
          properties: {
            filter: { type: "string" },
            items: {
              type: "array",
              minItems: 2,
              items: {
                type: "object",
                required: ["id", "name"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  name: { type: "string" }
                }
              }
            }
          }
        },
        jsonSubset: { filter: "active" }
      }
    }),
    makeHttpInvariant({
      id: "inv-items-create",
      description: "Create item",
      input: {
        method: "POST",
        path: "/v1/items",
        body: { title: "Demo item" }
      },
      expected: {
        status: [201, 200],
        jsonSchema: {
          type: "object",
          required: ["id", "meta"],
          properties: {
            id: { type: "string", format: "uuid" },
            meta: {
              allOf: [
                {
                  type: "object",
                  required: ["version"],
                  properties: { version: { type: "integer", minimum: 1 } }
                },
                {
                  type: "object",
                  required: ["status"],
                  properties: { status: { type: "string", enum: ["created", "queued"] } }
                }
              ]
            }
          }
        },
        jsonSubset: {
          meta: { version: 2, status: "created" }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-strict-200-missing-on-other-server",
      description: "Endpoint expecting 200",
      input: { method: "GET", path: "/v1/strict-check" },
      expected: { status: 200, jsonSubset: { ok: true } }
    })
  ]);

  const mock = await startContractMockServer(contract, { host: "127.0.0.1", port: 0, strictQuery: true });
  try {
    await withTempDir("vca-client-e2e-", async (dir) => {
      const clientPath = path.join(dir, "live-client.ts");
      const written = writeClientCode(contract, clientPath, {
        format: "ts-fetch",
        baseUrl: mock.url,
        className: "LiveMockClient"
      });

      // Confirm generated client passes strict tsc --noEmit first
      typecheckGeneratedTs(dir, written.content, "live-client.ts");

      // Dynamically import the generated .ts file directly in Node 24
      const mod = (await import(pathToFileURL(clientPath).href)) as {
        createClient: (opts?: { baseUrl?: string; headers?: Record<string, string> }) => {
          getV1Health: (opts?: { headers?: Record<string, string> }) => Promise<{ status: string; healthy: boolean }>;
          getV1Items: (opts?: { query?: Record<string, string>; headers?: Record<string, string> }) => Promise<{
            filter: string;
            items: Array<{ id: string; name: string }>;
          }>;
          postV1Items: (body?: { title: string }) => Promise<{
            id: string;
            meta: { version: number; status: "created" | "queued" };
          }>;
          getV1StrictCheck: () => Promise<{ ok: boolean }>;
        };
        ApiClientError: new (...args: unknown[]) => Error & {
          status: number;
          expectedStatuses: readonly number[];
          method: string;
          url: string;
        };
      };

      const client = mod.createClient({
        baseUrl: mock.url,
        headers: { "X-Runtime-Test": "e2e-ok" }
      });

      // 1. Typed GET /v1/health -> 200
      const health = await client.getV1Health();
      assert.equal(health.status, "ok");
      assert.equal(health.healthy, true);

      // 2. Typed GET /v1/items?status=active (using invariant default query) -> 200
      const list = await client.getV1Items();
      assert.equal(list.filter, "active");
      assert.ok(Array.isArray(list.items));
      assert.ok(list.items.length >= 2);
      assert.equal(typeof list.items[0].id, "string");
      assert.equal(typeof list.items[0].name, "string");

      // 3. Typed POST /v1/items -> 201 with merged allOf meta
      const created = await client.postV1Items({ title: "Live widget" });
      assert.equal(typeof created.id, "string");
      assert.equal(created.meta.version, 2);
      assert.equal(created.meta.status, "created");

      // 4. Failing status error handling: query mismatch under strictQuery returns 404 -> throws ApiClientError
      await assert.rejects(
        () => client.getV1Items({ query: { status: "nonexistent" } }),
        (err: unknown) => {
          assert.ok(err instanceof mod.ApiClientError);
          assert.equal(err.status, 404);
          assert.deepEqual([...err.expectedStatuses], [200]);
          assert.equal(err.method, "GET");
          assert.ok(err.message.includes("expected status 200, got 404"));
          return true;
        }
      );

      // 5. Optional live Python stdlib client e2e verification against the same mock server when python is available
      const pyClientPath = path.join(dir, "live_client.py");
      writeClientCode(contract, pyClientPath, {
        format: "python",
        baseUrl: mock.url,
        className: "LiveMockClient"
      });
      const pyRunner = [
        "import importlib.util, sys",
        `spec = importlib.util.spec_from_file_location("live_client", ${JSON.stringify(pyClientPath)})`,
        "mod = importlib.util.module_from_spec(spec)",
        "sys.modules['live_client'] = mod",
        "spec.loader.exec_module(mod)",
        `client = mod.create_client(base_url=${JSON.stringify(mock.url)}, headers={"X-Runtime-Test": "py-e2e"})`,
        "health = client.get_v1_health()",
        "assert health['status'] == 'ok' and health['healthy'] is True",
        "items = client.get_v1_items()",
        "assert items['filter'] == 'active' and len(items['items']) >= 2",
        "created = client.post_v1_items({'title': 'Py widget'})",
        "assert created['meta']['version'] == 2 and created['meta']['status'] == 'created'",
        "try:",
        "    client.get_v1_items(query={'status': 'nonexistent'})",
        "    raise AssertionError('Expected ApiClientError')",
        "except mod.ApiClientError as err:",
        "    assert err.status == 404",
        "    assert 200 in err.expected_statuses"
      ].join("\n");
      const pyExec = await new Promise<{ status: number | null; stdout: string; stderr: string; missing: boolean }>((resolve) => {
        const child = spawn("python", ["-c", pyRunner], { windowsHide: true });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d: string) => { stdout += d; });
        child.stderr.on("data", (d: string) => { stderr += d; });
        child.once("error", () => resolve({ status: null, stdout, stderr, missing: true }));
        child.once("close", (code) => resolve({ status: code, stdout, stderr, missing: false }));
      });
      if (!pyExec.missing && pyExec.status !== null) {
        assert.equal(pyExec.status, 0, `Live Python client e2e failed:\nstdout:\n${pyExec.stdout}\nstderr:\n${pyExec.stderr}`);
      }
    });
  } finally {
    await mock.close();
  }
});

test("handles cyclic $ref schemas, >12 depth cap fallback, and duplicate route deduplication across all 3 formats", async () => {
  let deep: JsonSchema = { type: "string" };
  for (let i = 0; i < 16; i++) {
    deep = { type: "object", required: ["child"], properties: { child: deep } };
  }

  const cyclicRefSchema: JsonSchema = {
    $defs: {
      Node: {
        type: "object",
        required: ["value"],
        properties: {
          value: { type: "string" },
          next: { $ref: "#/$defs/Node" }
        }
      }
    },
    type: "object",
    required: ["root", "deep"],
    properties: {
      root: { $ref: "#/$defs/Node" },
      deep
    }
  };

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-items-1",
      input: { method: "GET", path: "/v1/items", query: { page: 1 } },
      expected: { status: 200, jsonSchema: cyclicRefSchema }
    }),
    makeHttpInvariant({
      id: "inv-items-2",
      input: { method: "GET", path: "/v1/items", query: { page: 2 } },
      expected: { status: 200, jsonSubset: { page: 2 } }
    })
  ]);

  const tsRes = exportClientCode(contract, { format: "ts-fetch" });
  assert.deepEqual(tsRes.methodNames, ["getV1Items", "getV1Items2"]);
  assert.ok(tsRes.content.includes("unknown"), "TS should fall back to unknown on cycle/depth cap");

  const pyRes = exportClientCode(contract, { format: "python" });
  assert.deepEqual(pyRes.methodNames, ["get_v1_items", "get_v1_items_2"]);
  assert.ok(pyRes.content.includes("Any"), "Python should fall back to Any on cycle/depth cap");

  const goRes = exportClientCode(contract, { format: "go" });
  assert.deepEqual(goRes.methodNames, ["GetV1Items", "GetV1Items2"]);
  assert.ok(goRes.content.includes("any"), "Go should fall back to any on cycle/depth cap");

  await withTempDir("vca-client-cyclic-", (dir) => {
    typecheckGeneratedTs(dir, tsRes.content, "cyclic-client.ts");
  });
});
