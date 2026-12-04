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
  ingestAsyncApi,
  isAsyncApiDoc,
  isAsyncApiText,
  parseAsyncApiSpec
} from "../dist/ingestors/asyncapi.js";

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

test("isAsyncApiDoc and isAsyncApiText accurately detect AsyncAPI 2.x/3.0 and reject sibling formats", () => {
  // Positive doc cases
  assert.equal(
    isAsyncApiDoc({
      asyncapi: "2.6.0",
      info: { title: "Events", version: "1.0.0" },
      channels: { "webhooks/orders": {} }
    }),
    true
  );
  assert.equal(
    isAsyncApiDoc({
      asyncapi: "3.0.0",
      info: { title: "Billing", version: "2.0.0" },
      channels: { invoicePaid: { address: "/webhooks/invoices/paid" } },
      operations: { sendInvoice: { action: "send", channel: { $ref: "#/channels/invoicePaid" } } }
    }),
    true
  );
  assert.equal(
    isAsyncApiDoc({
      asyncapi: "3.0.0",
      operations: { op1: { action: "receive" } }
    }),
    true
  );

  // Null-prototype object and JSON.parse prototype-polluting payload
  const nullProtoDoc = Object.assign(Object.create(null) as Record<string, unknown>, {
    asyncapi: "2.6.0",
    channels: { "webhooks/ok": {} }
  });
  assert.equal(isAsyncApiDoc(nullProtoDoc), true);
  const protoDoc = JSON.parse(
    '{"__proto__":{"isAsyncApiDocPolluted":true},"asyncapi":"2.6.0","channels":{"webhooks/ok":{}}}'
  ) as unknown;
  assert.equal(isAsyncApiDoc(protoDoc), true);
  assert.equal(({} as Record<string, unknown>).isAsyncApiDocPolluted, undefined);

  // Positive text cases (YAML, JSON, UTF-8 BOM)
  const yamlSpec = [
    "\uFEFFasyncapi: '2.6.0'",
    "info:",
    "  title: Webhook Demo",
    "  version: '1.0.0'",
    "channels:",
    "  webhooks/ping:",
    "    publish:",
    "      message:",
    "        payload:",
    "          type: object"
  ].join("\n");
  assert.equal(isAsyncApiText(yamlSpec), true);

  const jsonSpec = JSON.stringify({
    asyncapi: "3.0.0",
    info: { title: "JSON Spec", version: "1.0.0" },
    channels: { ping: { address: "/hooks/ping" } }
  });
  assert.equal(isAsyncApiText(`\uFEFF${jsonSpec}`), true);

  // Negative doc cases (OpenAPI, Swagger, Insomnia, Postman, HAR, AsyncAPI 1.x, plain JSON)
  assert.equal(isAsyncApiDoc(null), false);
  assert.equal(isAsyncApiDoc([]), false);
  assert.equal(isAsyncApiDoc("asyncapi: 2.6.0"), false);
  assert.equal(isAsyncApiDoc({ openapi: "3.1.0", paths: { "/health": {} } }), false);
  assert.equal(isAsyncApiDoc({ swagger: "2.0", paths: { "/health": {} } }), false);
  assert.equal(isAsyncApiDoc({ openapi: "3.0.3", asyncapi: "2.6.0", channels: {} }), false);
  assert.equal(
    isAsyncApiDoc({ _type: "export", __export_format: 4, resources: [{ _type: "request" }] }),
    false
  );
  assert.equal(
    isAsyncApiDoc({
      info: { name: "Postman", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
      item: []
    }),
    false
  );
  assert.equal(isAsyncApiDoc({ log: { version: "1.2", entries: [] } }), false);
  assert.equal(isAsyncApiDoc({ asyncapi: "1.2.0", topics: {} }), false);
  assert.equal(isAsyncApiDoc({ asyncapi: "2.6.0", info: { title: "Missing channels" } }), false);
  assert.equal(isAsyncApiDoc({ hello: "world" }), false);

  // Negative text cases
  assert.equal(isAsyncApiText(""), false);
  assert.equal(isAsyncApiText("   \n\t "), false);
  assert.equal(isAsyncApiText("openapi: 3.0.3\ninfo:\n  title: API\npaths:\n  /ping:\n    get: {}"), false);
  assert.equal(isAsyncApiText("_type: export\n__export_format: 4\nresources: []"), false);
  assert.equal(isAsyncApiText("type Query { hello: String }"), false);
  assert.equal(isAsyncApiText('{"hello":"world"}'), false);
  assert.equal(isAsyncApiText("asyncapi: 2.6.0\0\nchannels: {}"), false);
  assert.equal(isAsyncApiText(`asyncapi: 2.6.0\nchannels:\n  a:\n    description: "${"x".repeat(2 * 1024 * 1024 + 64)}"`), false);
});

test("parseAsyncApiSpec parses AsyncAPI 2.6 YAML with publish/subscribe, $ref schemas, params, oneOf, and sample synthesis", () => {
  const yaml = [
    "\uFEFFasyncapi: '2.6.0'",
    "info:",
    "  title: Commerce Webhooks",
    "  version: '1.2.0'",
    "defaultContentType: application/json",
    "servers:",
    "  prod:",
    "    url: https://hooks.{env}.example.com/v1",
    "    protocol: https",
    "    variables:",
    "      env:",
    "        default: prod",
    "channels:",
    "  webhooks/orders/{tenant}:",
    "    description: Order lifecycle webhook",
    "    parameters:",
    "      tenant:",
    "        schema:",
    "          type: string",
    "          example: acme",
    "    publish:",
    "      operationId: onOrderCreated",
    "      summary: Notify order creation",
    "      bindings:",
    "        http:",
    "          method: POST",
    "          statusCode: 202",
    "      x-ack:",
    "        schema:",
    "          $ref: '#/components/schemas/Ack'",
    "      message:",
    "        $ref: '#/components/messages/OrderCreated'",
    "    subscribe:",
    "      operationId: onOrderCancelled",
    "      summary: Receive order cancellation",
    "      bindings:",
    "        http:",
    "          method: PUT",
    "      message:",
    "        oneOf:",
    "          - $ref: '#/components/messages/OrderCancelled'",
    "          - name: OrderRefunded",
    "            payload:",
    "              type: object",
    "              required: [orderId, refunded]",
    "              properties:",
    "                orderId:",
    "                  type: string",
    "                  format: uuid",
    "                refunded:",
    "                  type: boolean",
    "components:",
    "  messages:",
    "    OrderCreated:",
    "      name: OrderCreated",
    "      headers:",
    "        type: object",
    "        properties:",
    "          x-event-type:",
    "            type: string",
    "            const: order.created",
    "      payload:",
    "        $ref: '#/components/schemas/OrderPayload'",
    "    OrderCancelled:",
    "      name: OrderCancelled",
    "      payload:",
    "        type: object",
    "        required: [orderId, reason]",
    "        properties:",
    "          orderId:",
    "            type: string",
    "            example: ord-99",
    "          reason:",
    "            type: string",
    "            enum: [customer_request, timeout]",
    "  schemas:",
    "    OrderPayload:",
    "      type: object",
    "      required: [orderId, amount, items]",
    "      properties:",
    "        orderId:",
    "          type: string",
    "          example: ord-42",
    "        amount:",
    "          type: number",
    "          example: 49.95",
    "        items:",
    "          type: array",
    "          items:",
    "            $ref: '#/components/schemas/LineItem'",
    "    LineItem:",
    "      type: object",
    "      required: [sku, qty]",
    "      properties:",
    "        sku:",
    "          type: string",
    "          example: SKU-1",
    "        qty:",
    "          type: integer",
    "          minimum: 2",
    "    Ack:",
    "      type: object",
    "      required: [accepted]",
    "      properties:",
    "        accepted:",
    "          type: boolean"
  ].join("\n");

  const parsed = parseAsyncApiSpec(yaml);
  assert.equal(parsed.version, "2.6.0");
  assert.equal(parsed.title, "Commerce Webhooks");
  assert.equal(parsed.baseUrl, "https://hooks.prod.example.com/v1");
  assert.equal(parsed.channels.length, 3);

  const created = parsed.channels[0];
  assert.equal(created.direction, "publish");
  assert.equal(created.operationId, "onOrderCreated");
  assert.equal(created.method, "POST");
  assert.equal(created.path, "/webhooks/orders/acme");
  assert.equal(created.expectedStatus, 202);
  assert.equal(created.headers["x-event-type"], "order.created");
  assert.equal(created.headers["content-type"], "application/json");
  assert.deepEqual(created.samplePayload, {
    orderId: "ord-42",
    amount: 49.95,
    items: [{ sku: "SKU-1", qty: 2 }]
  });
  assert.ok(created.payloadSchema);
  assert.deepEqual(validateJsonSchema(created.samplePayload, created.payloadSchema, "$"), []);
  assert.ok(created.responseSchema);
  assert.deepEqual(validateJsonSchema({ accepted: true }, created.responseSchema, "$"), []);

  const cancelled = parsed.channels[1];
  assert.equal(cancelled.direction, "subscribe");
  assert.equal(cancelled.method, "PUT");
  assert.deepEqual(cancelled.samplePayload, { orderId: "ord-99", reason: "customer_request" });

  const refunded = parsed.channels[2];
  assert.equal(refunded.direction, "subscribe");
  assert.equal(refunded.method, "PUT");
  assert.deepEqual(refunded.samplePayload, {
    orderId: "00000000-0000-4000-8000-000000000000",
    refunded: true
  });
});

test("parseAsyncApiSpec parses AsyncAPI 3.0 JSON with operations, channels, components, reply schema, and multi-format payload", () => {
  const doc = {
    asyncapi: "3.0.0",
    info: { title: "Billing Events", version: "3.0.0" },
    defaultContentType: "application/json",
    servers: {
      prod: {
        host: "billing.example.com:8443",
        pathname: "/api",
        protocol: "https"
      }
    },
    channels: {
      invoicePaid: {
        address: "/webhooks/invoices/{region}/paid",
        parameters: {
          region: {
            default: "us-east"
          }
        },
        messages: {
          invoicePaidEvent: {
            $ref: "#/components/messages/InvoicePaid"
          }
        }
      },
      invoiceAck: {
        address: "/webhooks/invoices/ack",
        messages: {
          ackMsg: {
            $ref: "#/components/messages/AckMessage"
          }
        }
      }
    },
    operations: {
      sendInvoicePaid: {
        action: "send",
        channel: { $ref: "#/channels/invoicePaid" },
        summary: "Dispatch paid invoice webhook",
        messages: [{ $ref: "#/channels/invoicePaid/messages/invoicePaidEvent" }],
        reply: {
          channel: { $ref: "#/channels/invoiceAck" },
          messages: [{ $ref: "#/components/messages/AckMessage" }]
        }
      },
      receiveDispute: {
        action: "receive",
        channel: {
          address: "/webhooks/disputes",
          messages: {
            disputeEvent: {
              payload: {
                schemaFormat: "application/vnd.aai.asyncapi+json;version=3.0.0",
                schema: {
                  type: "object",
                  required: ["disputeId", "email"],
                  properties: {
                    disputeId: { type: "string", example: "dsp-7" },
                    email: { type: "string", format: "email" }
                  }
                }
              }
            }
          }
        },
        bindings: {
          http: { method: "PATCH", statusCode: 200 }
        }
      }
    },
    components: {
      messages: {
        InvoicePaid: {
          name: "InvoicePaid",
          headers: {
            type: "object",
            properties: {
              "x-webhook-version": { type: "string", const: "2026-01" }
            }
          },
          payload: { $ref: "#/components/schemas/InvoicePayload" }
        },
        AckMessage: {
          name: "AckMessage",
          payload: { $ref: "#/components/schemas/AckSchema" }
        }
      },
      schemas: {
        InvoicePayload: {
          allOf: [
            {
              type: "object",
              required: ["invoiceId"],
              properties: { invoiceId: { type: "string", example: "inv-500" } }
            },
            {
              type: "object",
              required: ["paidAt"],
              properties: { paidAt: { type: "string", format: "date-time" } }
            }
          ]
        },
        AckSchema: {
          type: "object",
          required: ["received", "id"],
          properties: {
            received: { type: "boolean" },
            id: { type: "string" }
          }
        }
      }
    }
  };

  const parsed = parseAsyncApiSpec(JSON.stringify(doc));
  assert.equal(parsed.version, "3.0.0");
  assert.equal(parsed.title, "Billing Events");
  assert.equal(parsed.baseUrl, "https://billing.example.com:8443/api");
  assert.equal(parsed.channels.length, 2);

  const invPaid = parsed.channels[0];
  assert.equal(invPaid.operationId, "sendInvoicePaid");
  assert.equal(invPaid.direction, "send");
  assert.equal(invPaid.method, "POST");
  assert.equal(invPaid.path, "/webhooks/invoices/us-east/paid");
  assert.equal(invPaid.headers["x-webhook-version"], "2026-01");
  assert.equal(invPaid.expectedStatus, 200);
  assert.deepEqual(invPaid.samplePayload, {
    invoiceId: "inv-500",
    paidAt: "2026-01-01T00:00:00Z"
  });
  assert.ok(invPaid.responseSchema);
  assert.deepEqual(validateJsonSchema({ received: true, id: "ok-1" }, invPaid.responseSchema, "$"), []);

  const dispute = parsed.channels[1];
  assert.equal(dispute.operationId, "receiveDispute");
  assert.equal(dispute.direction, "receive");
  assert.equal(dispute.method, "PATCH");
  assert.equal(dispute.path, "/webhooks/disputes");
  assert.equal(dispute.expectedStatus, 200);
  assert.deepEqual(dispute.samplePayload, {
    disputeId: "dsp-7",
    email: "webhook@example.com"
  });
});

test("recursive/cyclic $ref and depth > 12 chains terminate cleanly without infinite loops or stack overflow", () => {
  // Build a 16-level deep $ref chain plus a direct self-cycle and mutual A <-> B cycle
  const schemas: Record<string, unknown> = {
    SelfNode: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", example: "node-1" },
        next: { $ref: "#/components/schemas/SelfNode" }
      }
    },
    MutualA: {
      type: "object",
      properties: {
        name: { type: "string", example: "alpha" },
        b: { $ref: "#/components/schemas/MutualB" }
      }
    },
    MutualB: {
      type: "object",
      properties: {
        a: { $ref: "#/components/schemas/MutualA" }
      }
    }
  };

  for (let i = 0; i < 16; i += 1) {
    schemas[`Depth${i}`] =
      i < 15
        ? { $ref: `#/components/schemas/Depth${i + 1}` }
        : { type: "object", properties: { leaf: { type: "string", example: "deep-leaf" } } };
  }

  const doc = {
    asyncapi: "2.6.0",
    info: { title: "Cyclic & Deep Refs", version: "1.0.0" },
    channels: {
      "webhooks/cyclic": {
        publish: {
          operationId: "cyclicEvent",
          message: { payload: { $ref: "#/components/schemas/SelfNode" } }
        }
      },
      "webhooks/mutual": {
        publish: {
          operationId: "mutualEvent",
          message: { payload: { $ref: "#/components/schemas/MutualA" } }
        }
      },
      "webhooks/deep": {
        publish: {
          operationId: "deepChainEvent",
          message: { payload: { $ref: "#/components/schemas/Depth0" } }
        }
      }
    },
    components: { schemas }
  };

  const parsed = parseAsyncApiSpec(JSON.stringify(doc));
  assert.equal(parsed.channels.length, 3);
  assert.ok(parsed.warnings.some((w) => /Circular/i.test(w)), `Expected circular warning, got: ${JSON.stringify(parsed.warnings)}`);
  assert.ok(parsed.warnings.some((w) => /Max \$ref resolution depth \(12\)/i.test(w)), `Expected depth warning, got: ${JSON.stringify(parsed.warnings)}`);

  // Ensure all outputs are acyclic and JSON-serializable
  const jsonOut = JSON.stringify(parsed);
  assert.ok(jsonOut.length > 0);
  assert.equal((parsed.channels[0].samplePayload as Record<string, unknown>).id, "node-1");
  assert.equal((parsed.channels[1].samplePayload as Record<string, unknown>).name, "alpha");
});

test("security hardening blocks prototype pollution, CRLF header smuggling, and scrubs HMAC/Bearer/URL/vault secrets", async () => {
  const pollutedJson = `{
    "__proto__": { "asyncApiPollutedRoot": true },
    "constructor": { "prototype": { "asyncApiPollutedCtor": true } },
    "asyncapi": "2.6.0",
    "info": {
      "title": "Secret Hook using /home/runner/.vibecode-vault/hmac.key and WEBHOOK_SECRET=whsec_superSecretVal999",
      "version": "1.0.0"
    },
    "servers": {
      "prod": {
        "url": "https://hookuser:MegaSecretPass888@hooks.example.com/v1?api_key=QueryKey777&hmac=HmacQuery666#FragmentSecret555",
        "protocol": "https"
      }
    },
    "channels": {
      "__proto__": { "publish": { "operationId": "evilProto" } },
      "constructor": { "publish": { "operationId": "evilCtor" } },
      "webhooks/payments": {
        "publish": {
          "operationId": "paymentEvent",
          "summary": "Delivered with Bearer TopSecretBearer444 and C:\\\\Users\\\\dev\\\\.vibecode-vault\\\\signing.pem",
          "message": {
            "headers": {
              "type": "object",
              "properties": {
                "__proto__": { "type": "string", "const": "bad" },
                "x-event-name": { "type": "string", "const": "payment.succeeded\\r\\nX-Smuggled: injected\\r\\nAuthorization: Bearer SmuggledTok333" },
                "X-Bad\\r\\nInjected": { "type": "string", "const": "evil" },
                "Authorization": { "type": "string", "const": "Bearer HeaderBearer222" },
                "Cookie": { "type": "string", "const": "sid=CookieSecret111" },
                "X-API-Key": { "type": "string", "const": "ApiKeySecret000" },
                "X-Hub-Signature-256": { "type": "string", "const": "sha256=abcdef0123456789abcdef0123456789" },
                "X-Signature": { "type": "string", "const": "t=1700000000,v1=0123456789abcdef0123456789abcdef" }
              }
            },
            "payload": {
              "type": "object",
              "required": ["paymentId", "webhookSecret"],
              "properties": {
                "__proto__": { "type": "string", "example": "pollute" },
                "paymentId": { "type": "string", "example": "pay-101" },
                "webhookSecret": { "type": "string", "example": "whsec_BodySecretVal123" },
                "apiKey": { "type": "string", "default": "sk_live_BodyKey456" },
                "notes": { "type": "string", "example": "Loaded from /etc/app/.vibecode-vault/key.json" }
              }
            }
          }
        }
      },
      "webhooks/proto-ref": {
        "publish": {
          "operationId": "protoRefCheck",
          "message": {
            "payload": { "$ref": "#/components/__proto__/polluted" }
          }
        }
      }
    },
    "components": {
      "__proto__": { "polluted": { "type": "string" } }
    }
  }`;

  const result = await ingestAsyncApi({
    source: pollutedJson,
    baseUrl: "https://optuser:OptSecretPass999@override.example.com/hooks?token=OptQueryTok888#OptHash777",
    headers: {
      "X-Safe-Header": "clean-val\r\nX-Evil: smuggled",
      "X-Webhook-Secret": "whsec_GlobalOptionSecret555",
      Authorization: "Bearer GlobalBearerSecret444"
    }
  });

  // 1. Prototype pollution never occurred (JSON & YAML)
  assert.equal(({} as Record<string, unknown>).asyncApiPollutedRoot, undefined);
  assert.equal(({} as Record<string, unknown>).asyncApiPollutedCtor, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "asyncApiPollutedRoot"), false);

  const pollutedYaml = [
    "asyncapi: '2.6.0'",
    "__proto__:",
    "  yamlPolluted: true",
    "info:",
    "  title: YAML Proto Test",
    "channels:",
    "  __proto__:",
    "    publish:",
    "      operationId: evilYaml",
    "  webhooks/safe:",
    "    publish:",
    "      operationId: safeYaml",
    "      message:",
    "        payload:",
    "          type: object",
    "          properties:",
    "            constructor:",
    "              type: string",
    "            ok:",
    "              type: boolean"
  ].join("\n");
  const parsedYamlProto = parseAsyncApiSpec(pollutedYaml);
  assert.equal(parsedYamlProto.channels.length, 1);
  assert.equal(parsedYamlProto.channels[0].path, "/webhooks/safe");
  assert.equal(({} as Record<string, unknown>).yamlPolluted, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsedYamlProto.channels[0].samplePayload as object, "constructor"),
    false
  );

  // 2. Only legitimate channels emitted (no __proto__/constructor channels)
  assert.equal(result.invariants.length, 2);
  const paymentInv = result.invariants[0];
  assert.equal(paymentInv.input.path, "/webhooks/payments");

  // 3. CRLF smuggling neutralized and sensitive headers stripped
  const headers = paymentInv.input.headers || {};
  assert.equal(headers["x-event-name"], "payment.succeeded");
  assert.equal(headers["X-Safe-Header"], "clean-val");
  for (const [k, v] of Object.entries(headers)) {
    assert.equal(/[\r\n]/.test(k), false, `Header key contained CRLF: ${JSON.stringify(k)}`);
    assert.equal(/[\r\n]/.test(v), false, `Header value contained CRLF: ${JSON.stringify(v)}`);
    assert.equal(/smuggled|injected|evil|authorization|cookie|signature|secret|api-key/i.test(k), false, `Unexpected header kept: ${k}`);
  }

  // 4. URL base sanitized (no userinfo, no secret query, no #hash)
  assert.equal(result.sources[0]?.meta.baseUrl, "https://override.example.com/hooks");
  assert.equal(result.sources[0]?.meta.redactedSecrets, true);

  // 5. Render full contract + SPEC markdown and verify ZERO secrets or vault paths leak anywhere
  const contract = makeDefaultContract({ name: "asyncapi-security-test", domain: "api", source: "inline" });
  contract.target.sources = result.sources;
  contract.invariants = result.invariants;
  contract.artifacts = result.artifacts;
  assert.equal(validateContract(contract).ok, true);

  const specMd = buildSpecMarkdown(contract);
  const combinedOutput = JSON.stringify(result) + "\n" + specMd;

  const forbiddenNeedles = [
    ".vibecode-vault",
    "whsec_superSecretVal999",
    "hookuser",
    "MegaSecretPass888",
    "QueryKey777",
    "HmacQuery666",
    "FragmentSecret555",
    "TopSecretBearer444",
    "SmuggledTok333",
    "HeaderBearer222",
    "CookieSecret111",
    "ApiKeySecret000",
    "abcdef0123456789abcdef0123456789",
    "0123456789abcdef0123456789abcdef",
    "whsec_BodySecretVal123",
    "sk_live_BodyKey456",
    "optuser",
    "OptSecretPass999",
    "OptQueryTok888",
    "OptHash777",
    "whsec_GlobalOptionSecret555",
    "GlobalBearerSecret444"
  ];
  for (const needle of forbiddenNeedles) {
    assert.equal(
      combinedOutput.includes(needle),
      false,
      `Sensitive value leaked into ingest/SPEC output: ${needle}`
    );
  }
});

test("input validation and DoS bounds reject >2 MiB payloads, NUL bytes, directories, missing/empty files, malformed docs, and empty channels", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-asyncapi-bounds-"));
  try {
    // 1. > 2 MiB inline rejection
    const oversizedInline = `asyncapi: "2.6.0"\ninfo:\n  title: Big\nchannels:\n  a:\n    description: "${"a".repeat(2 * 1024 * 1024 + 64)}"\n`;
    assert.throws(
      () => parseAsyncApiSpec(oversizedInline),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestAsyncApi({ source: oversizedInline }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 2. > 2 MiB file rejection
    const oversizedFile = path.join(tmpDir, "oversized.yaml");
    fs.writeFileSync(oversizedFile, oversizedInline, "utf8");
    await assert.rejects(
      () => ingestAsyncApi({ source: oversizedFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 3. NUL bytes inline & file
    assert.throws(
      () => parseAsyncApiSpec("asyncapi: '2.6.0'\0\nchannels: {}"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    const nulFile = path.join(tmpDir, "nul.yaml");
    fs.writeFileSync(nulFile, Buffer.from("asyncapi: '2.6.0'\n\0channels: {}\n", "utf8"));
    await assert.rejects(
      () => ingestAsyncApi({ source: nulFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 4. Directory path & missing file & empty file & empty source
    await assert.rejects(
      () => ingestAsyncApi({ source: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestAsyncApi({ source: path.join(tmpDir, "does-not-exist.yaml") }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );
    const emptyFile = path.join(tmpDir, "empty.yaml");
    fs.writeFileSync(emptyFile, "", "utf8");
    await assert.rejects(
      () => ingestAsyncApi({ source: emptyFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestAsyncApi({ source: "   " }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // 5. Malformed YAML & JSON
    assert.throws(
      () => parseAsyncApiSpec("asyncapi: '2.6.0'\n\tchannels:\n  broken: ["),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseAsyncApiSpec('{"asyncapi": "3.0.0", "channels": { broken }'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 6. Empty channels & unsupported version
    assert.throws(
      () => parseAsyncApiSpec(JSON.stringify({ asyncapi: "2.6.0", info: { title: "Empty" }, channels: {} })),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseAsyncApiSpec(JSON.stringify({ asyncapi: "1.2.0", topics: {} })),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
    assert.throws(
      () => parseAsyncApiSpec(JSON.stringify({ openapi: "3.0.3", paths: {} })),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("AsyncAPI 3.0 channels-only fallback, external $ref rejection, and max channel cap work safely", () => {
  const channels: Record<string, unknown> = {};
  for (let i = 0; i < 55; i += 1) {
    channels[`event_${i}`] = {
      address: `/webhooks/ev/${i}`,
      messages: {
        msg: {
          payload:
            i === 0
              ? { $ref: "https://evil.internal/ssrf.json#/schema" }
              : { type: "object", properties: { seq: { type: "integer", example: i } } }
        }
      }
    };
  }

  const parsed = parseAsyncApiSpec(
    JSON.stringify({
      asyncapi: "3.0.0",
      info: { title: "Many Channels", version: "1.0.0" },
      channels
    })
  );

  assert.equal(parsed.channels.length, 50);
  assert.ok(parsed.warnings.some((w) => /external schema \$ref/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /maximum of 50 channels/i.test(w)));
});

test("live end-to-end webhook verification roundtrip passes 100% via verifyContract and catches receiver regressions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-asyncapi-e2e-"));
  let goodServer: http.Server | null = null;
  let badServer: http.Server | null = null;

  try {
    const specFile = path.join(tmpDir, "webhooks.asyncapi.yaml");
    const yaml = [
      "asyncapi: '2.6.0'",
      "info:",
      "  title: Fulfillment Webhooks",
      "  version: '1.0.0'",
      "channels:",
      "  webhooks/orders/created:",
      "    publish:",
      "      operationId: orderCreated",
      "      summary: Dispatch order created webhook",
      "      bindings:",
      "        http:",
      "          method: POST",
      "          statusCode: 202",
      "      x-response:",
      "        schema:",
      "          type: object",
      "          required: [accepted, event]",
      "          properties:",
      "            accepted:",
      "              type: boolean",
      "            event:",
      "              type: string",
      "      message:",
      "        headers:",
      "          type: object",
      "          properties:",
      "            x-event-type:",
      "              type: string",
      "              const: order.created",
      "        payload:",
      "          $ref: '#/components/schemas/OrderCreated'",
      "  webhooks/shipments/updated:",
      "    subscribe:",
      "      operationId: shipmentUpdated",
      "      summary: Receive shipment status update",
      "      message:",
      "        payload:",
      "          type: object",
      "          required: [trackingId, status]",
      "          properties:",
      "            trackingId:",
      "              type: string",
      "              example: TRK-8821",
      "            status:",
      "              type: string",
      "              enum: [in_transit, delivered]",
      "components:",
      "  schemas:",
      "    OrderCreated:",
      "      type: object",
      "      required: [orderId, totalCents]",
      "      properties:",
      "        orderId:",
      "          type: string",
      "          example: ord-777",
      "        totalCents:",
      "          type: integer",
      "          example: 2500"
    ].join("\n");
    fs.writeFileSync(specFile, yaml, "utf8");

    const receivedRequests: Array<{ method: string; path: string; eventHeader?: string; body: unknown }> = [];

    const good = await startServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const raw = await readRawBody(req);
      const parsedBody: unknown = raw ? JSON.parse(raw) : null;
      receivedRequests.push({
        method: req.method || "",
        path: url.pathname,
        eventHeader: typeof req.headers["x-event-type"] === "string" ? req.headers["x-event-type"] : undefined,
        body: parsedBody
      });

      if (req.method === "POST" && url.pathname === "/webhooks/orders/created") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, event: "order.created" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/webhooks/shipments/updated") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    goodServer = good.server;

    const ingested = await ingestAsyncApi({
      source: specFile,
      baseUrl: good.baseUrl
    });

    assert.equal(ingested.domain, "api");
    assert.equal(ingested.sources[0]?.kind, "asyncapi");
    assert.equal(ingested.sources[0]?.meta.baseUrl, good.baseUrl);
    assert.equal(ingested.invariants.length, 2);

    const contract = makeDefaultContract({
      name: "fulfillment-webhooks",
      domain: "api",
      source: specFile
    });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const report = await verifyContract(contract, { target: good.baseUrl });
    assert.equal(report.gate.passed, true, `Expected 100% pass, got failures: ${JSON.stringify(report.results)}`);
    assert.equal(report.parity, 1);
    assert.equal(report.hard.passed, 2);
    assert.equal(report.hard.total, 2);

    // Confirm the server actually received the synthesized webhook POST payloads & sanitized headers
    assert.equal(receivedRequests.length, 2);
    assert.equal(receivedRequests[0].method, "POST");
    assert.equal(receivedRequests[0].path, "/webhooks/orders/created");
    assert.equal(receivedRequests[0].eventHeader, "order.created");
    assert.deepEqual(receivedRequests[0].body, { orderId: "ord-777", totalCents: 2500 });
    assert.equal(receivedRequests[1].method, "POST");
    assert.equal(receivedRequests[1].path, "/webhooks/shipments/updated");
    assert.deepEqual(receivedRequests[1].body, { trackingId: "TRK-8821", status: "in_transit" });

    // Negative roundtrip: broken webhook receiver returns schema-violating ack / 500
    const bad = await startServer(async (req, res) => {
      await readRawBody(req);
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/webhooks/orders/created") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: "not-a-boolean" }));
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
    });
    badServer = bad.server;

    const badReport = await verifyContract(contract, { target: bad.baseUrl });
    assert.equal(badReport.gate.passed, false);
    assert.equal(badReport.hard.failed, 2);
  } finally {
    if (goodServer) await stopServer(goodServer);
    if (badServer) await stopServer(badServer);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("live AsyncAPI 3.0 JSON file roundtrip with reply ack schema verifies 100% via verifyContract", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-asyncapi3-e2e-"));
  let server: http.Server | null = null;

  try {
    const specFile = path.join(tmpDir, "billing.asyncapi.json");
    const specDoc = {
      asyncapi: "3.0.0",
      info: { title: "Billing Webhooks v3", version: "1.0.0" },
      channels: {
        chargeSucceeded: {
          address: "/hooks/v3/charges",
          messages: {
            chargeEvent: { $ref: "#/components/messages/ChargeEvent" }
          }
        }
      },
      operations: {
        deliverCharge: {
          action: "send",
          channel: { $ref: "#/channels/chargeSucceeded" },
          messages: [{ $ref: "#/channels/chargeSucceeded/messages/chargeEvent" }],
          reply: {
            messages: [{ $ref: "#/components/messages/ChargeAck" }]
          }
        }
      },
      components: {
        messages: {
          ChargeEvent: {
            payload: { $ref: "#/components/schemas/ChargePayload" }
          },
          ChargeAck: {
            payload: {
              type: "object",
              required: ["ok", "ackId"],
              properties: {
                ok: { type: "boolean" },
                ackId: { type: "string" }
              }
            }
          }
        },
        schemas: {
          ChargePayload: {
            type: "object",
            required: ["chargeId", "currency"],
            properties: {
              chargeId: { type: "string", example: "ch_123" },
              currency: { type: "string", enum: ["USD", "EUR"] }
            }
          }
        }
      }
    };
    fs.writeFileSync(specFile, JSON.stringify(specDoc, null, 2), "utf8");

    const started = await startServer(async (req, res) => {
      const raw = await readRawBody(req);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/hooks/v3/charges" && body.chargeId === "ch_123") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ackId: "ack-ch-123" }));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    });
    server = started.server;

    const ingested = await ingestAsyncApi({ source: specFile, baseUrl: started.baseUrl });
    const contract = makeDefaultContract({ name: "billing-v3", domain: "api", source: specFile });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;

    const report = await verifyContract(contract, { target: started.baseUrl });
    assert.equal(report.gate.passed, true);
    assert.equal(report.parity, 1);
    assert.equal(report.hard.passed, 1);
  } finally {
    if (server) await stopServer(server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
