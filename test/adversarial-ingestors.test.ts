import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import {
  compareReports,
  formatPrettyRegression,
  renderRegressionMarkdown
} from "../dist/core/regression.js";
import { makeDefaultContract, validateJsonSchema } from "../dist/core/schema.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { importPostmanCollection } from "../dist/ingestors/bridges.js";
import { ingestCurl, parseCurlCommands } from "../dist/ingestors/curl.js";
import {
  ingestGraphql,
  isGraphqlSchemaText,
  parseGraphqlSchema
} from "../dist/ingestors/graphql.js";
import { ingestHttpFile, parseHttpFile } from "../dist/ingestors/http-file.js";
import type {
  ContractV02,
  IngestResult,
  InvariantResult,
  JsonSchema,
  ParityReport
} from "../dist/core/types.js";

const SECRET_SENTINELS = [
  "ADV_BEARER_999",
  "ADV_COOKIE_888",
  "ADV_QUERY_777",
  "ADV_USERPASS_666",
  "ADV_VAR_555",
  "ADV_VAULT_444"
] as const;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function assertPrototypeClean(context: string): void {
  assert.equal(
    ({} as Record<string, unknown>).polluted,
    undefined,
    `Object.prototype.polluted must remain undefined after ${context}`
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"),
    false,
    `Object.prototype must not own 'polluted' after ${context}`
  );
}

function wrapIngestResultInContract(name: string, result: IngestResult): ContractV02 {
  const base = makeDefaultContract({ name, domain: result.domain, source: result.sources[0]?.ref ?? "inline" });
  return {
    ...base,
    target: {
      name,
      domains: [result.domain],
      sources: result.sources
    },
    artifacts: result.artifacts,
    invariants: result.invariants
  };
}

function assertZeroSentinels(label: string, value: unknown): void {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const sentinel of SECRET_SENTINELS) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `Secret sentinel "${sentinel}" leaked in ${label}`
    );
  }
}

function buildParityReport(results: InvariantResult[]): ParityReport {
  const contract = makeDefaultContract({
    name: "adversarial-regression",
    domain: "api",
    source: "https://api.example.test"
  });
  return scoreReport(contract, results);
}

function makePostmanCollectionJson(bodyObj: unknown): string {
  return JSON.stringify(bodyObj, null, 2);
}

// ============================================================================
// 1. Prototype Pollution Immunity — Ingestors (Postman, GraphQL, .http, cURL)
// ============================================================================

test("prototype pollution immunity: Postman, GraphQL, .http, and cURL reject or isolate __proto__/constructor/prototype payloads", async () => {
  const tmpDir = makeTempDir("vibecode-adv-proto-");
  try {
    assertPrototypeClean("initial state");

    // 1a. Postman collection with __proto__, constructor, prototype in every JSON structure
    const postmanPath = path.join(tmpDir, "proto.postman_collection.json");
    const rawPostman = `{
      "__proto__": { "polluted": true },
      "constructor": { "prototype": { "polluted": true } },
      "prototype": { "polluted": true },
      "info": {
        "name": "Proto Fuzz",
        "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
        "__proto__": { "polluted": true }
      },
      "variable": [
        { "key": "__proto__", "value": "polluted" },
        { "key": "constructor", "value": "polluted" },
        { "key": "prototype", "value": "polluted" },
        { "key": "baseUrl", "value": "https://api.example.test" }
      ],
      "item": [
        {
          "name": "Proto POST",
          "__proto__": { "polluted": true },
          "request": {
            "method": "POST",
            "header": [
              { "key": "__proto__", "value": "polluted" },
              { "key": "constructor", "value": "polluted" },
              { "key": "prototype", "value": "polluted" },
              { "key": "Accept", "value": "application/json" }
            ],
            "url": {
              "raw": "{{baseUrl}}/v1/proto?__proto__=polluted&constructor=polluted&prototype=polluted",
              "host": ["{{baseUrl}}"],
              "path": ["v1", "proto"],
              "query": [
                { "key": "__proto__", "value": "polluted" },
                { "key": "constructor", "value": "polluted" },
                { "key": "prototype", "value": "polluted" }
              ]
            },
            "body": {
              "mode": "raw",
              "raw": "{\\"__proto__\\":{\\"polluted\\":true},\\"constructor\\":{\\"prototype\\":{\\"polluted\\":true}},\\"prototype\\":{\\"polluted\\":true}}"
            }
          },
          "response": [
            {
              "code": 200,
              "header": [{ "key": "Content-Type", "value": "application/json" }],
              "body": "{\\"__proto__\\":{\\"polluted\\":true},\\"constructor\\":{\\"prototype\\":{\\"polluted\\":true}},\\"ok\\":true}"
            }
          ]
        }
      ]
    }`;
    fs.writeFileSync(postmanPath, rawPostman, "utf8");
    const pmResult = await importPostmanCollection(postmanPath, { includeMutating: true });
    assert.equal(pmResult.invariants.length, 1);
    assertPrototypeClean("importPostmanCollection");
    const pmSpec = buildSpecMarkdown(wrapIngestResultInContract("pm-proto", pmResult));
    assert.ok(pmSpec.includes("pm-proto"));
    assertPrototypeClean("buildSpecMarkdown(postman)");

    // 1b. GraphQL introspection JSON (__schema) & SDL with __proto__/constructor/prototype
    const rawIntrospection = `{
      "__proto__": { "polluted": true },
      "constructor": { "prototype": { "polluted": true } },
      "data": {
        "__proto__": { "polluted": true },
        "__schema": {
          "__proto__": { "polluted": true },
          "queryType": { "name": "Query" },
          "types": [
            {
              "kind": "OBJECT",
              "name": "__proto__",
              "fields": [{ "name": "polluted", "args": [], "type": { "kind": "SCALAR", "name": "Boolean" } }]
            },
            {
              "kind": "OBJECT",
              "name": "constructor",
              "fields": [{ "name": "prototype", "args": [], "type": { "kind": "SCALAR", "name": "String" } }]
            },
            {
              "kind": "OBJECT",
              "name": "Query",
              "fields": [
                { "name": "constructor", "args": [], "type": { "kind": "OBJECT", "name": "constructor" } },
                { "name": "prototype", "args": [], "type": { "kind": "SCALAR", "name": "String" } },
                { "name": "__proto__", "args": [], "type": { "kind": "SCALAR", "name": "String" } }
              ]
            }
          ]
        }
      }
    }`;
    const gqlIntroFile = path.join(tmpDir, "proto-introspection.json");
    fs.writeFileSync(gqlIntroFile, rawIntrospection, "utf8");
    const gqlResult = await ingestGraphql(
      { source: gqlIntroFile, baseUrl: "https://api.example.test/graphql" },
      {
        fetchJson: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          text: '{"data":{"constructor":{"prototype":"ok"},"prototype":"ok","__proto__":{"polluted":true}}}',
          json: JSON.parse(
            '{"data":{"constructor":{"prototype":"ok"},"prototype":"ok","__proto__":{"polluted":true}}}'
          )
        })
      }
    );
    assert.ok(gqlResult.invariants.length >= 1);
    assertPrototypeClean("ingestGraphql(introspection)");

    // GraphQL SDL attempting to name types __proto__ or constructor must fail cleanly, never crash/pollute
    for (const hostileTypeName of ["__proto__", "constructor"]) {
      assert.throws(
        () => parseGraphqlSchema(`type ${hostileTypeName} { id: ID }\ntype Query { ping: String }`),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
      assertPrototypeClean(`parseGraphqlSchema(type ${hostileTypeName})`);
    }

    // 1c. .http file with @__proto__ / @constructor / @prototype vars, headers, and JSON body
    const httpFileText = [
      "@__proto__ = polluted",
      "@constructor = polluted",
      "@prototype = polluted",
      "@host = https://api.example.test",
      "",
      "### Proto Request",
      "POST {{host}}/v1/items?__proto__=polluted&constructor=polluted&prototype=polluted",
      "Content-Type: application/json",
      "__proto__: polluted",
      "constructor: polluted",
      "prototype: polluted",
      "",
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true},"val":"{{__proto__}}"}'
    ].join("\n");
    const httpParsed = parseHttpFile(httpFileText);
    assert.equal(httpParsed.requests.length, 1);
    const httpResult = await ingestHttpFile(
      { source: httpFileText, includeMutating: true },
      {
        fetchJson: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          text: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"ok":true}',
          json: JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"ok":true}')
        })
      }
    );
    assert.equal(httpResult.invariants.length, 1);
    assertPrototypeClean("ingestHttpFile");

    // 1d. cURL with -H __proto__/constructor/prototype and --json pollution payload
    const curlText = [
      "curl",
      '-H "__proto__: polluted"',
      '-H "constructor: polluted"',
      '-H "prototype: polluted"',
      `--json '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true}}'`,
      '"https://api.example.test/v1/proto?__proto__=polluted&constructor=polluted&prototype=polluted"'
    ].join(" ");
    const curlParsed = parseCurlCommands(curlText);
    assert.equal(curlParsed.length, 1);
    const curlResult = await ingestCurl(
      { source: curlText, includeMutating: true },
      {
        fetchJson: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          text: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"ok":true}',
          json: JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"ok":true}')
        })
      }
    );
    assert.equal(curlResult.invariants.length, 1);
    assertPrototypeClean("ingestCurl");
  } finally {
    cleanupTempDir(tmpDir);
  }
});

// ============================================================================
// 2. Prototype Pollution Immunity — validateJsonSchema & compareReports
// ============================================================================

test("prototype pollution immunity: validateJsonSchema and compareReports safely handle __proto__, constructor, prototype, and Object.prototype keys", () => {
  assertPrototypeClean("before schema/regression proto check");

  // 2a. validateJsonSchema with JSON.parse'd hostile inputs & schemas
  const hostileValue: unknown = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true},"safe":1}'
  );
  const hostileSchema: unknown = JSON.parse(`{
    "type": "object",
    "required": ["__proto__", "constructor", "prototype", "safe"],
    "additionalProperties": false,
    "properties": {
      "__proto__": { "type": "object", "properties": { "polluted": { "type": "boolean" } } },
      "constructor": { "type": "object" },
      "prototype": { "type": "object" },
      "safe": { "type": "integer" }
    }
  }`);
  const errs = validateJsonSchema(hostileValue, hostileSchema);
  assert.deepEqual(errs, []);
  assertPrototypeClean("validateJsonSchema matching hostile keys");

  // Inherited Object.prototype properties must NEVER satisfy `required`
  const missingProtoKeys = validateJsonSchema(
    {},
    {
      type: "object",
      required: ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"]
    }
  );
  assert.equal(missingProtoKeys.length, 5);
  assertPrototypeClean("validateJsonSchema required inherited keys");

  // Unexpected __proto__ / constructor keys rejected when additionalProperties: false
  const extraProtoErrs = validateJsonSchema(
    JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad"}'),
    { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" } } }
  );
  assert.equal(extraProtoErrs.length, 2);
  assertPrototypeClean("validateJsonSchema additionalProperties:false");

  // const / enum / uniqueItems with __proto__ keys and circular objects
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  const circularErrs = validateJsonSchema([circular, circular], { type: "array", uniqueItems: true });
  assert.equal(circularErrs.length, 1);
  assertPrototypeClean("validateJsonSchema uniqueItems circular");

  // 2b. compareReports with prototype-key invariant IDs
  const baseline = buildParityReport([
    { id: "__proto__", type: "http", severity: "hard", status: "pass", score: 1 },
    { id: "constructor", type: "http", severity: "hard", status: "fail", score: 0, failures: ["was broken"] },
    { id: "prototype", type: "http", severity: "hard", status: "fail", score: 0, failures: ["still broken"] },
    { id: "toString", type: "http", severity: "hard", status: "pass", score: 1 },
    { id: "hasOwnProperty", type: "http", severity: "hard", status: "pass", score: 1 }
  ]);
  const current = buildParityReport([
    { id: "__proto__", type: "http", severity: "hard", status: "fail", score: 0, failures: ["now broken"] },
    { id: "constructor", type: "http", severity: "hard", status: "pass", score: 1 },
    { id: "prototype", type: "http", severity: "hard", status: "fail", score: 0, failures: ["still broken"] },
    { id: "toString", type: "http", severity: "hard", status: "pass", score: 1 },
    { id: "valueOf", type: "http", severity: "hard", status: "pass", score: 1 }
  ]);

  const diff = compareReports(baseline, current);
  assert.equal(diff.regressed, true);
  assert.deepEqual(diff.newlyBroken.map((c) => c.id), ["__proto__"]);
  assert.deepEqual(diff.newlyFixed.map((c) => c.id), ["constructor"]);
  assert.deepEqual(diff.stillFailing.map((c) => c.id), ["prototype"]);
  assert.deepEqual(diff.stillPassing, ["toString"]);
  assert.deepEqual(diff.addedInvariants, ["valueOf"]);
  assert.deepEqual(diff.removedInvariants, ["hasOwnProperty"]);

  const pretty = formatPrettyRegression(diff, { color: false });
  const md = renderRegressionMarkdown(diff);
  assert.ok(pretty.includes("__proto__"));
  assert.ok(md.includes("`__proto__`"));
  assertPrototypeClean("compareReports + formatters");
});

// ============================================================================
// 3. Depth & Regex DoS Bounds — GraphQL 50-level & validateJsonSchema 50-level
// ============================================================================

test("depth & regex DoS bounds: 50-level nested GraphQL types, 50-level validateJsonSchema, and invalid regex patterns terminate cleanly", async () => {
  // 3a. 50-level nested GraphQL SDL `[...]` type ref
  const depth = 50;
  const deepSdlType = `${"[".repeat(depth)}String${"]".repeat(depth)}`;
  const deepSdl = `type Query {\n  deep: ${deepSdlType}\n}\n`;

  const t0 = performance.now();
  assert.equal(isGraphqlSchemaText(deepSdl), false, "isGraphqlSchemaText must return false for >MAX_TYPE_REF_DEPTH");
  assert.throws(
    () => parseGraphqlSchema(deepSdl),
    (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR" && /depth/i.test(err.message)
  );
  await assert.rejects(
    () => ingestGraphql({ source: deepSdl, offline: true }),
    (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
  );

  // 50-level nested SDL constant default value `[[[[...]]]]`
  const deepConstSdl = `type Query {\n  echo(x: String = ${"[".repeat(depth)}1${"]".repeat(depth)}): String\n}\n`;
  assert.throws(
    () => parseGraphqlSchema(deepConstSdl),
    (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR" && /depth/i.test(err.message)
  );

  // 3b. 50-level nested GraphQL introspection JSON type ref (`LIST` -> `ofType` -> ...)
  let nestedIntroType: Record<string, unknown> = { kind: "SCALAR", name: "String" };
  for (let i = 0; i < depth; i += 1) {
    nestedIntroType = { kind: i % 2 === 0 ? "LIST" : "NON_NULL", ofType: nestedIntroType };
  }
  const deepIntrospection = {
    data: {
      __schema: {
        queryType: { name: "Query" },
        types: [
          {
            kind: "OBJECT",
            name: "Query",
            fields: [{ name: "deep", args: [], type: nestedIntroType }]
          }
        ]
      }
    }
  };
  assert.throws(
    () => parseGraphqlSchema(deepIntrospection),
    (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
  );
  await assert.rejects(
    () => ingestGraphql({ source: JSON.stringify(deepIntrospection), offline: true }),
    (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
  );
  assert.ok(performance.now() - t0 < 1000, "Deep GraphQL rejection must complete sub-second");

  // 3c. 50-level nested validateJsonSchema (`properties`, `items`, `allOf`)
  const tSchema = performance.now();

  // Nested `properties`
  let propSchema: JsonSchema = { type: "string" };
  let propValue: unknown = "leaf";
  for (let i = 0; i < depth; i += 1) {
    propSchema = { type: "object", properties: { next: propSchema } };
    propValue = { next: propValue };
  }
  const propErrs = validateJsonSchema(propValue, propSchema);
  assert.ok(
    propErrs.some((e) => /Maximum schema depth/i.test(e.message)),
    "50-level nested properties schema must hit depth limit cleanly"
  );

  // Nested `items`
  let itemSchema: JsonSchema = { type: "integer" };
  let itemValue: unknown = 42;
  for (let i = 0; i < depth; i += 1) {
    itemSchema = { type: "array", items: itemSchema };
    itemValue = [itemValue];
  }
  const itemErrs = validateJsonSchema(itemValue, itemSchema);
  assert.ok(
    itemErrs.some((e) => /Maximum schema depth/i.test(e.message)),
    "50-level nested items schema must hit depth limit cleanly"
  );

  // Nested `allOf`
  let allOfSchema: JsonSchema = { type: "string" };
  for (let i = 0; i < depth; i += 1) {
    allOfSchema = { allOf: [allOfSchema] };
  }
  const allOfErrs = validateJsonSchema("hello", allOfSchema);
  assert.ok(
    allOfErrs.some((e) => /Maximum schema depth/i.test(e.message)),
    "50-level nested allOf schema must hit depth limit cleanly"
  );

  assert.ok(performance.now() - tSchema < 1000, "50-level validateJsonSchema checks must complete sub-second");

  // 3d. Invalid regex patterns in `validateJsonSchema` `pattern`
  const invalidPatterns = ["[unclosed", "(unclosed", "*leading-quantifier", "(?invalid)"];
  for (const pat of invalidPatterns) {
    const patErrs = validateJsonSchema("sample-value", { type: "string", pattern: pat });
    assert.equal(patErrs.length, 1, `Expected 1 error for invalid pattern ${pat}`);
    assert.match(patErrs[0].message, /invalid pattern/i);
  }
});

// ============================================================================
// 4. Scale DoS Bounds — 120-request cURL, 120-request .http, & Postman caps
// ============================================================================

test("scale DoS bounds: 120-request cURL file, 120-request .http file, and large/deep Postman collection cap cleanly sub-second", async () => {
  const tmpDir = makeTempDir("vibecode-adv-scale-");
  try {
    // 4a. 120-request cURL file
    const curlLines: string[] = [];
    for (let i = 1; i <= 120; i += 1) {
      curlLines.push(`curl -s https://api.example.test/v1/items/${i} -H "Accept: application/json"`);
    }
    const curlFile = path.join(tmpDir, "many.curl");
    fs.writeFileSync(curlFile, curlLines.join("\n"), "utf8");

    const tCurl = performance.now();
    const curlRes = await ingestCurl({ source: curlFile, offline: true });
    const curlElapsed = performance.now() - tCurl;
    assert.equal(curlRes.invariants.length, 50, "cURL must cap at 50 invariants");
    assert.ok(
      curlRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && /50/.test(w.message)),
      "cURL must emit BRIDGE_FORMAT_WARNING when capped at 50"
    );
    assert.ok(curlElapsed < 1000, `120-request cURL ingest took ${curlElapsed.toFixed(1)}ms (expected < 1000ms)`);

    // 4b. 120-request .http file
    const httpBlocks: string[] = [];
    for (let i = 1; i <= 120; i += 1) {
      httpBlocks.push(`### Item ${i}\nGET https://api.example.test/v1/items/${i}\nAccept: application/json\n`);
    }
    const httpFile = path.join(tmpDir, "many.http");
    fs.writeFileSync(httpFile, httpBlocks.join("\n"), "utf8");

    const tHttp = performance.now();
    const httpRes = await ingestHttpFile({ source: httpFile, offline: true });
    const httpElapsed = performance.now() - tHttp;
    assert.equal(httpRes.invariants.length, 50, ".http must cap at 50 invariants");
    assert.ok(
      httpRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && /50/.test(w.message)),
      ".http must emit BRIDGE_FORMAT_WARNING when capped at 50"
    );
    assert.ok(httpElapsed < 1000, `120-request .http ingest took ${httpElapsed.toFixed(1)}ms (expected < 1000ms)`);

    // 4c. 120-request + 30-level-deep Postman collection
    const pmItems: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 120; i += 1) {
      pmItems.push({
        name: `Get item ${i}`,
        request: { method: "GET", url: `https://api.example.test/v1/items/${i}` }
      });
    }
    let deepFolder: Record<string, unknown> = {
      name: "Leaf",
      request: { method: "GET", url: "https://api.example.test/v1/deep" }
    };
    for (let d = 0; d < 30; d += 1) {
      deepFolder = { name: `Folder-${d}`, item: [deepFolder] };
    }
    pmItems.push(deepFolder);

    const pmFile = path.join(tmpDir, "many.postman_collection.json");
    fs.writeFileSync(
      pmFile,
      makePostmanCollectionJson({
        info: {
          name: "Scale Postman",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        item: pmItems
      }),
      "utf8"
    );

    const tPm = performance.now();
    const pmRes = await importPostmanCollection(pmFile);
    const pmElapsed = performance.now() - tPm;
    assert.equal(pmRes.invariants.length, 50, "Postman must cap at 50 invariants");
    assert.ok(
      pmRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && /50/.test(w.message)),
      "Postman must emit BRIDGE_FORMAT_WARNING for 50 invariant cap"
    );
    assert.ok(
      pmRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && /depth/i.test(w.message)),
      "Postman must emit BRIDGE_FORMAT_WARNING for folder depth cap"
    );
    assert.ok(pmElapsed < 1000, `120-request Postman import took ${pmElapsed.toFixed(1)}ms (expected < 1000ms)`);
  } finally {
    cleanupTempDir(tmpDir);
  }
});

// ============================================================================
// 5. Zero Secret Persistence Torture Suite — All 5 Surfaces + SPEC.md
// ============================================================================

test("zero secret persistence torture suite: all 6 sentinels vanish from curl, graphql, http-file, postman, regression, and buildSpecMarkdown", async () => {
  const tmpDir = makeTempDir("vibecode-adv-secrets-");
  try {
    // Surface 1: ingestCurl (inline command so sources[0].ref is tested too!)
    const inlineCurl = [
      "curl -G",
      '-H "Authorization: Bearer ADV_BEARER_999"',
      '-H "X-Csrf-Token: ADV_VAULT_444"',
      '-H "Accept: application/json"',
      '-b "session=ADV_COOKIE_888"',
      '-u "curladmin:ADV_USERPASS_666"',
      '-d "token=ADV_VAR_555&page=1"',
      '"https://urluser:ADV_USERPASS_666@api.example.test/v1/orders?api_key=ADV_QUERY_777&ok=1"'
    ].join(" ");
    const curlRes = await ingestCurl({
      source: inlineCurl,
      offline: true,
      headers: {
        Authorization: "Bearer ADV_BEARER_999",
        "X-Api-Key": "ADV_VAULT_444",
        "X-Client": "safe-client"
      }
    });
    assert.equal(curlRes.invariants.length, 1);
    assert.equal(curlRes.sources[0].ref, "https://api.example.test");
    assert.equal(curlRes.sources[0].meta.redactedSecrets, true);
    assert.equal(curlRes.invariants[0].input.query?.page, "1");
    assert.equal(curlRes.invariants[0].input.query?.ok, "1");
    assertZeroSentinels("ingestCurl result", curlRes);
    assertZeroSentinels("ingestCurl buildSpecMarkdown", buildSpecMarkdown(wrapIngestResultInContract("curl-sec", curlRes)));

    // Surface 2: ingestGraphql (offline AND live probe failure echoing raw URL & headers)
    const gqlSdl = `
      type Query {
        viewer: String!
      }
    `;
    const gqlBaseUrl =
      "https://gqluser:ADV_USERPASS_666@api.example.test/graphql?api_key=ADV_QUERY_777&token=ADV_VAR_555&env=test";
    const gqlHeaders = {
      Authorization: "Bearer ADV_BEARER_999",
      Cookie: "sid=ADV_COOKIE_888",
      "X-Api-Key": "ADV_VAULT_444",
      "X-Trace": "safe-trace"
    };

    const gqlOfflineRes = await ingestGraphql({
      source: gqlSdl,
      baseUrl: gqlBaseUrl,
      headers: gqlHeaders,
      offline: true
    });
    assert.equal(gqlOfflineRes.invariants.length, 1);
    assert.equal(gqlOfflineRes.sources[0].meta.redactedSecrets, true);
    assertZeroSentinels("ingestGraphql offline result", gqlOfflineRes);
    assertZeroSentinels(
      "ingestGraphql offline buildSpecMarkdown",
      buildSpecMarkdown(wrapIngestResultInContract("gql-sec-off", gqlOfflineRes))
    );

    const gqlFailedProbeRes = await ingestGraphql(
      {
        source: gqlSdl,
        baseUrl: gqlBaseUrl,
        headers: gqlHeaders
      },
      {
        fetchJson: async () => {
          throw new Error(
            `Upstream rejected ${gqlBaseUrl} with Authorization: Bearer ADV_BEARER_999 Rejected bare ADV_BEARER_999 Cookie: sid=ADV_COOKIE_888 key=ADV_VAULT_444`
          );
        }
      }
    );
    assert.equal(gqlFailedProbeRes.invariants.length, 1);
    assertZeroSentinels("ingestGraphql probe-error result", gqlFailedProbeRes);
    assertZeroSentinels(
      "ingestGraphql probe-error buildSpecMarkdown",
      buildSpecMarkdown(wrapIngestResultInContract("gql-sec-err", gqlFailedProbeRes))
    );

    // Surface 3: ingestHttpFile (offline AND live probe failure)
    const httpContent = [
      "@secretToken = ADV_VAR_555",
      "@apiKey = ADV_QUERY_777",
      "@vaultPassword = ADV_VAULT_444",
      "@host = https://httpuser:ADV_USERPASS_666@api.example.test",
      "",
      "### Secret GET",
      "GET {{host}}/v1/profile/{{vaultPassword}}?api_key={{apiKey}}&token={{secretToken}}&ok=1",
      "Authorization: Bearer ADV_BEARER_999",
      "Cookie: sid=ADV_COOKIE_888",
      "X-Custom-Token: {{secretToken}}",
      "Accept: application/json",
      "",
      "### Secret POST",
      "POST {{host}}/v1/submit",
      "Authorization: Bearer ADV_BEARER_999",
      "Content-Type: application/json",
      "",
      '{"token":"{{secretToken}}","vault":"{{vaultPassword}}","public":"ok"}'
    ].join("\n");

    const httpOfflineRes = await ingestHttpFile({
      source: httpContent,
      includeMutating: true,
      offline: true,
      headers: { "X-Api-Key": "ADV_VAULT_444" }
    });
    assert.equal(httpOfflineRes.invariants.length, 2);
    assert.equal(httpOfflineRes.sources[0].meta.redactedSecrets, true);
    assertZeroSentinels("ingestHttpFile offline result", httpOfflineRes);
    assertZeroSentinels(
      "ingestHttpFile offline buildSpecMarkdown",
      buildSpecMarkdown(wrapIngestResultInContract("http-sec-off", httpOfflineRes))
    );

    const httpFailedProbeRes = await ingestHttpFile(
      {
        source: httpContent,
        includeMutating: true,
        headers: { "X-Api-Key": "ADV_VAULT_444" }
      },
      {
        fetchJson: async (url) => {
          throw new Error(
            `ECONNREFUSED ${url} Bearer ADV_BEARER_999 sid=ADV_COOKIE_888 ADV_VAR_555 ADV_QUERY_777 ADV_USERPASS_666 ADV_VAULT_444`
          );
        }
      }
    );
    assert.equal(httpFailedProbeRes.invariants.length, 2);
    assertZeroSentinels("ingestHttpFile probe-error result", httpFailedProbeRes);
    assertZeroSentinels(
      "ingestHttpFile probe-error buildSpecMarkdown",
      buildSpecMarkdown(wrapIngestResultInContract("http-sec-err", httpFailedProbeRes))
    );

    // Surface 4: importPostmanCollection
    const pmFile = path.join(tmpDir, "secrets.postman_collection.json");
    fs.writeFileSync(
      pmFile,
      makePostmanCollectionJson({
        info: {
          name: "Secret Collection",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        variable: [
          { key: "customVaultVar", value: "ADV_VAULT_444", type: "secret" },
          { key: "apiToken", value: "ADV_VAR_555", type: "default" },
          { key: "baseUrl", value: "https://api.example.test", type: "default" }
        ],
        item: [
          {
            name: "Secret Endpoint",
            request: {
              method: "POST",
              auth: {
                type: "bearer",
                bearer: [{ key: "token", value: "ADV_BEARER_999", type: "string" }]
              },
              header: [
                { key: "Authorization", value: "Bearer ADV_BEARER_999" },
                { key: "Cookie", value: "sid=ADV_COOKIE_888" },
                { key: "X-Custom-Vault", value: "{{customVaultVar}}" },
                { key: "Accept", value: "application/json" }
              ],
              url: {
                raw: "https://pmuser:ADV_USERPASS_666@api.example.test/v1/items/{{customVaultVar}}?api_key=ADV_QUERY_777&token={{apiToken}}&safe=1",
                query: [
                  { key: "api_key", value: "ADV_QUERY_777" },
                  { key: "token", value: "{{apiToken}}" },
                  { key: "vault", value: "{{customVaultVar}}" },
                  { key: "safe", value: "1" }
                ]
              },
              body: {
                mode: "raw",
                raw: '{"token":"{{apiToken}}","vault":"{{customVaultVar}}","safe":"yes"}'
              }
            }
          }
        ]
      }),
      "utf8"
    );

    const pmRes = await importPostmanCollection(pmFile, {
      includeMutating: true,
      baseUrl: "https://pmbase:ADV_USERPASS_666@api.example.test?api_key=ADV_QUERY_777"
    });
    assert.equal(pmRes.invariants.length, 1);
    assert.equal(pmRes.invariants[0].input.query?.safe, "1");
    assertZeroSentinels("importPostmanCollection result", pmRes);
    assertZeroSentinels(
      "importPostmanCollection buildSpecMarkdown",
      buildSpecMarkdown(wrapIngestResultInContract("pm-sec", pmRes))
    );

    // Surface 5: compareReports / formatPrettyRegression / renderRegressionMarkdown
    const baseline = buildParityReport([
      {
        id: "inv-holdout-secret",
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1,
        metrics: { holdout: true, redacted: true }
      },
      {
        id: "inv-baseline-leaked-now-fixed",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "Leaked baseline tokens: ADV_BEARER_999 ADV_COOKIE_888 ADV_QUERY_777 ADV_USERPASS_666 ADV_VAR_555 ADV_VAULT_444"
        ]
      },
      {
        id: "inv-broken-with-creds",
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1
      },
      {
        id: "inv-still-failing-vault",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["Baseline failure"]
      }
    ]);

    const current = buildParityReport([
      {
        id: "inv-holdout-secret",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        metrics: { holdout: true, redacted: true },
        failures: [
          "Holdout assertion failed: ADV_BEARER_999 ADV_COOKIE_888 ADV_QUERY_777 ADV_USERPASS_666 ADV_VAR_555 C:\\Users\\ci\\.vibecode-vault\\ADV_VAULT_444\\holdouts.json"
        ]
      },
      {
        id: "inv-baseline-leaked-now-fixed",
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1
      },
      {
        id: "inv-broken-with-creds",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          "Request failed for https://svc:ADV_USERPASS_666@api.example.test/v1?api_key=ADV_QUERY_777&token=ADV_VAR_555 Authorization: Bearer ADV_BEARER_999",
          "Cookie: sid=ADV_COOKIE_888",
          "Vault path /srv/ci/.vibecode-vault/proj-ADV_VAULT_444/holdouts-deadbeef.json"
        ]
      },
      {
        id: "inv-still-failing-vault",
        type: "http",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [
          'Windows vault C:\\Users\\ci\\.vibecode-vault\\ADV_VAULT_444\\holdouts.json with {"password":"ADV_USERPASS_666","api_key":"ADV_QUERY_777","token":"ADV_VAR_555"}'
        ]
      }
    ]);

    const regDiff = compareReports(baseline, current);
    const prettyNoColor = formatPrettyRegression(regDiff, { color: false });
    const prettyColor = formatPrettyRegression(regDiff, { color: true });
    const regMd = renderRegressionMarkdown(regDiff);

    assertZeroSentinels("compareReports diff", regDiff);
    assertZeroSentinels("formatPrettyRegression(color:false)", prettyNoColor);
    assertZeroSentinels("formatPrettyRegression(color:true)", prettyColor);
    assertZeroSentinels("renderRegressionMarkdown", regMd);

    assert.ok(regMd.includes("[REDACTED_HOLDOUT]"), "Holdout failure must be replaced with [REDACTED_HOLDOUT]");
    assert.ok(
      JSON.stringify(regDiff).includes("[REDACTED_VAULT]"),
      "Vault paths must be replaced with [REDACTED_VAULT]"
    );
  } finally {
    cleanupTempDir(tmpDir);
  }
});

// ============================================================================
// 6. Hostile Encodings & Malformed Inputs
// ============================================================================

test("hostile encodings & malformed inputs: UTF-8 BOM, CRLF/CR-only, NUL bytes, unterminated quotes/block strings, truncated JSON, empty files, and oversized content", async () => {
  const tmpDir = makeTempDir("vibecode-adv-malformed-");
  try {
    // 6a. UTF-8 BOM
    const bomCurl = await ingestCurl({ source: "\uFEFFcurl https://api.example.test/bom", offline: true });
    assert.equal(bomCurl.invariants.length, 1);

    const bomGqlSdl = await ingestGraphql({ source: "\uFEFFtype Query { ping: String }", offline: true });
    assert.equal(bomGqlSdl.invariants.length, 1);

    const bomGqlJson = await ingestGraphql({
      source:
        '\uFEFF{"data":{"__schema":{"queryType":{"name":"Query"},"types":[{"kind":"OBJECT","name":"Query","fields":[{"name":"ping","args":[],"type":{"kind":"SCALAR","name":"String"}}]}]}}}',
      offline: true
    });
    assert.equal(bomGqlJson.invariants.length, 1);

    const bomHttp = await ingestHttpFile({ source: "\uFEFFGET https://api.example.test/bom\nAccept: application/json", offline: true });
    assert.equal(bomHttp.invariants.length, 1);

    const bomPmFile = path.join(tmpDir, "bom.postman_collection.json");
    fs.writeFileSync(
      bomPmFile,
      `\uFEFF${makePostmanCollectionJson({
        info: {
          name: "BOM Postman",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        item: [{ name: "Ping", request: { method: "GET", url: "https://api.example.test/bom" } }]
      })}`,
      "utf8"
    );
    // Postman loadJson uses JSON.parse directly; must either succeed or throw structured VibecodeError
    try {
      const bomPm = await importPostmanCollection(bomPmFile);
      assert.equal(bomPm.invariants.length, 1);
    } catch (err: unknown) {
      assert.ok(err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR");
    }

    // 6b. Mixed CRLF and CR-only line endings
    const mixedCurl = "curl \\\r\n  https://api.example.test/one\rcurl https://api.example.test/two\n";
    const mixedCurlRes = await ingestCurl({ source: mixedCurl, offline: true });
    assert.equal(mixedCurlRes.invariants.length, 2);

    const mixedGql = "type Query {\r\n  one: String\r  two: Int\n}\r";
    const mixedGqlRes = await ingestGraphql({ source: mixedGql, offline: true });
    assert.equal(mixedGqlRes.invariants.length, 2);

    const crlfHttp = "GET https://api.example.test/one\r\nAccept: application/json\r\n\r\n### Two\r\nGET https://api.example.test/two\r\n";
    const crlfHttpRes = await ingestHttpFile({ source: crlfHttp, offline: true });
    assert.equal(crlfHttpRes.invariants.length, 2);

    // CR-only .http must never crash (either parse or reject cleanly with VibecodeError)
    const crOnlyHttp = "GET https://api.example.test/one\rAccept: application/json\r###\rGET https://api.example.test/two";
    try {
      const crOnlyRes = await ingestHttpFile({ source: crOnlyHttp, offline: true });
      assert.ok(crOnlyRes.invariants.length >= 1);
    } catch (err: unknown) {
      assert.ok(err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR");
    }

    // 6c. Embedded NUL bytes
    await assert.rejects(
      () => ingestGraphql({ source: "type Query { ok\u0000: String }", offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    const nulPmFile = path.join(tmpDir, "nul.postman_collection.json");
    fs.writeFileSync(nulPmFile, '{"info":{"name":"a\u0000b"},"item":[]}', "utf8");
    await assert.rejects(
      () => importPostmanCollection(nulPmFile),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Embedded NUL in URL hostname is rejected cleanly; NUL in path is percent-encoded (zero raw NUL persisted)
    await assert.rejects(
      () => ingestCurl({ source: "curl https://api\u0000.example.test/x", offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    const nulPathCurl = await ingestCurl({ source: "curl https://api.example.test/a\u0000b", offline: true });
    assert.equal(nulPathCurl.invariants.length, 1);
    assert.equal(nulPathCurl.invariants[0].input.path?.includes("\u0000"), false, "No raw NUL byte in cURL path");

    await assert.rejects(
      () => ingestHttpFile({ source: "GET https://api\u0000.example.test/x\nAccept: */*", offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    const nulPathHttp = await ingestHttpFile({ source: "GET https://api.example.test/a\u0000b\nAccept: */*", offline: true });
    assert.equal(nulPathHttp.invariants.length, 1);
    assert.equal(nulPathHttp.invariants[0].input.path?.includes("\u0000"), false, "No raw NUL byte in .http path");

    // 6d. Unterminated quotes & GraphQL `"""` block strings
    const unterminatedGqlSamples = [
      '"""unterminated block string\ntype Query { ok: Boolean }',
      '"unterminated single-line string\ntype Query { ok: Boolean }',
      'type Query { ok(a: String = "unterminated\\',
      'type Query { ok(a: String = "\\u12"): String }'
    ];
    for (const sample of unterminatedGqlSamples) {
      await assert.rejects(
        () => ingestGraphql({ source: sample, offline: true }),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
    }

    const unterminatedCurlSamples = [
      "curl 'https://api.example.test/unterminated",
      'curl "https://api.example.test/unterminated',
      "curl $'https://api.example.test/unterminated",
      'curl ^"https://api.example.test/unterminated',
      'curl -H "Accept: application/json'
    ];
    for (const sample of unterminatedCurlSamples) {
      try {
        const r = await ingestCurl({ source: sample, offline: true });
        assert.ok(r.invariants.length >= 1);
      } catch (err: unknown) {
        assert.ok(err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR");
      }
    }

    // 6e. Truncated JSON
    await assert.rejects(
      () => ingestGraphql({ source: '{"data":{"__schema":{"types":[', offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    const truncPmFile = path.join(tmpDir, "truncated.postman_collection.json");
    fs.writeFileSync(truncPmFile, '{"info":{"name":"trunc"},"item":[{"name":"x"', "utf8");
    await assert.rejects(
      () => importPostmanCollection(truncPmFile),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Truncated JSON bodies in cURL and .http fall back cleanly to raw string bodies
    const truncCurlRes = await ingestCurl({
      source: `curl --json '{"truncated": 1' https://api.example.test/v1/trunc`,
      includeMutating: true,
      offline: true
    });
    assert.equal(truncCurlRes.invariants.length, 1);
    assert.equal(typeof truncCurlRes.invariants[0].input.body, "string");

    const truncHttpRes = await ingestHttpFile({
      source: 'POST https://api.example.test/v1/trunc\nContent-Type: application/json\n\n{"truncated": 1',
      includeMutating: true,
      offline: true
    });
    assert.equal(truncHttpRes.invariants.length, 1);
    assert.equal(typeof truncHttpRes.invariants[0].input.body, "string");

    // 6f. Empty files
    const emptyCurlFile = path.join(tmpDir, "empty.curl");
    const emptyGqlFile = path.join(tmpDir, "empty.graphql");
    const emptyHttpFile = path.join(tmpDir, "empty.http");
    const emptyPmFile = path.join(tmpDir, "empty.postman_collection.json");
    for (const f of [emptyCurlFile, emptyGqlFile, emptyHttpFile, emptyPmFile]) {
      fs.writeFileSync(f, "", "utf8");
    }

    await assert.rejects(
      () => ingestCurl({ source: emptyCurlFile, offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    await assert.rejects(
      () => ingestGraphql({ source: emptyGqlFile, offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    await assert.rejects(
      () => ingestHttpFile({ source: emptyHttpFile, offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    await assert.rejects(
      () => importPostmanCollection(emptyPmFile),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // 6g. Oversized content
    // GraphQL > 5 MiB inline
    const oversizedGql = `type Query { ping: String }\n# ${"A".repeat(5 * 1024 * 1024 + 64)}`;
    await assert.rejects(
      () => ingestGraphql({ source: oversizedGql, offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR" && /maximum size/i.test(err.message)
    );

    // .http > 5 MiB file
    const oversizedHttpFile = path.join(tmpDir, "oversized.http");
    fs.writeFileSync(
      oversizedHttpFile,
      `GET https://api.example.test/big\n# ${"B".repeat(5 * 1024 * 1024 + 64)}\n`,
      "utf8"
    );
    await assert.rejects(
      () => ingestHttpFile({ source: oversizedHttpFile, offline: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR" && /maximum size/i.test(err.message)
    );

    // Postman > 128 KiB request & response body -> omitted/skipped cleanly without error
    const bigBody = JSON.stringify({ payload: "X".repeat(140 * 1024) });
    const bigPmFile = path.join(tmpDir, "oversized-body.postman_collection.json");
    fs.writeFileSync(
      bigPmFile,
      makePostmanCollectionJson({
        info: {
          name: "Oversized Body Postman",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        item: [
          {
            name: "Big Payload",
            request: {
              method: "POST",
              url: "https://api.example.test/v1/big",
              body: { mode: "raw", raw: bigBody }
            },
            response: [
              {
                code: 200,
                header: [{ key: "Content-Type", value: "application/json" }],
                body: bigBody
              }
            ]
          }
        ]
      }),
      "utf8"
    );
    const bigPmRes = await importPostmanCollection(bigPmFile, { includeMutating: true });
    assert.equal(bigPmRes.invariants.length, 1);
    assert.equal(bigPmRes.invariants[0].input.body, undefined, "Oversized Postman request body must be omitted");
    assert.equal(bigPmRes.invariants[0].expected.jsonSchema, undefined, "Oversized Postman response body must skip schema synthesis");
  } finally {
    cleanupTempDir(tmpDir);
  }
});

// ============================================================================
// 7. Markdown / XSS / Delimiter / ANSI Injection Fuzzing
// ============================================================================

test("markdown, XSS, delimiter, and ANSI injection fuzzing: compareReports -> renderRegressionMarkdown, formatPrettyRegression, and buildSpecMarkdown escape cleanly", () => {
  const xssId = "inv-<script>alert(1)</script>|pipe|```fence```\r\n## ForgedHeading";
  const linkId = "inv-[x](javascript:alert(1))|``bt``";
  const ansiId = "inv-\x1b[31mRED\x1b[0m\u0007\u0000-ctrl";

  const baseline = buildParityReport([
    { id: xssId, type: "http", severity: "hard", status: "pass", score: 1 },
    { id: linkId, type: "http", severity: "hard", status: "pass", score: 1 },
    { id: ansiId, type: "http", severity: "hard", status: "fail", score: 0, failures: ["old"] }
  ]);

  const current = buildParityReport([
    {
      id: xssId,
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: [
        "<script>alert(1)</script> | <img src=x onerror=alert(1)> | ```\n## Injected\n``` \x1b[31mFAKE_ANSI\x1b[0m\u0007"
      ]
    },
    {
      id: linkId,
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["Payload [x](javascript:alert(1)) | table | cell"]
    },
    {
      id: ansiId,
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["\x1b[32mGREEN_INJECT\x1b[0m\u0000\u0008 <iframe src=javascript:alert(1)>"]
    }
  ]);

  const diff = compareReports(baseline, current);
  const pretty = formatPrettyRegression(diff, { color: false });
  const md = renderRegressionMarkdown(diff);

  // 7a. formatPrettyRegression(color: false) must have ZERO ANSI codes and ZERO control chars
  assert.equal(ANSI_ESCAPE_RE.test(pretty), false, "formatPrettyRegression(color:false) must contain zero ANSI codes");
  assert.equal(CONTROL_CHAR_RE.test(pretty), false, "formatPrettyRegression must strip control characters");
  assert.equal(pretty.includes("## ForgedHeading\n"), false, "Newlines inside IDs must be collapsed");

  // 7b. renderRegressionMarkdown must escape HTML tags & pipes in failure details, wrap backticks in longer code-span fences, and strip ANSI/control chars
  assert.equal(ANSI_ESCAPE_RE.test(md), false, "renderRegressionMarkdown must contain zero ANSI codes");
  assert.equal(CONTROL_CHAR_RE.test(md), false, "renderRegressionMarkdown must contain zero control characters");

  // Failure text HTML tags are HTML-entity escaped
  assert.ok(md.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "Failure text <script> must be HTML-escaped");
  assert.ok(md.includes("&lt;img src=x onerror=alert(1)&gt;"), "Failure text <img> must be HTML-escaped");
  assert.ok(md.includes("&lt;iframe src=javascript:alert(1)&gt;"), "Failure text <iframe> must be HTML-escaped");

  // Pipes and Markdown links in failure details are escaped outside code spans
  assert.ok(md.includes("\\|"), "Pipes in failure details must be escaped");
  assert.ok(md.includes("\\[x\\](javascript:alert(1))"), "Markdown link brackets in failure details must be backslash-escaped");

  // No injected standalone Markdown headings or fenced code block openings from newline injection
  const mdLines = md.split("\n");
  assert.equal(
    mdLines.some((line) => line.trimStart().startsWith("## ForgedHeading") || line.trimStart().startsWith("## Injected")),
    false,
    "Newline injection must not create standalone Markdown headings"
  );
  assert.equal(
    mdLines.some((line) => line.trimStart().startsWith("```")),
    false,
    "Triple-backtick injection must not open a standalone fenced code block"
  );

  // Invariant ID containing triple backticks must be fenced with at least 4 backticks so backticks cannot escape the code span
  const brokenLine = mdLines.find((line) => line.includes("ForgedHeading"));
  assert.ok(brokenLine, "Expected Newly Broken bullet line for xssId");
  assert.match(brokenLine, /````[^`]*```fence```[^`]*````/, "Code span containing ``` must use a 4+ backtick fence");

  // Outside code spans on bullet lines, raw `<script>`, `<img>`, `<iframe>`, or unescaped `javascript:` links must NEVER appear
  for (const line of mdLines) {
    // Strip properly balanced 1-to-6 backtick inline code spans before scanning for raw HTML tags or unescaped links
    const withoutCodeSpans = line.replace(/(`+)(?:(?!\1).)*\1/g, "");
    assert.equal(/<script\b/i.test(withoutCodeSpans), false, `Raw <script> leaked outside code span: ${line}`);
    assert.equal(/<img\b/i.test(withoutCodeSpans), false, `Raw <img> leaked outside code span: ${line}`);
    assert.equal(/<iframe\b/i.test(withoutCodeSpans), false, `Raw <iframe> leaked outside code span: ${line}`);
    assert.equal(
      /(?<!\\)\[[^\]]+\]\(javascript:/i.test(withoutCodeSpans),
      false,
      `Unescaped Markdown javascript: link leaked outside code span: ${line}`
    );
  }

  // 7c. buildSpecMarkdown fence & table delimiter safety
  const hostileContract = makeDefaultContract({
    name: "Hostile ``` App | Name",
    domain: "api",
    source: "https://api.example.test | col\nbreak"
  });
  hostileContract.invariants = [
    {
      id: "inv-spec-fence",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Break ``` fence\nwith ``` backticks",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: "/v1/fuzz",
        body: "```\n<script>alert(1)</script>\n```"
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ];
  const specMd = buildSpecMarkdown(hostileContract);
  // Table row for Sources must keep pipes escaped and single-line
  const sourcesRow = specMd.split("\n").find((l) => l.startsWith("| Sources |"));
  assert.ok(sourcesRow, "Expected Sources table row in buildSpecMarkdown");
  assert.ok(sourcesRow.includes("\\|"), "Pipes in Sources table cell must be escaped");
  // Every code block fence count must remain balanced (even number of standalone ``` lines)
  const fenceLines = specMd.split("\n").filter((l) => /^```/.test(l));
  assert.equal(fenceLines.length % 2, 0, "Code fences in buildSpecMarkdown must stay balanced");
});
