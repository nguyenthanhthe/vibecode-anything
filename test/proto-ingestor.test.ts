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
  ingestProto,
  isProtoSchemaText,
  parseProtoSpec
} from "../dist/ingestors/proto.js";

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

function measureSchemaObjectDepth(schema: unknown, depth = 0): number {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return depth;
  const rec = schema as Record<string, unknown>;
  let max = depth;
  if (rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
    for (const val of Object.values(rec.properties as Record<string, unknown>)) {
      max = Math.max(max, measureSchemaObjectDepth(val, depth + 1));
    }
  }
  if (rec.items && typeof rec.items === "object") {
    max = Math.max(max, measureSchemaObjectDepth(rec.items, depth));
  }
  if (rec.additionalProperties && typeof rec.additionalProperties === "object") {
    max = Math.max(max, measureSchemaObjectDepth(rec.additionalProperties, depth + 1));
  }
  return max;
}

test("isProtoSchemaText accurately detects proto2/proto3 schemas and cleanly rejects sibling formats", () => {
  // Positive cases
  assert.equal(isProtoSchemaText('syntax = "proto3";\nmessage Ping { string id = 1; }'), true);
  assert.equal(isProtoSchemaText("\uFEFF// header comment\nsyntax = 'proto2';\nmessage Legacy { required string id = 1; }"), true);
  assert.equal(
    isProtoSchemaText(
      [
        "/* No syntax declaration (proto2 default) */",
        "package acme.v1;",
        "service EchoService {",
        "  rpc Echo (EchoRequest) returns (EchoResponse);",
        "}"
      ].join("\n")
    ),
    true
  );
  assert.equal(
    isProtoSchemaText(
      "service StreamSvc {\n  rpc Watch(stream WatchReq) returns (stream WatchRes);\n}"
    ),
    true
  );

  // Negative cases: OpenAPI, AsyncAPI, GraphQL, JSON, HTML, YAML, .http, .bru, Insomnia, cURL
  assert.equal(isProtoSchemaText(""), false);
  assert.equal(isProtoSchemaText("   \n\t "), false);
  assert.equal(isProtoSchemaText("openapi: 3.1.0\ninfo:\n  title: API\npaths:\n  /ping:\n    get: {}"), false);
  assert.equal(isProtoSchemaText("swagger: '2.0'\npaths:\n  /v1/items: {}"), false);
  assert.equal(isProtoSchemaText("asyncapi: '2.6.0'\nchannels:\n  webhooks/ping: {}"), false);
  assert.equal(isProtoSchemaText("type Query {\n  user(id: ID!): User\n}\ntype User { id: ID! }"), false);
  assert.equal(isProtoSchemaText('{"syntax":"proto3","service":"Fake"}'), false);
  assert.equal(isProtoSchemaText('[{"rpc":"GetUser"}]'), false);
  assert.equal(isProtoSchemaText("<!DOCTYPE html><html><body>syntax = \"proto3\";</body></html>"), false);
  assert.equal(isProtoSchemaText("<?xml version=\"1.0\"?><proto/>"), false);
  assert.equal(isProtoSchemaText("name: my-service\nsyntax: proto3\nversion: 1.0.0\n"), false);
  assert.equal(isProtoSchemaText("### Get users\nGET https://api.example.com/v1/users\nAccept: application/json\n"), false);
  assert.equal(isProtoSchemaText("@host = https://api.example.com\nPOST {{host}}/proto\n\nsyntax = \"proto3\";\n"), false);
  assert.equal(isProtoSchemaText("meta {\n  name: GetUser\n  type: http\n}\nget {\n  url: https://example.com/users\n}\n"), false);
  assert.equal(isProtoSchemaText("_type: export\n__export_format: 4\nresources: []\n"), false);
  assert.equal(isProtoSchemaText("curl -X POST https://api.example.com/rpc -d 'syntax = \"proto3\";'"), false);
  assert.equal(isProtoSchemaText('syntax = "proto3";\0\nservice S { rpc A(B) returns (C); }'), false);
  assert.equal(
    isProtoSchemaText(`syntax = "proto3";\n// ${"a".repeat(2 * 1024 * 1024 + 64)}\nservice S { rpc A(B) returns (C); }`),
    false
  );
});

test("parseProtoSpec parses proto3 with google.api.http, ConnectRPC defaults, nested types, maps, oneof, repeated, comments, and streaming flags", () => {
  const proto3 = `\uFEFF// User catalog protobuf schema
/* Multi-line
   block comment */
syntax = "proto3";

package acme.users.v1;

import "google/api/annotations.proto";
import "google/protobuf/timestamp.proto";

option go_package = "github.com/acme/users/v1;usersv1";
option (google.api.default_host) = "api.acme.example.com";

enum AccountStatus {
  ACCOUNT_STATUS_UNSPECIFIED = 0;
  ACCOUNT_STATUS_ACTIVE = 1;
  ACCOUNT_STATUS_SUSPENDED = 2;
}

message User {
  enum Role {
    ROLE_UNSPECIFIED = 0;
    ROLE_MEMBER = 1;
    ROLE_ADMIN = 2;
  }

  message Address {
    string city = 1;
    string postal_code = 2;
  }

  string user_id = 1;
  string full_name = 2 [json_name = "displayName"];
  optional string nickname = 3;
  Role role = 4;
  AccountStatus status = 5;
  repeated string tags = 6;
  map<string, int32> scores = 7;
  Address primary_address = 8;
  google.protobuf.Timestamp created_at = 9;
  int64 version_num = 10;
  string message = 11; // contextual keyword as field name
  oneof contact {
    string phone_number = 12;
    string slack_handle = 13;
  }
}

message GetUserRequest {
  string user_id = 1;
}

message CreateUserRequest {
  string full_name = 1;
  repeated string tags = 2;
}

message UpdateUserRequest {
  string user_id = 1;
  User user = 2;
}

message DeleteUserRequest {
  string name = 1;
}

message PingRequest {
  string caller = 1;
}

message PingResponse {
  bool ok = 1;
  string message = 2;
}

service UserService {
  rpc GetUser(GetUserRequest) returns (User) {
    option (google.api.http) = {
      get: "/v1/users/{user_id}"
    };
  }

  rpc CreateUser(CreateUserRequest) returns (User) {
    option (google.api.http) = {
      post: "/v1/users"
      body: "*"
      additional_bindings {
        post: "/v2/users"
        body: "*"
      }
    };
  }

  rpc UpdateUser(UpdateUserRequest) returns (User) {
    option (google.api.http) = {
      patch: "/v1/users/{user_id}"
      body: "user"
    };
  }

  rpc DeleteUser(DeleteUserRequest) returns (google.protobuf.Empty) {
    option (google.api.http) = {
      delete: "/v1/{name=orgs/*/users/*}"
    };
  }

  rpc Ping(PingRequest) returns (PingResponse);

  rpc WatchUsers(GetUserRequest) returns (stream User);
  rpc UploadUsers(stream CreateUserRequest) returns (PingResponse);
  rpc ChatUsers(stream PingRequest) returns (stream PingResponse);
}
`;

  const parsed = parseProtoSpec(proto3);
  assert.equal(parsed.syntax, "proto3");
  assert.equal(parsed.packageName, "acme.users.v1");
  assert.equal(parsed.baseUrl, "https://api.acme.example.com");

  // External imports warned and never read
  assert.ok(parsed.warnings.some((w) => w.includes("google/api/annotations.proto")));
  assert.ok(parsed.warnings.some((w) => w.includes("google/protobuf/timestamp.proto")));

  // Messages, nested messages, nested enums, maps, oneofs, repeated, optional, json_name
  assert.deepEqual(parsed.enums.AccountStatus, [
    "ACCOUNT_STATUS_UNSPECIFIED",
    "ACCOUNT_STATUS_ACTIVE",
    "ACCOUNT_STATUS_SUSPENDED"
  ]);
  const userMsg = parsed.messages.User;
  assert.ok(userMsg);
  assert.equal(userMsg.fullName, "acme.users.v1.User");
  assert.deepEqual(userMsg.nestedEnums.Role, ["ROLE_UNSPECIFIED", "ROLE_MEMBER", "ROLE_ADMIN"]);
  assert.ok(userMsg.nestedMessages.Address);
  assert.equal(userMsg.nestedMessages.Address.fullName, "acme.users.v1.User.Address");

  const byName = new Map(userMsg.fields.map((f) => [f.name, f]));
  assert.equal(byName.get("user_id")?.jsonName, "userId");
  assert.equal(byName.get("full_name")?.jsonName, "displayName");
  assert.equal(byName.get("nickname")?.optional, true);
  assert.equal(byName.get("tags")?.repeated, true);
  assert.equal(byName.get("scores")?.mapKeyType, "string");
  assert.equal(byName.get("scores")?.mapValueType, "int32");
  assert.equal(byName.get("message")?.type, "string");
  assert.equal(byName.get("phone_number")?.oneofGroup, "contact");
  assert.equal(byName.get("phone_number")?.optional, true);
  assert.equal(byName.get("slack_handle")?.oneofGroup, "contact");

  // RPCs: 5 unary (CreateUser has 1 additional_binding = 6 unary entries) + 3 streaming = 9
  assert.equal(parsed.rpcs.length, 9);

  const getUser = parsed.rpcs.find((r) => r.name === "GetUser");
  assert.ok(getUser);
  assert.equal(getUser.method, "GET");
  assert.equal(getUser.path, "/v1/users/sample");
  assert.equal(getUser.samplePayload, undefined);
  assert.equal(getUser.responseSchema?.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(getUser.responseSchema?.properties?.role, {
    type: "string",
    enum: ["ROLE_UNSPECIFIED", "ROLE_MEMBER", "ROLE_ADMIN"]
  });
  assert.deepEqual(getUser.responseSchema?.properties?.scores, {
    type: "object",
    additionalProperties: { type: "integer" }
  });
  assert.deepEqual(getUser.responseSchema?.properties?.tags, {
    type: "array",
    items: { type: "string" }
  });
  assert.deepEqual(getUser.responseSchema?.properties?.createdAt, {
    type: "string",
    format: "date-time"
  });
  // Optional and oneof fields must NOT be in required
  const reqFields = getUser.responseSchema?.required || [];
  assert.equal(reqFields.includes("userId"), true);
  assert.equal(reqFields.includes("displayName"), true);
  assert.equal(reqFields.includes("nickname"), false);
  assert.equal(reqFields.includes("phoneNumber"), false);
  assert.equal(reqFields.includes("slackHandle"), false);

  const createBindings = parsed.rpcs.filter((r) => r.name === "CreateUser");
  assert.equal(createBindings.length, 2);
  assert.equal(createBindings[0].method, "POST");
  assert.equal(createBindings[0].path, "/v1/users");
  assert.equal(createBindings[0].bodyField, "*");
  assert.deepEqual(createBindings[0].samplePayload, { fullName: "sample", tags: ["sample"] });
  assert.equal(createBindings[1].path, "/v2/users");

  const updateUser = parsed.rpcs.find((r) => r.name === "UpdateUser");
  assert.ok(updateUser);
  assert.equal(updateUser.method, "PATCH");
  assert.equal(updateUser.path, "/v1/users/sample");
  assert.equal(updateUser.bodyField, "user");
  const updateBody = updateUser.samplePayload as Record<string, unknown>;
  assert.equal(updateBody.userId, "sample");
  assert.equal(updateBody.displayName, "sample");
  assert.equal(updateBody.role, "ROLE_MEMBER");
  assert.deepEqual(updateBody.scores, { sampleKey: 1 });
  // Only one member of oneof synthesized
  assert.equal("phoneNumber" in updateBody, true);
  assert.equal("slackHandle" in updateBody, false);

  const deleteUser = parsed.rpcs.find((r) => r.name === "DeleteUser");
  assert.ok(deleteUser);
  assert.equal(deleteUser.method, "DELETE");
  assert.equal(deleteUser.path, "/v1/orgs/sample/users/sample");
  assert.equal(deleteUser.samplePayload, undefined);

  // ConnectRPC default POST /<pkg>.<Service>/<Method>
  const ping = parsed.rpcs.find((r) => r.name === "Ping");
  assert.ok(ping);
  assert.equal(ping.method, "POST");
  assert.equal(ping.fullService, "acme.users.v1.UserService");
  assert.equal(ping.path, "/acme.users.v1.UserService/Ping");
  assert.deepEqual(ping.samplePayload, { caller: "sample" });

  // Streaming flags + warnings
  const watch = parsed.rpcs.find((r) => r.name === "WatchUsers");
  const upload = parsed.rpcs.find((r) => r.name === "UploadUsers");
  const chat = parsed.rpcs.find((r) => r.name === "ChatUsers");
  assert.equal(watch?.clientStreaming, false);
  assert.equal(watch?.serverStreaming, true);
  assert.equal(upload?.clientStreaming, true);
  assert.equal(upload?.serverStreaming, false);
  assert.equal(chat?.clientStreaming, true);
  assert.equal(chat?.serverStreaming, true);
  assert.ok(parsed.warnings.some((w) => /WatchUsers.*server streaming/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /UploadUsers.*client streaming/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /ChatUsers.*bidirectional streaming/i.test(w)));
});

test("parseProtoSpec parses proto2 (required/optional/default/no-package ConnectRPC default POST /Service/Method)", () => {
  const proto2 = `
syntax = "proto2";

message LegacyItem {
  required int32 item_id = 1;
  optional string label = 2 [default = "widget"];
  repeated string notes = 3;
  reserved 10, 11 to 15;
  extensions 100 to 199;
}

message LookupRequest {
  required int32 item_id = 1;
}

service LegacyService {
  rpc Lookup(LookupRequest) returns (LegacyItem);
}
`;

  const parsed = parseProtoSpec(proto2);
  assert.equal(parsed.syntax, "proto2");
  assert.equal(parsed.packageName, undefined);
  assert.equal(parsed.rpcs.length, 1);

  const rpc = parsed.rpcs[0];
  assert.equal(rpc.fullService, "LegacyService");
  assert.equal(rpc.method, "POST");
  assert.equal(rpc.path, "/LegacyService/Lookup");
  assert.deepEqual(rpc.samplePayload, { itemId: 1 });
  // In proto2, only `required` fields are in responseSchema.required
  assert.deepEqual(rpc.responseSchema?.required, ["itemId"]);
  assert.deepEqual(validateJsonSchema({ itemId: 42 }, rpc.responseSchema), []);
  assert.ok(validateJsonSchema({ label: "missing-id" }, rpc.responseSchema).length > 0);
});

test("cyclic recursive messages and deep nesting (>12) are safely bounded without stack overflow", () => {
  // Build a 16-level deep non-cyclic chain plus direct & mutual recursion
  const chainDefs: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    const nextField = i < 15 ? `  Level${i + 1} child = 2;\n` : "";
    chainDefs.push(`message Level${i} {\n  string label = 1;\n${nextField}}`);
  }

  const cyclicProto = `
syntax = "proto3";
package graph.v1;

message Node {
  string id = 1;
  Node next = 2;
  repeated Node children = 3;
  map<string, Node> neighbors = 4;
}

message MutualA {
  string a_id = 1;
  MutualB b = 2;
}

message MutualB {
  string b_id = 1;
  MutualA a = 2;
}

${chainDefs.join("\n")}

service GraphService {
  rpc GetNode(Node) returns (Node);
  rpc GetMutual(MutualA) returns (MutualA);
  rpc GetDeep(Level0) returns (Level0);
}
`;

  const parsed = parseProtoSpec(cyclicProto);
  assert.equal(parsed.rpcs.length, 3);

  const nodeRpc = parsed.rpcs[0];
  const mutualRpc = parsed.rpcs[1];
  const deepRpc = parsed.rpcs[2];

  // Must serialize cleanly (no circular JS references)
  assert.ok(JSON.stringify(parsed).length > 0);

  // Depth strictly <= 12
  assert.ok(measureSchemaObjectDepth(nodeRpc.responseSchema) <= 12);
  assert.ok(measureSchemaObjectDepth(mutualRpc.responseSchema) <= 12);
  assert.ok(measureSchemaObjectDepth(deepRpc.responseSchema) <= 12);

  // Warnings emitted for cyclic refs & max depth
  assert.ok(parsed.warnings.some((w) => /cyclic message reference/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /max message nesting depth/i.test(w)));

  // Cyclic field `next` is NOT required so finite JSON validates cleanly
  assert.deepEqual(validateJsonSchema({ id: "root" }, nodeRpc.responseSchema), []);
  assert.deepEqual(
    validateJsonSchema(
      { id: "root", next: { id: "leaf" }, children: [{ id: "c1" }], neighbors: { east: { id: "e1" } } },
      nodeRpc.responseSchema
    ),
    []
  );
  // Drifted scalar type still caught
  assert.ok(validateJsonSchema({ id: 12345 }, nodeRpc.responseSchema).length > 0);

  // Synthesized samples are finite and valid against schemas
  assert.deepEqual(validateJsonSchema(nodeRpc.samplePayload, nodeRpc.requestSchema), []);
  assert.deepEqual(validateJsonSchema(mutualRpc.samplePayload, mutualRpc.requestSchema), []);
});

test("security hardening blocks prototype pollution, CRLF smuggling, arbitrary imports, and scrubs all secrets", async () => {
  const adversarialProto = `
// Authorization: Bearer CommentBearerSecret111
// Cookie: sid=CommentCookieSecret222
// Vault key at /home/runner/.vibecode-vault/grpc-signing.key
// Also https://commentuser:CommentPass333@internal.example.com/v1?api_key=CommentQueryKey444#CommentFrag555
/* Basic Q29tbWVudEJhc2ljNjY2 and Token CommentTok777 and Digest CommentDig888 and ApiKey CommentApi999 */
syntax = "proto2";

package acme.__proto__.v1;

import "/etc/passwd";
import "../../../.vibecode-vault/private.proto";
import "C:\\\\Windows\\\\win.ini";

option (google.api.default_host) = "https://hostuser:HostPass111@rpc.example.com/api?token=HostTok222#HostFrag333";

message __proto__ {
  optional string evil = 1;
}

message constructor {
  optional string evil_ctor = 1;
}

enum prototype {
  BAD = 0;
}

message SafeRequest {
  optional string __proto__ = 1;
  optional string constructor = 2;
  optional string id = 3 [default = "safe-id"];
  optional string api_key = 4 [default = "sk_live_DefaultFieldSecret444"];
  optional string webhook_secret = 5 [default = "whsec_DefaultWebhookSecret555"];
  optional string note = 6 [default = "loaded from C:\\\\Users\\\\dev\\\\.vibecode-vault\\\\cred.json"];
}

message SafeResponse {
  required string status = 1;
  optional string prototype = 2;
}

service __proto__ {
  rpc Pollute(SafeRequest) returns (SafeResponse);
}

service SafeService {
  rpc __proto__(SafeRequest) returns (SafeResponse);
  rpc Check(SafeRequest) returns (SafeResponse) {
    option (google.api.http) = {
      post: "/v1/check/{id}?token=PathQuerySecret666#PathHashSecret777"
      body: "*"
    };
  }
}
`;

  const result = await ingestProto({
    source: adversarialProto,
    baseUrl: "https://optuser:OptPass888@override.example.com/grpc?api_key=OptQuery999#OptHash000",
    headers: {
      "X-Safe-Client": "proto-test\r\nX-Smuggled: injected\r\nAuthorization: Bearer SmuggledValSecret123",
      "X-Evil\r\nAuthorization: Bearer SmuggledKeySecret456": "drop-me",
      Authorization: "Bearer GlobalBearerSecret789",
      Cookie: "session=GlobalCookieSecret012",
      "X-Api-Key": "GlobalApiKeySecret345",
      "X-Custom-Token": "Digest GlobalDigestSecret678",
      __proto__: "pollute-header"
    }
  });

  // 1. Zero prototype pollution
  assert.equal(({} as Record<string, unknown>).evil, undefined);
  assert.equal(({} as Record<string, unknown>).evil_ctor, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "evil"), false);
  assert.equal(result.sources[0]?.meta.packageName, "acme.v1");

  // 2. Only SafeService.Check survived (unsafe services/rpcs filtered)
  assert.equal(result.invariants.length, 1);
  const inv = result.invariants[0];
  assert.equal(inv.input.method, "POST");
  assert.equal(inv.input.path, "/v1/check/sample");

  // 3. CRLF smuggling neutralized and sensitive headers stripped
  const headers = inv.input.headers || {};
  assert.equal(headers["X-Safe-Client"], "proto-test");
  assert.equal(headers["content-type"], "application/json");
  for (const [k, v] of Object.entries(headers)) {
    assert.equal(/[\r\n]/.test(k), false, `Header key contained CRLF: ${JSON.stringify(k)}`);
    assert.equal(/[\r\n]/.test(v), false, `Header value contained CRLF: ${JSON.stringify(v)}`);
    assert.equal(
      /smuggled|evil|authorization|cookie|api-key|token|__proto__/i.test(k),
      false,
      `Unexpected sensitive/smuggled header retained: ${k}`
    );
  }

  // 4. Malicious imports ignored with warnings (and vault path scrubbed in warning)
  assert.ok(result.warnings.some((w) => /Ignored external proto import "\/etc\/passwd"/i.test(w.message)));
  assert.ok(result.warnings.some((w) => /Ignored external proto import/i.test(w.message)));

  // 5. Base URL sanitized
  assert.equal(result.sources[0]?.meta.baseUrl, "https://override.example.com/grpc");
  assert.equal(result.sources[0]?.meta.redactedSecrets, true);

  // 6. Contract + SPEC markdown contain ZERO leaked secrets or vault paths
  const contract = makeDefaultContract({ name: "proto-security-test", domain: "api", source: "inline" });
  contract.target.sources = result.sources;
  contract.invariants = result.invariants;
  contract.artifacts = result.artifacts;
  assert.equal(validateContract(contract).ok, true);

  const specMd = buildSpecMarkdown(contract);
  const combined = JSON.stringify(result) + "\n" + specMd;

  const forbiddenNeedles = [
    ".vibecode-vault",
    "CommentBearerSecret111",
    "CommentCookieSecret222",
    "commentuser",
    "CommentPass333",
    "CommentQueryKey444",
    "CommentFrag555",
    "Q29tbWVudEJhc2ljNjY2",
    "CommentTok777",
    "CommentDig888",
    "CommentApi999",
    "hostuser",
    "HostPass111",
    "HostTok222",
    "HostFrag333",
    "sk_live_DefaultFieldSecret444",
    "whsec_DefaultWebhookSecret555",
    "PathQuerySecret666",
    "PathHashSecret777",
    "optuser",
    "OptPass888",
    "OptQuery999",
    "OptHash000",
    "SmuggledValSecret123",
    "SmuggledKeySecret456",
    "GlobalBearerSecret789",
    "GlobalCookieSecret012",
    "GlobalApiKeySecret345",
    "GlobalDigestSecret678"
  ];
  for (const needle of forbiddenNeedles) {
    assert.equal(
      combined.includes(needle),
      false,
      `Sensitive secret leaked into proto ingest/SPEC output: ${needle}`
    );
  }
});

test("input validation and DoS bounds reject >2 MiB, NUL bytes, directories, missing/empty files, malformed text, no-RPC, and streaming-only specs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-proto-bounds-"));
  try {
    // 1. > 2 MiB inline & file
    const oversized = `syntax = "proto3";\n// ${"x".repeat(2 * 1024 * 1024 + 64)}\nservice S { rpc A(B) returns (C); }\n`;
    assert.throws(
      () => parseProtoSpec(oversized),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );
    await assert.rejects(
      () => ingestProto({ source: oversized }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );
    const oversizedFile = path.join(tmpDir, "big.proto");
    fs.writeFileSync(oversizedFile, oversized, "utf8");
    await assert.rejects(
      () => ingestProto({ source: oversizedFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 2. NUL byte inline & file
    assert.throws(
      () => parseProtoSpec('syntax = "proto3";\0\nservice S { rpc A(B) returns (C); }'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    const nulFile = path.join(tmpDir, "nul.proto");
    fs.writeFileSync(nulFile, Buffer.from('syntax = "proto3";\n\0service S { rpc A(B) returns (C); }\n', "utf8"));
    await assert.rejects(
      () => ingestProto({ source: nulFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 3. Directory, missing file, empty file, empty source
    await assert.rejects(
      () => ingestProto({ source: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );
    await assert.rejects(
      () => ingestProto({ source: path.join(tmpDir, "missing.proto") }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING" && Boolean(err.fallbackHint)
    );
    const emptyFile = path.join(tmpDir, "empty.proto");
    fs.writeFileSync(emptyFile, "", "utf8");
    await assert.rejects(
      () => ingestProto({ source: emptyFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );
    await assert.rejects(
      () => ingestProto({ source: "   " }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING" && Boolean(err.fallbackHint)
    );

    // 4. Malformed proto text & unsupported syntax
    assert.throws(
      () => parseProtoSpec('syntax = "proto3";\n/* unterminated comment'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseProtoSpec('syntax = "proto3";\nmessage Broken { string id = "unterminated'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => parseProtoSpec('syntax = "proto9";\nservice S { rpc A(B) returns (C); }'),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT" && Boolean(err.fallbackHint)
    );
    assert.throws(
      () => parseProtoSpec("not a valid proto file @@@"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 5. No-RPC proto
    assert.throws(
      () => parseProtoSpec('syntax = "proto3";\nmessage OnlyData { string id = 1; }'),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );

    // 6. Streaming-only proto: parseProtoSpec succeeds with warnings; ingestProto rejects with fallbackHint
    const streamingOnly = `
syntax = "proto3";
package stream.v1;
message Event { string id = 1; }
service StreamOnly {
  rpc Subscribe(Event) returns (stream Event);
  rpc Publish(stream Event) returns (Event);
}
`;
    const parsedStreamOnly = parseProtoSpec(streamingOnly);
    assert.equal(parsedStreamOnly.rpcs.length, 2);
    assert.ok(parsedStreamOnly.warnings.length >= 2);
    await assert.rejects(
      () => ingestProto({ source: streamingOnly }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && Boolean(err.fallbackHint)
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("google.api.http custom bindings, nested additional_bindings guard, GET-body guard, and RPC cap work safely", () => {
  const rpcs: string[] = [];
  for (let i = 0; i < 105; i += 1) {
    rpcs.push(`  rpc Op${i}(Req) returns (Res);`);
  }
  const bigProto = `
syntax = "proto3";
package cap.v1;
message Req { string id = 1; }
message Res { string ok = 1; }
service CapService {
  rpc CustomHead(Req) returns (Res) {
    option (google.api.http) = {
      custom: {
        kind: "HEAD"
        path: "/v1/custom/{id}"
      }
      additional_bindings: {
        get: "/v1/custom-alt/{id}"
        body: "*"
        additional_bindings: {
          get: "/v1/nested-forbidden"
        }
      }
    };
  }
${rpcs.join("\n")}
}
`;

  const parsed = parseProtoSpec(bigProto);
  assert.equal(parsed.rpcs.length, 100);
  assert.equal(parsed.rpcs[0].method, "HEAD");
  assert.equal(parsed.rpcs[0].path, "/v1/custom/sample");
  assert.equal(parsed.rpcs[1].method, "GET");
  assert.equal(parsed.rpcs[1].path, "/v1/custom-alt/sample");
  assert.equal(parsed.rpcs[1].samplePayload, undefined);
  assert.ok(parsed.warnings.some((w) => /nested google\.api\.http additional_bindings/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /ignoring request body/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /RPC limit \(100\) reached/i.test(w)));
});

test("live end-to-end ingestProto + verifyContract roundtrip passes 100% on honest receiver and fails on drifted response", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-proto-e2e-"));
  let goodServer: http.Server | null = null;
  let driftedServer: http.Server | null = null;

  try {
    const protoFile = path.join(tmpDir, "inventory.proto");
    const protoText = `
syntax = "proto3";
package acme.inventory.v1;

enum StockState {
  STOCK_STATE_UNSPECIFIED = 0;
  STOCK_STATE_IN_STOCK = 1;
  STOCK_STATE_OUT_OF_STOCK = 2;
}

message Item {
  string item_id = 1;
  string title = 2;
  int32 quantity = 3;
  StockState state = 4;
  map<string, string> labels = 5;
  optional string warehouse = 6;
}

message GetItemRequest {
  string item_id = 1;
}

message CreateItemRequest {
  string title = 1;
  int32 quantity = 2;
}

message UpdateItemRequest {
  string item_id = 1;
  Item item = 2;
}

message HealthRequest {
  string probe = 1;
}

message HealthResponse {
  bool healthy = 1;
  string service = 2;
}

service InventoryService {
  rpc GetItem(GetItemRequest) returns (Item) {
    option (google.api.http) = {
      get: "/v1/items/{item_id}"
    };
  }

  rpc CreateItem(CreateItemRequest) returns (Item) {
    option (google.api.http) = {
      post: "/v1/items"
      body: "*"
    };
  }

  rpc UpdateItem(UpdateItemRequest) returns (Item) {
    option (google.api.http) = {
      patch: "/v1/items/{item_id}"
      body: "item"
    };
  }

  rpc HealthCheck(HealthRequest) returns (HealthResponse);

  rpc WatchStock(GetItemRequest) returns (stream Item);
}
`;
    fs.writeFileSync(protoFile, protoText, "utf8");

    const received: Array<{ method: string; path: string; body: unknown; clientHdr?: string }> = [];

    const good = await startServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const raw = await readRawBody(req);
      const parsedBody: unknown = raw ? JSON.parse(raw) : undefined;
      received.push({
        method: req.method || "",
        path: url.pathname,
        body: parsedBody,
        clientHdr: typeof req.headers["x-client-id"] === "string" ? req.headers["x-client-id"] : undefined
      });

      if (req.method === "GET" && url.pathname === "/v1/items/sample") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            itemId: "sample",
            title: "Widget",
            quantity: 10,
            state: "STOCK_STATE_IN_STOCK",
            labels: { tier: "gold" }
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/items") {
        const body = (parsedBody || {}) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            itemId: "item-new-1",
            title: String(body.title ?? "created"),
            quantity: Number(body.quantity ?? 1),
            state: "STOCK_STATE_IN_STOCK",
            labels: { origin: "api" },
            warehouse: "us-east-1"
          })
        );
        return;
      }

      if (req.method === "PATCH" && url.pathname === "/v1/items/sample") {
        const body = (parsedBody || {}) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            itemId: "sample",
            title: String(body.title ?? "updated"),
            quantity: Number(body.quantity ?? 2),
            state: "STOCK_STATE_OUT_OF_STOCK",
            labels: { updated: "true" }
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/acme.inventory.v1.InventoryService/HealthCheck") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ healthy: true, service: "inventory" }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    goodServer = good.server;

    const ingested = await ingestProto({
      source: protoFile,
      baseUrl: good.baseUrl,
      headers: { "X-Client-Id": "e2e-suite" }
    });

    assert.equal(ingested.domain, "api");
    assert.equal(ingested.sources[0]?.kind, "proto");
    assert.equal(ingested.sources[0]?.meta.baseUrl, good.baseUrl);
    assert.equal(ingested.sources[0]?.meta.skippedStreamingCount, 1);
    assert.equal(ingested.invariants.length, 4);
    assert.ok(ingested.warnings.some((w) => /WatchStock.*server streaming/i.test(w.message)));

    const contract = makeDefaultContract({
      name: "inventory-proto",
      domain: "api",
      source: protoFile
    });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const passReport = await verifyContract(contract, { target: good.baseUrl });
    assert.equal(passReport.gate.passed, true, `Expected 100% pass, got: ${JSON.stringify(passReport.results)}`);
    assert.equal(passReport.parity, 1);
    assert.equal(passReport.hard.passed, 4);
    assert.equal(passReport.hard.total, 4);

    // Verify exact requests sent by oracle
    assert.equal(received.length, 4);
    assert.equal(received[0].method, "GET");
    assert.equal(received[0].path, "/v1/items/sample");
    assert.equal(received[0].body, undefined);
    assert.equal(received[0].clientHdr, "e2e-suite");

    assert.equal(received[1].method, "POST");
    assert.equal(received[1].path, "/v1/items");
    assert.deepEqual(received[1].body, { title: "sample", quantity: 1 });

    assert.equal(received[2].method, "PATCH");
    assert.equal(received[2].path, "/v1/items/sample");
    assert.equal((received[2].body as Record<string, unknown>).state, "STOCK_STATE_IN_STOCK");

    assert.equal(received[3].method, "POST");
    assert.equal(received[3].path, "/acme.inventory.v1.InventoryService/HealthCheck");
    assert.deepEqual(received[3].body, { probe: "sample" });

    // Subtly drifted receiver: invalid enum value, wrong field type, missing required field, wrong HTTP status
    const drifted = await startServer(async (req, res) => {
      await readRawBody(req);
      const url = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/v1/items/sample") {
        // Subtle drift: invalid enum string
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            itemId: "sample",
            title: "Widget",
            quantity: 10,
            state: "STOCK_STATE_INVALID_DRIFT",
            labels: {}
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/items") {
        // Subtle drift: quantity returned as string instead of integer
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            itemId: "item-new-1",
            title: "Widget",
            quantity: "ten",
            state: "STOCK_STATE_IN_STOCK",
            labels: {}
          })
        );
        return;
      }

      if (req.method === "PATCH" && url.pathname === "/v1/items/sample") {
        // Subtle drift: missing required `labels` and `title`
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ itemId: "sample", quantity: 1, state: "STOCK_STATE_IN_STOCK" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/acme.inventory.v1.InventoryService/HealthCheck") {
        // Subtle drift: wrong status code 503
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ healthy: true, service: "inventory" }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    driftedServer = drifted.server;

    const failReport = await verifyContract(contract, { target: drifted.baseUrl });
    assert.equal(failReport.gate.passed, false);
    assert.equal(failReport.hard.failed, 4);
    assert.equal(failReport.hard.passed, 0);
  } finally {
    if (goodServer) await stopServer(goodServer);
    if (driftedServer) await stopServer(driftedServer);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
