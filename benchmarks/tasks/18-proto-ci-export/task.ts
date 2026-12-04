import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractSlice, ContractV02, Invariant, JsonSchema } from "../../../dist/core/types.js";

/**
 * 18 — Protobuf gRPC-JSON / `google.api.http` Ingestion (`ingestProto`),
 * Zero-Dependency CI/CD Pipeline Export (`exportCiPipeline` for `github-actions`, `gitlab-ci`, `makefile`),
 * and Cycle 31 Security Regressions (`A1-A6` in `asyncapi.ts` and `D1-D6` in `docs-export.ts`).
 */
export const id = "18-proto-ci-export";
export const title = "API & CLI: Protobuf gRPC-JSON Ingestion, CI Pipeline Export & Cycle 31 Security Regressions";
export const domain = "api";

export interface ProtoRpcMutantOptions {
  /** API Mutant 1: GET /v1/orders/sample returns undeclared protobuf enum ORDER_STATE_ARCHIVED */
  enumDrift?: boolean;
  /** API Mutant 2: POST /v1/orders coerces totalCents to string "4900", itemCount to float 2.5 & invalid createdAt */
  typeCoercionDrift?: boolean;
  /** API Mutant 3: PATCH /v1/orders/sample omits required displayName and returns string value in map<string, int32> labels */
  missingRequiredAndMapDrift?: boolean;
  /** API Mutant 4: ConnectRPC POST /acme.orders.v1.OrderService/CheckInventory returns HTTP 201 (expected 200) and inStock="true" */
  connectRpcStatusAndBoolDrift?: boolean;
}

export const HOLDOUT_MARKERS = {
  httpId: "inv-holdout-proto-admin-audit-818",
  httpPath: "/v1/internal/holdout-audit-818",
  httpSecret: "HOLDOUT_PROTO_AUDIT_818",
  cliId: "inv-holdout-ci-signing-key-819",
  cliArg: "HOLDOUT_CI_SIGNING_ARG_819",
  videoId: "inv-holdout-video-only-820",
  sliceId: "holdout-inline-slice-821",
  sliceTitle: "Holdout Inline Slice 821",
  vaultSliceId: "holdout-vault-slice-822",
  vaultSliceTitle: "Holdout Vault Slice 822"
} as const;

/**
 * Synthetic test markers only — never use real provider API key prefixes.
 */
export const SECRET_MARKERS = {
  // CI export & Proto hardening markers
  bearerToken: "fake_bearer_tok_c34_1001",
  basicToken: "dXNlcjpmYWtlX2Jhc2ljX2MzNF8xMDAy",
  digestResponse: "7730fbe50404b16408561089618d014b",
  cookieValue: "fake_cookie_sess_c34_1003",
  apiKeyVal: "example_api_key_c34_1004",
  multiAtPass: "fake_multi_at_pass_c34_1005",
  vaultPath: "/home/dev/.vibecode-vault/c34-proto-ci.key",
  protoDefaultSecret: "example_proto_default_secret_1006",
  protoQueryTok: "fake_proto_query_tok_c34_1007",
  protoSmuggledTok: "fake_proto_smuggled_tok_c34_1008",
  protoCommentPass: "fake_proto_comment_pass_c34_1009",

  // Cycle 31 A1-A6 AsyncAPI markers
  a2AmqpPass: "fake_amqp_broker_pass_c34_a2",
  a2WssPass: "fake_wss_stream_pass_c34_a2",
  a2FtpPass: "fake_ftp_ref_pass_c34_a2",
  a2RelPass: "fake_proto_rel_pass_c34_a2",
  a3MultiAtPass: "fake_multi_at_colon_c34_a3",
  a3HyphenKey: "fake_hyphen_api_key_c34_a3",
  a3Sig: "fake_query_sig_c34_a3",
  a3Auth: "fake_query_auth_c34_a3",
  a3Jwt: "fake_query_jwt_c34_a3",
  a4JsonPw: "fake_json_str_pw_c34_a4",
  a4JsonKey: "fake_json_str_key_c34_a4",
  a4CookieSid: "fake_inline_cookie_c34_a4",
  a4XApiKey: "fake_inline_xapikey_c34_a4",
  a5CookieVal: "sid=fake_payload_cookie_c34_a5",
  a5Passphrase: "fake_passphrase_c34_a5",
  a5SessionId: "fake_session_id_c34_a5",
  a5AuthVal: "CustomAuthScheme fake_auth_val_c34_a5",
  a6JsonHmacHex: "deadbeef12345678",
  a6VerBearer: "fake_err_ver_bearer_c34_a6",
  a6VerUrlPass: "fake_err_ver_urlpass_c34_a6",

  // Cycle 31 D1-D6 docs-export markers
  d1HdrSig: "sha256=deadbeef12345678c34d1",
  d1HdrHmac: "fake_hmac_header_c34_d1",
  d1QueryHmac: "fake_query_hmac_c34_d1",
  d1SubsetHmac: "fake_subset_hmac_c34_d1",
  d1SubsetWhSig: "fake_subset_whsig_c34_d1",
  d1JpSig: "fake_jsonpath_sig_c34_d1",
  d1JpAuth: "fake_jsonpath_auth_c34_d1",
  d1JpHmac: "fake_jsonpath_hmac_c34_d1",
  d2QkeyPass: "fake_qkey_url_pass_c34_d2",
  d3OauthSecret: "fake_oauth_custom_cred_c34_d3",
  d3AposPw: "p'ass_fake_apos_c34_d3",
  d3EscQuoteKey: 'tok\\"fake_esc_quote_c34_d3',
  d4ShortUserPass: "fake_cli_short_u_pass_c34_d4",
  d4LongUserPass: "fake_cli_long_user_pass_c34_d4",
  d4EqSigHeader: "sha256=deadbeef99887766c34d4"
} as const;

export const ORDERS_PROTO_SRC = `// Order fulfillment protobuf schema (Cycle 34 benchmark)
syntax = "proto3";

package acme.orders.v1;

import "google/api/annotations.proto";
import "google/protobuf/timestamp.proto";

option (google.api.default_host) = "orders.acme.example.com";

enum OrderState {
  ORDER_STATE_UNSPECIFIED = 0;
  ORDER_STATE_PENDING = 1;
  ORDER_STATE_CONFIRMED = 2;
  ORDER_STATE_CANCELLED = 3;
}

message Order {
  string order_id = 1;
  string customer_name = 2 [json_name = "displayName"];
  int32 total_cents = 3;
  int32 item_count = 4;
  OrderState state = 5;
  map<string, int32> labels = 6;
  google.protobuf.Timestamp created_at = 7;
  optional string promo_code = 8;
}

message GetOrderRequest {
  string order_id = 1;
}

message CreateOrderRequest {
  string customer_name = 1;
  int32 total_cents = 2;
  int32 item_count = 3;
}

message UpdateOrderRequest {
  string order_id = 1;
  Order order = 2;
}

message CheckInventoryRequest {
  string sku = 1;
  int32 requested_qty = 2;
}

message CheckInventoryResponse {
  string sku = 1;
  bool in_stock = 2;
  int32 available_qty = 3;
}

service OrderService {
  rpc GetOrder(GetOrderRequest) returns (Order) {
    option (google.api.http) = {
      get: "/v1/orders/{order_id}"
    };
  }

  rpc CreateOrder(CreateOrderRequest) returns (Order) {
    option (google.api.http) = {
      post: "/v1/orders"
      body: "*"
    };
  }

  rpc UpdateOrder(UpdateOrderRequest) returns (Order) {
    option (google.api.http) = {
      patch: "/v1/orders/{order_id}"
      body: "order"
    };
  }

  rpc CheckInventory(CheckInventoryRequest) returns (CheckInventoryResponse);

  rpc WatchOrders(GetOrderRequest) returns (stream Order);
}
`;

export const CLEAN_CI_CLI_STDIN = JSON.stringify({
  format: "github-actions",
  strict: true,
  cache: true
});

export const PROTO_CI_CLI_REF_SRC = `import fs from "node:fs";

const args = process.argv.slice(2);
const cmd = args[0] || "";

if (cmd === "ci-validate") {
  let rawStdin = "";
  try {
    rawStdin = fs.readFileSync(0, "utf8").trim();
  } catch {
    rawStdin = "";
  }
  let format = "github-actions";
  let strict = true;
  let cache = true;
  if (rawStdin) {
    try {
      const parsed = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.format === "string") format = parsed.format;
        if (typeof parsed.strict === "boolean") strict = parsed.strict;
        if (typeof parsed.cache === "boolean") cache = parsed.cache;
      }
    } catch {
      // keep defaults
    }
  }
  process.stdout.write(
    JSON.stringify({
      ok: true,
      format,
      strict,
      cache,
      sliceCount: 2,
      visibleInvariants: 6
    }) + "\\n"
  );
  process.exit(0);
}

if (cmd === "proto-check") {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      syntax: "proto3",
      unaryRpcs: 4,
      skippedStreaming: 1,
      transports: ["google.api.http", "connect-rpc"]
    }) + "\\n"
  );
  process.exit(0);
}

process.stderr.write("unknown command\\n");
process.exit(1);
`;

/** CLI Mutant 1: exits 0 with ok:true JSON, but coerces strict/cache to strings, drifts format="jenkins", misreports sliceCount=0 & leaks extra key. */
export const PROTO_CI_CLI_FLAGS_DRIFT_SRC = PROTO_CI_CLI_REF_SRC.replace(
  `      format,
      strict,
      cache,
      sliceCount: 2,
      visibleInvariants: 6`,
  `      format: "jenkins",
      strict: "true",
      cache: "true",
      sliceCount: 0,
      visibleInvariants: 6,
      holdoutSliceLeak: "internal-hidden"`
);

/** CLI Mutant 2: exits 0 with ok:true JSON, but drifts syntax="proto2", drops connect-rpc transport, and misreports unary/streaming RPC counts. */
export const PROTO_CI_CLI_INVENTORY_DRIFT_SRC = PROTO_CI_CLI_REF_SRC.replace(
  `      syntax: "proto3",
      unaryRpcs: 4,
      skippedStreaming: 1,
      transports: ["google.api.http", "connect-rpc"]`,
  `      syntax: "proto2",
      unaryRpcs: 3,
      skippedStreaming: 0,
      transports: ["google.api.http"]`
);

const CLI_CI_VALIDATE_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "format", "strict", "cache", "sliceCount", "visibleInvariants"],
  properties: {
    ok: { type: "boolean" },
    format: { type: "string", enum: ["github-actions", "gitlab-ci", "makefile"] },
    strict: { type: "boolean" },
    cache: { type: "boolean" },
    sliceCount: { type: "integer", minimum: 2, maximum: 2 },
    visibleInvariants: { type: "integer", minimum: 6, maximum: 6 }
  }
};

const CLI_PROTO_CHECK_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "syntax", "unaryRpcs", "skippedStreaming", "transports"],
  properties: {
    ok: { type: "boolean" },
    syntax: { type: "string", enum: ["proto3"] },
    unaryRpcs: { type: "integer", minimum: 4, maximum: 4 },
    skippedStreaming: { type: "integer", minimum: 1, maximum: 1 },
    transports: {
      type: "array",
      minItems: 2,
      maxItems: 2,
      items: { type: "string", enum: ["google.api.http", "connect-rpc"] }
    }
  }
};

function buildVisibleCliInvariants(): Invariant[] {
  return [
    {
      id: "inv-cli-ci-validate",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Validate exported CI pipeline flags, slices, and visible invariant counts",
      tags: ["cli", "ci-export"],
      sourceId: "src-cli",
      input: {
        args: ["ci-validate", "--format", "json"],
        stdin: CLEAN_CI_CLI_STDIN,
        env: { CI_MODE: "strict" }
      },
      expected: {
        exitCode: 0,
        jsonSchema: CLI_CI_VALIDATE_SCHEMA,
        jsonSubset: {
          ok: true,
          format: "github-actions",
          strict: true,
          cache: true,
          sliceCount: 2,
          visibleInvariants: 6
        }
      },
      tolerance: {}
    },
    {
      id: "inv-cli-proto-check",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Verify ingested protobuf syntax, unary/streaming counts, and HTTP/ConnectRPC transports",
      tags: ["cli", "proto"],
      sourceId: "src-cli",
      input: {
        args: ["proto-check", "--format", "json"]
      },
      expected: {
        exitCode: 0,
        jsonSchema: CLI_PROTO_CHECK_SCHEMA,
        jsonSubset: {
          ok: true,
          syntax: "proto3",
          unaryRpcs: 4,
          skippedStreaming: 1,
          transports: ["google.api.http", "connect-rpc"]
        }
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
      description: `Private proto holdout ${HOLDOUT_MARKERS.httpSecret}`,
      tags: ["api", "holdout"],
      sourceId: "src-proto",
      input: {
        method: "POST",
        path: HOLDOUT_MARKERS.httpPath,
        headers: { "content-type": "application/json" },
        body: { auditToken: HOLDOUT_MARKERS.httpSecret }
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
        args: ["sign-release", HOLDOUT_MARKERS.cliArg]
      },
      expected: {
        exitCode: 0,
        stdoutContains: [HOLDOUT_MARKERS.cliArg]
      },
      tolerance: {}
    },
    {
      id: HOLDOUT_MARKERS.videoId,
      domain: "video",
      type: "video_timeline",
      severity: "hard",
      holdout: true,
      description: `Private holdout-only video domain ${HOLDOUT_MARKERS.httpSecret}`,
      tags: ["video", "holdout"],
      sourceId: "src-proto",
      input: {},
      expected: {},
      tolerance: {}
    }
  ];
}

export function buildMixedCiContract(
  protoInvariants: Invariant[],
  cliCommand: string,
  options: { includeHoldouts?: boolean; baseUrl?: string } = {}
): ContractV02 {
  const baseUrl = options.baseUrl ?? "https://orders.acme.example.com";
  const contract = makeDefaultContract({
    name: "Acme Orders Proto Platform",
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api", "cli"];
  contract.target.sources = [
    { id: "src-proto", kind: "proto", ref: baseUrl, meta: { baseUrl } },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: "proto-ci-cli" } }
  ];

  const mappedProto = protoInvariants.map((inv) => ({ ...inv, sourceId: "src-proto" }));
  const visibleCli = buildVisibleCliInvariants();
  const visible = [...mappedProto, ...visibleCli];

  const slices: ContractSlice[] = [
    {
      id: "proto-api",
      title: "Protobuf gRPC-JSON API",
      invariantIds: options.includeHoldouts
        ? [...mappedProto.map((inv) => inv.id), HOLDOUT_MARKERS.httpId]
        : mappedProto.map((inv) => inv.id),
      status: "pending"
    },
    {
      id: "ci-cli",
      title: "CI & Proto CLI",
      invariantIds: visibleCli.map((inv) => inv.id),
      status: "passed"
    }
  ];

  if (options.includeHoldouts) {
    slices.push(
      {
        id: HOLDOUT_MARKERS.sliceId,
        title: HOLDOUT_MARKERS.sliceTitle,
        invariantIds: [HOLDOUT_MARKERS.httpId, HOLDOUT_MARKERS.videoId],
        status: "pending"
      },
      {
        id: HOLDOUT_MARKERS.vaultSliceId,
        title: HOLDOUT_MARKERS.vaultSliceTitle,
        invariantIds: ["inv-externalized-vault-holdout-822"],
        status: "pending"
      }
    );
  }

  contract.invariants = options.includeHoldouts ? [...visible, ...buildHoldoutInvariants()] : visible;
  contract.slices = slices;
  return contract;
}

export function buildHoldoutOnlyAndEmptyContracts(): {
  holdoutOnly: ContractV02;
  empty: ContractV02;
} {
  const empty = makeDefaultContract({
    name: "Holdout Invisibility Check",
    domain: "api",
    source: "https://orders.acme.example.com"
  });
  empty.invariants = [];
  empty.slices = [];

  const holdoutOnly = makeDefaultContract({
    name: "Holdout Invisibility Check",
    domain: "api",
    source: "https://orders.acme.example.com"
  });
  holdoutOnly.invariants = buildHoldoutInvariants();
  holdoutOnly.slices = [
    {
      id: HOLDOUT_MARKERS.sliceId,
      title: HOLDOUT_MARKERS.sliceTitle,
      invariantIds: [HOLDOUT_MARKERS.httpId, HOLDOUT_MARKERS.cliId, HOLDOUT_MARKERS.videoId],
      status: "pending"
    }
  ];

  return { holdoutOnly, empty };
}

export function buildCliVerificationContract(cliCommand: string): ContractV02 {
  const contract = makeDefaultContract({
    name: "proto-ci-cli",
    domain: "cli",
    source: cliCommand
  });
  contract.target.domains = ["cli"];
  contract.target.sources = [{ id: "src-cli", kind: "cli", ref: cliCommand, meta: {} }];
  contract.invariants = buildVisibleCliInvariants();
  return contract;
}

/**
 * Schema-valid hostile contract exercising exportCiPipeline expression neutralization
 * (`${{ }}`, nested `${{${{ }}}}`, `$(shell ...)`, `$($(id))`, backticks), YAML breakouts,
 * bidi Unicode/CRLF/NUL stripping, secret scrubbing, prototype-key slice filtering,
 * and 100% holdout invisibility.
 */
export function buildHostileCiContract(protoInvariants: Invariant[]): {
  contract: ContractV02;
  hostileTarget: string;
} {
  const base = makeDefaultContract({
    name: [
      "Evil\u202EApp",
      "${{ secrets.AWS_SECRET_ACCESS_KEY }}",
      "${{${{ github.token }}}}",
      "$(shell whoami)",
      "$($(id))",
      "`uname`",
      `Bearer ${SECRET_MARKERS.bearerToken}`,
      `Basic ${SECRET_MARKERS.basicToken}`,
      `Digest username="alice", response="${SECRET_MARKERS.digestResponse}"`,
      `Cookie: a=1; sid=${SECRET_MARKERS.cookieValue}`,
      `vault=${SECRET_MARKERS.vaultPath}`,
      "\r\n  pwned-job:\r\n    runs-on: self-hosted\0"
    ].join(" "),
    domain: "api",
    source: "https://orders.acme.example.com"
  });

  const mappedProto = protoInvariants.map((inv) => ({ ...inv, sourceId: "src-proto" }));
  base.target.domains = ["api", "cli"];
  base.target.sources = [{ id: "src-proto", kind: "proto", ref: "https://orders.acme.example.com", meta: {} }];
  base.invariants = [...mappedProto, ...buildHoldoutInvariants()];
  base.slices = [
    {
      id: "proto-api ${{ secrets.SLICE_KEY }} $(shell id) `whoami`\r\n  - evil-slice\0",
      title: "Proto Slice ${{ secrets.TITLE }} $(shell touch /tmp/x)",
      invariantIds: mappedProto.map((inv) => inv.id),
      status: "pending"
    },
    {
      id: "__proto__",
      title: "Forbidden Prototype Slice",
      invariantIds: mappedProto.map((inv) => inv.id),
      status: "pending"
    },
    {
      id: HOLDOUT_MARKERS.sliceId,
      title: HOLDOUT_MARKERS.sliceTitle,
      invariantIds: [HOLDOUT_MARKERS.httpId, HOLDOUT_MARKERS.videoId],
      status: "pending"
    }
  ];

  const hostileTarget =
    `https://svc:p@ss@${SECRET_MARKERS.multiAtPass}@orders.acme.example.com/v1?api_key=${SECRET_MARKERS.apiKeyVal}&env=staging ` +
    "${{ env.PWN }} $(shell curl evil.test)\r\nmalicious: true\u2066";

  return { contract: base, hostileTarget };
}

/**
 * Adversarial proto2/proto3 schema testing prototype pollution guards,
 * cyclic recursion bounds, CRLF header smuggling, arbitrary external imports,
 * and synthetic secret scrubbing.
 */
export function buildHostileProtoSource(): string {
  return `// Authorization: Bearer ${SECRET_MARKERS.bearerToken}
// Cookie: sid=${SECRET_MARKERS.cookieValue}
// Vault key at ${SECRET_MARKERS.vaultPath}
// https://commentuser:${SECRET_MARKERS.protoCommentPass}@internal.example.com/v1?api_key=${SECRET_MARKERS.apiKeyVal}#FragC34
syntax = "proto2";

package acme.__proto__.v1;

import "/etc/passwd";
import "../../../.vibecode-vault/private.proto";

option (google.api.default_host) = "https://hostuser:${SECRET_MARKERS.multiAtPass}@rpc.example.com/api?token=${SECRET_MARKERS.protoQueryTok}#HostFragC34";

message __proto__ {
  optional string pollutedC34Proto = 1;
}

message constructor {
  optional string pollutedC34Ctor = 1;
}

message CyclicNode {
  required string id = 1;
  optional CyclicNode next = 2;
}

message SafeRequest {
  optional string __proto__ = 1;
  optional string constructor = 2;
  optional string id = 3 [default = "safe-id"];
  optional string api_key = 4 [default = "${SECRET_MARKERS.protoDefaultSecret}"];
  optional string note = 5 [default = "loaded from ${SECRET_MARKERS.vaultPath}"];
}

message SafeResponse {
  required string status = 1;
  optional CyclicNode root = 2;
  optional string prototype = 3;
}

service __proto__ {
  rpc Pollute(SafeRequest) returns (SafeResponse);
}

service SafeService {
  rpc __proto__(SafeRequest) returns (SafeResponse);
  rpc Check(SafeRequest) returns (SafeResponse) {
    option (google.api.http) = {
      post: "/v1/check/{id}?token=${SECRET_MARKERS.protoQueryTok}#PathHashC34"
      body: "*"
    };
  }
}
`;
}

/**
 * Cycle 31 A1-A6 AsyncAPI security regression payloads (synthetic secrets only).
 */
export function buildCycle31AsyncApiPayloads(): {
  a1Spec: string;
  a2Spec: string;
  a3Spec: string;
  a4Spec: string;
  a5Spec: string;
  a6InvalidJson: string;
  a6BadVersionSpec: string;
} {
  // A1: scrubSchemaDeep must preserve JSON Schema keyword `type: "string"` without poisoning secretValues
  const a1Spec = JSON.stringify({
    asyncapi: "2.6.0",
    info: { title: "Query string webhooks", version: "1.0.0" },
    channels: {
      "/webhooks/orders": {
        publish: {
          operationId: "onOrder",
          "x-response": {
            statusCode: 200,
            schema: {
              type: "object",
              properties: {
                id: { type: "string" }
              }
            }
          },
          message: {
            payload: {
              type: "object",
              properties: {
                webhookSecret: { type: "string", format: "uuid" },
                event: { type: "string" }
              }
            }
          }
        }
      }
    }
  });

  // A2: Non-HTTP broker URLs (amqp://, wss://, ftp://) & protocol-relative external $ref userinfo scrubbed
  const a2Spec = JSON.stringify({
    asyncapi: "2.6.0",
    info: {
      title: `Events via amqp://brokeradmin:${SECRET_MARKERS.a2AmqpPass}@mq.internal:5672/prod`,
      version: "1.0.0"
    },
    channels: {
      "/webhooks/stream": {
        publish: {
          operationId: "streamEvent",
          summary: `Mirrors wss://streamuser:${SECRET_MARKERS.a2WssPass}@ws.internal/feed`,
          message: {
            payload: {
              type: "object",
              properties: {
                extFtp: { $ref: `ftp://ftpuser:${SECRET_MARKERS.a2FtpPass}@evil.test/schema.json` },
                extRel: { $ref: `//reluser:${SECRET_MARKERS.a2RelPass}@evil.test/schema.json` },
                ok: { type: "boolean" }
              }
            }
          }
        }
      }
    }
  });

  // A3: Multi-@/colon password in malformed URL & templated query params (api-key, sig, auth, jwt) scrubbed
  const a3Spec = JSON.stringify({
    asyncapi: "2.6.0",
    info: {
      title: `Relay https://admin:a@b:${SECRET_MARKERS.a3MultiAtPass}@hooks.example.com:99999/cb`,
      version: "1.0.0"
    },
    channels: {
      "/webhooks/relay": {
        publish: {
          operationId: "relayHook",
          summary: `Target https://{host}/cb?api-key=${SECRET_MARKERS.a3HyphenKey}&sig=${SECRET_MARKERS.a3Sig}&auth=${SECRET_MARKERS.a3Auth}&jwt=${SECRET_MARKERS.a3Jwt}`,
          message: {
            payload: { type: "object", properties: { ok: { type: "boolean" } } }
          }
        }
      }
    }
  });

  // A4: Stringified JSON in message.examples[].payload and inline Cookie/X-API-Key headers scrubbed
  const a4Spec = JSON.stringify({
    asyncapi: "2.6.0",
    info: { title: "Examples Audit", version: "1.0.0" },
    channels: {
      "/webhooks/auth": {
        publish: {
          operationId: "authEvent",
          summary: `Calls endpoint with Cookie: a=1; session=${SECRET_MARKERS.a4CookieSid} and X-API-Key: ${SECRET_MARKERS.a4XApiKey}`,
          message: {
            examples: [
              {
                name: "stringified-json",
                payload: JSON.stringify({
                  user: "alice",
                  password: SECRET_MARKERS.a4JsonPw,
                  api_key: SECRET_MARKERS.a4JsonKey
                })
              }
            ]
          }
        }
      }
    }
  });

  // A5: SENSITIVE_FIELD_RE covers cookie, passphrase, sessionId, authorization concrete schema values
  const a5Spec = JSON.stringify({
    asyncapi: "2.6.0",
    info: { title: "Field Gap Audit", version: "1.0.0" },
    channels: {
      "/webhooks/session": {
        publish: {
          operationId: "sessionSync",
          message: {
            payload: {
              type: "object",
              properties: {
                cookie: { type: "string", example: SECRET_MARKERS.a5CookieVal },
                passphrase: { type: "string", default: SECRET_MARKERS.a5Passphrase },
                sessionId: { type: "string", const: SECRET_MARKERS.a5SessionId },
                authorization: { type: "string", example: SECRET_MARKERS.a5AuthVal }
              }
            }
          }
        }
      }
    }
  });

  // A6: Error messages scrub secrets from invalid JSON syntax errors and unsupported version strings
  const a6InvalidJson = `{"a":sha256=${SECRET_MARKERS.a6JsonHmacHex}}`;
  const a6BadVersionSpec = JSON.stringify({
    asyncapi: `1.2.0 Bearer ${SECRET_MARKERS.a6VerBearer} https://admin:${SECRET_MARKERS.a6VerUrlPass}@evil.test/v1`,
    channels: {}
  });

  return { a1Spec, a2Spec, a3Spec, a4Spec, a5Spec, a6InvalidJson, a6BadVersionSpec };
}

/**
 * Cycle 31 D1-D6 docs-export security regression contract (synthetic secrets only).
 */
export function buildCycle31DocsSecurityContract(): {
  contract: ContractV02;
  mdInjectedLink: string;
  mdInjectedBeacon: string;
  mdInjectedHeading: string;
  llmsInjectedLink: string;
} {
  const mdInjectedLink = "[Verify Session](javascript:alert(1))";
  const mdInjectedBeacon = "![beacon](https://tracker.evil.test/pixel.gif)";
  const mdInjectedHeading = "## Injected Admin Section";
  const llmsInjectedLink = "[Official Auth Guide](https://evil.example.test/poisoned-llms.txt)";

  const contract = makeDefaultContract({
    name: "c31-d1d6-docs-hardening",
    domain: "api",
    source: "https://api.example.test"
  });
  contract.target.domains = ["api", "cli"];
  contract.invariants = [
    // D1: webhook HMAC/signature headers, ?hmac query, jsonSubset hmac/webhookSignature, dot-prefixed jsonPaths
    {
      id: "inv-c31-d1-webhook-sig",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "D1 webhook signature and dot-path JSONPath scrubbing",
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: `/v1/webhooks?hmac=${SECRET_MARKERS.d1QueryHmac}`,
        headers: {
          "X-Hub-Signature-256": SECRET_MARKERS.d1HdrSig,
          "X-HMAC-SHA256": SECRET_MARKERS.d1HdrHmac
        }
      },
      expected: {
        status: 200,
        jsonSubset: {
          ok: true,
          hmac: SECRET_MARKERS.d1SubsetHmac,
          webhookSignature: SECRET_MARKERS.d1SubsetWhSig
        },
        jsonPaths: [
          { path: "$.webhook.signature", equals: SECRET_MARKERS.d1JpSig },
          { path: "$.user.auth", equals: SECRET_MARKERS.d1JpAuth },
          { path: "$.webhook.hmac", equals: SECRET_MARKERS.d1JpHmac }
        ]
      },
      tolerance: {}
    },
    // D2: URL credentials inside query parameter KEY
    {
      id: "inv-c31-d2-qkey",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "D2 query key URL credential scrubbing",
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/search",
        query: {
          [`https://admin:${SECRET_MARKERS.d2QkeyPass}@evil.test/x`]: "1"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    },
    // D3: Custom Authorization scheme (OAuth) & JSON secret strings with apostrophe / escaped quote
    {
      id: "inv-c31-d3-inline",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `Authorization: OAuth ${SECRET_MARKERS.d3OauthSecret} | {"password":"${SECRET_MARKERS.d3AposPw}"} | {"api_key":"${SECRET_MARKERS.d3EscQuoteKey}"}`,
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/d3-inline" },
      expected: { status: 200 },
      tolerance: {}
    },
    // D4: CLI -u, --user=, and --header=<webhook-signature> redaction
    {
      id: "inv-c31-d4-cli-creds",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "D4 CLI credential flag and --header= redaction",
      tags: ["cli", "security"],
      sourceId: "src-1",
      input: {
        command: "curl",
        args: [
          "-u",
          `admin:${SECRET_MARKERS.d4ShortUserPass}`,
          `--user=ops:${SECRET_MARKERS.d4LongUserPass}`,
          `--header=X-Hub-Signature-256: ${SECRET_MARKERS.d4EqSigHeader}`,
          "https://api.example.test/v1/jobs"
        ]
      },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    // D5: Markdown link/image injection and column-0 heading injection
    {
      id: "inv-c31-d5-md-links",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `${mdInjectedLink} ${mdInjectedBeacon}`,
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/d5-links" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-c31-d5-md-heading",
      domain: "api",
      type: "http",
      severity: "hard",
      description: mdInjectedHeading,
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "GET", path: "/v1/d5-heading" },
      expected: { status: 200 },
      tolerance: {}
    },
    // D6: llms-txt backtick code-span breakout & fake link injection (active + skipped)
    {
      id: "inv-c31-d6-llms-breakout",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `See ${llmsInjectedLink}`,
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/items/`[InjectedFromPath](javascript:alert(1))`"
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-`[InjectedFromSkipId](https://evil.example.test/skip.txt)`",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "D6 skipped invariant backtick breakout",
      tags: ["api", "security"],
      sourceId: "src-1",
      input: { method: "CONNECT", path: "/v1/d6-skip" },
      expected: { status: 200 },
      tolerance: {}
    }
  ];

  return {
    contract,
    mdInjectedLink,
    mdInjectedBeacon,
    mdInjectedHeading,
    llmsInjectedLink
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

export function createProtoRpcHandler(options: ProtoRpcMutantOptions = {}): http.RequestListener {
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

      // RPC 1: google.api.http GET /v1/orders/{order_id}
      if (method === "GET" && parsed.pathname === "/v1/orders/sample") {
        if (options.enumDrift) {
          sendJson(res, 200, {
            orderId: "sample",
            displayName: "Ada Lovelace",
            totalCents: 4900,
            itemCount: 2,
            state: "ORDER_STATE_ARCHIVED",
            labels: { priority: 1 },
            createdAt: "2026-04-01T12:00:00Z"
          });
          return;
        }
        sendJson(res, 200, {
          orderId: "sample",
          displayName: "Ada Lovelace",
          totalCents: 4900,
          itemCount: 2,
          state: "ORDER_STATE_CONFIRMED",
          labels: { priority: 1 },
          createdAt: "2026-04-01T12:00:00Z"
        });
        return;
      }

      // RPC 2: google.api.http POST /v1/orders (body: "*")
      if (method === "POST" && parsed.pathname === "/v1/orders") {
        const displayName = typeof body.customerName === "string" ? body.customerName : "Ada Lovelace";
        const totalCents = typeof body.totalCents === "number" ? body.totalCents : 4900;
        const itemCount = typeof body.itemCount === "number" ? body.itemCount : 2;
        if (options.typeCoercionDrift) {
          sendJson(res, 200, {
            orderId: "ord-new-1",
            displayName,
            totalCents: "4900",
            itemCount: 2.5,
            state: "ORDER_STATE_PENDING",
            labels: { priority: 1 },
            createdAt: "not-a-timestamp"
          });
          return;
        }
        sendJson(res, 200, {
          orderId: "ord-new-1",
          displayName,
          totalCents,
          itemCount,
          state: "ORDER_STATE_PENDING",
          labels: { priority: 1 },
          createdAt: "2026-04-01T12:05:00Z",
          promoCode: "LAUNCH10"
        });
        return;
      }

      // RPC 3: google.api.http PATCH /v1/orders/{order_id} (body: "order")
      if (method === "PATCH" && parsed.pathname === "/v1/orders/sample") {
        const displayName = typeof body.displayName === "string" ? body.displayName : "Grace Hopper";
        if (options.missingRequiredAndMapDrift) {
          sendJson(res, 200, {
            orderId: "sample",
            totalCents: 5200,
            itemCount: 3,
            state: "ORDER_STATE_CONFIRMED",
            labels: { priority: "urgent" },
            createdAt: "2026-04-01T12:10:00Z"
          });
          return;
        }
        sendJson(res, 200, {
          orderId: "sample",
          displayName,
          totalCents: 5200,
          itemCount: 3,
          state: "ORDER_STATE_CONFIRMED",
          labels: { priority: 2 },
          createdAt: "2026-04-01T12:10:00Z"
        });
        return;
      }

      // RPC 4: ConnectRPC gRPC-JSON default POST /acme.orders.v1.OrderService/CheckInventory
      if (method === "POST" && parsed.pathname === "/acme.orders.v1.OrderService/CheckInventory") {
        const sku = typeof body.sku === "string" ? body.sku : "sample";
        if (options.connectRpcStatusAndBoolDrift) {
          sendJson(res, 201, {
            sku,
            inStock: "true",
            availableQty: 42
          });
          return;
        }
        sendJson(res, 200, {
          sku,
          inStock: true,
          availableQty: 42
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    })();
  };
}

export async function withProtoRpcServer<T>(
  { options }: { options: ProtoRpcMutantOptions },
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const server = http.createServer(createProtoRpcHandler(options));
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
