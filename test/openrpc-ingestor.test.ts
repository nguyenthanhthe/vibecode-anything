import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract, validateJsonSchema } from "../dist/core/schema.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { verifyContract } from "../dist/index.js";
import {
  ingestOpenRpc,
  isOpenRpcDoc,
  isOpenRpcText,
  parseOpenRpcSpec
} from "../dist/ingestors/openrpc.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 15, retryDelay: 200 } as const;

function startServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

test("isOpenRpcDoc and isOpenRpcText detect OpenRPC 1.x JSON/YAML and exclude sibling formats", () => {
  // Positive doc cases
  assert.equal(
    isOpenRpcDoc({
      openrpc: "1.2.6",
      info: { title: "Petstore RPC", version: "1.0.0" },
      methods: [{ name: "list_pets", params: [] }]
    }),
    true
  );
  assert.equal(
    isOpenRpcDoc({
      openrpc: "1.3.2",
      info: { title: "Math RPC", version: "1.0.0" },
      methods: []
    }),
    true
  );
  assert.equal(
    isOpenRpcDoc({
      openrpc: "1.0.0-rc.1",
      methods: []
    }),
    true
  );

  // Null-prototype and prototype-polluting JSON payloads
  const nullProtoDoc = Object.assign(Object.create(null) as Record<string, unknown>, {
    openrpc: "1.2.6",
    methods: [{ name: "ping", params: [] }]
  });
  assert.equal(isOpenRpcDoc(nullProtoDoc), true);
  const protoDoc = JSON.parse(
    '{"__proto__":{"isOpenRpcPolluted":true},"openrpc":"1.3.2","methods":[{"name":"ping","params":[]}]}'
  ) as unknown;
  assert.equal(isOpenRpcDoc(protoDoc), true);
  assert.equal(({} as Record<string, unknown>).isOpenRpcPolluted, undefined);

  // Positive text cases (JSON, YAML, UTF-8 BOM)
  const jsonSpec = JSON.stringify({
    openrpc: "1.2.6",
    info: { title: "JSON RPC", version: "1.0.0" },
    methods: [{ name: "health.ping", params: [] }]
  });
  assert.equal(isOpenRpcText(jsonSpec), true);
  assert.equal(isOpenRpcText(`\uFEFF${jsonSpec}`), true);

  const yamlSpec = [
    "\uFEFFopenrpc: '1.3.2'",
    "info:",
    "  title: YAML RPC",
    "  version: '1.0.0'",
    "methods:",
    "  - name: math.add",
    "    params: []"
  ].join("\n");
  assert.equal(isOpenRpcText(yamlSpec), true);

  // Negative doc cases: OpenAPI, Swagger, AsyncAPI, Postman, Insomnia, HAR, GraphQL, invalid versions
  assert.equal(isOpenRpcDoc(null), false);
  assert.equal(isOpenRpcDoc([]), false);
  assert.equal(isOpenRpcDoc("openrpc: 1.2.6"), false);
  assert.equal(isOpenRpcDoc({ openapi: "3.1.0", paths: { "/ping": {} } }), false);
  assert.equal(isOpenRpcDoc({ swagger: "2.0", paths: { "/ping": {} } }), false);
  assert.equal(isOpenRpcDoc({ openapi: "3.0.3", openrpc: "1.2.6", methods: [] }), false);
  assert.equal(isOpenRpcDoc({ asyncapi: "2.6.0", channels: {} }), false);
  assert.equal(isOpenRpcDoc({ asyncapi: "3.0.0", openrpc: "1.2.6", methods: [] }), false);
  assert.equal(
    isOpenRpcDoc({
      info: { name: "Postman", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
      item: []
    }),
    false
  );
  assert.equal(
    isOpenRpcDoc({ _type: "export", __export_format: 4, resources: [{ _type: "request" }] }),
    false
  );
  assert.equal(isOpenRpcDoc({ log: { version: "1.2", entries: [] } }), false);
  assert.equal(isOpenRpcDoc({ __schema: { types: [] } }), false);
  assert.equal(isOpenRpcDoc({ data: { __schema: { types: [] } } }), false);
  assert.equal(isOpenRpcDoc({ openrpc: "2.0.0", methods: [] }), false);
  assert.equal(isOpenRpcDoc({ openrpc: "0.9.0", methods: [] }), false);
  assert.equal(isOpenRpcDoc({ openrpc: 1.2, methods: [] }), false);
  assert.equal(isOpenRpcDoc({ openrpc: "1.2.6", info: { title: "Missing methods" } }), false);
  assert.equal(isOpenRpcDoc({ openrpc: "1.2.6", methods: {} }), false);

  // Negative text cases
  assert.equal(isOpenRpcText(""), false);
  assert.equal(isOpenRpcText("   \n\t "), false);
  assert.equal(isOpenRpcText("openapi: 3.0.3\ninfo:\n  title: API\npaths: {}"), false);
  assert.equal(isOpenRpcText("asyncapi: 2.6.0\ninfo:\n  title: Events\nchannels: {}"), false);
  assert.equal(isOpenRpcText("_type: export\n__export_format: 4\nresources: []"), false);
  assert.equal(isOpenRpcText("type Query { hello: String }"), false);
  assert.equal(isOpenRpcText("schema { query: Query }\ntype Query { ping: String }"), false);
  assert.equal(isOpenRpcText('{"data":{"__schema":{"types":[]}}}'), false);
  assert.equal(isOpenRpcText('{"openrpc":"1.2.6","methods":[]}\0'), false);
  assert.equal(
    isOpenRpcText(
      `{"openrpc":"1.2.6","info":{"title":"${"x".repeat(2 * 1024 * 1024 + 64)}"},"methods":[]}`
    ),
    false
  );
});

test("parseOpenRpcSpec parses OpenRPC 1.2 JSON and 1.3 YAML with by-name/by-position, $ref, oneOf, allOf, and errors", () => {
  const openRpcJson = JSON.stringify({
    openrpc: "1.2.6",
    info: {
      title: "Petstore JSON-RPC",
      version: "1.0.0"
    },
    servers: [
      {
        name: "Prod",
        url: "https://{env}.rpc.example.com/v2/jsonrpc",
        variables: {
          env: { default: "prod", enum: ["prod", "staging"] }
        }
      }
    ],
    methods: [
      {
        name: "pet.get",
        summary: "Retrieve a pet by ID",
        paramStructure: "by-name",
        params: [{ $ref: "#/components/contentDescriptors/PetId" }],
        result: { $ref: "#/components/contentDescriptors/PetResult" },
        errors: [
          { $ref: "#/components/errors/NotFound" },
          { code: -32602, message: "Invalid params" }
        ]
      },
      {
        name: "math.add",
        summary: "Add two numbers positionally",
        paramStructure: "by-position",
        params: [
          { name: "a", required: true, schema: { type: "number", example: 7 } },
          { name: "b", required: true, schema: { type: "number", example: 5 } }
        ],
        result: {
          name: "sum",
          schema: {
            oneOf: [{ type: "number" }, { type: "string" }]
          }
        }
      },
      {
        name: "pet.create",
        description: "Create a pet with default either paramStructure",
        params: [
          {
            name: "pet",
            required: true,
            schema: {
              allOf: [
                { $ref: "#/components/schemas/NamedEntity" },
                {
                  type: "object",
                  required: ["tag"],
                  properties: {
                    tag: { type: "string", enum: ["cat", "dog"] }
                  }
                }
              ]
            }
          }
        ],
        result: {
          name: "created",
          schema: { $ref: "#/components/schemas/Pet" }
        },
        examples: [
          {
            name: "createCat",
            params: [
              {
                name: "pet",
                value: { name: "Mittens", tag: "cat" }
              }
            ]
          }
        ]
      }
    ],
    components: {
      contentDescriptors: {
        PetId: {
          name: "petId",
          required: true,
          description: "Unique pet identifier",
          schema: { type: "integer", minimum: 10 }
        },
        PetResult: {
          name: "pet",
          schema: { $ref: "#/components/schemas/Pet" }
        }
      },
      schemas: {
        NamedEntity: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", example: "Fido" }
          }
        },
        Pet: {
          allOf: [
            { $ref: "#/components/schemas/NamedEntity" },
            {
              type: "object",
              required: ["id"],
              properties: {
                id: { type: "integer", minimum: 1 }
              }
            }
          ]
        }
      },
      errors: {
        NotFound: {
          code: 1001,
          message: "Pet not found"
        }
      }
    }
  });

  const parsed = parseOpenRpcSpec(`\uFEFF${openRpcJson}`);
  assert.equal(parsed.openrpc, "1.2.6");
  assert.equal(parsed.title, "Petstore JSON-RPC");
  assert.equal(parsed.baseUrl, "https://prod.rpc.example.com/v2/jsonrpc");
  assert.equal(parsed.endpointPath, "/v2/jsonrpc");
  assert.equal(parsed.methods.length, 3);
  assert.equal(parsed.warnings.length, 0);

  // pet.get (by-name, $ref contentDescriptor + $ref error)
  const petGet = parsed.methods[0];
  assert.equal(petGet.name, "pet.get");
  assert.equal(petGet.paramStructure, "by-name");
  assert.equal(petGet.params.length, 1);
  assert.equal(petGet.params[0].name, "petId");
  assert.equal(petGet.params[0].required, true);
  assert.equal(petGet.params[0].description, "Unique pet identifier");
  assert.deepEqual(petGet.sampleParams, { petId: 10 });
  assert.deepEqual(petGet.errorCodes, [1001, -32602]);
  assert.equal(petGet.resultSchema?.type, "object");
  assert.deepEqual(petGet.resultSchema?.required?.sort(), ["id", "name"]);

  // math.add (by-position, oneOf result)
  const mathAdd = parsed.methods[1];
  assert.equal(mathAdd.name, "math.add");
  assert.equal(mathAdd.paramStructure, "by-position");
  assert.deepEqual(mathAdd.sampleParams, [7, 5]);
  assert.ok(Array.isArray(mathAdd.resultSchema?.oneOf));
  assert.equal(mathAdd.resultSchema?.oneOf?.length, 2);

  // pet.create (default either, allOf + example pairing)
  const petCreate = parsed.methods[2];
  assert.equal(petCreate.name, "pet.create");
  assert.equal(petCreate.paramStructure, "either");
  assert.deepEqual(petCreate.sampleParams, { pet: { name: "Mittens", tag: "cat" } });

  // OpenRPC 1.3 YAML with relative server path
  const yamlSpec = [
    "openrpc: '1.3.2'",
    "info:",
    "  title: Ledger RPC",
    "  version: '2.0.0'",
    "servers:",
    "  - name: Local",
    "    url: /rpc/v1",
    "methods:",
    "  - name: ledger_balance",
    "    summary: Get account balance",
    "    paramStructure: by-position",
    "    params:",
    "      - $ref: '#/components/contentDescriptors/AccountId'",
    "    result:",
    "      name: balance",
    "      schema:",
    "        type: object",
    "        required: [amount, currency]",
    "        properties:",
    "          amount:",
    "            type: integer",
    "          currency:",
    "            type: string",
    "components:",
    "  contentDescriptors:",
    "    AccountId:",
    "      name: accountId",
    "      required: true",
    "      schema:",
    "        type: string",
    "        format: uuid"
  ].join("\n");

  const parsedYaml = parseOpenRpcSpec(yamlSpec);
  assert.equal(parsedYaml.openrpc, "1.3.2");
  assert.equal(parsedYaml.title, "Ledger RPC");
  assert.equal(parsedYaml.baseUrl, undefined);
  assert.equal(parsedYaml.endpointPath, "/rpc/v1");
  assert.equal(parsedYaml.methods.length, 1);
  assert.deepEqual(parsedYaml.methods[0].sampleParams, ["00000000-0000-4000-8000-000000000000"]);
});

test("handles cyclic $ref, $ref chains exceeding depth 12, external $ref blocking, and 100-method cap", () => {
  // Build a chain of 15 nested $refs (exceeds MAX_REF_DEPTH = 12) + a cyclic $ref + external $ref
  const schemas: Record<string, unknown> = {
    CycleA: {
      type: "object",
      properties: {
        next: { $ref: "#/components/schemas/CycleB" }
      }
    },
    CycleB: {
      type: "object",
      properties: {
        back: { $ref: "#/components/schemas/CycleA" }
      }
    },
    Deep0: { type: "string", example: "leaf" }
  };
  for (let i = 1; i <= 15; i += 1) {
    schemas[`Deep${i}`] = { $ref: `#/components/schemas/Deep${i - 1}` };
  }

  const methods: unknown[] = [
    {
      name: "cycle.test",
      params: [{ name: "node", required: true, schema: { $ref: "#/components/schemas/CycleA" } }],
      result: { name: "out", schema: { $ref: "#/components/schemas/CycleA" } }
    },
    {
      name: "deep.test",
      params: [{ name: "val", required: true, schema: { $ref: "#/components/schemas/Deep15" } }],
      result: { name: "out", schema: { $ref: "#/components/schemas/Deep15" } }
    },
    {
      name: "external.test",
      params: [{ name: "ext", required: false, schema: { $ref: "https://evil.internal/ssrf.json#/schema" } }],
      result: { name: "out", schema: { $ref: "file:///etc/passwd" } }
    }
  ];

  // Add 102 more methods to exceed MAX_METHODS = 100
  for (let i = 0; i < 102; i += 1) {
    methods.push({
      name: `bulk.op_${i}`,
      params: [],
      result: { name: "ok", schema: { type: "boolean" } }
    });
  }

  const parsed = parseOpenRpcSpec(
    JSON.stringify({
      openrpc: "1.3.2",
      info: { title: "Guard Rails", version: "1.0.0" },
      methods,
      components: { schemas }
    })
  );

  assert.equal(parsed.methods.length, 100);
  assert.ok(parsed.warnings.some((w) => /circular schema \$ref/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /max \$ref resolution depth \(12\) exceeded/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /skipped external schema \$ref/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /maximum of 100 methods/i.test(w)));
});

test("Cycle 31 security hardening: A1 schema type preservation, A2/A3 URL scrubbing, A4/A5 inline & JSON KV scrubbing, A6 error scrubbing, proto-pollution & CRLF", async () => {
  const syntheticSecrets = {
    serverUser: "rpcadmin",
    serverPass: "p@ss@MultiAt9876",
    serverQueryKey: "example_query_apikey_4321",
    serverFrag: "example_frag_secret_1111",
    wsUser: "wsuser",
    wsPass: "example_ws_pass_2222",
    protoRelUser: "reluser",
    protoRelPass: "example_rel_pass_3333",
    templatedTok: "example_templated_tok_4444",
    bearerTok: "fake_bearer_tok_1234",
    customAuthVal: "example_custom_scheme_5555",
    cookieVal: "example_cookie_sid_4242",
    setCookieVal: "example_setcookie_8888",
    hmacHex: "deadbeef0123456789abcdef01234567",
    stripeSynth: "example_stripe_secret_9876",
    passphraseVal: "example_passphrase_7777",
    sessionIdVal: "example_session_id_3333",
    csrfVal: "example_csrf_tok_6666",
    xsrfVal: "example_xsrf_tok_5555",
    optUser: "optadmin",
    optPass: "example_opt_pass_9999",
    optQueryTok: "example_opt_query_8765",
    optAuthTok: "example_opt_bearer_2468",
    optApiKey: "example_opt_xapikey_1357",
    smuggledTok: "example_smuggled_hdr_7531",
    stringifiedPass: "example_jsonstr_pass_6420"
  };

  const hostileJson = `{
    "__proto__": { "openRpcPollutedRoot": true },
    "constructor": { "prototype": { "openRpcPollutedCtor": true } },
    "openrpc": "1.3.2",
    "info": {
      "title": "Secure RPC Cookie: sid=${syntheticSecrets.cookieVal}; Path=/ Authorization: CustomScheme ${syntheticSecrets.customAuthVal}",
      "version": "1.0.0"
    },
    "servers": [
      {
        "name": "Primary",
        "url": "https://${syntheticSecrets.serverUser}:${syntheticSecrets.serverPass}@rpc.example.com/v1/jsonrpc?api_key=${syntheticSecrets.serverQueryKey}&net=main#${syntheticSecrets.serverFrag}"
      }
    ],
    "methods": [
      {
        "name": "auth.login",
        "summary": "Connect via wss://${syntheticSecrets.wsUser}:${syntheticSecrets.wsPass}@ws.example.com/rpc or //${syntheticSecrets.protoRelUser}:${syntheticSecrets.protoRelPass}@cdn.example.com/rpc or https://rpc.{env}.example.com/api?token=${syntheticSecrets.templatedTok} Set-Cookie: s=${syntheticSecrets.setCookieVal} X-Hub-Signature-256: sha256=${syntheticSecrets.hmacHex} X-API-Key: ${syntheticSecrets.stripeSynth} vault /srv/app/.vibecode-vault/keys.json",
        "paramStructure": "by-name",
        "params": [
          {
            "name": "__proto__",
            "required": false,
            "schema": { "type": "string" }
          },
          {
            "name": "apiKey",
            "required": true,
            "schema": { "type": "string", "format": "uuid", "minLength": 8, "example": "${syntheticSecrets.stripeSynth}" }
          },
          {
            "name": "passphrase",
            "required": true,
            "schema": { "type": "string", "default": "${syntheticSecrets.passphraseVal}" }
          },
          {
            "name": "sessionId",
            "required": false,
            "schema": { "type": "string", "example": "${syntheticSecrets.sessionIdVal}" }
          },
          {
            "name": "cookie",
            "required": false,
            "schema": { "type": "string", "example": "${syntheticSecrets.cookieVal}" }
          },
          {
            "name": "authorization",
            "required": false,
            "schema": { "type": "string", "example": "Bearer ${syntheticSecrets.bearerTok}" }
          },
          {
            "name": "hmac",
            "required": false,
            "schema": { "type": "string", "example": "sha256=${syntheticSecrets.hmacHex}" }
          },
          {
            "name": "signature",
            "required": false,
            "schema": { "type": "string", "example": "sha256=${syntheticSecrets.hmacHex}" }
          },
          {
            "name": "csrf",
            "required": false,
            "schema": { "type": "string", "example": "${syntheticSecrets.csrfVal}" }
          },
          {
            "name": "xsrf",
            "required": false,
            "schema": { "type": "string", "example": "${syntheticSecrets.xsrfVal}" }
          },
          {
            "name": "payloadNote",
            "required": false,
            "description": "Inline JSON {\\"passphrase\\": \\"${syntheticSecrets.passphraseVal}\\"}",
            "schema": {
              "type": "string",
              "example": "{\\"passphrase\\":\\"${syntheticSecrets.stringifiedPass}\\",\\"ok\\":true}"
            }
          }
        ],
        "result": {
          "name": "loginResult",
          "schema": {
            "type": "object",
            "required": ["sessionId", "apiKey", "ok"],
            "properties": {
              "sessionId": { "type": "string", "format": "uuid", "example": "${syntheticSecrets.sessionIdVal}" },
              "apiKey": { "type": "string", "minLength": 4, "default": "${syntheticSecrets.stripeSynth}" },
              "passphrase": { "type": "string", "const": "${syntheticSecrets.passphraseVal}" },
              "ok": { "type": "boolean" }
            }
          }
        }
      },
      {
        "name": "proto.ref",
        "params": [
          { "name": "bad", "schema": { "$ref": "#/components/__proto__/polluted" } }
        ],
        "result": { "name": "out", "schema": { "type": "boolean" } }
      }
    ],
    "components": {
      "__proto__": { "polluted": { "type": "string" } }
    }
  }`;

  const result = await ingestOpenRpc({
    source: hostileJson,
    baseUrl: `https://${syntheticSecrets.optUser}:${syntheticSecrets.optPass}@override.example.com/rpc?token=${syntheticSecrets.optQueryTok}`,
    headers: {
      "X-Client-Id": `cli-v1\r\nX-Smuggled: Bearer ${syntheticSecrets.smuggledTok}`,
      "Bad\r\nHeader": "should-drop",
      Authorization: `Bearer ${syntheticSecrets.optAuthTok}`,
      "X-API-Key": syntheticSecrets.optApiKey,
      Host: "evil.example.com"
    }
  });

  // 1. Prototype pollution never occurred (JSON & YAML)
  assert.equal(({} as Record<string, unknown>).openRpcPollutedRoot, undefined);
  assert.equal(({} as Record<string, unknown>).openRpcPollutedCtor, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "openRpcPollutedRoot"), false);

  const pollutedYaml = [
    "openrpc: '1.3.2'",
    "__proto__:",
    "  yamlOpenRpcPolluted: true",
    "info:",
    "  title: YAML Proto",
    "methods:",
    "  - name: safe.call",
    "    params:",
    "      - name: constructor",
    "        schema:",
    "          type: string",
    "      - name: ok",
    "        schema:",
    "          type: boolean",
    "    result:",
    "      name: res",
    "      schema:",
    "        type: boolean"
  ].join("\n");
  const parsedYaml = parseOpenRpcSpec(pollutedYaml);
  assert.equal(({} as Record<string, unknown>).yamlOpenRpcPolluted, undefined);
  assert.equal(parsedYaml.methods[0].params.length, 1);
  assert.equal(parsedYaml.methods[0].params[0].name, "ok");

  // 2. A1: Sensitive property names MUST preserve structural JSON Schema keywords (type, format, minLength, required)
  const loginInv = result.invariants[0];
  const envelope = loginInv.expected.jsonSchema!;
  const resultProps = (envelope.properties?.result as Record<string, unknown>)?.properties as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(resultProps.sessionId.type, "string");
  assert.equal(resultProps.sessionId.format, "uuid");
  assert.equal(resultProps.sessionId.example, undefined);
  assert.equal(resultProps.apiKey.type, "string");
  assert.equal(resultProps.apiKey.minLength, 4);
  assert.equal(resultProps.apiKey.default, undefined);
  assert.equal(resultProps.passphrase.type, "string");
  assert.equal(resultProps.passphrase.const, undefined);

  // Validate envelope schema actually works against a valid JSON-RPC response with UUID sessionId
  assert.deepEqual(
    validateJsonSchema(
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          sessionId: "00000000-0000-4000-8000-000000000000",
          apiKey: "abcd",
          ok: true
        }
      },
      envelope
    ),
    []
  );
  // And rejects non-UUID sessionId or wrong apiKey type
  assert.ok(
    validateJsonSchema(
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          sessionId: "not-a-uuid",
          apiKey: 12345,
          ok: true
        }
      },
      envelope
    ).length >= 2
  );

  // 3. Stringified JSON example scrubbed while preserving non-secret field
  const body = loginInv.input.body as { params: Record<string, unknown> };
  assert.equal(body.params.payloadNote, '{"passphrase":"[REDACTED]","ok":true}');
  assert.equal(body.params.apiKey, "[REDACTED]");
  assert.equal(body.params.passphrase, "[REDACTED]");
  assert.equal(body.params.sessionId, "[REDACTED]");
  assert.equal(body.params.cookie, "[REDACTED]");
  assert.equal(body.params.authorization, "[REDACTED]");
  assert.equal(body.params.hmac, "[REDACTED]");
  assert.equal(body.params.signature, "[REDACTED]");
  assert.equal(body.params.csrf, "[REDACTED]");
  assert.equal(body.params.xsrf, "[REDACTED]");
  assert.equal(Object.prototype.hasOwnProperty.call(body.params, "__proto__"), false);

  // 4. CRLF headers neutralized, Host & sensitive headers stripped, content-type preserved
  const headers = loginInv.input.headers || {};
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers["X-Client-Id"], "cli-v1");
  for (const [k, v] of Object.entries(headers)) {
    assert.equal(/[\r\n]/.test(k), false);
    assert.equal(/[\r\n]/.test(v), false);
    assert.equal(/host|authorization|x-api-key|smuggled|bad/i.test(k), false, `Unexpected header kept: ${k}`);
  }

  // 5. Base URL sanitized
  assert.equal(result.sources[0]?.meta.baseUrl, "https://override.example.com/rpc");
  assert.equal(result.sources[0]?.meta.redactedSecrets, true);

  // 6. Full contract + SPEC markdown leaks ZERO secrets or vault paths
  const contract = makeDefaultContract({ name: "openrpc-security-test", domain: "api", source: "inline" });
  contract.target.sources = result.sources;
  contract.invariants = result.invariants;
  contract.artifacts = result.artifacts;
  assert.equal(validateContract(contract).ok, true);

  const specMd = buildSpecMarkdown(contract);
  const combinedOutput = JSON.stringify(result) + "\n" + specMd;

  const forbiddenNeedles = [
    ".vibecode-vault",
    ...Object.values(syntheticSecrets)
  ];
  for (const needle of forbiddenNeedles) {
    assert.equal(
      combinedOutput.includes(needle),
      false,
      `Sensitive value leaked into ingest/SPEC output: ${needle}`
    );
  }

  // 7. A6: Error message scrubbing on malformed JSON, invalid version, and missing path with secrets
  let malformedErrMsg = "";
  try {
    parseOpenRpcSpec(`{"openrpc":"1.3.2","secret":"${syntheticSecrets.stripeSynth}", broken`);
  } catch (err: unknown) {
    assert.ok(err instanceof VibecodeError && err.code === "CONTRACT_INVALID");
    malformedErrMsg = err.message;
  }
  assert.equal(malformedErrMsg.includes(syntheticSecrets.stripeSynth), false);

  let versionErrMsg = "";
  try {
    parseOpenRpcSpec(
      JSON.stringify({
        openrpc: `2.0.0-Bearer ${syntheticSecrets.bearerTok}`,
        methods: []
      })
    );
  } catch (err: unknown) {
    assert.ok(err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT");
    versionErrMsg = err.message;
  }
  assert.equal(versionErrMsg.includes(syntheticSecrets.bearerTok), false);

  let missingPathErrMsg = "";
  try {
    await ingestOpenRpc({
      source: `missing-dir/https://u:${syntheticSecrets.optPass}@host/spec.json`
    });
  } catch (err: unknown) {
    assert.ok(err instanceof VibecodeError && err.code === "TARGET_MISSING");
    missingPathErrMsg = err.message;
  }
  assert.equal(missingPathErrMsg.includes(syntheticSecrets.optPass), false);
});

test("DoS & input bounds reject >2 MiB payloads, NUL bytes, directories, empty/missing files, malformed docs, and empty methods", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-openrpc-bounds-"));
  try {
    const oversizedInline = `{"openrpc":"1.3.2","info":{"title":"${"a".repeat(2 * 1024 * 1024 + 64)}"},"methods":[{"name":"ping","params":[]}]}`;
    assert.throws(
      () => parseOpenRpcSpec(oversizedInline),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestOpenRpc({ source: oversizedInline }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const oversizedFile = path.join(tmpDir, "oversized.json");
    fs.writeFileSync(oversizedFile, oversizedInline, "utf8");
    await assert.rejects(
      () => ingestOpenRpc({ source: oversizedFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    assert.throws(
      () => parseOpenRpcSpec('{"openrpc":"1.3.2","methods":[]}\0'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    const nulFile = path.join(tmpDir, "nul.json");
    fs.writeFileSync(nulFile, Buffer.from('{"openrpc":"1.3.2",\0"methods":[]}', "utf8"));
    await assert.rejects(
      () => ingestOpenRpc({ source: nulFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // Directory, missing file, empty file, empty source
    await assert.rejects(
      () => ingestOpenRpc({ source: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestOpenRpc({ source: path.join(tmpDir, "does-not-exist.openrpc.json") }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );
    const emptyFile = path.join(tmpDir, "empty.json");
    fs.writeFileSync(emptyFile, "", "utf8");
    await assert.rejects(
      () => ingestOpenRpc({ source: emptyFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestOpenRpc({ source: "   " }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Malformed YAML & JSON
    assert.throws(
      () => parseOpenRpcSpec("openrpc: '1.3.2'\n\tmethods:\n  - broken: ["),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseOpenRpcSpec('{"openrpc": "1.3.2", "methods": [ broken ]'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // Empty methods, unsupported version, OpenAPI doc
    assert.throws(
      () => parseOpenRpcSpec(JSON.stringify({ openrpc: "1.3.2", info: { title: "Empty" }, methods: [] })),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseOpenRpcSpec(JSON.stringify({ openrpc: "2.0.0", methods: [{ name: "ping", params: [] }] })),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
    assert.throws(
      () => parseOpenRpcSpec(JSON.stringify({ openapi: "3.1.0", paths: {} })),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("live JSON-RPC 2.0 verifyContract roundtrip: honest passes 100%, HTTP 200 error envelope and drifted result fail", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-openrpc-e2e-"));
  let honestServer: http.Server | null = null;
  let errorEnvelopeServer: http.Server | null = null;
  let bothResultAndErrorServer: http.Server | null = null;
  let driftedResultServer: http.Server | null = null;

  try {
    const specFile = path.join(tmpDir, "calc.openrpc.json");
    const specDoc = {
      openrpc: "1.3.2",
      info: { title: "Calculator RPC", version: "1.0.0" },
      servers: [{ name: "Default", url: "https://calc.example.com/jsonrpc" }],
      methods: [
        {
          name: "math.add",
          summary: "Sum two numbers by position",
          paramStructure: "by-position",
          params: [
            { name: "a", required: true, schema: { type: "number", example: 10 } },
            { name: "b", required: true, schema: { type: "number", example: 32 } }
          ],
          result: {
            name: "sum",
            schema: { type: "number" }
          }
        },
        {
          name: "user.get",
          summary: "Fetch user profile by name",
          paramStructure: "by-name",
          params: [{ $ref: "#/components/contentDescriptors/UserId" }],
          result: {
            name: "user",
            schema: { $ref: "#/components/schemas/User" }
          },
          errors: [{ $ref: "#/components/errors/UserNotFound" }]
        }
      ],
      components: {
        contentDescriptors: {
          UserId: {
            name: "userId",
            required: true,
            schema: { type: "string", example: "usr-42" }
          }
        },
        schemas: {
          User: {
            type: "object",
            required: ["id", "name", "active"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              active: { type: "boolean" }
            }
          }
        },
        errors: {
          UserNotFound: { code: -32001, message: "User not found" }
        }
      }
    };
    fs.writeFileSync(specFile, JSON.stringify(specDoc, null, 2), "utf8");

    const observed: Array<{
      method: string;
      path: string;
      contentType?: string;
      body: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    }> = [];

    // 1. Honest JSON-RPC 2.0 server
    const honest = await startServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const raw = await readRawBody(req);
      const body = (raw ? JSON.parse(raw) : {}) as {
        jsonrpc?: unknown;
        id?: unknown;
        method?: unknown;
        params?: unknown;
      };
      observed.push({
        method: req.method || "",
        path: url.pathname,
        contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
        body
      });

      if (req.method !== "POST" || url.pathname !== "/jsonrpc" || body.jsonrpc !== "2.0") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32600, message: "Invalid Request" } }));
        return;
      }

      if (body.method === "math.add" && Array.isArray(body.params)) {
        const [a, b] = body.params as [number, number];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: a + b }));
        return;
      }

      if (body.method === "user.get" && body.params && typeof body.params === "object" && !Array.isArray(body.params)) {
        const params = body.params as { userId?: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { id: params.userId, name: "Ada Lovelace", active: true }
          })
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }));
    });
    honestServer = honest.server;

    const ingested = await ingestOpenRpc({
      source: specFile,
      baseUrl: honest.baseUrl
    });

    assert.equal(ingested.domain, "api");
    assert.equal(ingested.sources[0]?.kind, "openrpc");
    assert.equal(ingested.invariants.length, 2);

    const contract = makeDefaultContract({ name: "calc-rpc", domain: "api", source: specFile });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const goodReport = await verifyContract(contract, { target: honest.baseUrl });
    assert.equal(goodReport.gate.passed, true, `Expected 100% pass, got: ${JSON.stringify(goodReport.results)}`);
    assert.equal(goodReport.parity, 1);
    assert.equal(goodReport.hard.passed, 2);
    assert.equal(goodReport.hard.total, 2);

    // Verify exact JSON-RPC 2.0 wire format received by server
    assert.equal(observed.length, 2);
    assert.equal(observed[0].method, "POST");
    assert.equal(observed[0].path, "/jsonrpc");
    assert.equal(observed[0].contentType, "application/json");
    assert.deepEqual(observed[0].body, { jsonrpc: "2.0", id: 1, method: "math.add", params: [10, 32] });
    assert.deepEqual(observed[1].body, { jsonrpc: "2.0", id: 2, method: "user.get", params: { userId: "usr-42" } });

    // 2. HTTP 200 JSON-RPC { error: ... } MUST FAIL automatically
    const errSrv = await startServer(async (req, res) => {
      const raw = await readRawBody(req);
      const body = (raw ? JSON.parse(raw) : {}) as { id?: unknown };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          error: { code: -32601, message: "Method not found" }
        })
      );
    });
    errorEnvelopeServer = errSrv.server;

    const errorReport = await verifyContract(contract, { target: errSrv.baseUrl });
    assert.equal(errorReport.gate.passed, false);
    assert.equal(errorReport.hard.failed, 2);

    // 3. HTTP 200 returning BOTH result AND error MUST ALSO FAIL (error: { not: {} })
    const bothSrv = await startServer(async (req, res) => {
      const raw = await readRawBody(req);
      const body = (raw ? JSON.parse(raw) : {}) as { id?: unknown; method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: body.method === "math.add" ? 42 : { id: "usr-42", name: "Ada", active: true },
          error: { code: -32000, message: "Unexpected dual envelope" }
        })
      );
    });
    bothResultAndErrorServer = bothSrv.server;

    const bothReport = await verifyContract(contract, { target: bothSrv.baseUrl });
    assert.equal(bothReport.gate.passed, false);
    assert.equal(bothReport.hard.failed, 2);

    // 4. HTTP 200 with drifted result schema MUST FAIL
    const driftSrv = await startServer(async (req, res) => {
      const raw = await readRawBody(req);
      const body = (raw ? JSON.parse(raw) : {}) as { id?: unknown; method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "math.add") {
        // Wrong type: string instead of number
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "forty-two" }));
        return;
      }
      // Missing required "active" boolean field
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { id: "usr-42", name: "Ada" } }));
    });
    driftedResultServer = driftSrv.server;

    const driftReport = await verifyContract(contract, { target: driftSrv.baseUrl });
    assert.equal(driftReport.gate.passed, false);
    assert.equal(driftReport.hard.failed, 2);
  } finally {
    if (honestServer) await stopServer(honestServer);
    if (errorEnvelopeServer) await stopServer(errorEnvelopeServer);
    if (bothResultAndErrorServer) await stopServer(bothResultAndErrorServer);
    if (driftedResultServer) await stopServer(driftedResultServer);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
