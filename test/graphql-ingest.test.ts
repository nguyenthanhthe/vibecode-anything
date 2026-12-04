import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import {
  ingestGraphql,
  isGraphqlIntrospectionDoc,
  isGraphqlSchemaText,
  parseGraphqlSchema
} from "../dist/ingestors/graphql.js";
import { verifyContract } from "../dist/oracles/index.js";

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

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

test("isGraphqlSchemaText and isGraphqlIntrospectionDoc detect GraphQL accurately without false positives", () => {
  // Positive SDL cases
  assert.equal(isGraphqlSchemaText("type Query { hello: String }"), true);
  assert.equal(isGraphqlSchemaText("# leading comment\n\"\"\"Root query\"\"\"\ntype Query {\n  ping: String!\n}"), true);
  assert.equal(isGraphqlSchemaText("extend type Query { version: String! }"), true);
  assert.equal(isGraphqlSchemaText("schema { query: RootQuery }\ntype RootQuery { ok: Boolean! }"), true);
  assert.equal(isGraphqlSchemaText("input CreateUserInput { name: String! }"), true);
  assert.equal(isGraphqlSchemaText("enum Role { ADMIN USER GUEST }"), true);
  assert.equal(isGraphqlSchemaText("interface Node { id: ID! }"), true);
  assert.equal(isGraphqlSchemaText("union SearchResult = User | Post"), true);
  assert.equal(isGraphqlSchemaText("scalar DateTime"), true);

  // Negative SDL cases (HTML, JSON, OpenAPI, Postman, cURL, TS, CLI text)
  assert.equal(isGraphqlSchemaText(""), false);
  assert.equal(isGraphqlSchemaText("   \n\t  "), false);
  assert.equal(isGraphqlSchemaText("# just a comment\n# another comment"), false);
  assert.equal(isGraphqlSchemaText("<!DOCTYPE html><html><body><h1>Hello</h1></body></html>"), false);
  assert.equal(isGraphqlSchemaText("<html><body>type Query { a: String }</body></html>"), false);
  assert.equal(
    isGraphqlSchemaText(JSON.stringify({ openapi: "3.0.3", info: { title: "API" }, paths: { "/ping": {} } })),
    false
  );
  assert.equal(
    isGraphqlSchemaText(JSON.stringify({ info: { schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" }, item: [] })),
    false
  );
  assert.equal(
    isGraphqlSchemaText(JSON.stringify({ __schema: { queryType: { name: "Query" }, types: [] } })),
    false
  );
  assert.equal(isGraphqlSchemaText("curl -X POST https://api.example.com/graphql -H 'content-type: application/json'"), false);
  assert.equal(isGraphqlSchemaText("#!/usr/bin/env bash\ncurl https://api.example.com/health"), false);
  assert.equal(isGraphqlSchemaText("Usage: vibecode-anything [options]\n  --help  Show help"), false);
  assert.equal(isGraphqlSchemaText("type User = { id: string; name: string; }"), false);
  assert.equal(isGraphqlSchemaText("interface User { id: string; }"), false);
  assert.equal(isGraphqlSchemaText("query { user { id name } }"), false);
  assert.equal(isGraphqlSchemaText("type something"), false);
  assert.equal(isGraphqlSchemaText("input file"), false);

  // Positive Introspection JSON cases
  assert.equal(
    isGraphqlIntrospectionDoc({
      __schema: {
        queryType: { name: "Query" },
        types: [{ kind: "OBJECT", name: "Query", fields: [] }]
      }
    }),
    true
  );
  assert.equal(
    isGraphqlIntrospectionDoc({
      data: {
        __schema: {
          queryType: { name: "Query" },
          types: [{ kind: "OBJECT", name: "Query", fields: [] }]
        }
      }
    }),
    true
  );
  assert.equal(isGraphqlIntrospectionDoc({ __schema: { types: [] } }), true);

  // Negative Introspection JSON cases
  assert.equal(isGraphqlIntrospectionDoc(null), false);
  assert.equal(isGraphqlIntrospectionDoc(undefined), false);
  assert.equal(isGraphqlIntrospectionDoc("type Query { ok: Boolean }"), false);
  assert.equal(isGraphqlIntrospectionDoc([]), false);
  assert.equal(isGraphqlIntrospectionDoc({ openapi: "3.0.0", paths: {} }), false);
  assert.equal(isGraphqlIntrospectionDoc({ info: { name: "Postman" }, item: [] }), false);
  assert.equal(isGraphqlIntrospectionDoc({ __schema: { types: "not-an-array" } }), false);
  assert.equal(isGraphqlIntrospectionDoc({ __schema: { types: [1, 2, 3] } }), false);
  assert.equal(isGraphqlIntrospectionDoc({ data: { user: { id: "1" } } }), false);
});

test("parseGraphqlSchema handles full SDL: comments, block descriptions, custom schema root, extend, args, enums, inputs, interfaces, unions, cycles, and mutations/subscriptions", async () => {
  const sdl = `
    # Leading file comment
    """
    Custom root schema declaration with \\"""escaped\\""" quotes
    """
    schema {
      query: RootQuery
      mutation: RootMutation
      subscription: RootSub
    }

    directive @auth(requires: Role = ADMIN) repeatable on OBJECT | FIELD_DEFINITION

    scalar DateTime @specifiedBy(url: "https://scalars.graphql.org/andimarek/date-time")

    "User access role"
    enum Role {
      ADMIN
      MEMBER
      GUEST @deprecated(reason: "use MEMBER")
    }

    interface Node {
      id: ID!
    }

    interface Timestamped {
      createdAt: DateTime!
    }

    input FilterInput {
      query: String!
      minScore: Float!
      active: Boolean!
      roles: [Role!]!
      optionalLimit: Int = 10
    }

    type Address {
      city: String!
      country: Country!
    }

    type Country {
      code: String!
    }

    type Profile {
      bio: String
      address: Address
    }

    type User implements Node & Timestamped @auth(requires: MEMBER) {
      id: ID!
      name: String!
      age: Int
      role: Role!
      createdAt: DateTime!
      profile: Profile
      # Self-referential cycle!
      bestFriend: User
    }

    type CyclicOnly {
      self: CyclicOnly
    }

    type Post implements Node {
      id: ID!
      title: String!
    }

    union SearchResult = User | Post

    type RootQuery {
      """Look up a single user by ID"""
      user(id: ID!, includeInactive: Boolean = false): User
      search(filter: FilterInput!, tags: [String!]!, limit: Int!): [SearchResult!]!
      node(id: ID!): Node
      cyclic: CyclicOnly
      __typename: String!
    }

    extend type RootQuery {
      health: Boolean!
      score(multiplier: Float!): Float!
    }

    type RootMutation {
      createUser(name: String!): User!
      deleteUser(id: ID!): Boolean!
    }

    type RootSub {
      userUpdated(id: ID!): User!
    }
  `;

  const parsed = parseGraphqlSchema(sdl);
  assert.equal(parsed.queryRoot, "RootQuery");
  assert.equal(parsed.mutationRoot, "RootMutation");
  assert.equal(parsed.subscriptionRoot, "RootSub");
  assert.deepEqual(
    parsed.queries.map((q) => q.name),
    ["user", "search", "node", "cyclic", "health", "score"]
  );
  assert.equal(parsed.mutations.length, 2);
  assert.equal(parsed.subscriptions.length, 1);
  assert.equal(parsed.skippedMutationCount, 2);
  assert.equal(parsed.skippedSubscriptionCount, 1);
  assert.ok(parsed.scalars.includes("DateTime"));
  assert.deepEqual(parsed.enums.Role, ["ADMIN", "MEMBER", "GUEST"]);
  assert.deepEqual(parsed.unions.SearchResult, ["User", "Post"]);
  assert.deepEqual(
    parsed.interfaces.Node.map((f) => f.name),
    ["id"]
  );
  assert.equal(parsed.inputs.FilterInput.length, 5);
  assert.equal(parsed.inputs.FilterInput.find((f) => f.name === "optionalLimit")?.required, false);
  assert.equal(parsed.inputs.FilterInput.find((f) => f.name === "query")?.required, true);

  // Offline ingest (default: skips mutations & subscriptions with 1 BRIDGE_FORMAT_WARNING)
  const ingested = await ingestGraphql({ source: sdl, offline: true });
  assert.equal(ingested.domain, "api");
  assert.equal(ingested.sources[0]?.kind, "graphql");
  assert.equal(ingested.invariants.length, 6);

  const bridgeWarnings = ingested.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING");
  assert.equal(bridgeWarnings.length, 1);
  assert.ok(bridgeWarnings[0].message.includes("2 Mutation"));
  assert.ok(bridgeWarnings[0].message.includes("1 Subscription"));
  assert.ok(ingested.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

  const byField = new Map(
    ingested.invariants.map((inv) => {
      const body = inv.input.body as { query: string };
      return [inv.id, { inv, query: body.query }];
    })
  );

  // 1. User query: depth <= 2 expands User -> Profile { bio } (stops before Address), skips cyclic bestFriend, passes required id only
  const userEntry = byField.get("inv-graphql-query-user");
  assert.ok(userEntry);
  assert.equal(userEntry.inv.input.method, "POST");
  assert.equal(userEntry.inv.input.path, "/graphql");
  assert.equal(userEntry.inv.input.headers?.["content-type"], "application/json");
  assert.ok(userEntry.query.includes('user(id: "sample")'));
  assert.equal(userEntry.query.includes("includeInactive"), false);
  assert.ok(userEntry.query.includes("id name age role createdAt"));
  assert.ok(userEntry.query.includes("profile { bio }"));
  assert.equal(userEntry.query.includes("address"), false);
  assert.equal(userEntry.query.includes("bestFriend"), false);

  // 2. Search query: complex Input object + list + Int args + Union -> __typename fallback
  const searchEntry = byField.get("inv-graphql-query-search");
  assert.ok(searchEntry);
  assert.ok(
    searchEntry.query.includes(
      'search(filter: { query: "sample", minScore: 1.5, active: true, roles: [ADMIN] }, tags: ["sample"], limit: 1)'
    ),
    `Unexpected search query: ${searchEntry.query}`
  );
  assert.ok(searchEntry.query.includes("{ __typename }"));

  // 3. Interface Node selects leaf `id`
  const nodeEntry = byField.get("inv-graphql-query-node");
  assert.ok(nodeEntry);
  assert.equal(nodeEntry.query, 'query { node(id: "sample") { id } }');

  // 4. Pure cyclic type falls back safely to `{ __typename }`
  const cyclicEntry = byField.get("inv-graphql-query-cyclic");
  assert.ok(cyclicEntry);
  assert.equal(cyclicEntry.query, "query { cyclic { __typename } }");

  // 5. Float required arg -> 1.5
  const scoreEntry = byField.get("inv-graphql-query-score");
  assert.ok(scoreEntry);
  assert.equal(scoreEntry.query, "query { score(multiplier: 1.5) }");

  // Validate contract structure
  const contract = makeDefaultContract({ name: "gql-sdl-test", domain: "api", source: "inline" });
  contract.target.sources = ingested.sources;
  contract.invariants = ingested.invariants;
  assert.equal(validateContract(contract).ok, true);

  // includeMutating: true emits mutations as well (subscriptions still skipped with warning)
  const withMut = await ingestGraphql({ source: sdl, offline: true, includeMutating: true });
  assert.equal(withMut.invariants.length, 8);
  assert.ok(withMut.invariants.some((i) => i.tags.includes("mutation") && (i.input.body as { query: string }).query.startsWith("mutation { createUser")));
  const subWarnings = withMut.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING");
  assert.equal(subWarnings.length, 1);
  assert.ok(subWarnings[0].message.includes("1 GraphQL Subscription"));
});

test("parseGraphqlSchema and ingestGraphql support Introspection JSON ({ __schema } and { data: { __schema } })", async () => {
  const introspectionBody = {
    __schema: {
      queryType: { name: "Query" },
      mutationType: { name: "Mutation" },
      subscriptionType: null,
      types: [
        {
          kind: "OBJECT",
          name: "Query",
          fields: [
            {
              name: "book",
              args: [
                {
                  name: "id",
                  type: { kind: "NON_NULL", name: null, ofType: { kind: "SCALAR", name: "ID", ofType: null } },
                  defaultValue: null
                }
              ],
              type: { kind: "OBJECT", name: "Book", ofType: null }
            },
            {
              name: "books",
              args: [],
              type: {
                kind: "NON_NULL",
                name: null,
                ofType: {
                  kind: "LIST",
                  name: null,
                  ofType: {
                    kind: "NON_NULL",
                    name: null,
                    ofType: { kind: "OBJECT", name: "Book", ofType: null }
                  }
                }
              }
            }
          ]
        },
        {
          kind: "OBJECT",
          name: "Mutation",
          fields: [
            {
              name: "addBook",
              args: [
                {
                  name: "title",
                  type: { kind: "NON_NULL", name: null, ofType: { kind: "SCALAR", name: "String", ofType: null } },
                  defaultValue: null
                }
              ],
              type: { kind: "NON_NULL", name: null, ofType: { kind: "OBJECT", name: "Book", ofType: null } }
            }
          ]
        },
        {
          kind: "OBJECT",
          name: "Book",
          fields: [
            {
              name: "id",
              args: [],
              type: { kind: "NON_NULL", name: null, ofType: { kind: "SCALAR", name: "ID", ofType: null } }
            },
            {
              name: "title",
              args: [],
              type: { kind: "NON_NULL", name: null, ofType: { kind: "SCALAR", name: "String", ofType: null } }
            },
            {
              name: "pages",
              args: [],
              type: { kind: "SCALAR", name: "Int", ofType: null }
            }
          ]
        },
        { kind: "SCALAR", name: "ID" },
        { kind: "SCALAR", name: "String" },
        { kind: "SCALAR", name: "Int" },
        { kind: "OBJECT", name: "__Schema", fields: [] }
      ]
    }
  };

  // Direct object `{ __schema }`
  const parsedDirect = parseGraphqlSchema(introspectionBody);
  assert.equal(parsedDirect.queryRoot, "Query");
  assert.equal(parsedDirect.queries.length, 2);
  assert.equal(parsedDirect.skippedMutationCount, 1);
  assert.equal("__Schema" in parsedDirect.types, false);

  // Wrapped `{ data: { __schema } }` as JSON file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-gql-introspect-"));
  try {
    const filePath = path.join(tmpDir, "introspection.json");
    fs.writeFileSync(filePath, JSON.stringify({ data: introspectionBody }), "utf8");

    const ingested = await ingestGraphql({ source: "introspection.json", cwd: tmpDir, offline: true });
    assert.equal(ingested.invariants.length, 2);
    assert.equal(ingested.sources[0]?.ref, "introspection.json");
    assert.equal((ingested.invariants[0].input.body as { query: string }).query, 'query { book(id: "sample") { id title pages } }');
    assert.equal((ingested.invariants[1].input.body as { query: string }).query, "query { books { id title pages } }");

    // Verify JSON Schema nullability matches `[Book!]!`
    const booksSchema = ingested.invariants[1].expected.jsonSchema;
    const booksDataProp = booksSchema?.properties?.data?.properties?.books;
    assert.equal(booksDataProp?.type, "array");
    assert.ok(booksDataProp?.items && !Array.isArray(booksDataProp.items));
    assert.equal(booksDataProp.items.type, "object");
    assert.deepEqual(booksDataProp.items.required, ["id", "title"]);
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("Secret header redaction strips Authorization, Cookie, X-API-Key, CSRF, and URL credentials from invariants, warnings, and SPEC.md", async () => {
  const secrets = [
    "SECRET_GQL_BEARER_001",
    "SECRET_GQL_COOKIE_002",
    "SECRET_GQL_APIKEY_003",
    "SECRET_GQL_AUTHTOK_004",
    "SECRET_GQL_CSRF_005",
    "SECRET_GQL_URLUSER_006",
    "SECRET_GQL_URLPASS_007",
    "SECRET_GQL_QUERYTOK_008"
  ];

  const sdl = "type Query { viewer: Viewer }\ntype Viewer { id: ID! name: String! }";
  const observedProbeHeaders: Array<Record<string, string>> = [];

  const result = await ingestGraphql(
    {
      source: sdl,
      baseUrl: `https://${secrets[5]}:${secrets[6]}@api.example.com/v2/graphql?api_key=${secrets[7]}&env=staging`,
      headers: {
        Authorization: `Bearer ${secrets[0]}`,
        Cookie: `sid=${secrets[1]}`,
        "X-API-Key": secrets[2],
        "X-Auth-Token": secrets[3],
        "X-CSRF-Token": secrets[4],
        "X-Tenant": "acme"
      }
    },
    {
      fetchJson: async (_url, opts) => {
        if (opts?.headers) observedProbeHeaders.push(opts.headers);
        throw new Error(`connect failed to https://${secrets[5]}:${secrets[6]}@api.example.com/v2/graphql?api_key=${secrets[7]}`);
      }
    }
  );

  // Ephemeral secret headers WERE passed to live probe...
  assert.equal(observedProbeHeaders.length, 1);
  assert.equal(observedProbeHeaders[0]["Authorization"], `Bearer ${secrets[0]}`);
  assert.equal(observedProbeHeaders[0]["X-API-Key"], secrets[2]);

  // ...and custom endpointPath was preserved without credentials
  assert.equal(result.invariants.length, 1);
  assert.equal(result.invariants[0].input.path, "/v2/graphql");
  assert.deepEqual(result.invariants[0].input.headers, {
    "X-Tenant": "acme",
    "content-type": "application/json"
  });
  assert.equal(result.sources[0]?.meta?.redactedSecrets, true);
  assert.ok(result.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

  const contract = makeDefaultContract({ name: "gql-secret-test", domain: "api", source: "graphql" });
  contract.target.sources = result.sources;
  contract.invariants = result.invariants;
  assert.equal(validateContract(contract).ok, true);

  const serializedResult = JSON.stringify(result);
  const serializedContract = JSON.stringify(contract);
  const specMd = buildSpecMarkdown(contract);

  for (const secret of secrets) {
    assert.equal(serializedResult.includes(secret), false, `Secret leaked in IngestResult: ${secret}`);
    assert.equal(serializedContract.includes(secret), false, `Secret leaked in contract JSON: ${secret}`);
    assert.equal(specMd.includes(secret), false, `Secret leaked in SPEC.md: ${secret}`);
  }
});

test("Offline ingest, file loading (.graphql/.gql), 50-invariant cap, and structured error codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-gql-errors-"));
  try {
    // Load from .gql file without baseUrl
    const gqlFile = path.join(tmpDir, "api.gql");
    fs.writeFileSync(gqlFile, "type Query { ping: String! version: Int! }\n", "utf8");
    const fileRes = await ingestGraphql({ source: "api.gql", cwd: tmpDir });
    assert.equal(fileRes.invariants.length, 2);
    assert.equal(fileRes.sources[0]?.ref, "api.gql");
    assert.ok(fileRes.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    // 50-invariant cap
    const manyFields = Array.from({ length: 60 }, (_, i) => `item${i + 1}: String!`).join("\n  ");
    const capped = await ingestGraphql({ source: `type Query {\n  ${manyFields}\n}`, offline: true });
    assert.equal(capped.invariants.length, 50);
    assert.ok(capped.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("50")));

    // Missing source -> TARGET_MISSING
    await assert.rejects(
      () => ingestGraphql({}),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Nonexistent .graphql file -> TARGET_MISSING
    await assert.rejects(
      () => ingestGraphql({ source: "does-not-exist.graphql", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Malformed SDL -> BRIDGE_FORMAT_ERROR
    await assert.rejects(
      () => ingestGraphql({ source: "type Query { broken(" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Missing Query root -> BRIDGE_FORMAT_ERROR
    await assert.rejects(
      () => ingestGraphql({ source: "type User { id: ID! }" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Empty Query root (only introspection __ field) -> BRIDGE_FORMAT_ERROR
    await assert.rejects(
      () => ingestGraphql({ source: "type Query { __typename: String! }" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Unterminated block string -> BRIDGE_FORMAT_ERROR
    assert.throws(
      () => parseGraphqlSchema('"""unterminated\ntype Query { ok: Boolean }'),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("Live loopback GraphQL mock server: ingestGraphql + verifyContract FAILS on broken servers and PASSES on fixed server", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-gql-live-"));
  const sdl = `
    enum Plan { FREE PRO }

    type User {
      id: ID!
      name: String!
      age: Int!
      plan: Plan!
      nickname: String
    }

    type Query {
      user(id: ID!): User!
      stats: Int!
    }
  `;

  // Server 1: Healthy GraphQL server
  const fixedServer = await startServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/api/graphql") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "Not found" }] }));
      return;
    }
    const body = await readJsonBody(req);
    const q = String(body.query || "");
    res.writeHead(200, { "content-type": "application/json" });
    if (q.includes("user(")) {
      res.end(
        JSON.stringify({
          data: {
            user: {
              id: "u-1",
              name: "Ada Lovelace",
              age: 36,
              plan: "PRO",
              nickname: null
            }
          }
        })
      );
      return;
    }
    if (q.includes("stats")) {
      res.end(JSON.stringify({ data: { stats: 42 } }));
      return;
    }
    res.end(JSON.stringify({ errors: [{ message: "Unknown query" }] }));
  });

  // Server 2: Broken — omits required non-null subfield `name`
  const brokenMissingFieldServer = await startServer(async (req, res) => {
    const body = await readJsonBody(req);
    const q = String(body.query || "");
    res.writeHead(200, { "content-type": "application/json" });
    if (q.includes("user(")) {
      res.end(JSON.stringify({ data: { user: { id: "u-1", age: 36, plan: "PRO" } } }));
      return;
    }
    res.end(JSON.stringify({ data: { stats: 42 } }));
  });

  // Server 3: Broken — wrong scalar type (`stats: Int!` returns string `"42"`, `age: Int!` returns float `36.5`)
  const brokenWrongScalarServer = await startServer(async (req, res) => {
    const body = await readJsonBody(req);
    const q = String(body.query || "");
    res.writeHead(200, { "content-type": "application/json" });
    if (q.includes("user(")) {
      res.end(
        JSON.stringify({
          data: { user: { id: "u-1", name: "Ada Lovelace", age: 36.5, plan: "PRO", nickname: null } }
        })
      );
      return;
    }
    res.end(JSON.stringify({ data: { stats: "42" } }));
  });

  // Server 4: Broken — returns GraphQL `errors` array alongside `data`
  const brokenErrorsServer = await startServer(async (req, res) => {
    const body = await readJsonBody(req);
    const q = String(body.query || "");
    res.writeHead(200, { "content-type": "application/json" });
    if (q.includes("user(")) {
      res.end(
        JSON.stringify({
          data: {
            user: { id: "u-1", name: "Ada Lovelace", age: 36, plan: "PRO", nickname: null }
          },
          errors: [{ message: "Resolver failed downstream" }]
        })
      );
      return;
    }
    res.end(JSON.stringify({ data: { stats: 42 }, errors: [{ message: "Stats warning" }] }));
  });

  try {
    // 1. Live ingest against healthy server at custom path `/api/graphql`
    const liveIngested = await ingestGraphql({
      source: sdl,
      baseUrl: `${fixedServer.baseUrl}/api/graphql`
    });
    assert.equal(liveIngested.invariants.length, 2);
    assert.equal(liveIngested.warnings.length, 0);
    assert.equal(liveIngested.invariants[0].input.path, "/api/graphql");
    assert.ok(liveIngested.invariants.every((inv) => inv.tags.includes("observed")));
    assert.deepEqual(liveIngested.invariants[1].expected.jsonSubset, { data: { stats: 42 } });

    const liveContract = makeDefaultContract({ name: "gql-live", domain: "api", source: "graphql" });
    liveContract.target.sources = liveIngested.sources;
    liveContract.invariants = liveIngested.invariants;
    assert.equal(validateContract(liveContract).ok, true);

    // Also test offline schema-derived contract (no jsonSubset, pure SDL jsonSchema)
    const schemaOnlyIngested = await ingestGraphql({
      source: sdl,
      baseUrl: `${fixedServer.baseUrl}/api/graphql`,
      offline: true
    });
    const schemaOnlyContract = makeDefaultContract({ name: "gql-schema-only", domain: "api", source: "graphql" });
    schemaOnlyContract.target.sources = schemaOnlyIngested.sources;
    schemaOnlyContract.invariants = schemaOnlyIngested.invariants;
    assert.equal(schemaOnlyIngested.invariants[0].expected.jsonSubset, undefined);

    for (const contract of [liveContract, schemaOnlyContract]) {
      // Broken server 1: missing required non-null subfield -> FAIL
      const missingFieldReport = await verifyContract(contract, {
        target: brokenMissingFieldServer.baseUrl,
        cwd: tmpDir,
        strict: true
      });
      assert.equal(missingFieldReport.gate.status, "fail");
      assert.ok(
        missingFieldReport.results.some((r) => r.status === "fail" && (r.failures || []).some((f) => f.includes("name")))
      );

      // Broken server 2: wrong scalar type -> FAIL
      const wrongScalarReport = await verifyContract(contract, {
        target: brokenWrongScalarServer.baseUrl,
        cwd: tmpDir,
        strict: true
      });
      assert.equal(wrongScalarReport.gate.status, "fail");
      assert.equal(wrongScalarReport.hard.failed, 2);

      // Broken server 3: returned GraphQL `errors` -> FAIL
      const errorsReport = await verifyContract(contract, {
        target: brokenErrorsServer.baseUrl,
        cwd: tmpDir,
        strict: true
      });
      assert.equal(errorsReport.gate.status, "fail");
      assert.equal(errorsReport.hard.failed, 2);
      assert.ok(
        errorsReport.results.every((r) => (r.failures || []).some((f) => f.includes("$.errors")))
      );

      // Fixed server -> PASS
      const passReport = await verifyContract(contract, {
        target: fixedServer.baseUrl,
        cwd: tmpDir,
        strict: true
      });
      assert.equal(passReport.gate.status, "pass", JSON.stringify(passReport.results));
      assert.equal(passReport.passed, 2);
      assert.equal(passReport.total, 2);
    }

    // Live ingest against broken `errors` server degrades gracefully with ADAPTER_DEGRADED and keeps strict schema
    const degradedIngest = await ingestGraphql({
      source: sdl,
      baseUrl: `${brokenErrorsServer.baseUrl}/api/graphql`
    });
    assert.equal(degradedIngest.invariants.length, 2);
    assert.ok(degradedIngest.warnings.filter((w) => w.code === "ADAPTER_DEGRADED").length >= 2);
    assert.ok(degradedIngest.invariants.every((inv) => inv.tags.includes("schema-only")));
    assert.ok(degradedIngest.invariants.every((inv) => inv.expected.jsonSubset === undefined));
  } finally {
    await stopServer(fixedServer.server);
    await stopServer(brokenMissingFieldServer.server);
    await stopServer(brokenWrongScalarServer.server);
    await stopServer(brokenErrorsServer.server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
