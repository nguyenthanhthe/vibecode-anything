import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import {
  exportGraphqlSchema,
  formatPrettyGraphqlExport,
  writeGraphqlSchema
} from "../dist/core/graphql-export.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  ingestGraphql,
  isGraphqlIntrospectionDoc,
  parseGraphqlSchema
} from "../dist/ingestors/graphql.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(invariants: Invariant[], name = "bookstore-api"): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api" });
  base.invariants = invariants;
  return base;
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: overrides.description ?? `HTTP invariant ${overrides.id}`,
    tags: overrides.tags ?? ["api"],
    input: overrides.input ?? { method: "GET", path: "/health" },
    expected: overrides.expected ?? { status: 200 },
    tolerance: {},
    ...overrides
  };
}

test("exportGraphqlSchema: GraphQL-native queries, mutations, variables, enums, and nested types (SDL & Introspection)", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-gql-book",
      description: "Fetch a book by ID with author details",
      tags: ["api", "graphql", "query"],
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          operationName: "GetBook",
          query: `
            fragment AuthorFields on Author {
              id
              name
            }
            query GetBook($id: ID!, $includeReviews: Boolean) {
              book(id: $id, includeReviews: $includeReviews) {
                id
                title
                status
                rating
                pages
                author {
                  ...AuthorFields
                }
              }
            }
          `,
          variables: { id: "bk_1", includeReviews: true }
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
              required: ["book"],
              properties: {
                book: {
                  type: ["object", "null"],
                  required: ["id", "title", "status"],
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    status: { type: "string", enum: ["PUBLISHED", "DRAFT", "ARCHIVED"] },
                    rating: { type: ["number", "null"] },
                    pages: { type: ["integer", "null"] },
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
      }
    }),
    makeHttpInvariant({
      id: "inv-gql-create-book",
      description: "Create a new book",
      tags: ["api", "graphql", "mutation"],
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          query: `
            mutation CreateBook($input: CreateBookInput!) {
              createBook(input: $input) {
                id
                title
              }
            }
          `,
          variables: {
            input: {
              title: "Dune",
              pages: 412,
              published: true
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
              required: ["createBook"],
              properties: {
                createBook: {
                  type: "object",
                  required: ["id", "title"],
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" }
                  }
                }
              }
            },
            errors: { type: "null" }
          }
        }
      }
    }),
    {
      id: "inv-cli-skip",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Non-HTTP CLI check",
      tags: ["cli"],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  assert.equal(sdl.format, "sdl");
  assert.equal(sdl.suggestedFilename, "vibecode-schema.graphql");
  assert.equal(sdl.exportedCount, 2);
  assert.equal(sdl.skippedCount, 1);
  assert.deepEqual(sdl.queryFields, ["book"]);
  assert.deepEqual(sdl.mutationFields, ["createBook"]);
  assert.ok(sdl.typeNames.includes("Book"));
  assert.ok(sdl.typeNames.includes("BookStatus"));
  assert.ok(sdl.typeNames.includes("BookAuthor"));
  assert.ok(sdl.typeNames.includes("CreateBookInput"));
  assert.match(sdl.content, /# Skipped 1 non-exported invariant: inv-cli-skip/);
  assert.match(sdl.content, /enum BookStatus/);
  assert.match(sdl.content, /input CreateBookInput/);
  assert.match(sdl.content, /book\(id: ID!, includeReviews: Boolean\): Book/);
  assert.match(sdl.content, /createBook\(input: CreateBookInput!\): CreateBook!/);

  // Also test includeSkippedComments: false
  const sdlNoSkipComments = exportGraphqlSchema(contract, {
    format: "sdl",
    includeSkippedComments: false
  });
  assert.doesNotMatch(sdlNoSkipComments.content, /inv-cli-skip/);

  // Introspection JSON format
  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  assert.equal(intro.format, "introspection");
  assert.equal(intro.suggestedFilename, "vibecode-introspection.json");
  assert.equal(intro.exportedCount, 2);
  assert.equal(intro.skippedCount, 1);
  assert.deepEqual(intro.queryFields, sdl.queryFields);
  assert.deepEqual(intro.mutationFields, sdl.mutationFields);
  assert.deepEqual(intro.typeNames, sdl.typeNames);

  const parsedJson = JSON.parse(intro.content) as Record<string, unknown>;
  assert.equal(isGraphqlIntrospectionDoc(parsedJson), true);

  // Both formats parse identically via parseGraphqlSchema
  const parsedSdl = parseGraphqlSchema(sdl.content);
  const parsedIntro = parseGraphqlSchema(intro.content);
  assert.deepEqual(
    parsedSdl.queries.map((q) => q.name),
    ["book"]
  );
  assert.deepEqual(
    parsedIntro.queries.map((q) => q.name),
    ["book"]
  );
  assert.deepEqual(
    parsedSdl.mutations.map((m) => m.name),
    ["createBook"]
  );
  assert.deepEqual(
    parsedIntro.mutations.map((m) => m.name),
    ["createBook"]
  );
  assert.deepEqual(parsedSdl.enums["BookStatus"], ["PUBLISHED", "DRAFT", "ARCHIVED"]);
  assert.deepEqual(parsedIntro.enums["BookStatus"], ["PUBLISHED", "DRAFT", "ARCHIVED"]);
  assert.ok(parsedSdl.inputs["CreateBookInput"]);
  assert.ok(parsedIntro.inputs["CreateBookInput"]);
});

test("exportGraphqlSchema: REST-to-GraphQL fallback projection & includeRestFallback toggle", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-list-users",
      description: "List users with pagination",
      input: {
        method: "GET",
        path: "/api/v1/users?limit=25&active=true",
        query: { page: 1 }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "email", "role"],
            properties: {
              id: { type: "string", format: "uuid" },
              email: { type: "string" },
              role: { type: "string", enum: ["ADMIN", "USER"] },
              score: { type: ["number", "null"] }
            }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-get-user",
      description: "Get single user by id",
      input: { method: "GET", path: "/api/v1/users/{userId}" },
      expected: {
        status: 200,
        jsonSubset: {
          id: "u_42",
          displayName: "Ada Lovelace",
          verified: true,
          loginCount: 7
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-create-user",
      description: "Create a user",
      input: {
        method: "POST",
        path: "/api/v1/users",
        body: { email: "ada@example.com", age: 36, active: true }
      },
      expected: {
        status: 201,
        jsonSchema: {
          type: "object",
          required: ["id", "email"],
          properties: {
            id: { type: "string" },
            email: { type: "string" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-delete-user",
      description: "Delete a user",
      input: { method: "DELETE", path: "/api/v1/users/:id" },
      expected: { status: 204 }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  assert.equal(sdl.exportedCount, 4);
  assert.equal(sdl.skippedCount, 0);
  assert.deepEqual(sdl.queryFields, ["users", "usersByUserId"]);
  assert.deepEqual(sdl.mutationFields, ["createUsers", "deleteUsersById"]);

  const parsed = parseGraphqlSchema(sdl.content);
  assert.deepEqual(
    parsed.queries.map((q) => q.name),
    ["users", "usersByUserId"]
  );
  assert.deepEqual(
    parsed.mutations.map((m) => m.name),
    ["createUsers", "deleteUsersById"]
  );

  // Check inferred args
  const listUsersField = parsed.queries.find((q) => q.name === "users")!;
  assert.deepEqual(
    listUsersField.args.map((a) => a.name),
    ["limit", "active", "page"]
  );
  const getUserField = parsed.queries.find((q) => q.name === "usersByUserId")!;
  assert.equal(getUserField.args[0].name, "userId");
  assert.equal(getUserField.args[0].required, true);

  const createField = parsed.mutations.find((m) => m.name === "createUsers")!;
  assert.equal(createField.args[0].name, "input");
  assert.equal(createField.args[0].required, true);

  // With includeRestFallback: false, all 4 REST invariants are skipped cleanly
  const noRest = exportGraphqlSchema(contract, {
    format: "sdl",
    includeRestFallback: false
  });
  assert.equal(noRest.exportedCount, 0);
  assert.equal(noRest.skippedCount, 4);
  assert.deepEqual(noRest.queryFields, []);
  assert.deepEqual(noRest.mutationFields, []);
  // Still produces a spec-valid schema parseable by parseGraphqlSchema
  const parsedEmpty = parseGraphqlSchema(noRest.content);
  assert.equal(parsedEmpty.queries.length, 1);
  assert.equal(parsedEmpty.queries[0].name, "_empty");
});

test("exportGraphqlSchema: complete holdout zero-leakage across SDL, Introspection, warnings, skippedCount, and pretty output", () => {
  const HOLDOUT_SENTINEL = "TOP_SECRET_HOLDOUT_FLAG_987654";
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-ping",
      description: "Visible health endpoint",
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: `inv-holdout-${HOLDOUT_SENTINEL}`,
      holdout: true,
      description: `Secret holdout ${HOLDOUT_SENTINEL}`,
      input: {
        method: "POST",
        path: "/graphql",
        body: {
          query: `mutation { reveal_${HOLDOUT_SENTINEL}(code: "${HOLDOUT_SENTINEL}") { secretField_${HOLDOUT_SENTINEL} } }`
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            data: {
              type: "object",
              properties: {
                [`reveal_${HOLDOUT_SENTINEL}`]: {
                  type: "object",
                  properties: {
                    [`secretField_${HOLDOUT_SENTINEL}`]: { type: "string" }
                  }
                }
              }
            }
          }
        }
      }
    }),
    {
      id: `inv-holdout-cli-${HOLDOUT_SENTINEL}`,
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: `Holdout CLI ${HOLDOUT_SENTINEL}`,
      tags: ["cli"],
      input: { args: [HOLDOUT_SENTINEL] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl", includeSkippedComments: true });
  const intro = exportGraphqlSchema(contract, { format: "introspection", includeSkippedComments: true });
  const pretty = formatPrettyGraphqlExport(sdl, undefined, false);

  for (const res of [sdl, intro]) {
    assert.equal(res.exportedCount, 1);
    assert.equal(res.skippedCount, 0);
    assert.deepEqual(res.queryFields, ["health"]);
    assert.deepEqual(res.mutationFields, []);
    assert.equal(res.content.includes(HOLDOUT_SENTINEL), false);
    assert.equal(res.content.toLowerCase().includes("holdout"), false);
    assert.equal(res.warnings.join("\n").includes(HOLDOUT_SENTINEL), false);
    assert.equal(res.warnings.join("\n").toLowerCase().includes("holdout"), false);
    assert.equal(res.typeNames.join(",").includes(HOLDOUT_SENTINEL), false);
  }
  assert.equal(pretty.includes(HOLDOUT_SENTINEL), false);
  assert.equal(pretty.toLowerCase().includes("holdout"), false);
});

test("exportGraphqlSchema: adversarial security hardening (secrets, headers, URLs, vault paths, prototype pollution, SDL breakout)", () => {
  const SECRET_BEARER = "eyJhbGciOiJIUzI1NiJ9.SECRET_JWT_PAYLOAD.SIG";
  const SECRET_COOKIE = "sid_SUPER_SECRET_COOKIE_888";
  const SECRET_API_KEY = "sk_live_SUPER_SECRET_KEY_777";
  const SECRET_CSRF = "csrf_SUPER_SECRET_TOKEN_666";
  const SECRET_XSRF = "xsrf_SUPER_SECRET_TOKEN_555";
  const SECRET_PASS = "hunter2_SUPER_SECRET_PASS";
  const SECRET_HASH = "super-secret-hash-fragment-444";
  const VAULT_UNIX = "~/.vibecode-vault/project-x/holdouts.json";
  const VAULT_WIN = "C:\\Users\\Alice\\.vibecode-vault\\keys.json";

  // Prototype-polluting objects created via JSON.parse
  const pollutedProps = JSON.parse(`{
    "__proto__": { "type": "string", "description": "polluted" },
    "constructor": { "type": "string" },
    "prototype": { "type": "string" },
    "id": { "type": "string" },
    "author": { "type": "string", "description": "Book author name" },
    "password": {
      "type": "string",
      "default": "${SECRET_PASS}",
      "example": "${SECRET_PASS}",
      "enum": ["${SECRET_PASS}"],
      "description": "Plaintext password ${SECRET_PASS}"
    },
    "csrfToken": {
      "type": "string",
      "default": "${SECRET_CSRF}",
      "description": "CSRF ${SECRET_CSRF}"
    },
    "xsrfToken": {
      "type": "string",
      "default": "${SECRET_XSRF}",
      "description": "XSRF ${SECRET_XSRF}"
    },
    "bad\\") { hacked: String }\\ntype InjectedEvil { pwn: String }\\n#": {
      "type": "string"
    },
    "___tripleUnderscore": { "type": "string" },
    "123numericStart": { "type": "integer" }
  }`) as Record<string, JsonSchema>;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-sec-rest",
      description: `Login via https://admin:${SECRET_PASS}@api.example.com/v1/login?api_key=${SECRET_API_KEY}#${SECRET_HASH} using Bearer ${SECRET_BEARER} and vault ${VAULT_UNIX} and """ \n type EvilDesc { hack: String } \n """ \u2028\u2029\0`,
      input: {
        method: "POST",
        path: `https://admin:${SECRET_PASS}@api.example.com/v1/accounts?token=${SECRET_API_KEY}&csrf_token=${SECRET_CSRF}&page=2#${SECRET_HASH}`,
        headers: {
          Authorization: `Bearer ${SECRET_BEARER}`,
          Cookie: `session=${SECRET_COOKIE}`,
          "X-API-Key": SECRET_API_KEY,
          "X-CSRF-Token": SECRET_CSRF,
          "X-XSRF-Token": SECRET_XSRF
        },
        query: JSON.parse(`{
          "__proto__": "evil",
          "api_key": "${SECRET_API_KEY}",
          "password": "${SECRET_PASS}",
          "sort": "asc"
        }`) as Record<string, string>,
        body: JSON.parse(`{
          "__proto__": { "polluted": true },
          "username": "alice",
          "password": "${SECRET_PASS}",
          "cookie": "${SECRET_COOKIE}",
          "csrfToken": "${SECRET_CSRF}"
        }`) as Record<string, unknown>
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["id", "author"],
          properties: pollutedProps
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-sec-gql",
      description: `Safe GraphQL lookup from ${VAULT_WIN}`,
      input: {
        method: "POST",
        path: "/graphql",
        headers: {
          Authorization: `Bearer ${SECRET_BEARER}`,
          "X-CSRF-Token": SECRET_CSRF
        },
        body: {
          query: `query { profile(id: "u1", password: "${SECRET_PASS}") { id author } }`
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            data: {
              type: "object",
              properties: {
                profile: {
                  type: "object",
                  required: ["id"],
                  properties: {
                    id: { type: "string" },
                    author: { type: "string" }
                  }
                }
              }
            }
          }
        }
      }
    })
  ]);

  const maliciousTitle = `Evil """ Title \r\n type InjectedTitle { x: String } \u2028 ${VAULT_UNIX} \0`;
  const sdl = exportGraphqlSchema(contract, { format: "sdl", title: maliciousTitle });
  const intro = exportGraphqlSchema(contract, { format: "introspection", title: maliciousTitle });

  // Prototype must remain unpolluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const forbiddenSubstrings = [
    SECRET_BEARER,
    SECRET_COOKIE,
    SECRET_API_KEY,
    SECRET_CSRF,
    SECRET_XSRF,
    SECRET_PASS,
    SECRET_HASH,
    ".vibecode-vault",
    "__proto__",
    "\0",
    "\u2028",
    "\u2029"
  ];

  for (const res of [sdl, intro]) {
    for (const secret of forbiddenSubstrings) {
      assert.equal(
        res.content.includes(secret),
        false,
        `Exported ${res.format} leaked forbidden substring: ${JSON.stringify(secret)}`
      );
      assert.equal(
        res.warnings.join("\n").includes(secret),
        false,
        `Warnings in ${res.format} leaked forbidden substring: ${JSON.stringify(secret)}`
      );
    }
  }

  // SDL must parse cleanly with ZERO injected types from title/description/property breakout
  const parsedSdl = parseGraphqlSchema(sdl.content);
  const parsedIntro = parseGraphqlSchema(intro.content);

  assert.equal(parsedSdl.types["InjectedTitle"], undefined);
  assert.equal(parsedSdl.types["InjectedEvil"], undefined);
  assert.equal(parsedSdl.types["EvilDesc"], undefined);
  assert.equal(parsedIntro.types["InjectedTitle"], undefined);
  assert.equal(parsedIntro.types["InjectedEvil"], undefined);

  // Every emitted type name, field name, and arg name must strictly match /^[A-Za-z_][A-Za-z0-9_]*$/ and not start with `__`
  const identRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
  for (const [typeName, typeDef] of Object.entries(parsedSdl.types)) {
    assert.match(typeName, identRe);
    assert.equal(typeName.startsWith("__"), false);
    for (const f of typeDef.fields || []) {
      assert.match(f.name, identRe);
      assert.equal(f.name.startsWith("__"), false);
      for (const a of f.args) {
        assert.match(a.name, identRe);
        assert.equal(a.name.startsWith("__"), false);
      }
    }
    for (const inf of typeDef.inputFields || []) {
      assert.match(inf.name, identRe);
      assert.equal(inf.name.startsWith("__"), false);
    }
  }

  // Non-secret `author` field must survive with its description intact
  const accountType = Object.values(parsedSdl.types).find(
    (t) => t.kind === "OBJECT" && t.fields?.some((f) => f.name === "author" && f.description === "Book author name")
  );
  assert.ok(accountType, "Expected non-secret `author` field description to be preserved");
  const passwordField = accountType.fields?.find((f) => f.name === "password");
  assert.ok(passwordField);
  assert.equal(passwordField.description, undefined, "Secret `password` field description must be stripped");
});

test("exportGraphqlSchema: handles cyclic schemas and caps schema nesting depth at <= 12", () => {
  // Cyclic JSON Schema
  const cyclicSchema: JsonSchema = {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string" }
    }
  };
  cyclicSchema.properties!.self = cyclicSchema;

  // Deeply nested JSON Schema (16 levels > 12 cap)
  let deepSchema: JsonSchema = { type: "string" };
  for (let i = 16; i >= 1; i -= 1) {
    deepSchema = {
      type: "object",
      required: [`level${i}`],
      properties: { [`level${i}`]: deepSchema }
    };
  }

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-cyclic",
      input: { method: "GET", path: "/nodes" },
      expected: { status: 200, jsonSchema: cyclicSchema }
    }),
    makeHttpInvariant({
      id: "inv-deep",
      input: { method: "GET", path: "/deep" },
      expected: { status: 200, jsonSchema: deepSchema }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  assert.equal(sdl.exportedCount, 2);
  assert.ok(sdl.warnings.some((w) => /circular/i.test(w)));
  assert.ok(sdl.warnings.some((w) => /depth/i.test(w)));
  assert.ok(intro.warnings.some((w) => /circular/i.test(w)));
  assert.ok(intro.warnings.some((w) => /depth/i.test(w)));

  // Level 15/16 must not generate distinct types beyond the 12-level depth cap
  assert.equal(
    sdl.typeNames.some((n) => n.includes("Level15") || n.includes("Level16")),
    false
  );

  // Both must parse cleanly
  const parsedSdl = parseGraphqlSchema(sdl.content);
  const parsedIntro = parseGraphqlSchema(intro.content);
  assert.deepEqual(
    parsedSdl.queries.map((q) => q.name),
    ["nodes", "deep"]
  );
  assert.deepEqual(
    parsedIntro.queries.map((q) => q.name),
    ["nodes", "deep"]
  );
});

test("writeGraphqlSchema: atomic write, parent dir creation, and invalid/NUL outPath rejection", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-ping",
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, jsonSubset: { pong: true } }
    })
  ]);

  assert.throws(
    () => writeGraphqlSchema(contract, ""),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeGraphqlSchema(contract, "   "),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeGraphqlSchema(contract, "schema\0.graphql"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportGraphqlSchema(contract, { format: "xml" as unknown as "sdl" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );
  assert.throws(
    () => exportGraphqlSchema(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  await withTempDir("vibecode-gql-write-", (dir) => {
    const nestedPath = path.join(dir, "nested", "out", "schema.graphql");
    const written = writeGraphqlSchema(contract, nestedPath, { format: "sdl" });
    assert.equal(written.outPath, path.resolve(nestedPath));
    assert.equal(fs.existsSync(nestedPath), true);
    assert.equal(fs.readFileSync(nestedPath, "utf8"), written.content);

    // No leftover temp files in target dir
    const files = fs.readdirSync(path.dirname(nestedPath));
    assert.deepEqual(files, ["schema.graphql"]);
  });
});

test("formatPrettyGraphqlExport: plain and ANSI color output with secret/vault sanitization", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-q1",
      input: { method: "GET", path: "/items" },
      expected: { status: 200, jsonSubset: [{ id: "1", name: "Item" }] }
    }),
    makeHttpInvariant({
      id: "inv-m1",
      input: { method: "POST", path: "/items", body: { name: "New" } },
      expected: { status: 201, jsonSubset: { id: "2", name: "New" } }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const taintedResult = {
    ...sdl,
    warnings: [
      "Check https://user:secret_pass@api.local/gql?api_key=sk_999#frag and Bearer tok_secret_123 at ~/.vibecode-vault/a.json\nInjectedLine"
    ]
  };
  const unsafeOutPath = "C:\\Users\\Bob\\.vibecode-vault\\secret.graphql";

  const plain = formatPrettyGraphqlExport(taintedResult, unsafeOutPath, false);
  const colored = formatPrettyGraphqlExport(taintedResult, unsafeOutPath, true);

  assert.equal(ANSI_RE.test(plain), false);
  assert.equal(ANSI_RE.test(colored), true);

  assert.match(plain, /\[GRAPHQL EXPORT\] GraphQL SDL/);
  assert.match(plain, /Queries:\s+items/);
  assert.match(plain, /Mutations:\s+createItems/);
  assert.match(plain, /\[REDACTED_VAULT_PATH\]/);
  assert.equal(plain.includes(".vibecode-vault"), false);
  assert.equal(plain.includes("secret_pass"), false);
  assert.equal(plain.includes("sk_999"), false);
  assert.equal(plain.includes("tok_secret_123"), false);
  assert.equal(plain.includes("#frag"), false);
  // Newline inside warning must be flattened onto a single bullet line
  assert.equal(plain.includes("\nInjectedLine"), false);

  const intro = exportGraphqlSchema(contract, { format: "introspection" });
  const introPretty = formatPrettyGraphqlExport(intro, "out/introspection.json", false);
  assert.match(introPretty, /\[GRAPHQL EXPORT\] GraphQL Introspection JSON/);
});

test("Lossless Roundtrip Proof: exportGraphqlSchema (SDL & Introspection) -> writeGraphqlSchema -> parseGraphqlSchema + ingestGraphql -> re-export", async () => {
  const sourceContract = makeContract([
    makeHttpInvariant({
      id: "inv-gql-users",
      description: "List all users",
      tags: ["api", "graphql", "query"],
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          query: "query { users(role: ADMIN) { id name role } }"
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
              required: ["users"],
              properties: {
                users: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id", "name", "role"],
                    properties: {
                      id: { type: "string" },
                      name: { type: "string" },
                      role: { type: "string", enum: ["ADMIN", "MEMBER"] }
                    }
                  }
                }
              }
            },
            errors: { type: "null" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-rest-project",
      description: "Get project details",
      input: { method: "GET", path: "/api/v1/projects/{id}" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["id", "title", "stars"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            stars: { type: "integer" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-gql-create-project",
      description: "Create a project",
      tags: ["api", "graphql", "mutation"],
      input: {
        method: "POST",
        path: "/graphql",
        headers: { "content-type": "application/json" },
        body: {
          query: 'mutation { createProject(input: { title: "Demo", stars: 5 }) { id title stars } }'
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
              required: ["createProject"],
              properties: {
                createProject: {
                  type: "object",
                  required: ["id", "title", "stars"],
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    stars: { type: "integer" }
                  }
                }
              }
            },
            errors: { type: "null" }
          }
        }
      }
    })
  ]);

  await withTempDir("vibecode-gql-roundtrip-", async (dir) => {
    const sdlPath = path.join(dir, "schema.graphql");
    const introPath = path.join(dir, "introspection.json");

    const sdlExport = writeGraphqlSchema(sourceContract, sdlPath, { format: "sdl" });
    const introExport = writeGraphqlSchema(sourceContract, introPath, { format: "introspection" });

    assert.deepEqual(sdlExport.queryFields, ["users", "projectsById"]);
    assert.deepEqual(sdlExport.mutationFields, ["createProject"]);
    assert.deepEqual(introExport.queryFields, sdlExport.queryFields);
    assert.deepEqual(introExport.mutationFields, sdlExport.mutationFields);
    assert.deepEqual(introExport.typeNames, sdlExport.typeNames);

    // 1. Verify direct parseGraphqlSchema roundtrip on both SDL and Introspection JSON
    const parsedFromSdl = parseGraphqlSchema(fs.readFileSync(sdlPath, "utf8"));
    const parsedFromIntro = parseGraphqlSchema(fs.readFileSync(introPath, "utf8"));

    assert.deepEqual(
      parsedFromSdl.queries.map((q) => q.name),
      sdlExport.queryFields
    );
    assert.deepEqual(
      parsedFromSdl.mutations.map((m) => m.name),
      sdlExport.mutationFields
    );
    assert.deepEqual(
      parsedFromIntro.queries.map((q) => q.name),
      introExport.queryFields
    );
    assert.deepEqual(
      parsedFromIntro.mutations.map((m) => m.name),
      introExport.mutationFields
    );
    for (const typeName of sdlExport.typeNames) {
      assert.ok(parsedFromSdl.types[typeName], `SDL parse missing type ${typeName}`);
      assert.ok(parsedFromIntro.types[typeName], `Introspection parse missing type ${typeName}`);
    }

    // 2. Verify full ingestGraphql roundtrip from disk for BOTH SDL and Introspection JSON
    const ingestedFromSdl = await ingestGraphql({
      source: sdlPath,
      cwd: dir,
      includeMutating: true,
      offline: true
    });
    const ingestedFromIntro = await ingestGraphql({
      source: introPath,
      cwd: dir,
      includeMutating: true,
      offline: true
    });

    assert.equal(ingestedFromSdl.invariants.length, 3);
    assert.equal(ingestedFromIntro.invariants.length, 3);

    // 3. Re-export the ingested contracts and prove 2-hop lossless recovery of queries, mutations, and types
    const reExportFromSdl = exportGraphqlSchema(makeContract(ingestedFromSdl.invariants), {
      format: "sdl"
    });
    const reExportFromIntro = exportGraphqlSchema(makeContract(ingestedFromIntro.invariants), {
      format: "introspection"
    });

    assert.deepEqual(reExportFromSdl.queryFields, sdlExport.queryFields);
    assert.deepEqual(reExportFromSdl.mutationFields, sdlExport.mutationFields);
    assert.deepEqual(reExportFromIntro.queryFields, introExport.queryFields);
    assert.deepEqual(reExportFromIntro.mutationFields, introExport.mutationFields);

    const reparsedSdl = parseGraphqlSchema(reExportFromSdl.content);
    const reparsedIntro = parseGraphqlSchema(reExportFromIntro.content);
    assert.deepEqual(
      reparsedSdl.queries.map((q) => q.name),
      ["users", "projectsById"]
    );
    assert.deepEqual(
      reparsedSdl.mutations.map((m) => m.name),
      ["createProject"]
    );
    assert.deepEqual(
      reparsedIntro.queries.map((q) => q.name),
      ["users", "projectsById"]
    );
    assert.deepEqual(
      reparsedIntro.mutations.map((m) => m.name),
      ["createProject"]
    );
  });
});

test("exportGraphqlSchema: handles PUT/PATCH, bodyExact, allOf/anyOf/oneOf, boolean-like enum fallback, GET /graphql, and mutation-only contracts", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-gql-get",
      tags: ["api", "graphql"],
      input: {
        method: "GET",
        path: "/graphql?query=query%20%7B%20health%20%7D&api_key=sk_hidden_query_secret#hash_secret"
      },
      expected: {
        status: 200,
        jsonSubset: { data: { health: "ok" } }
      }
    }),
    makeHttpInvariant({
      id: "inv-put-item",
      input: {
        method: "PUT",
        path: "/items/{id}",
        body: { name: "Updated", weight: 2.5 }
      },
      expected: {
        status: 200,
        jsonSchema: {
          allOf: [
            { type: "object", required: ["id"], properties: { id: { type: "string" } } },
            {
              type: "object",
              properties: {
                flagText: { type: "string", enum: ["true", "false", "null"] },
                optionalNote: { anyOf: [{ type: "string" }, { type: "null" }] },
                count: { oneOf: [{ type: "integer" }, { type: "null" }] }
              }
            }
          ]
        }
      }
    }),
    makeHttpInvariant({
      id: "inv-patch-item",
      input: {
        method: "PATCH",
        path: "/items/:id",
        body: JSON.stringify({ name: "Patched" })
      },
      expected: {
        status: 200,
        bodyExact: JSON.stringify({ id: "1", ok: true })
      }
    })
  ]);

  const sdl = exportGraphqlSchema(contract, { format: "sdl" });
  const intro = exportGraphqlSchema(contract, { format: "introspection" });

  assert.equal(sdl.content.includes("sk_hidden_query_secret"), false);
  assert.equal(sdl.content.includes("hash_secret"), false);
  assert.deepEqual(sdl.queryFields, ["health"]);
  assert.deepEqual(sdl.mutationFields, ["updateItemsById", "patchItemsById"]);

  // Boolean/null-like enum values must fall back to String so SDL remains strictly valid
  const parsedSdl = parseGraphqlSchema(sdl.content);
  const parsedIntro = parseGraphqlSchema(intro.content);
  assert.deepEqual(parsedSdl.queries.map((q) => q.name), ["health"]);
  assert.deepEqual(parsedSdl.mutations.map((m) => m.name), ["updateItemsById", "patchItemsById"]);
  assert.deepEqual(parsedIntro.mutations.map((m) => m.name), ["updateItemsById", "patchItemsById"]);

  // Mutation-only contract emits valid Query._empty placeholder and parses cleanly
  const mutationOnlyContract = makeContract([
    makeHttpInvariant({
      id: "inv-only-mut",
      input: { method: "DELETE", path: "/sessions/:id" },
      expected: { status: 204 }
    })
  ]);
  const mutOnlySdl = exportGraphqlSchema(mutationOnlyContract, { format: "sdl" });
  const mutOnlyIntro = exportGraphqlSchema(mutationOnlyContract, { format: "introspection" });
  assert.deepEqual(mutOnlySdl.queryFields, []);
  assert.deepEqual(mutOnlySdl.mutationFields, ["deleteSessionsById"]);
  assert.ok(mutOnlySdl.warnings.some((w) => /placeholder/i.test(w)));
  assert.deepEqual(parseGraphqlSchema(mutOnlySdl.content).mutations.map((m) => m.name), [
    "deleteSessionsById"
  ]);
  assert.deepEqual(parseGraphqlSchema(mutOnlyIntro.content).mutations.map((m) => m.name), [
    "deleteSessionsById"
  ]);
});
