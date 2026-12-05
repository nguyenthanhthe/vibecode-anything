import test from "node:test";
import assert from "node:assert/strict";
import { makeDefaultContract, validateContract, validateJsonSchema } from "../dist/core/schema.js";

test("nullable: true accepts null and validates non-null values normally", () => {
  const strSchema = { type: "string", minLength: 3, format: "email", nullable: true };
  assert.deepEqual(validateJsonSchema(null, strSchema), []);
  assert.deepEqual(validateJsonSchema("user@example.com", strSchema), []);

  const wrongType = validateJsonSchema(42, strSchema);
  assert.equal(wrongType.length, 1);
  assert.equal(wrongType[0].path, "$");
  assert.match(wrongType[0].message, /Expected type string, got number/);

  const badStr = validateJsonSchema("ab", strSchema);
  assert.ok(badStr.some((e) => e.message.includes("minLength 3")));
  assert.ok(badStr.some((e) => e.message.includes("email")));

  const objSchema = {
    type: "object",
    nullable: true,
    required: ["id"],
    properties: { id: { type: "integer" } }
  };
  assert.deepEqual(validateJsonSchema(null, objSchema), []);
  assert.deepEqual(validateJsonSchema({ id: 1 }, objSchema), []);
  assert.equal(validateJsonSchema({}, objSchema).length, 1);

  const enumNullable = { type: "string", enum: ["a", "b"], nullable: true };
  assert.deepEqual(validateJsonSchema(null, enumNullable), []);
  assert.deepEqual(validateJsonSchema("a", enumNullable), []);
  assert.equal(validateJsonSchema("c", enumNullable).length, 1);

  // nullable: false or omitted must reject null
  assert.equal(validateJsonSchema(null, { type: "string", nullable: false }).length, 1);
  assert.equal(validateJsonSchema(null, { type: "string" }).length, 1);
});

test("additionalProperties: omitted/true allows extra keys, false rejects, schema validates recursively", () => {
  // Backward compatibility: omitted additionalProperties allows extra keys
  const openSchema = {
    type: "object",
    properties: { id: { type: "integer" } }
  };
  assert.deepEqual(validateJsonSchema({ id: 1, extra: "allowed", another: true }, openSchema), []);

  const explicitTrue = {
    type: "object",
    properties: { id: { type: "integer" } },
    additionalProperties: true
  };
  assert.deepEqual(validateJsonSchema({ id: 1, extra: "allowed" }, explicitTrue), []);

  // additionalProperties: false
  const strictSchema = {
    type: "object",
    properties: { id: { type: "integer" }, name: { type: "string" } },
    additionalProperties: false
  };
  assert.deepEqual(validateJsonSchema({ id: 1, name: "alice" }, strictSchema), []);
  assert.deepEqual(validateJsonSchema({ id: 1 }, strictSchema), []);

  const strictErrs = validateJsonSchema({ id: 1, rogue: true, bonus: 99 }, strictSchema);
  assert.equal(strictErrs.length, 2);
  assert.deepEqual(strictErrs[0], { path: "$.rogue", message: 'Unexpected additional property "rogue"' });
  assert.deepEqual(strictErrs[1], { path: "$.bonus", message: 'Unexpected additional property "bonus"' });

  // additionalProperties: false with no properties declared
  const emptyOnly = { type: "object", additionalProperties: false };
  assert.deepEqual(validateJsonSchema({}, emptyOnly), []);
  assert.deepEqual(validateJsonSchema({ any: 1 }, emptyOnly), [
    { path: "$.any", message: 'Unexpected additional property "any"' }
  ]);

  // additionalProperties as schema object (with declared properties)
  const mixedMapSchema = {
    type: "object",
    properties: {
      count: { type: "integer" }
    },
    additionalProperties: {
      type: "object",
      required: ["score"],
      properties: {
        score: { type: "number", minimum: 0 }
      }
    }
  };
  assert.deepEqual(
    validateJsonSchema({ count: 2, alpha: { score: 10 }, beta: { score: 0 } }, mixedMapSchema),
    []
  );
  const mapErrs = validateJsonSchema(
    { count: 2, alpha: { score: -5 }, beta: {} },
    mixedMapSchema
  );
  assert.deepEqual(
    mapErrs.map((e) => e.path),
    ["$.alpha.score", "$.beta.score"]
  );

  // Dictionary-only schema (no properties key)
  const envSchema = { type: "object", additionalProperties: { type: "string" } };
  assert.deepEqual(validateJsonSchema({ NODE_ENV: "test", PORT: "3000" }, envSchema), []);
  const envErrs = validateJsonSchema({ NODE_ENV: "test", PORT: 3000 }, envSchema);
  assert.equal(envErrs.length, 1);
  assert.equal(envErrs[0].path, "$.PORT");
});

test("string format: email", () => {
  const schema = { type: "string", format: "email" };
  for (const valid of [
    "user@example.com",
    "first.last+tag@sub.example.co.uk",
    "a_b-1@my-host.io",
    "info@xn--bcher-kva.example"
  ]) {
    assert.deepEqual(validateJsonSchema(valid, schema), [], `expected valid email: ${valid}`);
  }
  for (const invalid of [
    "",
    "not-an-email",
    "user@localhost",
    "@example.com",
    "user@",
    "user@@example.com",
    "user name@example.com",
    ".user@example.com",
    "user.@example.com",
    "user..name@example.com",
    "user@.example.com",
    "user@example.",
    "user@example..com",
    "user@-example.com",
    "user@example.123"
  ]) {
    const errs = validateJsonSchema(invalid, schema);
    assert.equal(errs.length, 1, `expected invalid email: ${invalid}`);
    assert.equal(errs[0].path, "$");
  }
});

test("string format: uuid", () => {
  const schema = { type: "string", format: "uuid" };
  for (const valid of [
    "550e8400-e29b-41d4-a716-446655440000",
    "550E8400-E29B-41D4-A716-446655440000",
    "00000000-0000-0000-0000-000000000000"
  ]) {
    assert.deepEqual(validateJsonSchema(valid, schema), [], `expected valid uuid: ${valid}`);
  }
  for (const invalid of [
    "",
    "550e8400e29b41d4a716446655440000",
    "550e8400-e29b-41d4-a716-44665544000g",
    "550e8400-e29b-41d4-a716-44665544000",
    "550e8400-e29b-41d4-a716-4466554400000",
    "not-a-uuid"
  ]) {
    const errs = validateJsonSchema(invalid, schema);
    assert.equal(errs.length, 1, `expected invalid uuid: ${invalid}`);
  }
});

test("string format: date with real calendar and leap-year validation", () => {
  const schema = { type: "string", format: "date" };
  for (const valid of [
    "2026-01-01",
    "2026-12-31",
    "2024-02-29", // leap year
    "2000-02-29", // divisible by 400 -> leap year
    "2026-04-30"
  ]) {
    assert.deepEqual(validateJsonSchema(valid, schema), [], `expected valid date: ${valid}`);
  }
  for (const invalid of [
    "2026-02-30",
    "2026-02-29", // non-leap year
    "1900-02-29", // century non-leap year
    "2026-13-01",
    "2026-00-10",
    "2026-04-31",
    "2026-01-00",
    "2026-1-5",
    "2026/01/05",
    "2026-01-05T00:00:00Z"
  ]) {
    const errs = validateJsonSchema(invalid, schema);
    assert.equal(errs.length, 1, `expected invalid date: ${invalid}`);
  }
});

test("string format: date-time with RFC 3339 separators, offsets, and calendar checks", () => {
  const schema = { type: "string", format: "date-time" };
  for (const valid of [
    "2026-04-15T10:30:00Z",
    "2026-04-15t10:30:00z",
    "2026-04-15 10:30:00+07:00",
    "2026-04-15T10:30:00.123456-05:30",
    "2024-02-29T23:59:59.999Z"
  ]) {
    assert.deepEqual(validateJsonSchema(valid, schema), [], `expected valid date-time: ${valid}`);
  }
  for (const invalid of [
    "2026-04-15",
    "2026-04-15T10:30:00", // missing timezone
    "2026-02-29T10:30:00Z", // non-leap year
    "2026-02-30T10:30:00Z",
    "2026-13-01T10:30:00Z",
    "2026-04-15T24:00:00Z",
    "2026-04-15T10:60:00Z",
    "2026-04-15T10:30:60Z",
    "2026-04-15T10:30:00+24:00",
    "2026-04-15T10:30:00+05:60",
    "2026-04-15T10:30:00+0500"
  ]) {
    const errs = validateJsonSchema(invalid, schema);
    assert.equal(errs.length, 1, `expected invalid date-time: ${invalid}`);
  }
});

test("string format: uri", () => {
  const schema = { type: "string", format: "uri" };
  for (const valid of [
    "https://example.com",
    "https://example.com:8443/v1/items?limit=10#top",
    "http://127.0.0.1:3000/health",
    "mailto:alice@example.com",
    "urn:isbn:0451450523",
    "ftp://files.example.org/archive.tar.gz"
  ]) {
    assert.deepEqual(validateJsonSchema(valid, schema), [], `expected valid uri: ${valid}`);
  }
  for (const invalid of [
    "",
    "not-a-uri",
    "/relative/path",
    "example.com/path",
    "http://",
    "https://example.com/has space",
    " https://example.com"
  ]) {
    const errs = validateJsonSchema(invalid, schema);
    assert.equal(errs.length, 1, `expected invalid uri: ${invalid}`);
  }
});

test("string format: ipv4 and unknown formats", () => {
  const ipv4Schema = { type: "string", format: "ipv4" };
  for (const valid of ["0.0.0.0", "127.0.0.1", "192.168.1.255", "255.255.255.255"]) {
    assert.deepEqual(validateJsonSchema(valid, ipv4Schema), [], `expected valid ipv4: ${valid}`);
  }
  for (const invalid of [
    "",
    "256.0.0.1",
    "192.168.1",
    "192.168.1.1.1",
    "01.2.3.4",
    "127.0.0.1/24",
    "prefix127.0.0.1",
    "127.0.0.1 ",
    "::1"
  ]) {
    const errs = validateJsonSchema(invalid, ipv4Schema);
    assert.equal(errs.length, 1, `expected invalid ipv4: ${invalid}`);
  }

  // Unknown format names must be ignored gracefully
  assert.deepEqual(validateJsonSchema("anything goes!", { type: "string", format: "custom-vendor-token" }), []);
  assert.deepEqual(validateJsonSchema("secret", { type: "string", format: "password" }), []);
  // Non-string values with OpenAPI numeric format must not error
  assert.deepEqual(validateJsonSchema(42, { type: "integer", format: "int64" }), []);
});

test("numeric bounds: exclusiveMinimum, exclusiveMaximum, and float-safe multipleOf", () => {
  const rangeSchema = { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10 };
  assert.deepEqual(validateJsonSchema(0.001, rangeSchema), []);
  assert.deepEqual(validateJsonSchema(9.999, rangeSchema), []);

  const atMin = validateJsonSchema(0, rangeSchema);
  assert.equal(atMin.length, 1);
  assert.match(atMin[0].message, /exclusiveMinimum 0/);

  const belowMin = validateJsonSchema(-1, rangeSchema);
  assert.equal(belowMin.length, 1);

  const atMax = validateJsonSchema(10, rangeSchema);
  assert.equal(atMax.length, 1);
  assert.match(atMax[0].message, /exclusiveMaximum 10/);

  const aboveMax = validateJsonSchema(11, rangeSchema);
  assert.equal(aboveMax.length, 1);

  // multipleOf float safety (e.g. 0.3 / 0.1 === 2.9999999999999996)
  const tenthSchema = { type: "number", multipleOf: 0.1 };
  assert.deepEqual(validateJsonSchema(0, tenthSchema), []);
  assert.deepEqual(validateJsonSchema(0.3, tenthSchema), []);
  assert.deepEqual(validateJsonSchema(0.7, tenthSchema), []);
  assert.deepEqual(validateJsonSchema(-0.3, tenthSchema), []);
  assert.deepEqual(validateJsonSchema(1.2, tenthSchema), []);
  assert.deepEqual(validateJsonSchema(1.005, { type: "number", multipleOf: 0.005 }), []);

  const notMultiple = validateJsonSchema(0.35, tenthSchema);
  assert.equal(notMultiple.length, 1);
  assert.match(notMultiple[0].message, /multipleOf 0\.1/);

  assert.equal(validateJsonSchema(7, { type: "integer", multipleOf: 3 }).length, 1);
  assert.deepEqual(validateJsonSchema(9, { type: "integer", multipleOf: 3 }), []);

  // Non-positive multipleOf ignored safely
  assert.deepEqual(validateJsonSchema(5, { type: "number", multipleOf: 0 }), []);
  assert.deepEqual(validateJsonSchema(5, { type: "number", multipleOf: -2 }), []);
});

test("array bounds: maxItems and uniqueItems with canonical deep equality", () => {
  const bounded = { type: "array", minItems: 1, maxItems: 3 };
  assert.deepEqual(validateJsonSchema([1], bounded), []);
  assert.deepEqual(validateJsonSchema([1, 2, 3], bounded), []);
  assert.equal(validateJsonSchema([], bounded).length, 1);
  const tooMany = validateJsonSchema([1, 2, 3, 4], bounded);
  assert.equal(tooMany.length, 1);
  assert.match(tooMany[0].message, /maxItems 3/);

  const unique = { type: "array", uniqueItems: true };
  assert.deepEqual(validateJsonSchema([1, "1", true, false, null, [1, 2], [2, 1]], unique), []);
  assert.deepEqual(validateJsonSchema([{ a: 1, b: 2 }, { a: 1, b: 3 }], unique), []);

  const dupPrim = validateJsonSchema([1, 2, 1], unique);
  assert.deepEqual(dupPrim, [{ path: "$", message: "Array items must be unique" }]);

  // Deep equality across differing object key orders
  const dupObjects = validateJsonSchema(
    [
      { a: 1, nested: { x: true, y: [1, 2] } },
      { nested: { y: [1, 2], x: true }, a: 1 }
    ],
    unique
  );
  assert.deepEqual(dupObjects, [{ path: "$", message: "Array items must be unique" }]);

  // uniqueItems: false allows duplicates
  assert.deepEqual(validateJsonSchema([1, 1, 1], { type: "array", uniqueItems: false }), []);
});

test("object bounds: minProperties and maxProperties", () => {
  const schema = { type: "object", minProperties: 1, maxProperties: 2 };
  assert.deepEqual(validateJsonSchema({ a: 1 }, schema), []);
  assert.deepEqual(validateJsonSchema({ a: 1, b: 2 }, schema), []);

  const tooFew = validateJsonSchema({}, schema);
  assert.equal(tooFew.length, 1);
  assert.match(tooFew[0].message, /minProperties 1/);

  const tooMany = validateJsonSchema({ a: 1, b: 2, c: 3 }, schema);
  assert.equal(tooMany.length, 1);
  assert.match(tooMany[0].message, /maxProperties 2/);
});

test("combinators: allOf, anyOf, oneOf, not (standalone and layered on base constraints)", () => {
  // allOf
  const allOfSchema = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "integer" } },
    allOf: [
      { required: ["name"], properties: { name: { type: "string", minLength: 2 } } },
      { properties: { score: { type: "number", exclusiveMinimum: 0 } } }
    ]
  };
  assert.deepEqual(validateJsonSchema({ id: 1, name: "ok", score: 5 }, allOfSchema), []);
  const allOfErrs = validateJsonSchema({ id: 1, name: "x", score: 0 }, allOfSchema);
  assert.deepEqual(
    allOfErrs.map((e) => e.path),
    ["$.name", "$.score"]
  );

  // anyOf
  const anyOfSchema = {
    anyOf: [
      { type: "string", format: "email" },
      { type: "string", format: "uuid" },
      { type: "integer", minimum: 1 }
    ]
  };
  assert.deepEqual(validateJsonSchema("user@example.com", anyOfSchema), []);
  assert.deepEqual(validateJsonSchema("550e8400-e29b-41d4-a716-446655440000", anyOfSchema), []);
  assert.deepEqual(validateJsonSchema(7, anyOfSchema), []);
  const anyOfErrs = validateJsonSchema("plain-text", anyOfSchema);
  assert.equal(anyOfErrs.length, 1);
  assert.equal(anyOfErrs[0].path, "$");
  assert.match(anyOfErrs[0].message, /anyOf/);

  // oneOf
  const oneOfSchema = {
    oneOf: [
      { type: "number", multipleOf: 3 },
      { type: "number", multipleOf: 5 }
    ]
  };
  assert.deepEqual(validateJsonSchema(9, oneOfSchema), []); // matches only 3
  assert.deepEqual(validateJsonSchema(10, oneOfSchema), []); // matches only 5

  const oneOfZero = validateJsonSchema(7, oneOfSchema);
  assert.equal(oneOfZero.length, 1);
  assert.match(oneOfZero[0].message, /matched 0/);

  const oneOfTwo = validateJsonSchema(15, oneOfSchema);
  assert.equal(oneOfTwo.length, 1);
  assert.match(oneOfTwo[0].message, /matched 2/);

  // not
  const notSchema = {
    type: "string",
    not: { enum: ["admin", "root"] }
  };
  assert.deepEqual(validateJsonSchema("alice", notSchema), []);
  const notErrs = validateJsonSchema("admin", notSchema);
  assert.deepEqual(notErrs, [{ path: "$", message: 'Value must not match "not" schema' }]);
});

test("nested path reporting across combined keywords", () => {
  const schema = {
    type: "object",
    required: ["users", "meta"],
    additionalProperties: false,
    properties: {
      users: {
        type: "array",
        maxItems: 2,
        uniqueItems: true,
        items: {
          type: "object",
          required: ["email", "joined"],
          additionalProperties: false,
          properties: {
            email: { type: "string", format: "email" },
            joined: { type: "string", format: "date" },
            nickname: { type: "string", nullable: true }
          }
        }
      },
      meta: {
        type: "object",
        additionalProperties: { type: "string", format: "ipv4" }
      }
    }
  };

  assert.deepEqual(
    validateJsonSchema(
      {
        users: [
          { email: "a@example.com", joined: "2024-02-29", nickname: null },
          { email: "b@example.com", joined: "2026-04-15", nickname: "bee" }
        ],
        meta: { primary: "10.0.0.1", backup: "192.168.0.2" }
      },
      schema
    ),
    []
  );

  const errs = validateJsonSchema(
    {
      users: [
        { email: "bad-email", joined: "2026-02-30", unknownField: 1 }
      ],
      meta: { primary: "10.0.0.1", broken: "999.0.0.1" },
      extraTop: true
    },
    schema
  );
  const paths = errs.map((e) => e.path);
  assert.ok(paths.includes("$.users[0].email"));
  assert.ok(paths.includes("$.users[0].joined"));
  assert.ok(paths.includes("$.users[0].unknownField"));
  assert.ok(paths.includes("$.meta.broken"));
  assert.ok(paths.includes("$.extraTop"));
});

test("recursion depth guard protects against pathological deep nesting and cyclic schemas", () => {
  // Moderate depth (10) passes cleanly
  let validDeepSchema: Record<string, unknown> = { type: "integer" };
  let validDeepValue: unknown = 42;
  for (let i = 0; i < 10; i++) {
    validDeepSchema = { type: "object", properties: { next: validDeepSchema } };
    validDeepValue = { next: validDeepValue };
  }
  assert.deepEqual(validateJsonSchema(validDeepValue, validDeepSchema), []);

  // 40-level nested object schema exceeds MAX_SCHEMA_DEPTH (32)
  let deepSchema: Record<string, unknown> = { type: "integer" };
  let deepValue: unknown = 42;
  for (let i = 0; i < 40; i++) {
    deepSchema = { type: "object", properties: { next: deepSchema } };
    deepValue = { next: deepValue };
  }
  const deepErrs = validateJsonSchema(deepValue, deepSchema);
  assert.equal(deepErrs.length, 1);
  assert.match(deepErrs[0].message, /Maximum schema depth \(32\) exceeded/);

  // 40-level nested allOf chain exceeds MAX_SCHEMA_DEPTH (32)
  let deepAllOf: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < 40; i++) {
    deepAllOf = { allOf: [deepAllOf] };
  }
  const allOfDepthErrs = validateJsonSchema("hello", deepAllOf);
  assert.equal(allOfDepthErrs.length, 1);
  assert.match(allOfDepthErrs[0].message, /Maximum schema depth \(32\) exceeded/);

  // Directly cyclic allOf schema terminates safely without stack overflow
  const cyclicAllOf: Record<string, unknown> = {};
  cyclicAllOf.allOf = [cyclicAllOf];
  const cyclicErrs = validateJsonSchema("anything", cyclicAllOf);
  assert.equal(cyclicErrs.length, 1);
  assert.match(cyclicErrs[0].message, /Maximum schema depth \(32\) exceeded/);
});

test("validateContract delegates fixtures validation to validateContractFixtures and rejects all drifted bypass vectors", () => {
  const base = () => makeDefaultContract({ name: "fix-delegation", domain: "api", source: "http://127.0.0.1:4000" });

  // 1. Userinfo-style @-SSRF without password (`/@evil.com`, `/user@evil.com`, `/api/../@evil.com`)
  for (const badPath of ["/@evil.com", "/user@evil.com", "/api/../@evil.com"]) {
    const c = base();
    c.fixtures = { httpSetup: [{ method: "POST", path: badPath }] };
    const res = validateContract(c);
    assert.equal(res.ok, false, `Expected validateContract to reject SSRF path: ${badPath}`);
    assert.ok(res.errors.some((e) => e.path === "$.fixtures.httpSetup[0].path"), JSON.stringify(res.errors));
  }

  // 2. Windows NTFS trailing dots / spaces and inner-segment leading spaces
  for (const badRel of ["data/file.txt.", ".vibecode /contract.json", "data/ seed.txt", "data /seed.txt"]) {
    const c = base();
    c.fixtures = { seedFiles: [{ path: badRel, content: "ok" }] };
    const res = validateContract(c);
    assert.equal(res.ok, false, `Expected validateContract to reject NTFS/space segment: ${JSON.stringify(badRel)}`);
    assert.ok(res.errors.some((e) => e.path === "$.fixtures.seedFiles[0].path"), JSON.stringify(res.errors));
  }

  // 3. Command hook shell metacharacters
  for (const badCmd of ["node; rm -rf /", "sh | evil", "echo `id`"]) {
    const c = base();
    c.fixtures = { commandSetup: [{ command: badCmd }] };
    const res = validateContract(c);
    assert.equal(res.ok, false, `Expected validateContract to reject shell metachars: ${badCmd}`);
    assert.ok(res.errors.some((e) => e.path === "$.fixtures.commandSetup[0].command"), JSON.stringify(res.errors));
  }

  // 4. Oversized base64 whitespace-padded bomb
  const cBomb = base();
  cBomb.fixtures = {
    seedFiles: [{ path: "bomb.bin", content: " ".repeat(Math.ceil((1024 * 1024) / 3) * 8 + 32), encoding: "base64" }]
  };
  const bombRes = validateContract(cBomb);
  assert.equal(bombRes.ok, false);
  assert.ok(bombRes.errors.some((e) => e.path === "$.fixtures.seedFiles[0].content"), JSON.stringify(bombRes.errors));

  // 5. Clean valid fixtures pass cleanly
  const clean = base();
  clean.fixtures = {
    seedFiles: [{ path: "data/seed.json", content: "{}" }],
    snapshotPaths: ["data"],
    httpSetup: [{ method: "POST", path: "/reset" }],
    httpTeardown: [{ method: "POST", path: "/cleanup" }]
  };
  assert.deepEqual(validateContract(clean), { ok: true, errors: [] });
});
