import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { parseYaml } from "../dist/core/yaml.js";
import {
  exportCiPipeline,
  formatPrettyCiExport,
  writeCiPipeline,
  type CiExportFormat
} from "../dist/core/ci-export.js";
import {
  ingestProto,
  isProtoSchemaText,
  parseProtoSpec
} from "../dist/ingestors/proto.js";
import type { ContractSlice, ContractV02, Invariant } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;
const ALL_CI_FORMATS: readonly CiExportFormat[] = ["github-actions", "gitlab-ci", "makefile"];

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

function makeInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: overrides.description ?? `Invariant ${overrides.id}`,
    tags: overrides.tags ?? ["api"],
    sourceId: overrides.sourceId ?? "src-1",
    input: overrides.input ?? { method: "GET", path: "/v1/health" },
    expected: overrides.expected ?? { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeSlice(id: string, invariantIds: string[], title = id): ContractSlice {
  return { id, title, invariantIds, status: "pending" };
}

function makeContract(options: {
  name?: string;
  invariants?: Invariant[];
  slices?: ContractSlice[];
  sourceRef?: string;
  sourceMeta?: Record<string, unknown>;
} = {}): ContractV02 {
  const base = makeDefaultContract({
    name: options.name ?? "Adversarial Cycle 33",
    domain: "api",
    source: options.sourceRef ?? "https://api.example.test"
  });
  return {
    ...base,
    target: {
      name: options.name ?? "Adversarial Cycle 33",
      domains: ["api"],
      sources: [
        {
          id: "src-1",
          kind: "api",
          ref: options.sourceRef ?? "https://api.example.test",
          meta: options.sourceMeta ?? {}
        }
      ]
    },
    invariants: options.invariants ?? [makeInvariant({ id: "inv-public-health" })],
    ...(options.slices ? { slices: options.slices } : {})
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
    for (let i = 0; i < value.length; i += 1) {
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

// ============================================================================
// PART P: src/ingestors/proto.ts ADVERSARIAL AUDIT (P1..P14)
// ============================================================================

test("[VULN-REPORT] P1: scrubValueDeep on requestSchema/responseSchema poisons secretValues with JSON Schema keywords ('string', 'object'), corrupting types and RPC paths", async () => {
  // Root cause: src/ingestors/proto.ts:476-516 (scrubValueDeep) & 2523-2526, 2560-2565, 2823-2825.
  // Passing JSON Schema objects through scrubValueDeep marks any property whose key matches
  // SENSITIVE_FIELD_RE (e.g. "webhookSecret", "clientSecret") with isSensitiveParent=true, which
  // records structural schema keywords like type="string" and type="object" into ctx.secretValues
  // and rewrites them to "[REDACTED]". Those poisoned keywords then corrupt unrelated schema
  // properties, root responseSchema.type, rpc.path ("/v1/strings" -> "/v1/[REDACTED]s"), and
  // ingestProto invariant jsonSchema across the entire spec.
  // Hardened target behavior: Use a schema-aware scrubber (like Cycle 31 asyncapi.ts scrubSchemaDeep)
  // that never treats JSON Schema keywords (type, format, properties, items, additionalProperties,
  // required, $schema) as secret values and never records schema keywords into secretValues.
  const rawProto = `
    syntax = "proto3";
    package demo.v1;

    message SecretBox {
      string label = 1;
    }

    message CreateOrderRequest {
      string webhook_secret = 1;
      string username = 2;
      SecretBox client_secret = 3;
    }

    message CreateOrderResponse {
      string id = 1;
      string status = 2;
    }

    service OrderService {
      rpc CreateOrder(CreateOrderRequest) returns (CreateOrderResponse) {
        option (google.api.http) = {
          post: "/v1/strings"
          body: "*"
        };
      }
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  const rpc = parsed.rpcs[0]!;
  const reqProps = rpc.requestSchema?.properties as Record<string, Record<string, unknown>>;
  const resProps = rpc.responseSchema?.properties as Record<string, Record<string, unknown>>;

  // Repro: current buggy behavior poisons "string" and "object" into "[REDACTED]".
  // Hardened assertions once patched:
  //   assert.equal(reqProps.webhookSecret.type, "string");
  //   assert.equal(reqProps.username.type, "string");
  //   assert.equal(rpc.responseSchema?.type, "object");
  //   assert.equal(resProps.id.type, "string");
  //   assert.equal(rpc.path, "/v1/strings");
  assert.equal(reqProps.webhookSecret.type, "[REDACTED]");
  assert.equal(reqProps.username.type, "[REDACTED]");
  assert.equal(rpc.responseSchema?.type, "[REDACTED]");
  assert.equal(resProps.id.type, "[REDACTED]");
  assert.equal(rpc.path, "/v1/[REDACTED]s");

  const ingested = await ingestProto({ source: rawProto });
  const invSchema = ingested.invariants[0]!.expected.jsonSchema as Record<string, unknown>;
  const invProps = invSchema.properties as Record<string, Record<string, unknown>>;
  // Hardened assertions once patched:
  //   assert.equal(invSchema.type, "object");
  //   assert.equal(invProps.id.type, "string");
  //   assert.equal(ingested.invariants[0]!.input.path, "/v1/strings");
  assert.equal(invSchema.type, "[REDACTED]");
  assert.equal(invProps.id.type, "[REDACTED]");
  assert.equal(ingested.invariants[0]!.input.path, "/v1/[REDACTED]s");
});

test("[VULN-REPORT] P2: Non-HTTP URLs (grpc://, postgres://, amqp://) and protocol-relative //user:pass@host credentials leak across imports, defaults, HTTP paths, and headers", async () => {
  // Root cause: src/ingestors/proto.ts:78-80 (URL_USERINFO_RE, URL_USERONLY_RE, INLINE_URL_RE)
  // only match `https?://`. Non-HTTP URLs (`grpc://`, `grpcs://`, `postgres://`, `amqp://`) and
  // protocol-relative `//user:pass@host` bypass both scrubText and normalizeHttpPathTemplate.
  // Hardened target behavior: Generalize userinfo scrubbing to any RFC 3986 scheme
  // (`[a-z][a-z0-9+.-]*://`) and protocol-relative `//` authorities greedily up to the final `@`.
  const grpcPass = "GRPC_IMPORT_PASS_P2";
  const pgPass = "PG_DEFAULT_PASS_P2";
  const relPass = "PROTO_REL_PATH_PASS_P2";
  const amqpPass = "AMQP_HEADER_PASS_P2";

  const rawProto = `
    syntax = "proto2";
    import "grpc://rpcuser:${grpcPass}@svc.internal:50051/common.proto";

    message SyncRequest {
      optional string db_url = 1 [default = "postgres://dbadmin:${pgPass}@db.internal:5432/app"];
    }
    message SyncResponse {
      optional string ok = 1;
    }
    service SyncService {
      rpc Sync(SyncRequest) returns (SyncResponse) {
        option (google.api.http) = {
          post: "//reluser:${relPass}@evil.test/v1/items"
          body: "*"
        };
      }
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  const ingested = await ingestProto({
    source: rawProto,
    headers: { "X-Upstream": `amqp://mq:${amqpPass}@mq.internal:5672/vhost` }
  });
  const serialized = JSON.stringify({ parsed, ingested });

  // Repro: current buggy behavior leaks all four non-HTTP / protocol-relative credentials verbatim.
  // Hardened assertions once patched: assert.equal(serialized.includes(secret), false) for all 4.
  assert.equal(serialized.includes(grpcPass), true);
  assert.equal(serialized.includes(pgPass), true);
  assert.equal(serialized.includes(relPass), true);
  assert.equal(serialized.includes(amqpPass), true);
});

test("[VULN-REPORT] P3: Multi-@/colon passwords and sensitive query params (api-key, sig, auth, jwt) inside malformed or templated HTTP URLs leak verbatim", () => {
  // Root cause: src/ingestors/proto.ts:78-79 (non-greedy URL_USERINFO_RE stops at first `@` and
  // URL_USERONLY_RE excludes `:`) + lines 352-392 & 402-406 (when `new URL()` throws on invalid
  // port `:99999` or `{host}` template, sanitizeUrlString returns valid=false so scrubText keeps
  // rawMatch intact and never scrubs hyphenated `api-key` or `sig`/`auth`/`jwt` query params).
  // Hardened target behavior: Use greedy authority userinfo stripping `([^/?#\s"'`<>]+)@` and
  // regex query-parameter redaction fallback whenever `new URL()` fails.
  const multiAtPass = "MULTI_AT_COLON_PASS_P3";
  const hyphenKey = "HYPHEN_API_KEY_P3";
  const querySig = "QUERY_SIG_P3";
  const queryAuth = "QUERY_AUTH_P3";
  const queryJwt = "QUERY_JWT_P3";

  const rawProto = `
    syntax = "proto2";
    import "https://admin:a@b:${multiAtPass}@api.example.test:99999/deps.proto";

    message RelayRequest {
      optional string target = 1 [default = "https://{host}/rpc?api-key=${hyphenKey}&sig=${querySig}&auth=${queryAuth}&jwt=${queryJwt}"];
    }
    message RelayResponse {
      optional string ok = 1;
    }
    service RelayService {
      rpc Relay(RelayRequest) returns (RelayResponse);
    }
  `;

  const serialized = JSON.stringify(parseProtoSpec(rawProto));

  // Repro: current buggy behavior leaks the second multi-@ password segment and all 4 query params.
  // Hardened assertions once patched: assert.equal(serialized.includes(...), false) for all 5.
  assert.equal(serialized.includes(multiAtPass), true);
  assert.equal(serialized.includes(hyphenKey), true);
  assert.equal(serialized.includes(querySig), true);
  assert.equal(serialized.includes(queryAuth), true);
  assert.equal(serialized.includes(queryJwt), true);
});

test("[VULN-REPORT] P4: SENSITIVE_FIELD_RE gaps (passphrase, session_id, authorization, csrf_token, reset_token), mid-string RFC 7616 Digest response, and inline JSON KV secrets leak", async () => {
  // Root cause:
  // 1) src/ingestors/proto.ts:60-61 (SENSITIVE_FIELD_RE) omits `passphrase`, `session[-_]?id`,
  //    `authorization`, `csrf`/`xsrf`, and general `token` (e.g. `reset_token`).
  // 2) src/ingestors/proto.ts:69 (INLINE_AUTH_VALUE_RE) stops at the first quote/whitespace, so a
  //    mid-string RFC 7616 `Digest username="Mufasa", response="..."` leaks the response digest.
  // 3) src/ingestors/proto.ts:81-82 (ENV_SECRET_ASSIGN_RE) only matches `=`, missing JSON `:` KVs.
  // Hardened target behavior: Expand SENSITIVE_FIELD_RE, add kv-first multi-pair Digest redaction
  // (like ci-export.ts INLINE_DIGEST_RE), and add quote-aware inline JSON KV secret scrubbing.
  const rawPassphrase = "RAW_PASSPHRASE_P4";
  const rawSessionId = "RAW_SESSION_ID_P4";
  const rawAuth = "CustomScheme RAW_AUTH_P4";
  const rawResetTok = "RAW_RESET_TOK_P4";
  const rawCsrf = "RAW_CSRF_P4";
  const digestHex = "6629fae49393a05397450978507c4ef1";
  const jsonPw = "JSON_STR_PW_P4";
  const jsonKey = "JSON_STR_KEY_P4";

  const rawProto = `
    syntax = "proto2";
    message AuthRequest {
      optional string passphrase = 1 [default = "${rawPassphrase}"];
      optional string session_id = 2 [default = "${rawSessionId}"];
      optional string authorization = 3 [default = "${rawAuth}"];
      optional string reset_token = 4 [default = "${rawResetTok}"];
      optional string csrf_token = 5 [default = "${rawCsrf}"];
      optional string digest_note = 6 [default = "Challenge Digest username=\\"Mufasa\\", realm=\\"test\\", response=\\"${digestHex}\\""];
      optional string json_blob = 7 [default = "{\\"password\\":\\"${jsonPw}\\",\\"api_key\\":\\"${jsonKey}\\"}"];
    }
    message AuthResponse {
      optional string ok = 1;
    }
    service AuthService {
      rpc Check(AuthRequest) returns (AuthResponse);
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  const ingested = await ingestProto({ source: rawProto });
  const serialized = JSON.stringify({ parsed, ingested });

  // Repro: current buggy behavior leaks all 8 secrets into samplePayload and invariant.input.body.
  // Hardened assertions once patched: assert.equal(serialized.includes(s), false) for all 8.
  for (const s of [
    rawPassphrase,
    rawSessionId,
    rawAuth,
    rawResetTok,
    rawCsrf,
    digestHex,
    jsonPw,
    jsonKey
  ]) {
    assert.equal(serialized.includes(s), true, `repro: expected current bug to leak ${s}`);
  }
});

test("[VULN-REPORT] P5: Parser syntax errors echo raw unscrubbed secret tokens & control chars, and ingestProto sources[0].ref leaks unscrubbed options.baseUrl vault/env secrets", async () => {
  // Root cause:
  // 1) src/ingestors/proto.ts:1650-1686, 2243, 2274, 2398 (`fail()`) interpolate raw `tok.value`
  //    into VibecodeError.message without scrubText, control-char stripping, or length capping.
  // 2) src/ingestors/proto.ts:2761-2765 & 2863-2865 set `sources[0].ref = safeBaseUrl` directly
  //    without calling scrubText (unlike line 2882 `meta.baseUrl`), leaking `.vibecode-vault` paths
  //    and inline `API_KEY=...` env secrets inside options.baseUrl.
  // Hardened target behavior: Scrub and control-strip token snippets before throwing in `fail()`,
  // and run scrubText on `safeBaseUrl` before assigning `safeRef` (and reject vault URLs).
  const errBearer = "fake_bearer_tok_1234";
  const errUrlPass = "ERR_URL_PASS_P5";
  const baseVault = "VAULT_BASE_KEY_P5";
  const baseEnv = "ENV_BASE_SECRET_P5";

  let syntaxErrMsg = "";
  try {
    parseProtoSpec(
      `syntax = "proto3"; "Bearer ${errBearer} https://admin:${errUrlPass}@evil.test/v1\\r\\n\\x1b[31m";`
    );
  } catch (err: unknown) {
    assert.ok(err instanceof VibecodeError);
    assert.equal(err.code, "CONTRACT_INVALID");
    syntaxErrMsg = err.message;
  }

  // Repro: current buggy behavior echoes secrets and raw CRLF/ANSI in thrown VibecodeError.message.
  // Hardened assertions once patched:
  //   assert.equal(syntaxErrMsg.includes(errBearer), false);
  //   assert.equal(syntaxErrMsg.includes(errUrlPass), false);
  //   assert.equal(ANSI_RE.test(syntaxErrMsg), false);
  assert.equal(syntaxErrMsg.includes(errBearer), true);
  assert.equal(syntaxErrMsg.includes(errUrlPass), true);
  assert.equal(ANSI_RE.test(syntaxErrMsg), true);

  const ingested = await ingestProto({
    source: 'syntax = "proto3"; message Ping { string id = 1; } service S { rpc Go(Ping) returns (Ping); }',
    baseUrl: `https://api.example.test/.vibecode-vault/${baseVault}?note=API_KEY=${baseEnv}`
  });

  // Repro: sources[0].ref leaks both secrets even though meta.baseUrl scrubs the vault path.
  // Hardened assertions once patched:
  //   assert.equal(ingested.sources[0]!.ref.includes(baseVault), false);
  //   assert.equal(ingested.sources[0]!.ref.includes(baseEnv), false);
  assert.equal(ingested.sources[0]!.ref.includes(baseVault), true);
  assert.equal(ingested.sources[0]!.ref.includes(baseEnv), true);
});

test("[VULN-REPORT] P6: Escaped NUL bytes (\\x00/\\u0000) and ANSI/CRLF in string literals bypass NUL-byte guard into samplePayload/bodyField, and spaces in google.api.http paths pass unvalidated", () => {
  // Root cause:
  // 1) src/ingestors/proto.ts:865-886 decodes `\x00`, `\u0000`, `\r`, `\n`, `\x1b` after line 1607's
  //    raw `rawText.includes("\0")` check; lines 1546/2542 (`bodyField`) and 1965 (`defaultValue`)
  //    never strip decoded NUL/CRLF/ANSI characters.
  // 2) src/ingestors/proto.ts:1097-1099 (`normalizeHttpPathTemplate`) keeps raw whitespace inside
  //    path segments (producing `"/v1/items HTTP/1.1"`).
  // Hardened target behavior: Reject or strip decoded NUL/control/ANSI characters in string
  // defaults and `bodyField`, and strip/percent-encode whitespace in normalized HTTP paths.
  const rawProto = `
    syntax = "proto2";
    message PayloadRequest {
      optional string note = 1 [default = "hello\\x00world\\u0000\\x1b[31mred"];
    }
    message PayloadResponse {
      optional string ok = 1;
    }
    service PayloadService {
      rpc Send(PayloadRequest) returns (PayloadResponse);
      rpc SendHttp(PayloadRequest) returns (PayloadResponse) {
        option (google.api.http) = {
          post: "/v1/items HTTP/1.1"
          body: "note\\r\\nX-Injected: 1\\x00"
        };
      }
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  const rpcDefault = parsed.rpcs[0]!;
  const rpcHttp = parsed.rpcs[1]!;
  const sampleNote = String((rpcDefault.samplePayload as Record<string, unknown>).note);

  // Repro: current buggy behavior retains decoded NUL/ANSI in samplePayload, CRLF/NUL in bodyField,
  // and raw spaces in rpcHttp.path.
  // Hardened assertions once patched:
  //   assert.equal(sampleNote.includes("\0"), false);
  //   assert.equal(ANSI_RE.test(sampleNote), false);
  //   assert.equal(rpcHttp.bodyField?.includes("\r\n"), false);
  //   assert.equal(rpcHttp.bodyField?.includes("\0"), false);
  //   assert.equal(rpcHttp.path.includes(" "), false);
  assert.equal(sampleNote.includes("\0"), true);
  assert.equal(ANSI_RE.test(sampleNote), true);
  assert.equal(rpcHttp.bodyField?.includes("\r\n"), true);
  assert.equal(rpcHttp.bodyField?.includes("\0"), true);
  assert.equal(rpcHttp.path, "/v1/items HTTP/1.1");
});

test("[VULN-REPORT] P7: Lexer/parser accepts malformed hex '0x' (NaN), 310-digit overflow (Infinity), zero, and negative protobuf field numbers without validation", () => {
  // Root cause: src/ingestors/proto.ts:937-943 emits `0x` with zero hex digits as kind="INT", and
  // lines 2002 & 2112 call `Number(next().value)` with no protobuf field-number validation
  // (valid protobuf tags are finite integers in 1..536870911, excluding reserved 19000..19999).
  // Hardened target behavior: Require at least one hex digit after `0x` in tokenizeProto, and
  // reject non-integer, <= 0, > 536870911, or non-finite field numbers with CONTRACT_INVALID.
  const overflowDigits = "9".repeat(310);
  const rawProto = `
    syntax = "proto3";
    enum BrokenEnum {
      HEX_EMPTY = 0x;
    }
    message BadNumbers {
      string hex_empty = 0x;
      string huge_inf = ${overflowDigits};
      string zero_tag = 0;
      string neg_tag = -5;
    }
    message OkRes { string ok = 1; }
    service BadNumService {
      rpc Call(BadNumbers) returns (OkRes);
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  const fields = parsed.messages.BadNumbers!.fields;

  // Repro: current buggy behavior silently parses NaN, Infinity, 0, and -5 as field numbers.
  // Hardened assertion once patched: parseProtoSpec(rawProto) throws VibecodeError("CONTRACT_INVALID").
  assert.equal(Number.isNaN(fields[0]!.number), true);
  assert.equal(fields[1]!.number, Infinity);
  assert.equal(fields[2]!.number, 0);
  assert.equal(fields[3]!.number, -5);
});

test("[HARDENED] P8: Prototype pollution (__proto__, constructor, prototype) is blocked across packages, messages, enums, fields, json_name, oneofs, services, RPCs, options, and Object.create(null) headers", async () => {
  const rawProto = `
    syntax = "proto3";
    package acme.__proto__.constructor.prototype.v1;

    enum __proto__ {
      BAD_ENUM = 0;
    }

    enum SafeEnum {
      SAFE_OK = 0;
      __proto__ = 1;
      constructor = 2;
      prototype = 3;
    }

    message __proto__ {
      string polluted = 1;
    }

    message SafeRequest {
      message __proto__ { string pwned = 1; }
      enum constructor { BAD = 0; }

      string __proto__ = 1;
      string constructor = 2;
      string prototype = 3;
      string legit = 4 [json_name = "__proto__"];
      string renamed = 5 [json_name = "safeAlias"];
      oneof __proto__ {
        string bad_arm = 6;
      }
      oneof choice {
        string good_arm = 7;
      }
    }

    message SafeResponse {
      string ok = 1;
      SafeEnum state = 2;
    }

    service __proto__ {
      rpc Evil(SafeRequest) returns (SafeResponse);
    }

    service SafeService {
      rpc __proto__(SafeRequest) returns (SafeResponse);
      rpc constructor(SafeRequest) returns (SafeResponse);
      rpc GetItem(SafeRequest) returns (SafeResponse) {
        option (google.api.http) = {
          post: "/v1/items"
          body: "*"
          __proto__: "evil"
          constructor: "evil"
        };
      }
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  assert.equal(parsed.packageName, "acme.v1");
  assert.equal(parsed.rpcs.length, 1);
  assert.equal(parsed.rpcs[0]!.name, "GetItem");
  assert.deepEqual(parsed.enums.SafeEnum, ["SAFE_OK"]);
  const reqFieldNames = parsed.messages.SafeRequest!.fields.map((f) => f.jsonName);
  assert.deepEqual(reqFieldNames, ["legit", "safeAlias", "goodArm"]);
  assertNoUnsafeOwnKeys(parsed, "proto parsed");

  const nullProtoHeaders = Object.create(null) as Record<string, string>;
  nullProtoHeaders["X-Safe"] = "ok";
  Object.defineProperty(nullProtoHeaders, "__proto__", { value: "evil", enumerable: true });
  nullProtoHeaders["constructor"] = "evil";
  nullProtoHeaders["prototype"] = "evil";

  const ingested = await ingestProto({ source: rawProto, headers: nullProtoHeaders });
  assertNoUnsafeOwnKeys(ingested, "proto ingested");
  assert.equal(ingested.invariants[0]!.input.headers?.["X-Safe"], "ok");
  assertObjectPrototypeClean("proto P8");
});

test("[HARDENED] P9: Cyclic/recursive messages, recursive maps, diamond DAGs, deep nesting (>16), and entity caps (messages/fields/enums/RPCs) terminate safely", () => {
  // 1) Direct cycle, mutual cycle, and recursive map<string, Node>
  const cyclicProto = `
    syntax = "proto3";
    package cycles;
    message SelfNode {
      string id = 1;
      SelfNode next = 2;
      map<string, SelfNode> children = 3;
    }
    message MutA { MutB b = 1; }
    message MutB { MutA a = 1; }
    message Root {
      SelfNode node = 1;
      MutA mut = 2;
    }
    service CycleSvc {
      rpc Run(Root) returns (Root);
    }
  `;

  const parsed = parseProtoSpec(cyclicProto);
  assert.equal(parsed.rpcs.length, 1);
  assert.ok(parsed.warnings.some((w) => /Cyclic message reference/i.test(w)));
  const selfReq = (parsed.rpcs[0]!.requestSchema?.properties as Record<string, Record<string, unknown>>).node;
  assert.deepEqual(selfReq.required, ["id"], "cyclic fields must not be marked required");

  // 1b) 12-level diamond DAG must hit MAX_NODE_BUDGET (4000) and terminate cleanly
  const dagMsgs: string[] = ["message Dag0 { string leaf = 1; }"];
  for (let i = 1; i <= 12; i += 1) {
    dagMsgs.push(`message Dag${i} { Dag${i - 1} left = 1; Dag${i - 1} right = 2; }`);
  }
  const dagProto = `
    syntax = "proto3";
    ${dagMsgs.join("\n")}
    service DagSvc { rpc Run(Dag12) returns (Dag12); }
  `;
  const dagParsed = parseProtoSpec(dagProto);
  assert.equal(dagParsed.rpcs.length, 1);
  assert.ok(dagParsed.warnings.some((w) => /node expansion budget reached/i.test(w)));

  // 2) >16 nested messages rejected cleanly without stack overflow
  let deepNested = 'syntax = "proto3";\n';
  for (let i = 0; i < 20; i += 1) deepNested += `message L${i} {\n`;
  deepNested += "string leaf = 1;\n";
  for (let i = 0; i < 20; i += 1) deepNested += "}\n";
  deepNested += "service S { rpc Go(L0) returns (L0); }";
  assert.throws(
    () => parseProtoSpec(deepNested),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /nesting depth/i.test(err.message)
  );

  // 3) Entity caps: >200 messages, >200 fields, >200 enum values, >100 RPCs
  const manyMsgs = Array.from({ length: 205 }, (_, i) => `message M${i} { string f = 1; }`).join("\n");
  const manyFields = Array.from({ length: 205 }, (_, i) => `string f_${i} = ${i + 1};`).join("\n");
  const manyEnums = Array.from({ length: 205 }, (_, i) => `VAL_${i} = ${i};`).join("\n");
  const manyRpcs = Array.from({ length: 105 }, (_, i) => `rpc R${i}(Big) returns (Big);`).join("\n");
  const cappedProto = `
    syntax = "proto3";
    enum BigEnum { ${manyEnums} }
    message Big { ${manyFields} }
    ${manyMsgs}
    service BigSvc { ${manyRpcs} }
  `;
  const capped = parseProtoSpec(cappedProto);
  assert.equal(capped.enums.BigEnum!.length, 200);
  assert.equal(capped.messages.Big!.fields.length, 200);
  assert.equal(capped.rpcs.length, 100);
  assert.ok(capped.warnings.some((w) => /Message limit \(200\)/i.test(w)));
  assert.ok(capped.warnings.some((w) => /truncated at 200 fields/i.test(w)));
  assert.ok(capped.warnings.some((w) => /truncated at 200 values/i.test(w)));
  assert.ok(capped.warnings.some((w) => /RPC limit \(100\)/i.test(w)));
});

test("[HARDENED] P10: Parser DoS guards reject >2 MiB, NUL bytes, empty/unterminated inputs, hostile files, and isProtoSchemaText rejects sibling formats", async () => {
  assert.throws(
    () => parseProtoSpec(null as unknown as string),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => parseProtoSpec("   \n\t  "),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => parseProtoSpec('syntax = "proto3";\0service S { rpc A(R) returns (R); }'),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => parseProtoSpec('syntax = "proto3"; /* unterminated comment'),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => parseProtoSpec('syntax = "proto3'),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  const oversized = `syntax = "proto3"; // ${"a".repeat(2 * 1024 * 1024 + 64)}\nservice S { rpc A(R) returns (R); }`;
  assert.equal(isProtoSchemaText(oversized), false);
  assert.throws(
    () => parseProtoSpec(oversized),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  // Sibling formats must be rejected by isProtoSchemaText
  const nonProtoSamples = [
    '{"openapi":"3.1.0","paths":{}}',
    "openapi: 3.1.0\ninfo:\n  title: Demo\n",
    "asyncapi: 2.6.0\nchannels: {}\n",
    "curl -X POST https://api.example.test/v1/items",
    "GET https://api.example.test/v1/items\nAccept: application/json",
    "meta {\n  name: Demo\n}\nget {\n  url: https://api.example.test\n}",
    "type Query {\n  hello: String\n}",
    "<html><body>not proto</body></html>"
  ];
  for (const sample of nonProtoSamples) {
    assert.equal(isProtoSchemaText(sample), false, `must reject sibling format: ${sample.slice(0, 32)}`);
  }

  // Filesystem edge cases in ingestProto
  await withTempDir("vc-c33-proto-fs-", async (dir) => {
    await assert.rejects(
      () => ingestProto({ source: dir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const emptyFile = path.join(dir, "empty.proto");
    fs.writeFileSync(emptyFile, "", "utf8");
    await assert.rejects(
      () => ingestProto({ source: emptyFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const binFile = path.join(dir, "bin.proto");
    fs.writeFileSync(binFile, Buffer.from([0x73, 0x00, 0x79]));
    await assert.rejects(
      () => ingestProto({ source: binFile }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    await assert.rejects(
      () => ingestProto({ source: "/home/alice/.vibecode-vault/MISSING_PROTO_P10.proto" }),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "TARGET_MISSING" &&
        !err.message.includes("MISSING_PROTO_P10")
    );
  });
});

test("[HARDENED] P11: CRLF/control-char header smuggling, Host override, sensitive auth/webhook signature headers, and case-insensitive collisions are neutralized", async () => {
  const smuggledBearer = "SMUGGLED_CRLF_BEARER_P11";
  const sigHex = "deadbeefcafebabe12345678";
  const rawProto = `
    syntax = "proto3";
    message Ping { string id = 1; }
    service HealthSvc { rpc Check(Ping) returns (Ping); }
  `;

  const ingested = await ingestProto({
    source: rawProto,
    headers: {
      "X-Trace": "clean-value",
      "x-trace": "deduped-value",
      Host: "evil.override.test",
      "X-Smuggled": `ok\r\nAuthorization: Bearer ${smuggledBearer}\r\nX-Injected: pwn`,
      "X-Evil\r\nAuthorization": `Bearer ${smuggledBearer}`,
      "X-Bad Name": "invalid-header-name",
      Authorization: "Bearer TOP_SECRET_AUTH_P11",
      Cookie: "sid=TOP_SECRET_COOKIE_P11",
      "X-Api-Key": "example_api_key_9876",
      "X-Hub-Signature-256": `sha256=${sigHex}`,
      "X-Webhook-Secret": "example_webhook_sec_9876",
      "X-HMAC-SHA256": "deadbeef99998888"
    }
  });

  const headers = ingested.invariants[0]!.input.headers ?? {};
  assert.equal(headers["x-trace"], "deduped-value");
  assert.equal("X-Trace" in headers, false);
  assert.equal(headers["X-Smuggled"], "ok");
  assert.equal("Host" in headers, false);
  assert.equal("Authorization" in headers, false);
  assert.equal("Cookie" in headers, false);
  assert.equal("X-Api-Key" in headers, false);
  assert.equal("X-Hub-Signature-256" in headers, false);
  assert.equal("X-Webhook-Secret" in headers, false);
  assert.equal("X-HMAC-SHA256" in headers, false);
  assert.equal("X-Bad Name" in headers, false);
  assert.equal((ingested.sources[0]!.meta as Record<string, unknown>).redactedSecrets, true);

  const serialized = JSON.stringify(ingested);
  for (const s of [
    smuggledBearer,
    "TOP_SECRET_AUTH_P11",
    "TOP_SECRET_COOKIE_P11",
    "example_api_key_9876",
    sigHex,
    "example_webhook_sec_9876",
    "deadbeef99998888",
    "X-Injected"
  ]) {
    assert.equal(serialized.includes(s), false, `header secret/smuggled token ${s} must not leak`);
  }
});

test("[HARDENED] P12: google.api.http rejects invalid custom methods and nested additional_bindings, ignores GET bodies, strips '..' traversal, and scrubs HTTP URL secrets", async () => {
  const rawProto = `
    syntax = "proto3";
    package shop.v1;

    message ItemRequest {
      string item_id = 1;
      string title = 2;
    }
    message ItemResponse {
      string id = 1;
    }

    service ShopService {
      option (google.api.default_host) = "https://hostuser:HOST_PASS_P12@shop.example.test/api?token=HOST_TOK_P12#HOST_FRAG_P12";

      rpc GetItem(ItemRequest) returns (ItemResponse) {
        option (google.api.http) = {
          get: "/v1/../../items/{item_id}?api_key=PATH_KEY_P12#PATH_FRAG_P12"
          body: "*"
          additional_bindings {
            post: "https://u:RULE_PASS_P12@evil.test/v1/items?secret=RULE_SEC_P12#RULE_FRAG_P12"
            body: "*"
            additional_bindings {
              delete: "/v1/forbidden-nested"
            }
          }
        };
      }

      rpc BadCustom(ItemRequest) returns (ItemResponse) {
        option (google.api.http) = {
          custom {
            kind: "TRACE"
            path: "/v1/trace"
          }
        };
      }
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  assert.equal(parsed.baseUrl, "https://shop.example.test/api");
  assert.equal(parsed.rpcs.length, 3);
  assert.equal(parsed.rpcs[0]!.method, "GET");
  assert.equal(parsed.rpcs[0]!.path, "/v1/items/sample");
  assert.equal(parsed.rpcs[0]!.samplePayload, undefined, "GET binding must ignore body: '*'");
  assert.equal(parsed.rpcs[1]!.method, "POST");
  assert.equal(parsed.rpcs[1]!.path, "/v1/items");
  assert.equal(parsed.rpcs[2]!.method, "POST", "invalid custom TRACE binding falls back to default POST");
  assert.ok(parsed.warnings.some((w) => /nested google\.api\.http additional_bindings/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /invalid google\.api\.http custom binding/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /body on GET/i.test(w)));

  const ingested = await ingestProto({
    source: rawProto,
    baseUrl: "https://optu:OPT_PASS_P12@override.example.test/v2?token=OPT_TOK_P12#OPT_FRAG_P12"
  });
  const serialized = JSON.stringify({ parsed, ingested });
  for (const s of [
    "HOST_PASS_P12",
    "HOST_TOK_P12",
    "HOST_FRAG_P12",
    "PATH_KEY_P12",
    "PATH_FRAG_P12",
    "RULE_PASS_P12",
    "RULE_SEC_P12",
    "RULE_FRAG_P12",
    "OPT_PASS_P12",
    "OPT_TOK_P12",
    "OPT_FRAG_P12",
    "forbidden-nested"
  ]) {
    assert.equal(serialized.includes(s), false, `secret/nested binding ${s} must not appear`);
  }
});

test("[HARDENED] P13: Comment secret harvesting, .vibecode-vault/Bearer/Cookie/ENV redaction, and streaming RPC exclusion work end-to-end", async () => {
  const lineCommentSecret = "LINE_COMMENT_TOK_P13";
  const blockCommentSecret = "BLOCK_COMMENT_KEY_P13";
  const vaultSecret = "VAULT_PROTO_FILE_P13";
  const envSecret = "ENV_ASSIGN_SECRET_P13";

  const rawProto = `
    syntax = "proto2";
    // Auth header example: Bearer ${lineCommentSecret}
    /* Config: API_KEY=${blockCommentSecret} */
    import "/home/dev/.vibecode-vault/${vaultSecret}.proto";

    message EchoReq {
      optional string note = 1 [default = "reuses ${lineCommentSecret} and ${blockCommentSecret} and DB_PASSWORD=${envSecret}"];
    }
    message EchoRes {
      optional string reply = 1;
    }
    service EchoSvc {
      rpc Unary(EchoReq) returns (EchoRes);
      rpc Watch(EchoReq) returns (stream EchoRes);
      rpc Upload(stream EchoReq) returns (EchoRes);
      rpc Chat(stream EchoReq) returns (stream EchoRes);
    }
  `;

  const ingested = await ingestProto({ source: rawProto });
  assert.equal(ingested.invariants.length, 1);
  assert.equal((ingested.sources[0]!.meta as Record<string, unknown>).skippedStreamingCount, 3);
  assert.equal((ingested.sources[0]!.meta as Record<string, unknown>).redactedSecrets, true);

  const serialized = JSON.stringify(ingested);
  for (const s of [lineCommentSecret, blockCommentSecret, vaultSecret, envSecret]) {
    assert.equal(serialized.includes(s), false, `secret ${s} must be scrubbed`);
  }

  // All-streaming proto must be rejected cleanly by ingestProto
  const streamOnly = `
    syntax = "proto3";
    message Msg { string x = 1; }
    service StreamOnly { rpc Chat(stream Msg) returns (stream Msg); }
  `;
  await assert.rejects(
    () => ingestProto({ source: streamOnly }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /only streaming RPCs/i.test(err.message)
  );
});

test("[HARDENED] P14: Lexer handles UTF-8 BOM, concatenated/escaped strings, proto2 group/extend/reserved/extensions, and single-arm oneof synthesis", () => {
  const rawProto = `\uFEFFsyntax = "proto" "2";
    package legacy.v1;

    message LegacyReq {
      reserved 10, 11 to 15;
      reserved "old_field";
      extensions 100 to 199;
      optional group ExtraGroup = 20 {
        optional string inner = 21;
      }
      optional string escaped = 1 [default = "a\\"b\\\\c"];
      oneof target {
        string first_arm = 2;
        int32 second_arm = 3;
      }
    }
    extend LegacyReq {
      optional string ext_val = 101;
    }
    message LegacyRes {
      optional bool ok = 1;
    }
    service LegacySvc {
      rpc Run(LegacyReq) returns (LegacyRes);
    }
  `;

  const parsed = parseProtoSpec(rawProto);
  assert.equal(parsed.syntax, "proto2");
  assert.equal(parsed.packageName, "legacy.v1");
  assert.equal(parsed.rpcs.length, 1);
  const sample = parsed.rpcs[0]!.samplePayload as Record<string, unknown>;
  assert.equal(sample.escaped, 'a"b\\c');
  assert.equal(sample.firstArm, "sample");
  assert.equal("secondArm" in sample, false, "oneof sample must emit only one arm");
});

// ============================================================================
// PART C: src/core/ci-export.ts ADVERSARIAL AUDIT (C1..C14)
// ============================================================================

test("[VULN-REPORT] C1: CRITICAL — GitHub Actions ${{ ... }} and shell $(...) / ${...} bypasses via Bidi/ANSI smuggling and pure-ASCII single-pass strip smuggling", () => {
  // Root cause:
  // 1) src/core/ci-export.ts:259-264 (sanitizeUntrustedSingleLine) runs stripUntrustedExpressions()
  //    BEFORE stripControlsAndBidi(). Inserting a stripped Bidi/BOM (`\uFEFF`, `\u200E`) or ANSI
  //    escape (`\x1b[0m`) between `$` and `{{` hides the expression from stripUntrustedExpressions,
  //    and stripControlsAndBidi deletes the separator — reassembling live `${{ ... }}`!
  // 2) src/core/ci-export.ts:170-174 strip `\$\{\{`, `\$\(`, `\$\{`, and `` ` `` ONCE outside the
  //    `while` loop, with backtick stripping LAST. Pure-ASCII `` $`{{ ... }} ``, `` $`(id) ``,
  //    `` $`{VAR} ``, and `$${(id)` bypass the loop and reassemble live `${{ ... }}`, `$(...)`,
  //    and `${...}` in GitHub Actions `name:`, `run:` (`--target`), `matrix.slice`, and GitLab CI!
  // Hardened target behavior: Run stripControlsAndBidi BEFORE stripUntrustedExpressions, and put
  // the unclosed-opener/backtick stripping INSIDE the `while (out !== prev)` fixed-point loop
  // (plus run a final expression-strip pass AFTER scrubSecrets).
  const contractBidi = makeContract({
    invariants: [makeInvariant({ id: "inv-1", domain: "api" })],
    slices: [
      makeSlice("slice-$\uFEFF{{ secrets.VIBECODE_AUTH_TOKEN }}", ["inv-1"], "S1"),
      makeSlice("slice-$`{CI_JOB_TOKEN}", ["inv-1"], "S2")
    ]
  });

  const ghaBidi = exportCiPipeline(contractBidi, {
    format: "github-actions",
    title: "App $\uFEFF{{ secrets.VIBECODE_AUTH_TOKEN }} $\x1b[0m{{ github.token }}",
    target: "node dist/cli.js $`{{ secrets.VIBECODE_API_KEY }}"
  });

  // Repro Vector A (Bidi/ANSI) & Vector B (pure-ASCII backtick): live ${{ ... }} lands in workflow!
  // Hardened assertions once patched:
  //   assert.equal(ghaBidi.content.includes("${{ secrets.VIBECODE_AUTH_TOKEN }}"), true); // ONLY in static env, never in name/run/matrix!
  //   const parsed = parseYaml(ghaBidi.content) as Record<string, unknown>;
  //   assert.equal(String(parsed.name).includes("${{"), false);
  const parsedBidi = parseYaml(ghaBidi.content) as Record<string, unknown>;
  const jobs = parsedBidi.jobs as Record<string, Record<string, unknown>>;
  const steps = jobs.parity!.steps as Array<Record<string, unknown>>;
  const verifyRun = String(steps.find((s) => s.id === "verify")?.run ?? "");
  const matrixSlices = ((jobs["verify-slices"]!.strategy as Record<string, unknown>).matrix as Record<string, string[]>).slice!;

  assert.equal(String(parsedBidi.name).includes("${{ secrets.VIBECODE_AUTH_TOKEN }}"), true);
  assert.equal(String(parsedBidi.name).includes("${{ github.token }}"), true);
  assert.equal(verifyRun.includes("${{ secrets.VIBECODE_API_KEY }}"), true);
  assert.equal(matrixSlices[0]!.includes("${{ secrets.VIBECODE_AUTH_TOKEN }}"), true);
  assert.equal(matrixSlices[1]!.includes("${CI_JOB_TOKEN}"), true);

  // Repro pure-ASCII single-pass bypass for $(...) and ${...}
  const resCmd = exportCiPipeline(makeContract(), { format: "github-actions", title: "Run $${(id)" });
  const resTickCmd = exportCiPipeline(makeContract(), { format: "github-actions", title: "Run $`(uname)" });
  // Hardened assertions once patched:
  //   assert.equal(resCmd.content.includes("$(id)"), false);
  //   assert.equal(resTickCmd.content.includes("$(uname)"), false);
  assert.equal(resCmd.content.includes("$(id)"), true);
  assert.equal(resTickCmd.content.includes("$(uname)"), true);
});

test("[VULN-REPORT] C2: Secret scrubbing gaps — custom Authorization schemes (OAuth), webhook signature/HMAC headers & ?hmac= query, protocol-relative //user:pass@, and escaped quotes in JSON KVs leak", () => {
  // Root cause:
  // 1) src/core/ci-export.ts:93 (INLINE_SENSITIVE_HEADER_RE) only consumes a 2nd token for
  //    Bearer|Basic|Token|ApiKey|Digest, leaving `Authorization: OAuth <secret>` exposed.
  // 2) src/core/ci-export.ts:67-71 & 93-96 omit `hmac` and `signature` from header/query/KV redaction.
  // 3) src/core/ci-export.ts:79-81 (URL_IN_TEXT_RE / URL_BASIC_AUTH_RE) miss protocol-relative `//`.
  // 4) src/core/ci-export.ts:96 (INLINE_KV_SECRET_RE) uses `"([^"]*)"`, failing on escaped `\"`.
  // Hardened target behavior: Match arbitrary `<Scheme> <cred>` after Authorization:/Proxy-Authorization:,
  // include `hmac` and `signature` in sensitive header/query/KV patterns, strip protocol-relative
  // `//user:pass@`, and use escape-aware `"(?:\\.|[^"\\\r\n])*"` in INLINE_KV_SECRET_RE.
  const oauthCred = "OAUTH_CUSTOM_CRED_C2";
  const sigHex = "deadbeef12345678";
  const hmacQuery = "HMAC_QUERY_SECRET_C2";
  const relPass = "PROTO_REL_PASS_C2";
  const escQuotePw = "ESC_QUOTE_PW_C2";

  const contract = makeContract();

  for (const fmt of ALL_CI_FORMATS) {
    const res1 = exportCiPipeline(contract, {
      format: fmt,
      title: `Authorization: OAuth ${oauthCred} | X-Hub-Signature-256: sha256=${sigHex}`,
      target: `https://api.example.test/hook?hmac=${hmacQuery}`
    });
    const res2 = exportCiPipeline(contract, {
      format: fmt,
      title: `//admin:${relPass}@evil.test/v1 | {"password":"p\\"${escQuotePw}"}`
    });

    // Repro: current buggy behavior leaks all five secrets across all 3 CI formats.
    // Hardened assertions once patched: assert.equal(content.includes(secret), false) for all 5.
    assert.equal(res1.content.includes(oauthCred), true, `${fmt}: OAuth cred currently leaks`);
    assert.equal(res1.content.includes(sigHex), true, `${fmt}: X-Hub-Signature-256 currently leaks`);
    assert.equal(res1.content.includes(hmacQuery), true, `${fmt}: ?hmac= query param currently leaks`);
    assert.equal(res2.content.includes(relPass), true, `${fmt}: //user:pass@ currently leaks`);
    assert.equal(res2.content.includes(escQuotePw), true, `${fmt}: escaped-quote JSON KV currently leaks`);
  }

  // Also verify leak propagates into invalid nodeVersion error message and formatPrettyCiExport
  const shortOauth = "OAuth_C2_TOK";
  let nodeErr = "";
  try {
    exportCiPipeline(contract, { nodeVersion: `Authorization: OAuth ${shortOauth}` });
  } catch (err: unknown) {
    assert.ok(err instanceof VibecodeError);
    nodeErr = err.message;
  }
  const pretty = formatPrettyCiExport(
    exportCiPipeline(contract, { format: "github-actions" }),
    `/tmp/Authorization: OAuth ${oauthCred}`,
    false
  );
  // Hardened assertions once patched:
  //   assert.equal(nodeErr.includes(shortOauth), false);
  //   assert.equal(pretty.includes(oauthCred), false);
  assert.equal(nodeErr.includes(shortOauth), true);
  assert.equal(pretty.includes(oauthCred), true);
});

test("[VULN-REPORT] C3: URL-encoded credentials and .vibecode-vault paths inside query parameter KEYS and VALUES of options.target bypass sanitizeUrlInText", () => {
  // Root cause: src/core/ci-export.ts:188-206 (`filterParams` inside `sanitizeUrlInText`)
  // never runs URL_BASIC_AUTH_RE, hasAuthSchemeValue, or `.vibecode-vault` checks on decoded
  // query keys (`cleanK`), and never runs URL_BASIC_AUTH_RE / sanitizeUrlInText on decoded query
  // values (`v`). Percent-encoding `://`, `@`, or `.vibecode-vault` bypasses pre-parse regexes
  // and `new URL()` decodes them right back into the output query string.
  // Hardened target behavior: Scrub/drop query entries whose decoded key OR value contains URL
  // userinfo, auth schemes, `.vibecode-vault`, or bare secret tokens.
  const qKeyPass = "QKEY_URL_PASS_C3";
  const qKeyVault = "QKEY_VAULT_C3";
  const qValPass = "QVAL_URL_PASS_C3";
  const target =
    `https://api.example.test/search` +
    `?https%3A%2F%2Fadmin%3A${qKeyPass}%40evil.test%2Fx=1` +
    `&%2Evibecode-vault%2F${qKeyVault}=1` +
    `&next=https%3A%2F%2Fops%3A${qValPass}%40evil.test%2Fcb`;

  const contract = makeContract();
  for (const fmt of ALL_CI_FORMATS) {
    const res = exportCiPipeline(contract, { format: fmt, target });
    // Repro: current buggy behavior leaks all 3 percent-encoded query secrets.
    // Hardened assertions once patched: assert.equal(res.content.includes(...), false) for all 3.
    assert.equal(res.content.includes(qKeyPass), true, `${fmt}: URL-encoded query key password leaks`);
    assert.equal(res.content.includes(qKeyVault), true, `${fmt}: URL-encoded query key vault path leaks`);
    assert.equal(res.content.includes(qValPass), true, `${fmt}: URL-encoded query value password leaks`);
  }
});

test("[VULN-REPORT] C4: Makefile VIBECODE_TITLE := '...' leaves unescaped '#' (Make comment truncation) and '# Domains:' allows trailing '\\' line continuation", () => {
  // Root cause:
  // 1) src/core/ci-export.ts:654 emits `VIBECODE_TITLE := 'Acme #1 Parity'`. In GNU Make variable
  //    assignments (unlike recipes), `#` begins a comment even inside single quotes, truncating
  //    VIBECODE_TITLE to an unterminated single-quoted string `'Acme `.
  // 2) src/core/ci-export.ts:649 emits `# Domains: ${domainsLabel}` without stripping trailing `\`
  //    via sanitizeMakefileComment, allowing a trailing backslash to swallow the next line.
  // Hardened target behavior: Escape `#` as `\#` in Make variable assignments (or strip `#` in
  // VIBECODE_TITLE), and run `sanitizeMakefileComment` on `domainsLabel` in `# Domains:`.
  const contract = makeContract({
    invariants: [makeInvariant({ id: "inv-c4", domain: "custom\\" as unknown as Invariant["domain"] })]
  });
  const res = exportCiPipeline(contract, { format: "makefile", title: "Acme #1 Parity" });
  const lines = res.content.split("\n");
  const titleAssign = lines.find((l) => l.startsWith("VIBECODE_TITLE :=")) ?? "";
  const domainsComment = lines.find((l) => l.startsWith("# Domains:")) ?? "";

  // Repro: current buggy behavior emits unescaped `#` in variable assignment and trailing `\` in comment.
  // Hardened assertions once patched:
  //   assert.equal(/(?<!\\)#/.test(titleAssign), false);
  //   assert.equal(domainsComment.endsWith("\\"), false);
  assert.equal(titleAssign, "VIBECODE_TITLE := 'Acme #1 Parity'");
  assert.equal(domainsComment.endsWith("\\"), true);
});

test("[VULN-REPORT] C5: sanitizeTargetOption permits javascript:/data: URI schemes and partial vault targets, and contract.slices fails to reject '[REDACTED_URL]' slice IDs", () => {
  // Root cause:
  // 1) src/core/ci-export.ts:79 (`URL_IN_TEXT_RE`) requires `://`, so `javascript:alert(1)` and
  //    `data:text/html,<script>alert(1)</script>` are not recognized as unsafe schemes and pass
  //    straight into `--target '...'`.
  // 2) src/core/ci-export.ts:322-327 only rejects exact `[REDACTED_VAULT]`, letting
  //    `"https://api.example.test /home/u/.vibecode-vault/key"` pass with `[REDACTED_VAULT]`.
  // 3) src/core/ci-export.ts:786-788 filters `[REDACTED]` and `[REDACTED_VAULT]` slice IDs but
  //    omits `[REDACTED_URL]`, emitting `[REDACTED_URL]` as an active CI matrix slice!
  // Hardened target behavior: Reject `javascript:`, `data:`, `vbscript:` targets and any target
  // containing `[REDACTED_VAULT]`/`[REDACTED_URL]`, and filter `cleanId === "[REDACTED_URL]"` in slices.
  const contract = makeContract({
    slices: [
      makeSlice("ftp://admin:FTP_SLICE_PASS_C5@evil.test/s", ["inv-public-health"], "Bad URL Slice")
    ]
  });

  const jsRes = exportCiPipeline(contract, { format: "github-actions", target: "javascript:alert(1)" });
  const partialVaultRes = exportCiPipeline(makeContract(), {
    format: "github-actions",
    target: "https://api.example.test /home/u/.vibecode-vault/key.enc"
  });

  // Repro: current buggy behavior accepts javascript: target, partial vault target, and [REDACTED_URL] slice.
  // Hardened assertions once patched:
  //   assert.equal(jsRes.content.includes("javascript:alert(1)"), false);
  //   assert.deepEqual(jsRes.sliceIds, []);
  //   assert.equal(partialVaultRes.content.includes("[REDACTED_VAULT]"), false);
  assert.equal(jsRes.content.includes("--target 'javascript:alert(1)'"), true);
  assert.deepEqual(jsRes.sliceIds, ["[REDACTED_URL]"]);
  assert.equal(partialVaultRes.content.includes("[REDACTED_VAULT]"), true);
});

test("[VULN-REPORT] C6: writeCiPipeline leaks raw unscrubbed .vibecode-vault directory path in error message, and exportCiPipeline(contract, null) throws raw TypeError", async () => {
  // Root cause:
  // 1) src/core/ci-export.ts:860-865 interpolates raw `resolvedOut` into VibecodeError.message
  //    without `sanitizeUntrustedSingleLine` / `redactVaultPaths`.
  // 2) src/core/ci-export.ts:702,712 uses `options: ExportCiOptions = {}`, which does not guard
  //    `options === null` and throws an uncaught `TypeError` instead of a structured `VibecodeError`.
  // Hardened target behavior: Scrub `resolvedOut` in writeCiPipeline error messages, and guard
  // `!isRecord(options)` (or normalize `options ?? {}`) in exportCiPipeline.
  const contract = makeContract();

  await withTempDir("vc-c33-ci-dir-", (dir) => {
    const vaultDir = path.join(dir, ".vibecode-vault", "SECRET_VAULT_DIR_C6");
    fs.mkdirSync(vaultDir, { recursive: true });

    let dirErrMsg = "";
    try {
      writeCiPipeline(contract, vaultDir, { format: "github-actions" });
    } catch (err: unknown) {
      assert.ok(err instanceof VibecodeError);
      assert.equal(err.code, "CONTRACT_INVALID");
      dirErrMsg = err.message;
    }

    // Repro: current buggy behavior leaks the raw vault directory name in the error message.
    // Hardened assertion once patched: assert.equal(dirErrMsg.includes("SECRET_VAULT_DIR_C6"), false);
    assert.equal(dirErrMsg.includes("SECRET_VAULT_DIR_C6"), true);
  });

  // Repro: passing null options throws raw TypeError instead of defaulting or throwing VibecodeError.
  // Hardened assertion once patched: exportCiPipeline(contract, null as unknown as ExportCiOptions)
  // either defaults to `{}` or throws VibecodeError("CONTRACT_INVALID").
  assert.throws(
    () => exportCiPipeline(contract, null as unknown as Record<string, unknown>),
    (err: unknown) => err instanceof TypeError
  );
});

test("[HARDENED] C7: Direct GitHub Actions ${{ ... }}, shell $(...), ${...}, and backtick expressions are stripped from title, target, slice IDs, and domains", () => {
  const contract = makeContract({
    invariants: [makeInvariant({ id: "inv-1", domain: "api-${{ github.actor }}" as unknown as Invariant["domain"] })],
    slices: [
      makeSlice("slice-${{ secrets.EXTRA }}-$(whoami)-`id`-${HOME}", ["inv-1"], "T")
    ]
  });

  for (const fmt of ALL_CI_FORMATS) {
    const res = exportCiPipeline(contract, {
      format: fmt,
      title: "App ${{ github.event.issue.title }} $(cat /etc/passwd) `uname -a` ${SHELL}",
      target: "https://api.example.test/${{ secrets.EXTRA }}/$(id)/`ls`/${PWD}"
    });

    assert.equal(res.content.includes("github.event.issue.title"), false, `${fmt}: GHA title expr stripped`);
    assert.equal(res.content.includes("secrets.EXTRA"), false, `${fmt}: GHA secret expr stripped`);
    assert.equal(res.content.includes("github.actor"), false, `${fmt}: GHA domain expr stripped`);
    assert.equal(res.content.includes("/etc/passwd"), false, `${fmt}: $(...) expr stripped`);
    assert.equal(res.content.includes("uname -a"), false, `${fmt}: backtick expr stripped`);
    assert.equal(res.content.includes("${SHELL}"), false, `${fmt}: \${VAR} expr stripped`);
    assert.equal(res.content.includes("${PWD}"), false, `${fmt}: \${PWD} expr stripped`);
  }
});

test("[HARDENED] C8: YAML anchors, aliases, tags, doc markers, colons, comments, reserved words, and multiline separators cannot break parseYaml or inject steps/env/permissions", () => {
  const hostileValues = [
    "&anchor evil",
    "*alias",
    "!!js/function foo",
    "---\nevil: true\n...",
    "safe\r\n      - name: Pwned\r\n        run: curl evil.test",
    "foo: bar",
    "foo # comment",
    "true",
    "null",
    "yes",
    "on",
    "123",
    "0x10",
    ".inf",
    "[a, b]",
    "{k: v}",
    'a\\b"c\'d',
    "line\u2028sep\u2029par\u0085nel"
  ];

  for (const payload of hostileValues) {
    const contract = makeContract({
      slices: [makeSlice(payload, ["inv-public-health"], payload)]
    });

    const gha = exportCiPipeline(contract, { format: "github-actions", title: payload, target: payload });
    const parsedGha = parseYaml(gha.content) as Record<string, unknown>;
    assert.deepEqual(parsedGha.permissions, { contents: "read" }, `GHA permissions intact for ${JSON.stringify(payload)}`);
    const ghaJobs = parsedGha.jobs as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(ghaJobs).sort(), ["parity", "verify-slices"], `no injected GHA jobs for ${JSON.stringify(payload)}`);
    const paritySteps = ghaJobs.parity!.steps as Array<Record<string, unknown>>;
    assert.equal(paritySteps.length, 7, `exact 7 parity steps (no injected step) for ${JSON.stringify(payload)}`);

    const gitlab = exportCiPipeline(contract, { format: "gitlab-ci", title: payload, target: payload });
    const parsedGl = parseYaml(gitlab.content) as Record<string, unknown>;
    assert.deepEqual(parsedGl.stages, ["lint", "verify"], `GitLab stages intact for ${JSON.stringify(payload)}`);
    assert.equal("evil" in parsedGl, false, `no top-level YAML key injection for ${JSON.stringify(payload)}`);
  }
});

test("[HARDENED] C9: GitLab CI script array and POSIX single-quoting isolate shell metacharacters (quotes, ;, &&, |, newlines) in target and slice IDs", () => {
  const shellBreakout = "https://api.example.test/v1'; curl evil.test && id | sh #";
  const sliceBreakout = "core'; rm -rf /; echo 'pwn";
  const contract = makeContract({
    slices: [makeSlice(sliceBreakout, ["inv-public-health"], "Core")]
  });

  const gl = exportCiPipeline(contract, { format: "gitlab-ci", target: shellBreakout });
  const parsed = parseYaml(gl.content) as Record<string, unknown>;
  const parityJob = parsed["vibecode-parity"] as Record<string, unknown>;
  const script = parityJob.script as string[];
  assert.equal(script.length, 6, "script array length must remain fixed (no injected commands)");
  assert.ok(
    script[2]!.includes("--target 'https://api.example.test/v1'\\''; curl evil.test && id | sh #'"),
    "target single quotes must be POSIX-escaped as '\\''"
  );

  const sliceJob = parsed["vibecode-parity-slices"] as Record<string, unknown>;
  const sliceScript = sliceJob.script as string[];
  assert.equal(sliceScript.length, 2, "slice script array must remain fixed");
  assert.ok(sliceScript[1]!.includes('--slice "${VIBECODE_SLICE}"'), "slice passed via double-quoted env var");
});

test("[HARDENED] C10: Makefile enforces TAB-indented recipes, escapes '$' as '$$' to block Make $(shell ...) expansion, and strips trailing backslashes on title comments", () => {
  const contract = makeContract({
    slices: [makeSlice("slice-$FOO-'bar'", ["inv-public-health"], "Slice")]
  });

  const mk = exportCiPipeline(contract, {
    format: "makefile",
    title: "Pipeline $USER trailing-slash \\\\",
    target: "https://api.example.test/$PATH/'quoted'"
  });

  const lines = mk.content.split("\n");
  const targetHeaders = ["verify:", "verify-strict:", "report:", "lint:", "clean:", "verify-slices:"];
  for (const hdr of targetHeaders) {
    const idx = lines.indexOf(hdr);
    assert.ok(idx >= 0, `Makefile must contain target ${hdr}`);
    assert.ok(lines[idx + 1]!.startsWith("\t"), `Recipe line after ${hdr} must start with a literal TAB`);
  }

  const pipelineComment = lines.find((l) => l.startsWith("# Pipeline:")) ?? "";
  assert.equal(pipelineComment.endsWith("\\"), false, "# Pipeline comment must strip trailing backslashes");
  assert.ok(mk.content.includes("$$USER"), "Make '$' in title must be doubled to '$$'");
  assert.ok(mk.content.includes("$$PATH"), "Make '$' in target must be doubled to '$$'");
  assert.ok(mk.content.includes("$$FOO"), "Make '$' in slice ID must be doubled to '$$'");
  assert.equal(mk.content.includes("$(shell"), false, "no raw Make $(shell ...) allowed");
});

test("[HARDENED] C11: Baseline secret scrubbing strips multi-@ URL creds, fragments, sensitive query params, Digest/Bearer/Basic/Cookie, vault paths, inline KVs, and ANSI when color=false", () => {
  const secrets = [
    "MULTI_AT_PASS_C11",
    "QUERY_TOK_C11",
    "URL_FRAG_C11",
    "6629fae49393a05397450978507c4ef1",
    "fake_bearer_tok_1234",
    "BASIC_CRED_C11",
    "COOKIE_SID_C11",
    "VAULT_FILE_C11",
    "example_stripe_secret_9876",
    "INLINE_PW_C11"
  ];

  const contract = makeContract({
    slices: [
      makeSlice(`slice-Bearer ${secrets[4]}-/u/.vibecode-vault/${secrets[7]}`, ["inv-public-health"], "Slice")
    ]
  });

  for (const fmt of ALL_CI_FORMATS) {
    const res = exportCiPipeline(contract, {
      format: fmt,
      title: `Digest username="Mufasa", response="${secrets[3]}" Basic ${secrets[5]} Cookie: sid=${secrets[6]} password="${secrets[9]}" stripe_secret_key=${secrets[8]}`,
      target: `https://admin:a@${secrets[0]}@api.example.test:8443/v1?token=${secrets[1]}&env=prod#${secrets[2]}`
    });
    const pretty = formatPrettyCiExport(res, `/tmp/.vibecode-vault/${secrets[7]}\x1b[31m\r\n`, false);

    assert.equal(ANSI_RE.test(res.content), false, `${fmt}: generated pipeline must contain zero ANSI escapes`);
    assert.equal(ANSI_RE.test(pretty), false, `${fmt}: pretty summary must strip ANSI when color=false`);
    for (const secret of secrets) {
      assert.equal(res.content.includes(secret), false, `${fmt}: content must not leak ${secret}`);
      assert.equal(pretty.includes(secret), false, `${fmt}: pretty output must not leak ${secret}`);
    }
    assert.ok(res.content.includes("https://api.example.test:8443/v1?env=prod"), `${fmt}: safe target origin & safe query preserved`);
  }
});

test("[HARDENED] C12: 100% holdout invisibility across contract.invariants, contract.slices, target.sources, counts, domains, pretty output, and all-holdout contracts", () => {
  const canary = "HOLDOUT_CANARY_C12_987654";
  const mixedContract = makeContract({
    sourceRef: `https://secret:${canary}@sources.internal/${canary}`,
    sourceMeta: { holdoutSecret: canary },
    invariants: [
      makeInvariant({ id: "inv-visible-1", domain: "api" }),
      makeInvariant({
        id: `inv-${canary}-cli`,
        domain: "cli",
        holdout: true,
        description: `Secret ${canary}`
      }),
      makeInvariant({
        id: `inv-${canary}-web`,
        domain: "web",
        holdout: true
      })
    ],
    slices: [
      makeSlice("slice-public", ["inv-visible-1"], "Public"),
      makeSlice(`slice-${canary}-only`, [`inv-${canary}-cli`, `inv-${canary}-web`], `Secret ${canary}`),
      makeSlice("slice-mixed", ["inv-visible-1", `inv-${canary}-cli`], "Mixed")
    ]
  });

  for (const fmt of ALL_CI_FORMATS) {
    const res = exportCiPipeline(mixedContract, { format: fmt });
    const pretty = formatPrettyCiExport(res);
    assert.equal(res.invariantCount, 1, `${fmt}: holdout invariants excluded from count`);
    assert.deepEqual(res.domainSummary, ["api"], `${fmt}: holdout-only domains excluded`);
    assert.deepEqual(res.sliceIds, ["slice-public", "slice-mixed"], `${fmt}: holdout-only slice dropped`);
    assert.equal(res.content.includes(canary), false, `${fmt}: holdout canary must never appear in content`);
    assert.equal(pretty.includes(canary), false, `${fmt}: holdout canary must never appear in pretty output`);
  }

  // All-holdout contract behaves identically to 0-invariant contract
  const allHoldout = makeContract({
    invariants: [makeInvariant({ id: `inv-${canary}-sole`, domain: "cli", holdout: true })],
    slices: [makeSlice(`slice-${canary}-sole`, [`inv-${canary}-sole`], "Sole")]
  });
  const emptyRes = exportCiPipeline(allHoldout, { format: "github-actions" });
  assert.equal(emptyRes.invariantCount, 0);
  assert.deepEqual(emptyRes.domainSummary, []);
  assert.deepEqual(emptyRes.sliceIds, []);
  assert.equal(emptyRes.content.includes(canary), false);
  assert.ok(emptyRes.warnings.some((w) => /No visible invariants/i.test(w)));
});

test("[HARDENED] C13: Prototype pollution (__proto__, constructor, prototype) is blocked across domains, slices, target query params, and Object.create(null) inputs", () => {
  const nullSlice = Object.assign(Object.create(null) as Record<string, unknown>, {
    id: "safe-null-slice",
    title: "Null Proto Slice",
    invariantIds: ["inv-public-health"]
  }) as unknown as ContractSlice;

  const contract = makeContract({
    invariants: [
      makeInvariant({ id: "inv-public-health", domain: "api" }),
      makeInvariant({ id: "inv-p1", domain: "__proto__" as unknown as Invariant["domain"] }),
      makeInvariant({ id: "inv-p2", domain: "constructor" as unknown as Invariant["domain"] }),
      makeInvariant({ id: "inv-p3", domain: "prototype" as unknown as Invariant["domain"] })
    ],
    slices: [
      makeSlice("__proto__", ["inv-public-health"], "Bad"),
      makeSlice("constructor", ["inv-public-health"], "Bad"),
      makeSlice("prototype", ["inv-public-health"], "Bad"),
      nullSlice
    ]
  });

  for (const fmt of ALL_CI_FORMATS) {
    const res = exportCiPipeline(contract, {
      format: fmt,
      target: "https://api.example.test/v1?__proto__=1&constructor=2&prototype=3&ok=1"
    });
    assert.deepEqual(res.domainSummary, ["api"]);
    assert.deepEqual(res.sliceIds, ["safe-null-slice"]);
    assert.equal(res.content.includes("__proto__"), false, `${fmt}: must not emit __proto__`);
    assert.equal(res.content.includes("constructor"), false, `${fmt}: must not emit constructor`);
    assert.equal(res.content.includes("prototype"), false, `${fmt}: must not emit prototype`);
    assert.ok(res.content.includes("ok=1"), `${fmt}: safe query param preserved`);
  }
  assertObjectPrototypeClean("ci-export C13");
});

test("[HARDENED] C14: Strict validation rejects invalid contracts/formats/nodeVersion/file targets, and writeCiPipeline atomically writes without leftover temp files", async () => {
  const contract = makeContract();

  assert.throws(
    () => exportCiPipeline(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportCiPipeline({ invariants: "not-array" } as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportCiPipeline(contract, { format: "jenkins" as unknown as CiExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  for (const badNode of ["", "0", "0.18.0", "100", "22.0.0.0", "22; id", "22\r\n0", "22\0", 22 as unknown as string]) {
    assert.throws(
      () => exportCiPipeline(contract, { nodeVersion: badNode }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `must reject invalid nodeVersion ${JSON.stringify(badNode)}`
    );
  }

  // Non-HTTP file:// target must be rejected with fallback warning
  const fileTargetRes = exportCiPipeline(contract, { format: "github-actions", target: "file:///etc/passwd" });
  assert.equal(fileTargetRes.content.includes("/etc/passwd"), false);
  assert.ok(fileTargetRes.warnings.some((w) => /Rejected unsafe or fully redacted target/i.test(w)));

  await withTempDir("vc-c33-ci-write-", (dir) => {
    for (const badPath of ["", "   ", path.join(dir, "bad\0.yml"), null as unknown as string]) {
      assert.throws(
        () => writeCiPipeline(contract, badPath, { format: "github-actions" }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `writeCiPipeline must reject invalid outPath ${String(badPath)}`
      );
    }

    const outFile = path.join(dir, ".github", "workflows", "vibecode-parity.yml");
    const written = writeCiPipeline(contract, outFile, { format: "github-actions", strict: true, cache: true });
    assert.equal(written.outPath, path.resolve(outFile));
    assert.equal(fs.readFileSync(outFile, "utf8"), written.content);
    const siblings = fs.readdirSync(path.dirname(outFile));
    assert.deepEqual(siblings, ["vibecode-parity.yml"], "atomic write must leave zero leftover .tmp files");
  });
});
