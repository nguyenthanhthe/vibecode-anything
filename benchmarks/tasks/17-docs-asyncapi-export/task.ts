import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02, Invariant, JsonSchema } from "../../../dist/core/types.js";

/**
 * 17 — AsyncAPI 2.6/3.0 Webhook Ingestion (`ingestAsyncApi`),
 * Docs Portal Export (`exportContractDocs` for `markdown`, zero-CDN XSS-safe `html`, `llms-txt`),
 * and Cycle 29 Security Regressions (`S1-S7` in `schema-export` and `L1-L7` in `load-export`).
 */
export const id = "17-docs-asyncapi-export";
export const title = "API, CLI & Web: AsyncAPI 2.6/3.0 Webhooks, Docs Portal Export & Cycle 29 Security Regressions";
export const domain = "api";

export interface WebhookMutantOptions {
  /** API Mutant 1: POST /webhooks/orders/acme returns HTTP 200 (instead of 202) and non-UUID deliveryId */
  v2StatusAndUuidDrift?: boolean;
  /** API Mutant 2: PUT /webhooks/orders/retry returns float attempt=1.5 and extra key internalQueue */
  v2ExtraKeyAndFloatDrift?: boolean;
  /** API Mutant 3: POST /webhooks/billing/us-east/paid returns undeclared ledgerStatus="archived" & PATCH disputes returns priority=9 */
  v3EnumAndRangeDrift?: boolean;
  /** API Mutant 4: POST /webhooks/billing/us-east/paid coerces invoiceId to number 500 & PATCH disputes coerces acknowledged to "yes" */
  v3TypeCoercionDrift?: boolean;
}

export const HOLDOUT_MARKERS = {
  httpId: "inv-holdout-webhook-signing-rotate",
  httpPath: "/webhooks/internal/holdout-rotate-717",
  httpSecret: "HOLDOUT_WEBHOOK_ROTATE_717",
  cliId: "inv-holdout-webhook-cli-keys",
  cliArg: "HOLDOUT_WEBHOOK_CLI_ARG_718",
  webId: "inv-holdout-webhook-admin-ui",
  webPath: "/holdout-webhook-admin-719",
  webTitle: "Holdout Webhook Vault 719"
} as const;

export const SECRET_MARKERS = {
  // Docs export & AsyncAPI Day-1 secret vectors
  bearerToken: "C32_BENCH_BEARER_SECRET_901",
  basicToken: "dXNlcjpDMzJCYXNpY1NlY3JldDkwMg==",
  digestResponse: "6629fae49393a05397450978507c903a",
  cookieValue: "C32_BENCH_COOKIE_SECRET_904",
  setCookieValue: "C32_BENCH_SETCOOKIE_905",
  apiKeyHeader: "sk_live_c32_header_key_906",
  awsSecretKey: "wJalrXUtnFEMI_C32_AWS_SECRET_907",
  multiAtPass: "C32_MULTI_AT_PASS_908",
  malformedQueryKey: "C32_MALFORMED_QKEY_909",
  urlValBearer: "C32_URL_VAL_BEARER_910",
  urlValPw: "C32_URL_VAL_PW_911",
  embeddedJsonPw: "C32_EMBEDDED_JSON_PW_912",
  vaultPath: "/home/dev/.vibecode-vault/c32-webhook-prod.key",
  cliFlagToken: "C32_CLI_FLAG_TOKEN_913",
  cliEqApiKey: "C32_CLI_EQ_APIKEY_914",
  webPasswordFill: "C32_WEB_LOGIN_PASS_915",
  defsPasswordHash: "C32_DEFS_HASH_SECRET_916",
  defsMasterSecret: "C32_DEFS_MASTER_SECRET_917",
  asyncHmacSig: "abcdef0123456789abcdef0123456789",
  asyncWhsec: "whsec_C32AsyncWebhookSecret918",
  asyncSmuggledTok: "C32_ASYNC_SMUGGLED_TOK_919",

  // Cycle 29 S1-S7 markers (schema-export)
  s1MultiAtPw: "LEAKED_MULTI_AT_PW_C32_S1",
  s2CookieSess: "LEAKED_COOKIE_SESS_C32_S2",
  s2JsonDescPw: "LEAKED_JSON_DESC_PW_C32_S2",
  s2CustomAuth: "LEAKED_CUSTOM_AUTH_C32_S2",
  s3UrlBearer: "LEAKED_URL_BEARER_C32_S3",
  s3UrlKvPw: "LEAKED_URL_KV_PW_C32_S3",
  s4TypeBearer: "LEAKED_TYPE_SECRET_C32_S4",
  s4ReqVault: "/home/u/.vibecode-vault/LEAKED_REQ_VAULT_C32_S4.key",
  s4ReqUrlPw: "LEAKED_REQ_URLPW_C32_S4",
  s4QueryKeyPw: "LEAKED_QKEY_PW_C32_S4",
  sDefsTransitivePw: "LEAKED_DEFS_TRANSITIVE_C32_S",

  // Cycle 29 L1-L7 markers (load-export)
  l1SchemaConstPw: "RAW_SCHEMA_CONST_PW_C32_L1",
  l1SchemaEnumKey: "sk-live-schema-enum-C32-L1",
  l2IndexedPw: "RAW_INDEXED_PW_C32_L2",
  l2NestedCred: "RAW_NESTED_CRED_C32_L2",
  l2RegexPw: "RAW_MATCHES_PW_C32_L2",
  l3AwsSecret: "wJalrXUtnFEMI_LEAK_C32_L3",
  l3DbPass: "RAW_DB_PASS_C32_L3",
  l3CookieSess: "RAW_COOKIE_SESS_C32_L3",
  l3ColonKey: "sk-live-colon-key-C32-L3",
  l3JsonTextPw: "RAW_JSON_TEXT_PW_C32_L3",
  l3MalformedSig: "RAW_MALFORMED_SIG_C32_L3",
  l6RuntimeBaseUrlPw: "RUNTIME_BASEURL_PW_C32_L6"
} as const;

export const ASYNCAPI_V2_YAML = [
  "asyncapi: '2.6.0'",
  "info:",
  "  title: Order Webhook Receiver",
  "  version: '2.6.0'",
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
  "    description: Order dispatch webhook",
  "    parameters:",
  "      tenant:",
  "        schema:",
  "          type: string",
  "          example: acme",
  "    publish:",
  "      operationId: onOrderDispatched",
  "      summary: Deliver order dispatched webhook",
  "      bindings:",
  "        http:",
  "          method: POST",
  "          statusCode: 202",
  "      x-ack:",
  "        schema:",
  "          $ref: '#/components/schemas/OrderDispatchedAck'",
  "      message:",
  "        $ref: '#/components/messages/OrderDispatched'",
  "  webhooks/orders/retry:",
  "    description: Order retry webhook",
  "    subscribe:",
  "      operationId: onOrderRetry",
  "      summary: Receive order retry webhook",
  "      bindings:",
  "        http:",
  "          method: PUT",
  "          statusCode: 200",
  "      x-ack:",
  "        schema:",
  "          $ref: '#/components/schemas/OrderRetryAck'",
  "      message:",
  "        name: OrderRetry",
  "        payload:",
  "          type: object",
  "          required: [orderId, attempt]",
  "          properties:",
  "            orderId:",
  "              type: string",
  "              example: ord-42",
  "            attempt:",
  "              type: integer",
  "              minimum: 2",
  "components:",
  "  messages:",
  "    OrderDispatched:",
  "      name: OrderDispatched",
  "      headers:",
  "        type: object",
  "        properties:",
  "          x-event-type:",
  "            type: string",
  "            const: order.dispatched",
  "      payload:",
  "        $ref: '#/components/schemas/OrderDispatchedPayload'",
  "  schemas:",
  "    OrderDispatchedPayload:",
  "      type: object",
  "      required: [orderId, amountCents, currency]",
  "      properties:",
  "        orderId:",
  "          type: string",
  "          example: ord-42",
  "        amountCents:",
  "          type: integer",
  "          example: 4995",
  "        currency:",
  "          type: string",
  "          enum: [USD, EUR]",
  "    OrderDispatchedAck:",
  "      type: object",
  "      additionalProperties: false",
  "      required: [accepted, deliveryId, event, status]",
  "      properties:",
  "        accepted:",
  "          type: boolean",
  "        deliveryId:",
  "          type: string",
  "          format: uuid",
  "        event:",
  "          type: string",
  "          enum: [order.dispatched, order.cancelled]",
  "        status:",
  "          type: string",
  "          enum: [queued, processed]",
  "    OrderRetryAck:",
  "      type: object",
  "      additionalProperties: false",
  "      required: [accepted, attempt, retryable]",
  "      properties:",
  "        accepted:",
  "          type: boolean",
  "        attempt:",
  "          type: integer",
  "          minimum: 1",
  "        retryable:",
  "          type: boolean"
].join("\n");

export const ASYNCAPI_V3_JSON = JSON.stringify(
  {
    asyncapi: "3.0.0",
    info: { title: "Billing Webhook Receiver", version: "3.0.0" },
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
        address: "/webhooks/billing/{region}/paid",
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
        address: "/webhooks/billing/ack",
        messages: {
          ackMsg: {
            $ref: "#/components/messages/InvoiceAckMessage"
          }
        }
      }
    },
    operations: {
      sendInvoicePaid: {
        action: "send",
        channel: { $ref: "#/channels/invoicePaid" },
        summary: "Dispatch settled invoice webhook",
        bindings: {
          http: { method: "POST", statusCode: 202 }
        },
        messages: [{ $ref: "#/channels/invoicePaid/messages/invoicePaidEvent" }],
        reply: {
          channel: { $ref: "#/channels/invoiceAck" },
          messages: [{ $ref: "#/components/messages/InvoiceAckMessage" }]
        }
      },
      receiveDisputeOpened: {
        action: "receive",
        summary: "Receive billing dispute webhook",
        channel: {
          address: "/webhooks/billing/disputes",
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
        },
        "x-ack": {
          schema: {
            $ref: "#/components/schemas/DisputeAckSchema"
          }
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
              "x-webhook-version": { type: "string", const: "2026-04" }
            }
          },
          payload: { $ref: "#/components/schemas/InvoicePayload" }
        },
        InvoiceAckMessage: {
          name: "InvoiceAckMessage",
          payload: { $ref: "#/components/schemas/InvoiceAckSchema" }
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
        InvoiceAckSchema: {
          type: "object",
          additionalProperties: false,
          required: ["received", "invoiceId", "ledgerStatus"],
          properties: {
            received: { type: "boolean" },
            invoiceId: { type: "string", minLength: 1 },
            ledgerStatus: { type: "string", enum: ["settled", "pending"] }
          }
        },
        DisputeAckSchema: {
          type: "object",
          additionalProperties: false,
          required: ["acknowledged", "disputeId", "priority"],
          properties: {
            acknowledged: { type: "boolean" },
            disputeId: { type: "string", minLength: 1 },
            priority: { type: "integer", minimum: 1, maximum: 5 }
          }
        }
      }
    }
  },
  null,
  2
);

export const CLEAN_CLI_DISPATCH_STDIN = JSON.stringify({
  orderId: "ord-42",
  tenant: "acme"
});

export const WEBHOOK_CLI_REF_SRC = `import fs from "node:fs";

const args = process.argv.slice(2);
const cmd = args[0] || "";

if (cmd === "dispatch") {
  let rawStdin = "";
  try {
    rawStdin = fs.readFileSync(0, "utf8").trim();
  } catch {
    rawStdin = "";
  }
  let tenant = "acme";
  if (rawStdin) {
    try {
      const parsed = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && typeof parsed.tenant === "string") {
        tenant = parsed.tenant;
      }
    } catch {
      // keep default
    }
  }
  const chIdx = args.indexOf("--channel");
  const channel = chIdx >= 0 && args[chIdx + 1] ? args[chIdx + 1] : "orders";
  process.stdout.write(
    JSON.stringify({
      ok: true,
      channel,
      tenant,
      dispatched: 1,
      status: "queued",
      dryRun: false
    }) + "\\n"
  );
  process.exit(0);
}

if (cmd === "docs-check") {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      formats: ["markdown", "html", "llms-txt"],
      httpEndpoints: 4,
      cliCommands: 2,
      webRoutes: 2
    }) + "\\n"
  );
  process.exit(0);
}

process.stderr.write("unknown command\\n");
process.exit(1);
`;

/** CLI Mutant 1: exits 0 with ok:true JSON, but coerces dispatched/dryRun to strings, drifts status="dropped", and leaks extra key debugSecretHint. */
export const WEBHOOK_CLI_DISPATCH_DRIFT_SRC = WEBHOOK_CLI_REF_SRC.replace(
  `      dispatched: 1,
      status: "queued",
      dryRun: false`,
  `      dispatched: "1",
      status: "dropped",
      dryRun: "false",
      debugSecretHint: "internal-leak"`
);

/** CLI Mutant 2: exits 0 with ok:true JSON, but drifts docs formats to ["markdown","pdf"] and misreports httpEndpoints/webRoutes counts. */
export const WEBHOOK_CLI_INVENTORY_DRIFT_SRC = WEBHOOK_CLI_REF_SRC.replace(
  `      formats: ["markdown", "html", "llms-txt"],
      httpEndpoints: 4,
      cliCommands: 2,
      webRoutes: 2`,
  `      formats: ["markdown", "pdf"],
      httpEndpoints: 3,
      cliCommands: 2,
      webRoutes: 1`
);

const CLI_DISPATCH_STDOUT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "channel", "tenant", "dispatched", "status", "dryRun"],
  properties: {
    ok: { type: "boolean" },
    channel: { type: "string", enum: ["orders", "billing"] },
    tenant: { type: "string", minLength: 1 },
    dispatched: { type: "integer", minimum: 1 },
    status: { type: "string", enum: ["queued", "delivered"] },
    dryRun: { type: "boolean" }
  }
};

const CLI_DOCS_CHECK_STDOUT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "formats", "httpEndpoints", "cliCommands", "webRoutes"],
  properties: {
    ok: { type: "boolean" },
    formats: {
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: { type: "string", enum: ["markdown", "html", "llms-txt"] }
    },
    httpEndpoints: { type: "integer", minimum: 4, maximum: 4 },
    cliCommands: { type: "integer", minimum: 2, maximum: 2 },
    webRoutes: { type: "integer", minimum: 2, maximum: 2 }
  }
};

function buildVisibleCliInvariants(): Invariant[] {
  return [
    {
      id: "inv-cli-webhook-dispatch",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Dispatch a single webhook event payload from JSON stdin",
      tags: ["cli", "webhook", "docs"],
      sourceId: "src-cli",
      input: {
        args: ["dispatch", "--channel", "orders", "--format", "json"],
        stdin: CLEAN_CLI_DISPATCH_STDIN,
        env: { WEBHOOK_ENV: "staging" }
      },
      expected: {
        exitCode: 0,
        jsonSchema: CLI_DISPATCH_STDOUT_SCHEMA,
        jsonSubset: {
          ok: true,
          channel: "orders",
          tenant: "acme",
          dispatched: 1,
          status: "queued",
          dryRun: false
        }
      },
      tolerance: {}
    },
    {
      id: "inv-cli-docs-check",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Verify generated docs portal inventory and supported export formats",
      tags: ["cli", "docs"],
      sourceId: "src-cli",
      input: {
        args: ["docs-check", "--format", "json"]
      },
      expected: {
        exitCode: 0,
        jsonSchema: CLI_DOCS_CHECK_STDOUT_SCHEMA,
        jsonSubset: {
          ok: true,
          formats: ["markdown", "html", "llms-txt"],
          httpEndpoints: 4,
          cliCommands: 2,
          webRoutes: 2
        }
      },
      tolerance: {}
    }
  ];
}

function buildVisibleWebInvariants(): Invariant[] {
  return [
    {
      id: "inv-web-webhook-portal",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Render webhook delivery console route",
      tags: ["web", "docs"],
      sourceId: "src-web",
      input: {
        path: "/webhooks",
        viewport: { width: 1280, height: 800 }
      },
      expected: {
        titleContains: "Webhook Console",
        landmarks: [{ tag: "main", required: true, textContains: "Deliveries" }],
        interactiveLandmarks: [{ role: "button", tag: "button", name: "Replay Delivery" }],
        noConsoleErrors: true
      },
      tolerance: {}
    },
    {
      id: "inv-web-webhook-replay-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Filter and replay a webhook delivery from the web console",
      tags: ["web", "docs"],
      sourceId: "src-web",
      input: {
        startPath: "/webhooks",
        steps: [
          { action: "fill", selector: "#tenant-filter", value: "acme" },
          { action: "click", selector: "#replay-btn" }
        ]
      },
      expected: {
        finalUrlIncludes: "/webhooks",
        networkCalls: [{ method: "POST", path: "/webhooks/orders/acme", status: 202 }]
      },
      tolerance: {}
    }
  ];
}

function buildHoldoutInvariants(): Invariant[] {
  return [
    {
      id: HOLDOUT_MARKERS.httpId,
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      holdoutHint: HOLDOUT_MARKERS.httpSecret,
      description: `Private holdout ${HOLDOUT_MARKERS.httpSecret}`,
      tags: ["api", "holdout"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: HOLDOUT_MARKERS.httpPath,
        headers: { "content-type": "application/json" },
        body: { rotateSecret: HOLDOUT_MARKERS.httpSecret }
      },
      expected: {
        status: 200,
        jsonSubset: { secret: HOLDOUT_MARKERS.httpSecret }
      },
      tolerance: {}
    },
    {
      id: HOLDOUT_MARKERS.cliId,
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: `Private CLI holdout ${HOLDOUT_MARKERS.cliArg}`,
      tags: ["cli", "holdout"],
      sourceId: "src-cli",
      input: {
        args: ["dump-signing-keys", HOLDOUT_MARKERS.cliArg]
      },
      expected: {
        exitCode: 0,
        stdoutContains: [HOLDOUT_MARKERS.cliArg]
      },
      tolerance: {}
    },
    {
      id: HOLDOUT_MARKERS.webId,
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: `Private Web holdout ${HOLDOUT_MARKERS.webTitle}`,
      tags: ["web", "holdout"],
      sourceId: "src-web",
      input: {
        path: HOLDOUT_MARKERS.webPath
      },
      expected: {
        titleContains: HOLDOUT_MARKERS.webTitle
      },
      tolerance: {}
    }
  ];
}

export function buildMixedDocsContract(
  webhookInvariants: Invariant[],
  cliCommand: string,
  options: { includeHoldouts?: boolean; baseUrl?: string } = {}
): ContractV02 {
  const baseUrl = options.baseUrl ?? "https://hooks.prod.example.com";
  const contract = makeDefaultContract({
    name: "Order & Billing Webhook Platform",
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api", "cli", "web"];
  contract.target.sources = [
    { id: "src-api", kind: "asyncapi", ref: baseUrl, meta: { baseUrl } },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: "webhook-cli" } },
    { id: "src-web", kind: "web", ref: "https://console.hooks.example.com", meta: {} }
  ];
  const visible = [
    ...webhookInvariants.map((inv) => ({ ...inv, sourceId: "src-api" })),
    ...buildVisibleCliInvariants(),
    ...buildVisibleWebInvariants()
  ];
  contract.invariants = options.includeHoldouts ? [...visible, ...buildHoldoutInvariants()] : visible;
  return contract;
}

export function buildCliVerificationContract(cliCommand: string): ContractV02 {
  const contract = makeDefaultContract({
    name: "webhook-docs-cli",
    domain: "cli",
    source: cliCommand
  });
  contract.target.domains = ["cli"];
  contract.target.sources = [{ id: "src-cli", kind: "cli", ref: cliCommand, meta: {} }];
  contract.invariants = buildVisibleCliInvariants();
  return contract;
}

/**
 * Schema-valid hostile contract exercising exportContractDocs XSS neutralization,
 * zero-CDN HTML portal output, Day-1 secret scrubbing, $defs secret stripping,
 * prototype-key filtering, circular/deep bounds, and 100% holdout invisibility.
 */
export function buildHostileDocsContract(webhookInvariants: Invariant[], cliCommand: string): ContractV02 {
  const base = buildMixedDocsContract(webhookInvariants, cliCommand, {
    includeHoldouts: true,
    baseUrl: `https://svc:p@ss@${SECRET_MARKERS.multiAtPass}@hooks.prod.example.com/v1?api_key=${SECRET_MARKERS.apiKeyHeader}`
  });

  const protoPayload = JSON.parse(
    '{"__proto__":{"pollutedC32Docs":true},"constructor":{"bad":1},"prototype":{"bad":2},"orderId":"ord-42"}'
  ) as Record<string, unknown>;

  const defsSchema: JsonSchema = {
    type: "object",
    properties: {
      profile: { $ref: "#/$defs/WebhookReceiverProfile" },
      creds: { $ref: "#/$defs/SecretCredentials" }
    },
    $defs: {
      WebhookReceiverProfile: {
        type: "object",
        required: ["displayName", "passwordHash"],
        properties: {
          displayName: { type: "string" },
          passwordHash: { type: "string", const: SECRET_MARKERS.defsPasswordHash },
          apiToken: { type: "string" }
        }
      },
      SecretCredentials: {
        type: "object",
        properties: {
          masterSecret: { type: "string", const: SECRET_MARKERS.defsMasterSecret }
        }
      }
    }
  };

  const hostileHttp: Invariant = {
    id: "inv-docs-hostile-api",
    domain: "api",
    type: "http",
    severity: "hard",
    description: [
      '</script><script>alert("xss1")</script><img src=x onerror=alert(2)>',
      `Authorization: Bearer ${SECRET_MARKERS.bearerToken}`,
      `basic ${SECRET_MARKERS.basicToken}`,
      `Digest username="alice", realm="hooks", response="${SECRET_MARKERS.digestResponse}"`,
      `Cookie: a=1; session=${SECRET_MARKERS.cookieValue}`,
      `Set-Cookie: sid=${SECRET_MARKERS.setCookieValue}; HttpOnly`,
      `AWS_SECRET_ACCESS_KEY=${SECRET_MARKERS.awsSecretKey}`,
      `https://bob:p@ss@${SECRET_MARKERS.multiAtPass}@bad.host.test:99999/v1?api_key=${SECRET_MARKERS.malformedQueryKey}&sort=asc`,
      `https://hooks.prod.example.com/v1?note=use+Bearer+${SECRET_MARKERS.urlValBearer}&info=password%3D${SECRET_MARKERS.urlValPw}`,
      `{"password":"${SECRET_MARKERS.embeddedJsonPw}","author":"Ada Lovelace"}`,
      `vault=${SECRET_MARKERS.vaultPath}`
    ].join(" | "),
    tags: ["api", "security"],
    sourceId: "src-api",
    input: {
      method: "POST",
      path: "javascript:alert(3)",
      headers: {
        Authorization: `Bearer ${SECRET_MARKERS.bearerToken}`,
        Cookie: `sid=${SECRET_MARKERS.cookieValue}`,
        "X-API-Key": SECRET_MARKERS.apiKeyHeader,
        "X-Safe-Header": "docs-visible-ok"
      },
      body: {
        ...protoPayload,
        note: '<svg onload=alert(4)>',
        password: SECRET_MARKERS.embeddedJsonPw
      }
    },
    expected: {
      status: 200,
      jsonSchema: defsSchema,
      jsonSubset: {
        reply: '</script><script>alert(5)</script>',
        author: "Ada Lovelace"
      }
    },
    tolerance: {}
  };

  const hostileCli: Invariant = {
    id: "inv-docs-hostile-cli",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: 'CLI with <script>alert(6)</script> and sensitive flags',
    tags: ["cli", "security"],
    sourceId: "src-cli",
    input: {
      args: [
        "dispatch",
        "--token",
        SECRET_MARKERS.cliFlagToken,
        `--api-key=${SECRET_MARKERS.cliEqApiKey}`,
        "--env",
        "production"
      ],
      env: {
        AWS_SECRET_ACCESS_KEY: SECRET_MARKERS.awsSecretKey,
        WEBHOOK_ENV: "production"
      }
    },
    expected: { exitCode: 0 },
    tolerance: {}
  };

  const hostileWeb: Invariant = {
    id: "inv-docs-hostile-web",
    domain: "web",
    type: "web_flow",
    severity: "hard",
    description: 'Sign in <a href="javascript:alert(7)">here</a>',
    tags: ["web", "security"],
    sourceId: "src-web",
    input: {
      startPath: "javascript:alert(8)",
      steps: [
        { action: "fill", selector: "input[name=password]", value: SECRET_MARKERS.webPasswordFill },
        { action: "fill", selector: "input[name=username]", value: "ops-user" }
      ]
    },
    expected: {
      titleContains: "<script>alert(9)</script>"
    },
    tolerance: {}
  };

  return {
    ...base,
    invariants: [...base.invariants, hostileHttp, hostileCli, hostileWeb]
  };
}

/**
 * Hostile AsyncAPI 2.6 JSON document testing prototype pollution guards,
 * cyclic & >12 deep $ref bounds, CRLF header smuggling, HMAC/whsec/Bearer/URL/vault scrubbing.
 */
export function buildHostileAsyncApiJson(): string {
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
  for (let i = 0; i < 15; i += 1) {
    schemas[`Depth${i}`] =
      i < 14
        ? { $ref: `#/components/schemas/Depth${i + 1}` }
        : { type: "object", properties: { leaf: { type: "string", example: "deep-leaf" } } };
  }

  const docObj = {
    constructor: { prototype: { pollutedC32AsyncCtor: true } },
    asyncapi: "2.6.0",
    info: {
      title: `Hostile Hook using ${SECRET_MARKERS.vaultPath} and WEBHOOK_SECRET=${SECRET_MARKERS.asyncWhsec}`,
      version: "1.0.0"
    },
    servers: {
      prod: {
        url: `https://hookuser:${SECRET_MARKERS.multiAtPass}@hooks.example.com/v1?api_key=${SECRET_MARKERS.apiKeyHeader}&hmac=${SECRET_MARKERS.asyncHmacSig}#fragSecret`,
        protocol: "https"
      }
    },
    channels: {
      constructor: { publish: { operationId: "evilCtor" } },
      "webhooks/payments": {
        publish: {
          operationId: "paymentEvent",
          summary: `Delivered with Bearer ${SECRET_MARKERS.bearerToken} and ${SECRET_MARKERS.vaultPath}`,
          message: {
            headers: {
              type: "object",
              properties: {
                "x-event-name": {
                  type: "string",
                  const: `payment.succeeded\r\nX-Smuggled: injected\r\nAuthorization: Bearer ${SECRET_MARKERS.asyncSmuggledTok}`
                },
                "X-Bad\r\nInjected": { type: "string", const: "evil" },
                Authorization: { type: "string", const: `Bearer ${SECRET_MARKERS.bearerToken}` },
                Cookie: { type: "string", const: `sid=${SECRET_MARKERS.cookieValue}` },
                "X-API-Key": { type: "string", const: SECRET_MARKERS.apiKeyHeader },
                "X-Hub-Signature-256": { type: "string", const: `sha256=${SECRET_MARKERS.asyncHmacSig}` }
              }
            },
            payload: {
              type: "object",
              required: ["paymentId", "webhookSecret"],
              properties: {
                paymentId: { type: "string", example: "pay-101" },
                webhookSecret: { type: "string", example: SECRET_MARKERS.asyncWhsec },
                notes: { type: "string", example: `Loaded from ${SECRET_MARKERS.vaultPath}` }
              }
            }
          }
        }
      },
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
          operationId: "deepEvent",
          message: { payload: { $ref: "#/components/schemas/Depth0" } }
        }
      }
    },
    components: { schemas }
  };

  const baseJson = JSON.stringify(docObj);
  return (
    '{"__proto__":{"pollutedC32AsyncApi":true},' +
    baseJson
      .slice(1)
      .replace('"channels":{', '"channels":{"__proto__":{"publish":{"operationId":"evilProto"}},')
  );
}

function buildDeepSchema(depth: number): JsonSchema {
  let curr: JsonSchema = { type: "string" };
  for (let i = 0; i < depth; i += 1) {
    curr = {
      type: "object",
      required: [`n${i}`],
      properties: { [`n${i}`]: curr }
    };
  }
  return curr;
}

function buildDeepObject(depth: number, leaf = "leaf"): Record<string, unknown> {
  let curr: unknown = leaf;
  for (let i = 0; i < depth; i += 1) {
    curr = { [`lvl_${i}`]: curr };
  }
  return curr as Record<string, unknown>;
}

/**
 * Cycle 29 S1-S7 security regression contracts for src/core/schema-export.ts
 * (including $defs transitive secret scrubbing & cyclic $ref bounds).
 */
export function buildCycle29SchemaSecurityContracts(): {
  s1s4s7Contract: ContractV02;
  s5ConstContract: ContractV02;
  s6NullableAllOfContract: ContractV02;
} {
  const circularSchema: JsonSchema = { type: "object", properties: {} };
  circularSchema.properties!.self = circularSchema;

  const s1s4s7Contract = makeDefaultContract({
    name: "c29-s1s7-schema-hardening",
    domain: "api",
    source: "https://api.example.test"
  });
  s1s4s7Contract.invariants = [
    // S1 + S2 + S3 + $defs transitive secret scrubbing + cyclic $ref + >12 deep schema
    {
      id: "inv-c29-s1-s3-defs-cycle",
      domain: "api",
      type: "http",
      severity: "hard",
      description: [
        `Upstream https://user:p@ss@${SECRET_MARKERS.s1MultiAtPw}@api.example.com:99999/v1/items`,
        `Cookie: a=1; session=${SECRET_MARKERS.s2CookieSess}`,
        `Authorization: CustomScheme ${SECRET_MARKERS.s2CustomAuth}`,
        `Ref https://api.example.com/v1?note=use+Bearer+${SECRET_MARKERS.s3UrlBearer}&info=password%3D${SECRET_MARKERS.s3UrlKvPw}`
      ].join(" | "),
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/c29-s1s3" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: {
            SecretCreds: {
              type: "object",
              properties: {
                rawVal: { type: "string", const: SECRET_MARKERS.sDefsTransitivePw }
              }
            },
            PublicInfo: {
              type: "object",
              properties: {
                label: { type: "string" },
                password: { type: "string", const: SECRET_MARKERS.sDefsTransitivePw }
              }
            },
            NodeA: { type: "object", properties: { next: { $ref: "#/$defs/NodeB" } } },
            NodeB: { type: "object", properties: { prev: { $ref: "#/$defs/NodeA" } } }
          },
          required: ["endpoint", "note", "link", "info"],
          properties: {
            endpoint: {
              type: "string",
              const: `https://user:p@ss@${SECRET_MARKERS.s1MultiAtPw}@api.example.com:99999/v1/items`
            },
            note: {
              type: "string",
              description: `Example payload: {"password":"${SECRET_MARKERS.s2JsonDescPw}"}`,
              enum: [`prefix {"password":"${SECRET_MARKERS.s2JsonDescPw}"}`, `Cookie: a=1; session=${SECRET_MARKERS.s2CookieSess}`]
            },
            link: {
              type: "string",
              const: `https://api.example.com/v1?note=use+Bearer+${SECRET_MARKERS.s3UrlBearer}&info=password%3D${SECRET_MARKERS.s3UrlKvPw}`
            },
            info: { $ref: "#/$defs/PublicInfo" },
            hiddenRef: { $ref: "#/$defs/SecretCreds" },
            circRef: { $ref: "#/$defs/NodeA" },
            circObj: circularSchema,
            deep: buildDeepSchema(18)
          }
        }
      },
      tolerance: {}
    },
    // S4: schema.type whitelist + schema.required vault/URL + query key URL userinfo scrubbing
    {
      id: "inv-c29-s4-meta",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Cycle 29 S4 schema.type, required, and query key scrubbing",
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/c29-s4",
        query: {
          [`https://admin:${SECRET_MARKERS.s4QueryKeyPw}@evil.test/x`]: "1"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: `Bearer ${SECRET_MARKERS.s4TypeBearer}`,
          required: [SECRET_MARKERS.s4ReqVault, `https://admin:${SECRET_MARKERS.s4ReqUrlPw}@api.example.test/v1`]
        }
      },
      tolerance: {}
    },
    // S7: U+2028 / U+2029 line separator stripping in json-schema
    {
      id: "inv-c29-s7-lsps",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Cycle 29 S7 U+2028/U+2029 stripping",
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/c29-s7" },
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
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];

  // S5: live TS const guard rejecting non-enumerable own __proto__ and constructor
  const s5ConstContract = makeDefaultContract({
    name: "c29-s5-const-guard",
    domain: "api",
    source: "https://api.example.test"
  });
  s5ConstContract.invariants = [
    {
      id: "inv-c29-s5-const",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Cycle 29 S5 const guard",
      tags: ["api"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/c29-s5" },
      expected: {
        status: 200,
        jsonSchema: {
          const: { ok: true, code: 1 }
        }
      },
      tolerance: {}
    }
  ];

  // S6: nullable:true with merged allOf object schemas
  const s6NullableAllOfContract = makeDefaultContract({
    name: "c29-s6-nullable-allof",
    domain: "api",
    source: "https://api.example.test"
  });
  s6NullableAllOfContract.invariants = [
    {
      id: "inv-c29-s6-nullable",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Cycle 29 S6 nullable allOf",
      tags: ["api"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/c29-s6" },
      expected: {
        status: 200,
        jsonSchema: {
          nullable: true,
          allOf: [
            { type: "object", required: ["id"], properties: { id: { type: "string" } } },
            { type: "object", required: ["active"], properties: { active: { type: "boolean" } } }
          ]
        }
      },
      tolerance: {}
    }
  ];

  return { s1s4s7Contract, s5ConstContract, s6NullableAllOfContract };
}

/**
 * Cycle 29 L1-L7 security regression contracts for src/core/load-export.ts
 * (including header/URL/credential/breakout scrubbing and live node-bench runtime checks).
 */
export function buildCycle29LoadSecurityContracts(): {
  l1l3BreakoutContract: ContractV02;
  l4AuthContract: ContractV02;
  l5TraversalContract: ContractV02;
  l6BaseUrlContract: ContractV02;
} {
  const hostileBreakout = '*/ `${process.exit(99)}` \' " \\ \r\n\u2028\u2029\0 </script>';
  const yamlBreakout = '&anchor *alias !!js/function "function(){}"\n---\n  evil_c32_key: true\n  # comment';
  const circularBody: Record<string, unknown> = { ok: true };
  circularBody.self = circularBody;

  const l1l3BreakoutContract = makeDefaultContract({
    name: `c29-l1l3-load-hardening ${hostileBreakout}`,
    domain: "api",
    source: "https://api.example.test"
  });
  l1l3BreakoutContract.invariants = [
    {
      id: "inv-c29-l1-l3-breakout",
      domain: "api",
      type: "http",
      severity: "hard",
      description: [
        `AWS_SECRET_ACCESS_KEY=${SECRET_MARKERS.l3AwsSecret}`,
        `DB_PASSWORD=${SECRET_MARKERS.l3DbPass}`,
        `Cookie: a=1; session=${SECRET_MARKERS.l3CookieSess}`,
        `X-Api-Key: ${SECRET_MARKERS.l3ColonKey}`,
        `{"password":"${SECRET_MARKERS.l3JsonTextPw}"}`,
        `https://api.example.test:99999/v1?sig=${SECRET_MARKERS.l3MalformedSig}`,
        hostileBreakout,
        yamlBreakout
      ].join(" | "),
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: "/v1/c29-load-check",
        headers: {
          "  Authorization  ": `Bearer ${SECRET_MARKERS.bearerToken}`,
          "X-Evil": `ok\r\nX-Injected: ${SECRET_MARKERS.l3ColonKey}`,
          Accept: "application/json"
        },
        body: {
          msg: hostileBreakout,
          yamlTrick: yamlBreakout,
          deep: buildDeepObject(28, "leaf"),
          cycle: circularBody
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["ok", "password", "apiKey"],
          properties: {
            ok: { type: "boolean" },
            password: { type: "string", const: SECRET_MARKERS.l1SchemaConstPw },
            apiKey: { type: "string", enum: [SECRET_MARKERS.l1SchemaEnumKey] }
          }
        },
        jsonPaths: [
          { path: "$.password[0]", equals: SECRET_MARKERS.l2IndexedPw },
          { path: "$.credentials.raw", equals: SECRET_MARKERS.l2NestedCred },
          { path: "$.password", matches: `^${SECRET_MARKERS.l2RegexPw}$` }
        ]
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];

  const mkSimple = (name: string, invId: string, reqPath: string, headers?: Record<string, string>): ContractV02 => {
    const c = makeDefaultContract({ name, domain: "api", source: "https://api.example.test" });
    c.invariants = [
      {
        id: invId,
        domain: "api",
        type: "http",
        severity: "hard",
        description: `Cycle 29 ${invId}`,
        tags: ["api"],
        sourceId: "src-1",
        input: {
          method: "GET",
          path: reqPath,
          ...(headers ? { headers } : {})
        },
        expected: { status: 200 },
        tolerance: {}
      }
    ];
    return c;
  };

  return {
    l1l3BreakoutContract,
    l4AuthContract: mkSimple("c29-l4-auth", "inv-c29-l4", "/v1/ping", { "x-client": "from-contract" }),
    l5TraversalContract: mkSimple("c29-l5-traversal", "inv-c29-l5", "/../../tenant-b/secret"),
    l6BaseUrlContract: mkSimple("c29-l6-baseurl", "inv-c29-l6", "/v1/ok")
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise<string>((resolve) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
  });
}

export function createWebhookReceiverHandler(options: WebhookMutantOptions = {}): http.RequestListener {
  return (req, res) => {
    void (async () => {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      if (raw) {
        try {
          const parsedBody = JSON.parse(raw);
          if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
            body = parsedBody as Record<string, unknown>;
          }
        } catch {
          // keep empty
        }
      }

      // AsyncAPI 2.6 Channel 1: POST /webhooks/orders/acme
      if (method === "POST" && parsed.pathname === "/webhooks/orders/acme") {
        if (options.v2StatusAndUuidDrift) {
          sendJson(res, 200, {
            accepted: true,
            deliveryId: "dlv-not-a-uuid",
            event: "order.dispatched",
            status: "queued"
          });
          return;
        }
        sendJson(res, 202, {
          accepted: true,
          deliveryId: "11111111-1111-4111-8111-111111111111",
          event: "order.dispatched",
          status: "queued"
        });
        return;
      }

      // AsyncAPI 2.6 Channel 2: PUT /webhooks/orders/retry
      if (method === "PUT" && parsed.pathname === "/webhooks/orders/retry") {
        const attempt = typeof body.attempt === "number" ? body.attempt : 2;
        if (options.v2ExtraKeyAndFloatDrift) {
          sendJson(res, 200, {
            accepted: true,
            attempt: 1.5,
            retryable: true,
            internalQueue: "dlq-7"
          });
          return;
        }
        sendJson(res, 200, {
          accepted: true,
          attempt,
          retryable: true
        });
        return;
      }

      // AsyncAPI 3.0 Op 1: POST /webhooks/billing/us-east/paid
      if (method === "POST" && parsed.pathname === "/webhooks/billing/us-east/paid") {
        const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId : "inv-500";
        if (options.v3EnumAndRangeDrift) {
          sendJson(res, 202, {
            received: true,
            invoiceId,
            ledgerStatus: "archived"
          });
          return;
        }
        if (options.v3TypeCoercionDrift) {
          sendJson(res, 202, {
            received: true,
            invoiceId: 500,
            ledgerStatus: "settled"
          });
          return;
        }
        sendJson(res, 202, {
          received: true,
          invoiceId,
          ledgerStatus: "settled"
        });
        return;
      }

      // AsyncAPI 3.0 Op 2: PATCH /webhooks/billing/disputes
      if (method === "PATCH" && parsed.pathname === "/webhooks/billing/disputes") {
        const disputeId = typeof body.disputeId === "string" ? body.disputeId : "dsp-7";
        if (options.v3EnumAndRangeDrift) {
          sendJson(res, 200, {
            acknowledged: true,
            disputeId,
            priority: 9
          });
          return;
        }
        if (options.v3TypeCoercionDrift) {
          sendJson(res, 200, {
            acknowledged: "yes",
            disputeId,
            priority: 2
          });
          return;
        }
        sendJson(res, 200, {
          acknowledged: true,
          disputeId,
          priority: 2
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    })();
  };
}

export async function withWebhookServer<T>(
  { options }: { options: WebhookMutantOptions },
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const server = http.createServer(createWebhookReceiverHandler(options));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn({ url });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

export async function withCaptureHttpServer<T>(
  fn: (baseUrl: string, captured: CapturedHttpRequest[]) => Promise<T>
): Promise<T> {
  const captured: CapturedHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    captured.push({
      method: req.method || "GET",
      url: req.url || "/",
      headers: { ...req.headers }
    });
    sendJson(res, 200, { ok: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl, captured);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export function runNodeBenchScript(
  scriptPath: string,
  envOverrides: Record<string, string | undefined>,
  timeoutMs = 20000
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
      reject(new Error(`Timed out after ${timeoutMs}ms running node-bench script ${scriptPath}`));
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
