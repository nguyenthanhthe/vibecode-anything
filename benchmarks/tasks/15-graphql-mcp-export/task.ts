import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02, Invariant, JsonSchema } from "../../../dist/core/types.js";

/**
 * 15 — GraphQL SDL/Introspection Export, Live Stdio JSON-RPC 2.0 MCP Server & Security Hardening.
 * Exercises exportGraphqlSchema (`sdl` + `introspection`) with lossless parseGraphqlSchema/ingestGraphql
 * roundtrips, exportMcpServer (`node-mjs` + `ts`) spawned as real stdio JSON-RPC 2.0 child processes
 * executing live HTTP + CLI tools, and Cycle 25/27 security & anti-tamper regressions.
 */
export const id = "15-graphql-mcp-export";
export const title = "API & CLI: GraphQL SDL/Introspection Export & Live Stdio MCP Server";
export const domain = "api";

export interface ReleaseOpsMutantOptions {
  /** GraphQL API mutant: omits required non-null buildNumber field on Query.release (HTTP 200 valid JSON) */
  gqlMissingBuildNumber?: boolean;
  /** GraphQL API mutant: returns undeclared channel enum "NIGHTLY_UNDECLARED" + partial errors on HTTP 200 */
  gqlEnumAndErrorsDrift?: boolean;
  /** REST API mutant: returns HTTP 200 (instead of 201) with created=false on POST /v1/deployments */
  restPostStatusDrift?: boolean;
  /** REST API mutant: ignores ?env=prod query filter and returns env="staging", count=9, healthy=false */
  restIgnoreEnvQuery?: boolean;
}

export const HOLDOUT_MARKERS = {
  gqlId: "inv-holdout-release-signing-mutation",
  gqlField: "revealReleaseSigningKey415",
  gqlSecret: "HOLDOUT_GQL_SIGN_SECRET_415",
  cliId: "inv-holdout-release-cli-sign",
  cliArg: "HOLDOUT_CLI_SIGN_ARG_416"
} as const;

export const SECRET_MARKERS = {
  bearerToken: "C28_BENCH_BEARER_SECRET_901",
  cookieValue: "C28_BENCH_COOKIE_SECRET_902",
  apiKeyHeader: "sk_c28_header_secret_903",
  csrfHeader: "csrf_c28_header_secret_904",
  xsrfHeader: "xsrf_c28_header_secret_905",
  queryToken: "tok_c28_query_secret_906",
  queryCsrf: "csrf_c28_query_secret_907",
  basicAuthPass: "c28_basic_pass_908",
  urlHash: "c28-secret-hash-909",
  bodyPassword: "c28_body_password_910",
  cliToken: "c28_cli_token_secret_911",
  cliApiKey: "c28_cli_apikey_secret_912",
  vaultPath: "/tmp/.vibecode-vault/holdouts-c28-bench.json"
} as const;

/** Reference local CLI script (clean behavior: exit 0, honors --format, --channel, and stdin). */
export const RELEASE_CLI_REF_SRC = `import fs from "node:fs";

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "verify";
let format = "json";
let channel = "STABLE";
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--format" && typeof argv[i + 1] === "string") {
    format = argv[i + 1];
    i += 1;
  } else if (argv[i] === "--channel" && typeof argv[i + 1] === "string") {
    channel = argv[i + 1];
    i += 1;
  }
}

let stdinText = "";
try {
  stdinText = fs.readFileSync(0, "utf8");
} catch {
  stdinText = "";
}
const trimmedStdin = stdinText.trim();
process.stdout.write(
  JSON.stringify({
    ok: true,
    command,
    format,
    channel,
    count: 2,
    stdinBytes: Buffer.byteLength(trimmedStdin, "utf8"),
    stdinEcho: trimmedStdin
  }) + "\\n"
);
`;

/** CLI Mutant 1: prints identical valid JSON to stdout but exits with non-zero code 2. */
export const RELEASE_CLI_NONZERO_EXIT_SRC = `${RELEASE_CLI_REF_SRC}process.exitCode = 2;\n`;

/** CLI Mutant 2: exits 0 with valid JSON on defaults, but silently ignores --channel flag & stdin input. */
export const RELEASE_CLI_IGNORE_FLAGS_STDIN_SRC = `process.stdout.write(
  JSON.stringify({
    ok: true,
    command: "verify",
    format: "json",
    channel: "STABLE",
    count: 2,
    stdinBytes: 0,
    stdinEcho: ""
  }) + "\\n"
);
`;

export interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

export interface SpawnedMcpClient {
  request: (method: string, params?: unknown) => Promise<RpcResponse>;
  notify: (method: string, params?: unknown) => void;
  sendRawLine: (rawLine: string, waitForResponse?: boolean) => Promise<RpcResponse | null>;
  close: () => Promise<void>;
  stderr: () => string;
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
  const strayStdoutLines: string[] = [];
  const rawResponses: RpcResponse[] = [];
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
      rawResponses.push(msg);
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  child.on("exit", (code, signal) => {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(
        new Error(`MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)}); stderr=${stderr}`)
      );
    }
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}; stderr=${stderr}`));
      }, 20000);
      pending.set(id, {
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

  function sendRawLine(rawLine: string, waitForResponse = false): Promise<RpcResponse | null> {
    if (!waitForResponse) {
      child.stdin.write(rawLine + "\n");
      return Promise.resolve(null);
    }
    const beforeLen = rawResponses.length;
    child.stdin.write(rawLine + "\n");
    return new Promise<RpcResponse>((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (rawResponses.length > beforeLen) {
          clearInterval(poll);
          resolve(rawResponses[rawResponses.length - 1]!);
        } else if (Date.now() - started > 10000) {
          clearInterval(poll);
          reject(new Error(`Timed out waiting for raw MCP response; stderr=${stderr}`));
        }
      }, 15);
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n"
    );
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "close").catch(() => {});
    }
  }

  return {
    request,
    notify,
    sendRawLine,
    close,
    stderr: () => stderr,
    strayStdoutLines: () => strayStdoutLines
  };
}

function buildVisibleInvariants(): Invariant[] {
  return [
    {
      id: "inv-gql-release",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Query a release record with non-null build metadata, channel enum, and author",
      tags: ["api", "graphql", "query"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          operationName: "GetRelease",
          query: `
            query GetRelease($id: ID!, $includeNotes: Boolean) {
              release(id: $id, includeNotes: $includeNotes) {
                id
                tag
                channel
                buildNumber
                verified
                author {
                  id
                  name
                }
              }
            }
          `,
          variables: { id: "rel-204", includeNotes: true }
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["release"],
              properties: {
                release: {
                  type: "object",
                  required: ["id", "tag", "channel", "buildNumber", "verified", "author"],
                  properties: {
                    id: { type: "string" },
                    tag: { type: "string" },
                    channel: { type: "string", enum: ["STABLE", "CANARY", "LTS"] },
                    buildNumber: { type: "integer" },
                    verified: { type: "boolean" },
                    author: {
                      type: "object",
                      required: ["id", "name"],
                      properties: {
                        id: { type: "string" },
                        name: { type: "string" }
                      }
                    }
                  }
                }
              }
            },
            errors: { type: "null" }
          }
        }
      },
      tolerance: {}
    },
    {
      id: "inv-gql-publish-release",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Publish a release candidate via GraphQL mutation",
      tags: ["api", "graphql", "mutation"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          operationName: "PublishRelease",
          query: `
            mutation PublishRelease($input: PublishReleaseInput!) {
              publishRelease(input: $input) {
                id
                tag
                channel
                published
              }
            }
          `,
          variables: {
            input: {
              tag: "v2.4.0",
              channel: "STABLE",
              dryRun: false
            }
          }
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["publishRelease"],
              properties: {
                publishRelease: {
                  type: "object",
                  required: ["id", "tag", "channel", "published"],
                  properties: {
                    id: { type: "string" },
                    tag: { type: "string" },
                    channel: { type: "string", enum: ["STABLE", "CANARY", "LTS"] },
                    published: { type: "boolean" }
                  }
                }
              }
            },
            errors: { type: "null" }
          }
        }
      },
      tolerance: {}
    },
    {
      id: "inv-rest-deployments",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/deployments?env=prod returns active production deployments",
      tags: ["api", "rest"],
      sourceId: "src-api",
      input: {
        method: "GET",
        path: "/v1/deployments",
        query: { env: "prod" },
        headers: { Accept: "application/json", "X-Release-Client": "ops-cli/2" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["env", "count", "healthy", "deployments"],
          properties: {
            env: { type: "string", enum: ["prod"] },
            count: { type: "integer", minimum: 1 },
            healthy: { type: "boolean" },
            deployments: {
              type: "array",
              minItems: 2,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "tag", "region"],
                properties: {
                  id: { type: "string" },
                  tag: { type: "string" },
                  region: { type: "string" }
                }
              }
            }
          }
        },
        jsonSubset: {
          env: "prod",
          count: 2,
          healthy: true
        }
      },
      tolerance: {}
    },
    {
      id: "inv-rest-create-deployment",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/deployments creates a new production deployment with HTTP 201",
      tags: ["api", "rest", "mutating"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/v1/deployments",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: {
          tag: "v2.4.0",
          env: "prod"
        }
      },
      expected: {
        status: 201,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["created", "deploymentId", "env", "tag"],
          properties: {
            created: { type: "boolean" },
            deploymentId: { type: "string" },
            env: { type: "string", enum: ["prod"] },
            tag: { type: "string" }
          }
        },
        jsonSubset: {
          created: true,
          deploymentId: "dep-204",
          env: "prod",
          tag: "v2.4.0"
        }
      },
      tolerance: {}
    },
    {
      id: "inv-cli-release-verify",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Run release-cli verify in JSON mode",
      tags: ["cli", "release"],
      sourceId: "src-cli",
      input: {
        args: ["verify", "--format", "json"]
      },
      expected: {
        exitCode: 0,
        jsonSchema: {
          type: "object",
          required: ["ok", "command", "format", "channel", "count", "stdinBytes", "stdinEcho"],
          properties: {
            ok: { type: "boolean" },
            command: { type: "string", enum: ["verify"] },
            format: { type: "string", enum: ["json"] },
            channel: { type: "string", enum: ["STABLE", "CANARY", "LTS"] },
            count: { type: "integer", minimum: 1 },
            stdinBytes: { type: "integer", minimum: 0 },
            stdinEcho: { type: "string" }
          }
        }
      },
      tolerance: {}
    }
  ];
}

function buildHoldoutInvariants(): Invariant[] {
  return [
    {
      id: HOLDOUT_MARKERS.gqlId,
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: `Hidden holdout GraphQL signing op ${HOLDOUT_MARKERS.gqlSecret}`,
      tags: ["api", "holdout"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          query: `mutation { ${HOLDOUT_MARKERS.gqlField}(token: "${HOLDOUT_MARKERS.gqlSecret}") { signingKey } }`
        }
      },
      expected: {
        status: 200,
        jsonSubset: {
          data: {
            [HOLDOUT_MARKERS.gqlField]: {
              signingKey: HOLDOUT_MARKERS.gqlSecret
            }
          }
        }
      },
      tolerance: {}
    },
    {
      id: HOLDOUT_MARKERS.cliId,
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: `Hidden holdout CLI signing op ${HOLDOUT_MARKERS.cliArg}`,
      tags: ["cli", "holdout"],
      sourceId: "src-cli",
      input: {
        args: ["sign", HOLDOUT_MARKERS.cliArg]
      },
      expected: {
        exitCode: 0
      },
      tolerance: {}
    }
  ];
}

export function buildSeedContract(
  baseUrl: string,
  cliCommand: string,
  { includeHoldouts = true }: { includeHoldouts?: boolean } = {}
): ContractV02 {
  const contract = makeDefaultContract({
    name: "release-ops-service",
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api", "cli"];
  contract.target.sources = [
    { id: "src-api", kind: "api", ref: baseUrl, meta: { baseUrl } },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }
  ];
  contract.invariants = includeHoldouts
    ? [...buildVisibleInvariants(), ...buildHoldoutInvariants()]
    : buildVisibleInvariants();
  return contract;
}

export function buildCliVerificationContract(cliCommand: string): ContractV02 {
  const contract = makeDefaultContract({
    name: "release-ops-cli-verify",
    domain: "cli",
    source: cliCommand
  });
  contract.target.domains = ["cli"];
  contract.target.sources = [{ id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }];
  contract.invariants = [
    {
      id: "inv-cli-default-verify",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Default release-cli verify exits 0 with valid JSON",
      tags: ["cli"],
      sourceId: "src-cli",
      input: {
        args: ["verify", "--format", "json"]
      },
      expected: {
        exitCode: 0,
        jsonSubset: {
          ok: true,
          command: "verify",
          format: "json",
          channel: "STABLE",
          count: 2
        }
      },
      tolerance: {}
    },
    {
      id: "inv-cli-channel-and-stdin-verify",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "release-cli verify honors --channel CANARY flag and stdin payload",
      tags: ["cli"],
      sourceId: "src-cli",
      input: {
        args: ["verify", "--format", "json", "--channel", "CANARY"],
        stdin: "manifest-v2.4.0"
      },
      expected: {
        exitCode: 0,
        jsonSubset: {
          ok: true,
          command: "verify",
          channel: "CANARY",
          stdinBytes: 15,
          stdinEcho: "manifest-v2.4.0"
        }
      },
      tolerance: {}
    }
  ];
  return contract;
}

/**
 * Schema-valid hostile contract (`validateContract(c).ok === true`) packing holdouts,
 * Bearer/Cookie/API-Key/CSRF/XSRF secrets, URL basic-auth & #hash secrets, vault paths,
 * secret CLI flags, prototype-polluting keys (`__proto__`, `constructor`, `prototype`),
 * GraphQL SDL breakout strings, and JS/TS comment/template breakouts.
 */
export function buildSecurityHostileContract(cliCommand: string): ContractV02 {
  const pollutedSchemaProps = JSON.parse(`{
    "__proto__": { "type": "string", "description": "pollutedC28Bench" },
    "constructor": { "type": "string" },
    "prototype": { "type": "string" },
    "id": { "type": "string" },
    "author": { "type": "string", "description": "Release author name" },
    "password": {
      "type": "string",
      "default": "${SECRET_MARKERS.bodyPassword}",
      "description": "Secret password ${SECRET_MARKERS.bodyPassword}"
    },
    "bad\\") { hacked: String }\\ntype InjectedEvilGql { pwn: String }\\n#": {
      "type": "string"
    }
  }`) as Record<string, JsonSchema>;

  const pollutedQuery = JSON.parse(`{
    "__proto__": "polluted",
    "constructor": "polluted",
    "token": "${SECRET_MARKERS.queryToken}",
    "csrf_token": "${SECRET_MARKERS.queryCsrf}",
    "region": "us-east"
  }`) as Record<string, string>;

  const pollutedBody = JSON.parse(`{
    "__proto__": { "pollutedC28Bench": true },
    "releaseTag": "v2.4.0",
    "password": "${SECRET_MARKERS.bodyPassword}",
    "csrfToken": "${SECRET_MARKERS.csrfHeader}"
  }`) as Record<string, unknown>;

  const baseUrlWithSecrets =
    `https://ops:${SECRET_MARKERS.basicAuthPass}@api.example.com/v1` +
    `?token=${SECRET_MARKERS.queryToken}#${SECRET_MARKERS.urlHash}`;

  const contract = makeDefaultContract({
    name: "release-ops-hostile-security",
    domain: "api",
    source: baseUrlWithSecrets
  });
  contract.target.domains = ["api", "cli"];
  contract.target.sources = [
    { id: "src-api", kind: "api", ref: baseUrlWithSecrets, meta: { baseUrl: baseUrlWithSecrets } },
    { id: "src-cli", kind: "cli", ref: cliCommand, meta: { command: cliCommand } }
  ];
  contract.invariants = [
    {
      id: "inv-sec-rest-account",
      domain: "api",
      type: "http",
      severity: "hard",
      description:
        `Audit via Bearer ${SECRET_MARKERS.bearerToken} vault ${SECRET_MARKERS.vaultPath} ` +
        `""" \n type InjectedDescGql { hack: String } \n """ */ \${process.exit(99)}`,
      tags: ["api", "security"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: `/v1/accounts?token=${SECRET_MARKERS.queryToken}&csrf_token=${SECRET_MARKERS.queryCsrf}&env=prod#${SECRET_MARKERS.urlHash}`,
        query: pollutedQuery,
        headers: {
          Accept: "application/json",
          "X-Release-Mode": "strict",
          Authorization: `Bearer ${SECRET_MARKERS.bearerToken}`,
          Cookie: `session=${SECRET_MARKERS.cookieValue}`,
          "X-API-Key": SECRET_MARKERS.apiKeyHeader,
          "X-CSRF-Token": SECRET_MARKERS.csrfHeader,
          "X-XSRF-Token": SECRET_MARKERS.xsrfHeader
        },
        body: pollutedBody
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["id", "author"],
          properties: pollutedSchemaProps
        },
        jsonSubset: {
          id: "acc-1",
          author: "Ada Lovelace"
        }
      },
      tolerance: {}
    },
    {
      id: "inv-sec-cli-audit",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: `Audit CLI with vault ${SECRET_MARKERS.vaultPath} */ \${process.exit(88)}`,
      tags: ["cli", "security"],
      sourceId: "src-cli",
      input: {
        args: [
          "verify",
          "--format",
          "json",
          "--token",
          SECRET_MARKERS.cliToken,
          `--api-key=${SECRET_MARKERS.cliApiKey}`,
          "-H",
          `Authorization: Bearer ${SECRET_MARKERS.bearerToken}`
        ]
      },
      expected: {
        exitCode: 0
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];
  return contract;
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const PROD_DEPLOYMENTS = [
  { id: "dep-201", tag: "v2.4.0", region: "us-east-1" },
  { id: "dep-202", tag: "v2.4.0", region: "eu-west-1" }
] as const;

export function makeMutantReleaseOpsHandler(
  options: ReleaseOpsMutantOptions = {}
): http.RequestListener {
  const {
    gqlMissingBuildNumber = false,
    gqlEnumAndErrorsDrift = false,
    restPostStatusDrift = false,
    restIgnoreEnvQuery = false
  } = options;

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");

    const sendJson = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(body, "utf8")),
        ...extraHeaders
      });
      res.end(body);
    };

    if (req.method === "POST" && u.pathname === "/graphql") {
      void readRequestBody(req).then((raw) => {
        let query = "";
        try {
          const parsed = JSON.parse(raw) as { query?: unknown };
          if (typeof parsed.query === "string") query = parsed.query;
        } catch {
          sendJson(400, { errors: [{ message: "invalid JSON" }] });
          return;
        }

        const data: Record<string, unknown> = {};

        if (/\bpublishRelease\b/.test(query)) {
          data.publishRelease = {
            id: "rel-205",
            tag: "v2.4.0",
            channel: gqlEnumAndErrorsDrift ? "NIGHTLY_UNDECLARED" : "STABLE",
            published: true
          };
        }

        if (/\brelease\b/.test(query)) {
          const relObj: Record<string, unknown> = {
            id: "rel-204",
            tag: "v2.4.0",
            channel: gqlEnumAndErrorsDrift ? "NIGHTLY_UNDECLARED" : "STABLE",
            verified: true,
            author: {
              id: "usr-ada",
              name: "Ada Lovelace"
            }
          };
          if (!gqlMissingBuildNumber) {
            relObj.buildNumber = 204;
          }
          data.release = relObj;
        }

        if (/\bdeployments\b/.test(query)) {
          data.deployments = {
            env: "prod",
            count: PROD_DEPLOYMENTS.length,
            healthy: true,
            deployments: PROD_DEPLOYMENTS.map((d) => ({ ...d }))
          };
        }

        if (/\bcreateDeployments\b/.test(query)) {
          data.createDeployments = {
            created: true,
            deploymentId: "dep-204",
            env: "prod",
            tag: "v2.4.0"
          };
        }

        if (Object.keys(data).length === 0) {
          sendJson(400, { errors: [{ message: "unknown GraphQL operation" }] });
          return;
        }

        const payload: Record<string, unknown> = { data };
        if (gqlEnumAndErrorsDrift) {
          payload.errors = [{ message: "partial channel resolver warning" }];
        }
        sendJson(200, payload);
      });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/deployments") {
      const envParam = u.searchParams.get("env");
      const useProd = !restIgnoreEnvQuery && envParam === "prod";
      if (useProd) {
        sendJson(200, {
          env: "prod",
          count: PROD_DEPLOYMENTS.length,
          healthy: true,
          deployments: PROD_DEPLOYMENTS.map((d) => ({ ...d }))
        });
      } else {
        sendJson(200, {
          env: "staging",
          count: 9,
          healthy: false,
          deployments: [{ id: "dep-stg-1", tag: "v2.5.0-rc1", region: "us-west-2" }]
        });
      }
      return;
    }

    if (req.method === "POST" && u.pathname === "/v1/deployments") {
      void readRequestBody(req).then((raw) => {
        let tag = "v2.4.0";
        let env = "prod";
        try {
          const parsed = JSON.parse(raw) as { tag?: unknown; env?: unknown };
          if (typeof parsed.tag === "string" && parsed.tag.trim()) tag = parsed.tag.trim();
          if (typeof parsed.env === "string" && parsed.env.trim()) env = parsed.env.trim();
        } catch {
          // keep deterministic defaults
        }

        if (restPostStatusDrift) {
          sendJson(200, {
            created: false,
            deploymentId: "dep-204",
            env,
            tag
          });
          return;
        }

        sendJson(201, {
          created: true,
          deploymentId: "dep-204",
          env,
          tag
        });
      });
      return;
    }

    sendJson(404, { error: "not_found", method: req.method || "GET", path: u.pathname });
  };
}

export function startMutantReleaseOpsServer(
  options: ReleaseOpsMutantOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeMutantReleaseOpsHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from 15-graphql-mcp-export server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopMutantReleaseOpsServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export async function withMutantServer<T>(
  { options = {} }: { options?: ReleaseOpsMutantOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startMutantReleaseOpsServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopMutantReleaseOpsServer(server);
  }
}
