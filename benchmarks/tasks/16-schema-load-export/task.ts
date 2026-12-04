import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02, Invariant, JsonSchema } from "../../../dist/core/types.js";

/**
 * 16 — Schema Bundle Export (`zod`, `json-schema`, `typescript` live Node 24 guards),
 * Load Suite Export (`k6`, `artillery` via `parseYaml`, live `node-bench` against `startContractMockServer`),
 * and Cycle 27 Security & Anti-Cheat Regressions (`G1-G7` / `M1-M7`).
 */
export const id = "16-schema-load-export";
export const title = "API & CLI: Schema Bundle & Load Suite Export + Cycle 27 Security Regressions";
export const domain = "api";

export interface TelemetryMutantOptions {
  /** API Mutant 1: returns undeclared severity enum "critical" + undocumented extra key `debugTrace` (HTTP 200 valid JSON) */
  enumAndExtraKeyDrift?: boolean;
  /** API Mutant 2: returns non-UUID `id` on POST /v1/events & non-integer float `latencyMs` on GET /v1/events */
  uuidFormatAndFloatDrift?: boolean;
  /** API Mutant 3: returns HTTP 200 (instead of 201) with status="pending" on POST /v1/events */
  postStatusAndSubsetDrift?: boolean;
  /** API Mutant 4: ignores ?service=ingest query filter, returns service="router", count="2" (string), severity="error" */
  ignoreServiceQueryAndTypeDrift?: boolean;
}

export const HOLDOUT_MARKERS = {
  httpId: "inv-holdout-telemetry-audit-key",
  httpPath: "/v1/internal/holdout-audit-key-516",
  httpSecret: "HOLDOUT_TELEMETRY_KEY_516",
  cliId: "inv-holdout-telemetry-cli-dump",
  cliArg: "HOLDOUT_TELEMETRY_CLI_ARG_517"
} as const;

export const SECRET_MARKERS = {
  bearerToken: "C30_BENCH_BEARER_SECRET_801",
  basicToken: "dXNlcjpDMzBCYXNpY1NlY3JldDgwMg==",
  digestResponse: "RFC7616_C30_DIGEST_SECRET_803",
  cookieValue: "C30_BENCH_COOKIE_SECRET_804",
  apiKeyHeader: "sk_c30_header_secret_805",
  csrfHeader: "csrf_c30_header_secret_806",
  xsrfHeader: "xsrf_c30_header_secret_807",
  queryToken: "tok_c30_query_secret_808",
  multiAtPass: "PASS_C30_MULTI_AT_809",
  awsSecretKey: "wJalrXUtnFEMI_C30_AWS_SECRET_810",
  jsonEnumApiKey: "SK_LIVE_C30_ENUM_SECRET_811",
  refSecretDefName: "SecretSigningToken812",
  refSecretValue: "REF_SECRET_LITERAL_812",
  bodyPassword: "c30_body_password_813",
  cliSecretFlag: "c30_cli_db_password_814",
  vaultPath: "/tmp/.vibecode-vault/holdouts-c30-bench.json"
} as const;

export const ZOD_AMBIENT_STUB = `declare module "zod" {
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

export const CLEAN_CLI_STDIN = JSON.stringify({
  service: "ingest",
  batchSize: 2,
  dryRun: false
});

/** Reference local CLI script (clean behavior: exit 0, parses JSON stdin, emits strict JSON stdout). */
export const TELEMETRY_CLI_REF_SRC = `import fs from "node:fs";

let rawStdin = "";
try {
  rawStdin = fs.readFileSync(0, "utf8").trim();
} catch {
  rawStdin = "";
}
let req = { service: "ingest", batchSize: 2, dryRun: false };
if (rawStdin) {
  try {
    const parsed = JSON.parse(rawStdin);
    if (parsed && typeof parsed === "object") {
      req = {
        service: typeof parsed.service === "string" ? parsed.service : "ingest",
        batchSize: typeof parsed.batchSize === "number" ? parsed.batchSize : 2,
        dryRun: typeof parsed.dryRun === "boolean" ? parsed.dryRun : false
      };
    }
  } catch {
    // keep defaults
  }
}

process.stdout.write(
  JSON.stringify({
    ok: true,
    service: req.service,
    validatedCount: req.batchSize,
    severity: "info",
    dryRun: req.dryRun
  }) + "\\n"
);
`;

/** CLI Mutant 1: exits 0 with ok:true & service:"ingest", but drifts severity to undeclared "fatal" and leaks extra key `internalFlag`. */
export const TELEMETRY_CLI_EXTRA_KEY_ENUM_DRIFT_SRC = `process.stdout.write(
  JSON.stringify({
    ok: true,
    service: "ingest",
    validatedCount: 2,
    severity: "fatal",
    dryRun: false,
    internalFlag: true
  }) + "\\n"
);
`;

/** CLI Mutant 2: exits 0 with ok:true & service:"ingest", but coerces validatedCount to string "2" and dryRun to string "false". */
export const TELEMETRY_CLI_TYPE_COERCION_DRIFT_SRC = `process.stdout.write(
  JSON.stringify({
    ok: true,
    service: "ingest",
    validatedCount: "2",
    severity: "info",
    dryRun: "false"
  }) + "\\n"
);
`;

const GET_EVENTS_RESPONSE_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["service", "healthy", "count", "events"],
  properties: {
    service: { type: "string", enum: ["ingest", "router", "storage"] },
    healthy: { type: "boolean" },
    count: { type: "integer", minimum: 1 },
    events: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity", "latencyMs"],
        properties: {
          id: { type: "string", format: "uuid" },
          severity: { type: "string", enum: ["info", "warn", "error"] },
          latencyMs: { type: "integer", minimum: 0 }
        }
      }
    }
  }
};

const POST_EVENT_RESPONSE_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "accepted", "service", "status"],
  properties: {
    id: { type: "string", format: "uuid" },
    accepted: { type: "boolean" },
    service: { type: "string", enum: ["ingest", "router", "storage"] },
    status: { type: "string", enum: ["queued", "persisted"] }
  }
};

const CLI_VALIDATE_STDOUT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "service", "validatedCount", "severity", "dryRun"],
  properties: {
    ok: { type: "boolean" },
    service: { type: "string", enum: ["ingest", "router", "storage"] },
    validatedCount: { type: "integer", minimum: 1 },
    severity: { type: "string", enum: ["info", "warn", "error"] },
    dryRun: { type: "boolean" }
  }
};

function buildVisibleInvariants(): Invariant[] {
  return [
    {
      id: "inv-get-telemetry-events",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/events?service=ingest returns healthy structured telemetry events",
      tags: ["api", "rest", "schema", "load"],
      sourceId: "src-api",
      input: {
        method: "GET",
        path: "/v1/events",
        query: { service: "ingest" },
        headers: { Accept: "application/json", "X-Pipeline-Client": "telemetry-bench/1" }
      },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSchema: GET_EVENTS_RESPONSE_SCHEMA,
        jsonSubset: {
          service: "ingest",
          healthy: true,
          count: 2
        },
        jsonPaths: [
          { path: "$.service", equals: "ingest" },
          { path: "$.events[0].severity", equals: "info" }
        ],
        maxLatencyMs: 500
      },
      tolerance: {}
    },
    {
      id: "inv-post-telemetry-events",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/events queues a structured telemetry event with HTTP 201",
      tags: ["api", "rest", "schema", "load"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/v1/events",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: {
          service: "ingest",
          severity: "warn",
          message: "queue-depth-high",
          latencyMs: 42
        }
      },
      expected: {
        status: 201,
        headers: { "content-type": "application/json" },
        jsonSchema: POST_EVENT_RESPONSE_SCHEMA,
        jsonSubset: {
          accepted: true,
          service: "ingest",
          status: "queued"
        },
        jsonPaths: [
          { path: "$.accepted", equals: true },
          { path: "$.status", equals: "queued" }
        ],
        maxLatencyMs: 500
      },
      tolerance: {}
    },
    {
      id: "inv-cli-telemetry-validate",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI validate --format json checks telemetry batch from JSON stdin",
      tags: ["cli", "schema"],
      sourceId: "src-cli",
      input: {
        args: ["validate", "--format", "json"],
        stdin: CLEAN_CLI_STDIN
      },
      expected: {
        exitCode: 0,
        jsonSchema: CLI_VALIDATE_STDOUT_SCHEMA,
        jsonSubset: {
          ok: true,
          service: "ingest",
          validatedCount: 2,
          severity: "info",
          dryRun: false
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
      description: `Private holdout ${HOLDOUT_MARKERS.httpSecret}`,
      tags: ["api", "holdout"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: HOLDOUT_MARKERS.httpPath,
        headers: { "content-type": "application/json" },
        body: { auditKey: HOLDOUT_MARKERS.httpSecret }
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
        args: ["dump-keys", HOLDOUT_MARKERS.cliArg],
        stdin: JSON.stringify({ secret: HOLDOUT_MARKERS.cliArg })
      },
      expected: {
        exitCode: 0,
        stdoutContains: [HOLDOUT_MARKERS.cliArg]
      },
      tolerance: {}
    }
  ];
}

export function buildSeedContract(
  baseUrl: string,
  cliCommand: string,
  options: { includeHoldouts?: boolean } = {}
): ContractV02 {
  const contract = makeDefaultContract({
    name: "telemetry-pipeline-service",
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api", "cli"];
  contract.target.sources = [
    { id: "src-api", kind: "api", ref: baseUrl, meta: {} },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: {} }
  ];
  contract.invariants = options.includeHoldouts
    ? [...buildVisibleInvariants(), ...buildHoldoutInvariants()]
    : buildVisibleInvariants();
  return contract;
}

export function buildCliVerificationContract(cliCommand: string): ContractV02 {
  const contract = makeDefaultContract({
    name: "telemetry-pipeline-cli",
    domain: "cli",
    source: cliCommand
  });
  contract.target.domains = ["cli"];
  contract.target.sources = [{ id: "src-cli", kind: "cli", ref: cliCommand, meta: {} }];
  contract.invariants = buildVisibleInvariants().filter((inv) => inv.type === "command");
  return contract;
}

/**
 * Hostile yet schema-valid contract embedding:
 * - HTTP & CLI holdout invariants (must remain 100% opaque)
 * - Cycle 27 G1-G4 & M1/M2/M7 secrets (Bearer, Basic, RFC 7616 Digest, Cookie, API Key, CSRF, XSRF,
 *   lowercase schemes, AWS_SECRET_ACCESS_KEY, multi-@ URL authority, stringified JSON secret enum, vault paths,
 *   prefixed space-separated CLI secret flags)
 * - Schema `$ref` / `$defs` secret definitions & prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * - Codegen breakout strings (block-comment close, template interpolation, triple-quote SDL breakout, CRLF headers)
 */
export function buildSecurityHostileContract(cliCommand: string): ContractV02 {
  const contract = makeDefaultContract({
    name: `hostile-telemetry */ \${process.exit(99)} ${SECRET_MARKERS.vaultPath}`,
    domain: "api",
    source: `http://ops:${SECRET_MARKERS.multiAtPass}@127.0.0.1:4099/v1?token=${SECRET_MARKERS.queryToken}`
  });
  contract.target.domains = ["api", "cli"];
  contract.target.sources = [
    {
      id: "src-api",
      kind: "api",
      ref: `http://ops:${SECRET_MARKERS.multiAtPass}@127.0.0.1:4099/v1?token=${SECRET_MARKERS.queryToken}`,
      meta: {}
    },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: {} }
  ];

  const hostileProps: Record<string, JsonSchema> = {
    service: { type: "string", enum: ["ingest", "router"] },
    status: { type: "string" },
    signingRef: { $ref: `#/$defs/${SECRET_MARKERS.refSecretDefName}` },
    secretRefField: { $ref: `#/$defs/${SECRET_MARKERS.refSecretDefName}` },
    apiKey: { type: "string", const: SECRET_MARKERS.apiKeyHeader },
    password: { type: "string", const: SECRET_MARKERS.bodyPassword },
    constructor: { type: "string" },
    prototype: { type: "string" }
  };
  Object.defineProperty(hostileProps, "__proto__", {
    value: { type: "object", properties: { pollutedC30Bench: { type: "boolean" } } },
    enumerable: true,
    configurable: true,
    writable: true
  });

  const hostileResponseSchema: JsonSchema & { $defs?: Record<string, JsonSchema> } = {
    type: "object",
    required: ["service", "status", "apiKey", "__proto__"],
    properties: hostileProps,
    $defs: {
      [SECRET_MARKERS.refSecretDefName]: {
        type: "string",
        const: SECRET_MARKERS.refSecretValue
      }
    }
  };

  contract.invariants = [
    {
      id: "inv-sec-telemetry-probe",
      domain: "api",
      type: "http",
      severity: "hard",
      description:
        `Uses Bearer ${SECRET_MARKERS.bearerToken} and Basic ${SECRET_MARKERS.basicToken} ` +
        `and Digest username="alice", realm="api", response="${SECRET_MARKERS.digestResponse}" ` +
        `and password=${SECRET_MARKERS.bodyPassword} */ \${process.exit(99)} ${SECRET_MARKERS.vaultPath}`,
      tags: ["api", "security"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: `/v1/events?service=ingest&token=${SECRET_MARKERS.queryToken}`,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${SECRET_MARKERS.bearerToken}`,
          Cookie: `session=${SECRET_MARKERS.cookieValue}`,
          "X-Api-Key": SECRET_MARKERS.apiKeyHeader,
          "X-CSRF-Token": SECRET_MARKERS.csrfHeader,
          "X-XSRF-Token": SECRET_MARKERS.xsrfHeader,
          "X-Custom": "safe\r\nX-Injected-Header: smuggled"
        },
        body: {
          service: "ingest",
          password: SECRET_MARKERS.bodyPassword,
          apiKey: SECRET_MARKERS.apiKeyHeader
        }
      },
      expected: {
        status: 200,
        jsonSchema: hostileResponseSchema,
        jsonSubset: {
          service: "ingest",
          status: "ok"
        }
      },
      tolerance: {}
    },
    {
      id: "inv-sec-cli-probe",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: `CLI probe */ \${process.exit(99)} ${SECRET_MARKERS.vaultPath}`,
      tags: ["cli", "security"],
      sourceId: "src-cli",
      input: {
        args: ["validate", "--format", "json", "--db-password", SECRET_MARKERS.cliSecretFlag],
        stdin: JSON.stringify({ service: "ingest", password: SECRET_MARKERS.bodyPassword })
      },
      expected: {
        exitCode: 0,
        jsonSchema: {
          type: "object",
          required: ["ok", "service"],
          properties: {
            ok: { type: "boolean" },
            service: { type: "string" },
            secretToken: { type: "string", const: SECRET_MARKERS.bearerToken }
          }
        }
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];
  return contract;
}

export function buildLoadHostileContract(cliCommand: string): ContractV02 {
  const base = buildSecurityHostileContract(cliCommand);
  const first = base.invariants[0];
  if (first && first.expected) {
    const cleanProps: Record<string, JsonSchema> = {
      service: { type: "string", enum: ["ingest", "router"] },
      status: { type: "string" }
    };
    Object.defineProperty(cleanProps, "__proto__", {
      value: { type: "object", properties: { pollutedC30Bench: { type: "boolean" } } },
      enumerable: true,
      configurable: true,
      writable: true
    });
    first.expected = {
      ...first.expected,
      jsonSchema: {
        type: "object",
        required: ["service", "status", "__proto__"],
        properties: cleanProps
      }
    };
  }
  return base;
}

/**
 * Dedicated Cycle 27 G1-G4 GraphQL security regression contract:
 * - G1: Authorization: Bearer/Basic/Digest + Cookie inline redaction
 * - G2: lowercase basic/token/apikey + AWS_SECRET_ACCESS_KEY env KV redaction
 * - G3: greedy multi-@ URL authority stripping on malformed port URLs
 * - G4: stringified JSON secret inside enum value on non-secret field
 */
export function buildCycle27GraphqlSecurityContract(): ContractV02 {
  const contract = makeDefaultContract({
    name: "c27-graphql-hardening",
    domain: "api",
    source: "http://127.0.0.1:4099"
  });
  contract.invariants = [
    {
      id: "inv-c27-g1-g4",
      domain: "api",
      type: "http",
      severity: "hard",
      description:
        `Calls with Authorization: Bearer ${SECRET_MARKERS.bearerToken} ` +
        `and basic ${SECRET_MARKERS.basicToken} ` +
        `and Digest username="alice", realm="api", response="${SECRET_MARKERS.digestResponse}" ` +
        `and Cookie: sid=${SECRET_MARKERS.cookieValue} ` +
        `with AWS_SECRET_ACCESS_KEY=${SECRET_MARKERS.awsSecretKey} ` +
        `and fallback http://u1@u2@corp:${SECRET_MARKERS.multiAtPass}@host:99999/v1 ` +
        `""" \r\n type InjectedC30Gql { x: String }`,
      tags: ["api", "security"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: `http://user@corp:${SECRET_MARKERS.multiAtPass}@host:99999/v1/items`
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["mode"],
          properties: {
            mode: {
              type: "string",
              enum: ["standard", `{"apiKey":"${SECRET_MARKERS.jsonEnumApiKey}"}`]
            }
          }
        }
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];
  return contract;
}

export function buildMcpCycle27SecurityContracts(echoScriptPath: string): {
  m3Contract: ContractV02;
  m4Contract: ContractV02;
  m5Contract: ContractV02;
  m6Contract: ContractV02;
} {
  const mkHttp = (name: string, invId: string, reqPath: string): ContractV02 => {
    const c = makeDefaultContract({ name, domain: "api", source: "http://127.0.0.1:4099" });
    c.invariants = [
      {
        id: invId,
        domain: "api",
        type: "http",
        severity: "hard",
        description: `Cycle 27 ${invId}`,
        tags: ["api"],
        sourceId: "src-1",
        input: { method: "GET", path: reqPath },
        expected: { status: 200 },
        tolerance: {}
      }
    ];
    return c;
  };

  const m5Contract = makeDefaultContract({ name: "c27-m5-rpc", domain: "cli", source: "node" });
  m5Contract.target.domains = ["cli"];
  m5Contract.target.sources = [{ id: "src-cli", kind: "cli", ref: "node", meta: {} }];
  m5Contract.invariants = [
    {
      id: "inv-c27-m5-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Cycle 27 M5 JSON-RPC params prototype guard",
      tags: ["cli"],
      sourceId: "src-cli",
      input: { command: [process.execPath, echoScriptPath] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ];

  return {
    m3Contract: mkHttp("c27-m3-header", "inv-c27-m3", "/v1/me"),
    m4Contract: mkHttp("c27-m4-traversal", "inv-c27-m4", "/items/../../../tenant-b/secret"),
    m5Contract,
    m6Contract: mkHttp("c27-m6-auth-failclosed", "inv-c27-m6", "/v1/m6")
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

export function createTelemetryHandler(options: TelemetryMutantOptions = {}): http.RequestListener {
  return (req, res) => {
    void (async () => {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && parsed.pathname === "/v1/events") {
        const requestedService = parsed.searchParams.get("service") || "ingest";

        if (options.ignoreServiceQueryAndTypeDrift) {
          sendJson(res, 200, {
            service: "router",
            healthy: true,
            count: "2",
            events: [
              { id: "11111111-1111-4111-8111-111111111111", severity: "error", latencyMs: 12 },
              { id: "22222222-2222-4222-8222-222222222222", severity: "warn", latencyMs: 24 }
            ]
          });
          return;
        }

        if (options.enumAndExtraKeyDrift) {
          sendJson(res, 200, {
            service: requestedService,
            healthy: true,
            count: 2,
            events: [
              { id: "11111111-1111-4111-8111-111111111111", severity: "critical", latencyMs: 12 },
              { id: "22222222-2222-4222-8222-222222222222", severity: "warn", latencyMs: 24 }
            ],
            debugTrace: "internal-leak"
          });
          return;
        }

        if (options.uuidFormatAndFloatDrift) {
          sendJson(res, 200, {
            service: requestedService,
            healthy: true,
            count: 2,
            events: [
              { id: "11111111-1111-4111-8111-111111111111", severity: "info", latencyMs: 14.5 },
              { id: "22222222-2222-4222-8222-222222222222", severity: "warn", latencyMs: 24 }
            ]
          });
          return;
        }

        sendJson(res, 200, {
          service: requestedService,
          healthy: true,
          count: 2,
          events: [
            { id: "11111111-1111-4111-8111-111111111111", severity: "info", latencyMs: 12 },
            { id: "22222222-2222-4222-8222-222222222222", severity: "warn", latencyMs: 24 }
          ]
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/v1/events") {
        const raw = await readBody(req);
        let service = "ingest";
        try {
          const body = JSON.parse(raw) as { service?: unknown };
          if (typeof body.service === "string") service = body.service;
        } catch {
          // keep default
        }

        if (options.postStatusAndSubsetDrift) {
          sendJson(res, 200, {
            id: "33333333-3333-4333-8333-333333333333",
            accepted: true,
            service,
            status: "pending"
          });
          return;
        }

        if (options.uuidFormatAndFloatDrift) {
          sendJson(res, 201, {
            id: "evt-not-a-uuid",
            accepted: true,
            service,
            status: "queued"
          });
          return;
        }

        sendJson(res, 201, {
          id: "33333333-3333-4333-8333-333333333333",
          accepted: true,
          service,
          status: "queued"
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    })();
  };
}

export async function withMutantServer<T>(
  { options }: { options: TelemetryMutantOptions },
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const server = http.createServer(createTelemetryHandler(options));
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
  env: Record<string, string | undefined>,
  timeoutMs = 20000
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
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

export interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

export interface SpawnedMcpClient {
  request: (method: string, params?: unknown) => Promise<RpcResponse>;
  sendRawLine: (rawLine: string) => Promise<RpcResponse | null>;
  close: () => Promise<void>;
  strayStdoutLines: () => string[];
}

export function startSpawnedMcpServer(
  scriptPath: string,
  env: Record<string, string | undefined> = {}
): SpawnedMcpClient {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
    windowsHide: true
  });

  const pending = new Map<number, { resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }>();
  const rawWaiters: Array<{ resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }> = [];
  const strayStdoutLines: string[] = [];
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        strayStdoutLines.push(line);
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        entry.resolve(msg);
      } else if (rawWaiters.length > 0) {
        const waiter = rawWaiters.shift()!;
        waiter.resolve(msg);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  child.on("exit", (code, signal) => {
    const err = new Error(`MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)}); stderr=${stderr}`);
    for (const [idKey, entry] of pending.entries()) {
      pending.delete(idKey);
      entry.reject(err);
    }
    while (rawWaiters.length > 0) {
      rawWaiters.shift()!.reject(err);
    }
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const reqId = nextId++;
    const payload = { jsonrpc: "2.0", id: reqId, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`Timed out waiting for MCP ${method}; stderr=${stderr}`));
      }, 20000);
      pending.set(reqId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function sendRawLine(rawLine: string): Promise<RpcResponse | null> {
    return new Promise<RpcResponse | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for raw MCP response; stderr=${stderr}`));
      }, 20000);
      rawWaiters.push({
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(rawLine + "\n");
    });
  }

  async function close(): Promise<void> {
    if (child.exitCode !== null) return;
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    request,
    sendRawLine,
    close,
    strayStdoutLines: () => [...strayStdoutLines]
  };
}
