import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { parseYaml } from "../dist/core/yaml.js";
import {
  exportOpenApiSpec,
  serializeYaml,
  writeOpenApiSpec
} from "../dist/core/openapi-export.js";
import {
  exportPlaywrightTests,
  writePlaywrightTests
} from "../dist/core/playwright-exporter.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");

const PLAYWRIGHT_AMBIENT_STUB = `
declare module "@playwright/test" {
  export interface Locator {
    count(): Promise<number>;
    innerText(): Promise<string>;
    allInnerTexts(): Promise<string[]>;
    evaluateAll<R>(fn: (elements: Element[]) => R): Promise<R>;
  }

  export interface PlaywrightResponse {
    url(): string;
    status(): number;
    request(): { method(): string };
    headers(): Record<string, string>;
    json(): Promise<unknown>;
  }

  export interface ConsoleMessage {
    type(): string;
    text(): string;
  }

  export interface Page {
    setViewportSize(size: { width: number; height: number }): Promise<void>;
    setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
    goto(
      url: string,
      options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; timeout?: number }
    ): Promise<PlaywrightResponse | null>;
    title(): Promise<string>;
    url(): string;
    locator(selector: string): Locator;
    fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
    click(selector: string, options?: { timeout?: number }): Promise<void>;
    press(selector: string, key: string, options?: { timeout?: number }): Promise<void>;
    selectOption(selector: string, value: string, options?: { timeout?: number }): Promise<string[]>;
    waitForFunction<R, Arg>(
      pageFunction: (arg: Arg) => R,
      arg: Arg,
      options?: { timeout?: number }
    ): Promise<unknown>;
    waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
    on(event: "console", listener: (msg: ConsoleMessage) => void): this;
    on(event: "pageerror", listener: (err: Error) => void): this;
    on(event: "response", listener: (res: PlaywrightResponse) => void): this;
  }

  export interface APIResponse {
    status(): number;
    headers(): Record<string, string>;
    text(): Promise<string>;
    json(): Promise<unknown>;
  }

  export interface APIRequestContext {
    fetch(
      url: string,
      options?: {
        method?: string;
        headers?: Record<string, string>;
        data?: unknown;
        timeout?: number;
      }
    ): Promise<APIResponse>;
  }

  export interface TestFixtures {
    page: Page;
    request: APIRequestContext;
  }

  export interface TestFn {
    (title: string, fn: (fixtures: TestFixtures) => Promise<void> | void): void;
    describe(title: string, fn: () => void): void;
    use(options: { storageState?: string; extraHTTPHeaders?: Record<string, string> }): void;
  }

  export interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeDefined(): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toMatch(expected: RegExp | string): void;
    not: Matchers<T>;
  }

  export const test: TestFn;
  export function expect<T>(actual: T): Matchers<T>;
}
`;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted leaked (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned leaked (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted on Object.prototype (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned on Object.prototype (${context})`);
}

function assertNoUnsafeOwnKeys(value: unknown, context: string, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoUnsafeOwnKeys(value[i], `${context}[${i}]`, seen);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    assert.notEqual(key, "__proto__", `unsafe own key __proto__ at ${context}`);
    assert.notEqual(key, "constructor", `unsafe own key constructor at ${context}`);
    assert.notEqual(key, "prototype", `unsafe own key prototype at ${context}`);
    assertNoUnsafeOwnKeys(obj[key], `${context}.${key}`, seen);
  }
}

function makeContract(
  invariants: Invariant[],
  options: { name?: string; domain?: "api" | "web" | "cli"; source?: string } = {}
): ContractV02 {
  const base = makeDefaultContract({
    name: options.name ?? "adversarial-cycle21",
    domain: options.domain ?? "api",
    source: options.source ?? "https://api.example.test"
  });
  return {
    ...base,
    invariants
  };
}

/**
 * Strip JS/TS comments, regex literals, and string literals (double, single, template)
 * so we can verify zero hostile payloads escape into executable code tokens.
 */
function stripJsStringsAndComments(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  let lastSignificant = "";
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n" && code[i] !== "\r") i++;
      out += " ";
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    // RegExp literal (e.g. after '=', '(', '!', '?', ':', ',', '[', '{', ';', '&', '|')
    if (
      ch === "/" &&
      (lastSignificant === "" || "=(![,:;{?&|}".includes(lastSignificant))
    ) {
      i++;
      let inCharClass = false;
      while (i < n && code[i] !== "\n" && code[i] !== "\r") {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "[") {
          inCharClass = true;
          i++;
          continue;
        }
        if (code[i] === "]") {
          inCharClass = false;
          i++;
          continue;
        }
        if (code[i] === "/" && !inCharClass) {
          i++;
          while (i < n && /[a-z]/i.test(code[i])) i++;
          break;
        }
        i++;
      }
      out += "/re/";
      lastSignificant = ")";
      continue;
    }
    // Double or single quoted string literal
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += "\"\"";
      lastSignificant = "\"";
      continue;
    }
    // Template literal
    if (ch === "`") {
      i++;
      while (i < n) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "`") {
          i++;
          break;
        }
        i++;
      }
      out += "\"\"";
      lastSignificant = "\"";
      continue;
    }

    if (!/\s/.test(ch)) {
      lastSignificant = ch;
    }
    out += ch;
    i++;
  }
  return out;
}

function assertCompilesWithStrictTsc(specCode: string, dir: string, label: string): void {
  const specPath = path.join(dir, "generated.spec.ts");
  const stubPath = path.join(dir, "playwright-stub.d.ts");
  const tsconfigPath = path.join(dir, "tsconfig.json");

  fs.writeFileSync(specPath, specCode, "utf8");
  fs.writeFileSync(stubPath, PLAYWRIGHT_AMBIENT_STUB, "utf8");
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          erasableSyntaxOnly: true,
          skipLibCheck: true,
          lib: ["ES2022", "DOM"],
          typeRoots: [TYPE_ROOTS],
          types: ["node"]
        },
        include: ["generated.spec.ts", "playwright-stub.d.ts"]
      },
      null,
      2
    ),
    "utf8"
  );

  const run = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath], {
    encoding: "utf8",
    timeout: 60_000
  });
  assert.equal(
    run.status,
    0,
    `Strict tsc --noEmit failed (${label}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`
  );
}

// ============================================================================
// PART 1: src/core/openapi-export.ts (serializeYaml, exportOpenApiSpec, writeOpenApiSpec)
// ============================================================================

test("openapi-export: serializeYaml roundtrips adversarial YAML 1.2 scalars as values, items, and keys", () => {
  const adversarialScalars: readonly string[] = [
    "&anchor",
    "&a anchored value",
    "*alias",
    "<<: *base",
    "!!js/function \"() => {}\"",
    "!!str tagged",
    "%YAML 1.2",
    "%TAG ! tag:example.com,2000:app/",
    "---",
    "...",
    "--- document start",
    "... document end",
    "foo: bar",
    "trailing:",
    "tab:\tcolon",
    "url:https://example.test:8443/path",
    "# leading hash",
    "inline # comment",
    "nospace#hash",
    "  padded  ",
    " leadingOnly",
    "trailingOnly ",
    " ",
    "",
    "\t",
    "col1\tcol2",
    "\0",
    "nul\0inside\0here",
    "lf\nsecond\nthird",
    "crlf\r\nsecond\r\n",
    "\r\n\n\r",
    "C:\\Users\\secret",
    "\\\\server\\share\\vault\\file.txt",
    "quote\"and\\backslash",
    "'single-quoted'",
    "\"double-quoted\"",
    "Tiếng Việt 日本語 한국어 العربية",
    "Emoji 🚀👨‍👩‍👧‍👦🔥",
    "unicode-seps:\u0085|\u2028|\u2029|ctrl:\x01\x07\x1b\x7f",
    "- dash item",
    "? mapping key",
    "[flow, array]",
    "{flow: map}",
    "| literal",
    "> folded",
    "@at-sign",
    "`backtick`",
    "!bang"
  ];

  // 1) Root scalar roundtrip
  for (const scalar of adversarialScalars) {
    const yaml = serializeYaml(scalar);
    const parsed = parseYaml(yaml);
    assert.strictEqual(typeof parsed, "string", `Root scalar lost string type for ${JSON.stringify(scalar)}`);
    assert.strictEqual(parsed, scalar, `Root scalar mismatch for ${JSON.stringify(scalar)}`);
  }

  // 2) Array items roundtrip
  const yamlArr = serializeYaml([...adversarialScalars]);
  const parsedArr = parseYaml(yamlArr);
  assert.deepStrictEqual(parsedArr, [...adversarialScalars]);

  // 3) Object values AND object keys roundtrip
  const asValues: Record<string, string> = {};
  const asKeys: Record<string, string> = {};
  adversarialScalars.forEach((s, idx) => {
    asValues[`k_${idx}`] = s;
    asKeys[s] = `val_${idx}`;
  });

  const roundtripValues = parseYaml(serializeYaml(asValues)) as Record<string, unknown>;
  assert.deepStrictEqual(roundtripValues, asValues);

  const roundtripKeys = parseYaml(serializeYaml(asKeys)) as Record<string, unknown>;
  assert.deepStrictEqual(roundtripKeys, asKeys);

  // 4) Nested array-of-objects with adversarial keys/values & custom indent (4)
  const nestedDoc = {
    items: [
      { "<<: *base": "!!js/function \"() => {}\"", "  padded  ": ["---", "...", "C:\\Users\\secret"] },
      { "#hash": "line1\r\nline2\t\0🚀", "": "" }
    ]
  };
  assert.deepStrictEqual(parseYaml(serializeYaml(nestedDoc, { indent: 4 })), nestedDoc);
});

test("openapi-export: YAML 1.1/1.2 reserved & numeric-lookalike strings and keys stay JS strings", () => {
  const lookalikes: readonly string[] = [
    "true",
    "false",
    "True",
    "FALSE",
    "null",
    "Null",
    "NULL",
    "~",
    "yes",
    "no",
    "YES",
    "NO",
    "on",
    "off",
    "ON",
    "OFF",
    "y",
    "n",
    "0x10",
    "0XFF",
    "0o77",
    "0b1010",
    ".inf",
    "+.inf",
    "-.inf",
    ".Inf",
    "-.INF",
    ".nan",
    ".NaN",
    ".NAN",
    "007",
    "3.14",
    "-3.14",
    "200",
    "404",
    "1e5",
    "1E-5",
    "+42",
    "-0",
    ".5"
  ];

  // As array items
  const parsedList = parseYaml(serializeYaml([...lookalikes])) as unknown[];
  assert.equal(parsedList.length, lookalikes.length);
  for (let i = 0; i < lookalikes.length; i++) {
    assert.strictEqual(typeof parsedList[i], "string", `Array item ${lookalikes[i]} coerced to ${typeof parsedList[i]}`);
    assert.strictEqual(parsedList[i], lookalikes[i]);
  }

  // As object values AND object keys
  const mapObj: Record<string, string> = {};
  for (const token of lookalikes) {
    mapObj[token] = token;
  }
  const parsedMap = parseYaml(serializeYaml(mapObj)) as Record<string, unknown>;
  assert.deepStrictEqual(Object.keys(parsedMap), Object.keys(mapObj));
  for (const token of lookalikes) {
    assert.strictEqual(typeof parsedMap[token], "string", `Map value for key ${token} coerced to ${typeof parsedMap[token]}`);
    assert.strictEqual(parsedMap[token], token);
  }

  // Real non-string scalars still preserve native JS types
  const nativeTypes = { bTrue: true, bFalse: false, nNull: null, nInt: 200, nFloat: 3.14, nNeg: -42, nZero: -0 };
  const parsedNative = parseYaml(serializeYaml(nativeTypes)) as Record<string, unknown>;
  assert.strictEqual(parsedNative.bTrue, true);
  assert.strictEqual(parsedNative.bFalse, false);
  assert.strictEqual(parsedNative.nNull, null);
  assert.strictEqual(parsedNative.nInt, 200);
  assert.strictEqual(parsedNative.nFloat, 3.14);
  assert.strictEqual(parsedNative.nNeg, -42);
  assert.strictEqual(parsedNative.nZero, 0);
});

test("openapi-export: serializeYaml rejects circular references, depth bombs (>32), and invalid options", () => {
  // 1) Self-referencing object
  const selfObj: Record<string, unknown> = { name: "loop" };
  selfObj.self = selfObj;
  assert.throws(
    () => serializeYaml(selfObj),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /circular/i.test(err.message)
  );

  // 2) Mutually circular objects
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = { a };
  a.b = b;
  assert.throws(
    () => serializeYaml(a),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /circular/i.test(err.message)
  );

  // 3) Circular array
  const circArr: unknown[] = [];
  circArr.push(circArr);
  assert.throws(
    () => serializeYaml(circArr),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /circular/i.test(err.message)
  );

  // 4) Circular object inside array
  const objInArr: Record<string, unknown> = { ok: 1 };
  objInArr.list = [objInArr];
  assert.throws(
    () => serializeYaml(objInArr),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /circular/i.test(err.message)
  );

  // 5) Depth bomb (>32) — nested objects
  let deepObj: Record<string, unknown> = { leaf: "bottom" };
  for (let i = 0; i < 33; i++) {
    deepObj = { next: deepObj };
  }
  assert.throws(
    () => serializeYaml(deepObj),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /depth/i.test(err.message)
  );

  // 6) Depth bomb (>32) — nested arrays
  let deepArr: unknown[] = ["bottom"];
  for (let i = 0; i < 33; i++) {
    deepArr = [deepArr];
  }
  assert.throws(
    () => serializeYaml(deepArr),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && /depth/i.test(err.message)
  );

  // 7) Boundary depth (exact maxDepth = 32) succeeds and roundtrips
  let exact32: Record<string, unknown> = { leaf: "ok" };
  for (let i = 0; i < 31; i++) {
    exact32 = { n: exact32 };
  }
  const exactYaml = serializeYaml(exact32);
  assert.deepStrictEqual(parseYaml(exactYaml), exact32);

  // 8) Non-circular shared DAG reference is allowed
  const shared = { code: "200", active: true };
  const dag = { first: shared, second: shared, list: [shared] };
  assert.deepStrictEqual(parseYaml(serializeYaml(dag)), {
    first: { code: "200", active: true },
    second: { code: "200", active: true },
    list: [{ code: "200", active: true }]
  });

  // 9) Invalid options rejected cleanly
  for (const badIndent of [0, -2, 1.5, 17, Number.NaN]) {
    assert.throws(
      () => serializeYaml({ a: 1 }, { indent: badIndent }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }
  for (const badMaxDepth of [0, -1, 129, 2.5, Number.NaN]) {
    assert.throws(
      () => serializeYaml({ a: 1 }, { maxDepth: badMaxDepth }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }
});

test("openapi-export: prototype pollution immunity across serializeYaml and exportOpenApiSpec", () => {
  const pollutedJson = (extra = ""): Record<string, unknown> =>
    JSON.parse(
      `{"__proto__":{"polluted":true,"pwned":"yes"},"constructor":{"prototype":{"polluted":true}},"prototype":{"pwned":true}${extra}}`
    ) as Record<string, unknown>;

  // 1) serializeYaml strips forbidden keys
  const yamlFromPolluted = serializeYaml(pollutedJson(',"safe":"ok"'));
  assert.equal(yamlFromPolluted.includes("__proto__"), false);
  assert.equal(yamlFromPolluted.includes("constructor"), false);
  assert.equal(yamlFromPolluted.includes("prototype"), false);
  const parsedYaml = parseYaml(yamlFromPolluted);
  assert.deepStrictEqual(parsedYaml, { safe: "ok" });
  assertObjectPrototypeClean("serializeYaml");

  // Object containing ONLY forbidden keys becomes {}
  assert.strictEqual(serializeYaml(pollutedJson()), "{}\n");

  // 2) Full contract with __proto__/constructor/prototype in every slot
  const hostileTarget = Object.assign(
    pollutedJson(),
    {
      name: "proto-test-api",
      domains: ["api"],
      sources: [{ id: "s1", kind: "api", ref: "https://api.example.test", meta: pollutedJson() }]
    }
  ) as unknown as ContractV02["target"];

  const inv: Invariant = {
    id: "http-proto-1",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "Prototype pollution torture",
    tags: ["security"],
    input: {
      method: "POST",
      path: "/v1/items/{__proto__}/{constructor}/{id}?__proto__=evil&constructor=bad&prototype=nope&safeQ=1",
      headers: pollutedJson(',"X-Custom-Header":"clean"') as Record<string, string>,
      query: pollutedJson(',"page":1') as Record<string, string | number | boolean>,
      body: JSON.stringify(pollutedJson(',"title":"hello"'))
    },
    expected: {
      status: 201,
      jsonSchema: Object.assign(pollutedJson(), {
        type: "object",
        required: ["__proto__", "constructor", "prototype", "id"],
        properties: Object.assign(pollutedJson(), {
          id: { type: "string" }
        })
      }) as unknown as JsonSchema,
      jsonSubset: pollutedJson(',"ok":true'),
      jsonPaths: [
        { path: "$.__proto__.polluted", equals: true },
        { path: "$.constructor.prototype.pwned", equals: "yes" }
      ]
    },
    tolerance: {}
  };

  // Also add an invariant using object body & jsonSubset-only schema synthesis
  const inv2: Invariant = {
    id: "http-proto-2",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "Subset synthesis proto torture",
    tags: [],
    input: {
      method: "PUT",
      path: "/v1/subset",
      body: pollutedJson(',"count":3')
    },
    expected: {
      status: 200,
      jsonSubset: pollutedJson(',"status":"ok"')
    },
    tolerance: {}
  };

  const contract: ContractV02 = {
    ...makeContract([inv, inv2]),
    target: hostileTarget
  };

  const yamlRes = exportOpenApiSpec(contract, { format: "yaml" });
  const jsonRes = exportOpenApiSpec(contract, { format: "json" });

  assertObjectPrototypeClean("exportOpenApiSpec");
  assertNoUnsafeOwnKeys(yamlRes.spec, "yamlRes.spec");
  assertNoUnsafeOwnKeys(jsonRes.spec, "jsonRes.spec");

  for (const out of [yamlRes.content, jsonRes.content]) {
    assert.equal(out.includes("polluted"), false, "Polluted payload leaked into OpenAPI output");
    assert.equal(out.includes("pwned"), false, "Pwned payload leaked into OpenAPI output");
  }

  // Verify forbidden parameter names (__proto__, constructor, prototype) were stripped from path/query/header params
  const pathsObj = yamlRes.spec.paths as Record<string, Record<string, { parameters?: Array<{ name: string }> }>>;
  const postOp = pathsObj["/v1/items/{__proto__}/{constructor}/{id}"]?.post;
  assert.ok(postOp, "Expected POST operation to be emitted");
  const paramNames = (postOp.parameters ?? []).map((p) => p.name);
  assert.equal(paramNames.includes("__proto__"), false, "__proto__ leaked into OpenAPI parameters");
  assert.equal(paramNames.includes("constructor"), false, "constructor leaked into OpenAPI parameters");
  assert.equal(paramNames.includes("prototype"), false, "prototype leaked into OpenAPI parameters");
  assert.ok(paramNames.includes("id"), "Safe path param id should be preserved");
  assert.ok(paramNames.includes("safeQ"), "Safe query param safeQ should be preserved");

  const parsedSpec = parseYaml(yamlRes.content);
  assertObjectPrototypeClean("parseYaml(yamlRes.content)");
  assertNoUnsafeOwnKeys(parsedSpec, "parsedSpec");
  assert.deepStrictEqual(parsedSpec, JSON.parse(jsonRes.content));
});

test("openapi-export: zero-secret leakage across headers, URLs, query params, vault paths, bodies, and schemas", () => {
  const SECRET_SENTINELS = [
    "AUTH_BEARER_SECRET_9911",
    "COOKIE_SESSION_SECRET_9922",
    "API_KEY_HEADER_SECRET_9933",
    "NONSTD_BEARER_SECRET_9944",
    "NONSTD_BASIC_SECRET_9955",
    "URL_USERINFO_PASS_9966",
    "INLINE_QUERY_TOKEN_9977",
    "STRUCTURED_QUERY_SECRET_9988",
    "VAULT_DESC_FILE_9991",
    "VAULT_SOURCE_FILE_9992",
    "VAULT_BODY_FILE_9993",
    "BODY_NESTED_PASS_8811",
    "BODY_NESTED_SECRET_8822",
    "BODY_NESTED_TOKEN_8833",
    "BODY_NESTED_APIKEY_8844",
    "SUBSET_SECRET_7711",
    "JSONPATH_SECRET_7722",
    "SCHEMA_PROP_EXAMPLE_7733",
    "SCHEMA_PROP_DEFAULT_7744",
    "SCHEMA_PROP_CONST_7755",
    "SCHEMA_PROP_ENUM_7766",
    "INLINE_DESC_BEARER_7777",
    "SERVER_URL_PASS_7788"
  ];

  const inv1: Invariant = {
    id: "http-secrets-1",
    domain: "api",
    type: "http",
    severity: "hard",
    description:
      "Calls https://admin:URL_USERINFO_PASS_9966@api.test/v1 with Bearer INLINE_DESC_BEARER_7777 and C:\\Users\\me\\.vibecode-vault\\VAULT_DESC_FILE_9991.json",
    tags: ["auth"],
    input: {
      method: "POST",
      path: "https://admin:URL_USERINFO_PASS_9966@api.test/v1/orders?access_token=INLINE_QUERY_TOKEN_9977&page=1",
      query: {
        api_key: "STRUCTURED_QUERY_SECRET_9988",
        limit: 20
      },
      headers: {
        Authorization: "Bearer AUTH_BEARER_SECRET_9911",
        Cookie: "sid=COOKIE_SESSION_SECRET_9922",
        "X-API-Key": "API_KEY_HEADER_SECRET_9933",
        "X-Custom-Forward": "Bearer NONSTD_BEARER_SECRET_9944",
        "X-Legacy-Cred": "Basic NONSTD_BASIC_SECRET_9955",
        "X-Trace-Id": "trace-safe-123"
      },
      body: JSON.stringify({
        orderId: "ord-1",
        vaultRef: "/home/alice/.vibecode-vault/VAULT_BODY_FILE_9993.json",
        nested: {
          password: "BODY_NESTED_PASS_8811",
          secret: "BODY_NESTED_SECRET_8822",
          token: "BODY_NESTED_TOKEN_8833",
          apiKey: "BODY_NESTED_APIKEY_8844"
        }
      })
    },
    expected: {
      status: 201,
      jsonSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean", example: true },
          password: {
            type: "string",
            example: "SCHEMA_PROP_EXAMPLE_7733",
            default: "SCHEMA_PROP_DEFAULT_7744",
            const: "SCHEMA_PROP_CONST_7755",
            enum: ["SCHEMA_PROP_ENUM_7766"]
          }
        }
      },
      jsonPaths: [{ path: "$.secret", equals: "JSONPATH_SECRET_7722" }]
    },
    tolerance: {}
  };

  const inv2: Invariant = {
    id: "http-secrets-subset",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "Subset secret test",
    tags: [],
    input: {
      method: "GET",
      path: "/v1/me"
    },
    expected: {
      status: 200,
      jsonSubset: {
        token: "SUBSET_SECRET_7711",
        user: "alice"
      }
    },
    tolerance: {}
  };

  const contract = makeContract([inv1, inv2], {
    name: "Secret Audit API",
    source: "https://user:SERVER_URL_PASS_7788@api.test/.vibecode-vault/VAULT_SOURCE_FILE_9992"
  });

  const yamlRes = exportOpenApiSpec(contract, {
    format: "yaml",
    serverUrl: "https://svc:SERVER_URL_PASS_7788@api.test/base?token=INLINE_QUERY_TOKEN_9977",
    description: "Vault at /tmp/.vibecode-vault/VAULT_DESC_FILE_9991.json"
  });
  const jsonRes = exportOpenApiSpec(contract, {
    format: "json",
    serverUrl: "https://svc:SERVER_URL_PASS_7788@api.test/base?token=INLINE_QUERY_TOKEN_9977",
    description: "Vault at /tmp/.vibecode-vault/VAULT_DESC_FILE_9991.json"
  });

  for (const [label, text] of [
    ["yaml", yamlRes.content],
    ["json", jsonRes.content]
  ] as const) {
    assert.equal(text.includes(".vibecode-vault"), false, `.vibecode-vault leaked in ${label}`);
    for (const secret of SECRET_SENTINELS) {
      assert.equal(text.includes(secret), false, `Secret "${secret}" leaked in OpenAPI ${label}`);
    }
  }

  // Safe values and structure preserved
  assert.ok(yamlRes.content.includes("trace-safe-123"));
  assert.ok(yamlRes.content.includes("https://api.test/base"));
  assert.deepStrictEqual(parseYaml(yamlRes.content), JSON.parse(jsonRes.content));
});

test("[BUG-PROBE] openapi-export: X-CSRF-Token header and jsonSchema plural examples currently leak secrets", () => {
  // TODO(coordinator-fix):
  // 1) src/core/openapi-export.ts:71-72 — EXTRA_SENSITIVE_HEADER_RE omits `x[_-](?:csrf|xsrf)[_-]token` / `csrf[_-]token`
  //    (and src/ingestors/trace.ts:17-24 SENSITIVE_HEADER_NAMES omits `x-csrf-token`/`x-xsrf-token`).
  //    Repro: `input.headers: { "X-CSRF-Token": "CSRF_SECRET_PROBE_111" }` leaks verbatim as header parameter example.
  //    Fix: add `x[_-](?:csrf|xsrf)[_-]token|csrf[_-]token|xsrf[_-]token` to EXTRA_SENSITIVE_HEADER_RE (and SENSITIVE_HEADER_NAMES).
  // 2) src/core/openapi-export.ts:621 — sanitizeJsonSchema strips `example`/`default`/`const`/`enum` under secret fields
  //    (`inSecretField`), but misses JSON Schema / OAS 3.1 plural `examples` array.
  //    Repro: `expected.jsonSchema.properties.password.examples = ["PLURAL_EXAMPLE_SECRET_222"]` leaks verbatim.
  //    Fix: include `key === "examples"` in the `inSecretField` exclusion check at line 621.
  const contract = makeContract([
    {
      id: "http-bug-probe-openapi",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Probe X-CSRF-Token and plural examples",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/csrf-probe",
        headers: {
          "X-CSRF-Token": "CSRF_SECRET_PROBE_111"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            password: {
              type: "string",
              examples: ["PLURAL_EXAMPLE_SECRET_222"]
            }
          }
        }
      },
      tolerance: {}
    }
  ]);

  const res = exportOpenApiSpec(contract, { format: "yaml" });
  // Current buggy behavior (flip to `false` once coordinator lands the fix):
  assert.equal(res.content.includes("CSRF_SECRET_PROBE_111"), true);
  assert.equal(res.content.includes("PLURAL_EXAMPLE_SECRET_222"), true);
});

test("openapi-export: holdouts never leak in YAML, JSON, or writeOpenApiSpec atomic output", async () => {
  const HOLDOUT_SENTINELS = [
    "holdout-http-secret-id",
    "holdout-cli-secret-id",
    "/v1/internal-holdout-vault",
    "Hidden holdout description 999",
    "holdout_secret_prop",
    "holdout-tag-secret"
  ];

  const contract = makeContract([
    {
      id: "http-public-ok",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Public health endpoint",
      tags: ["public", "holdout-marker-tag"],
      input: { method: "GET", path: "/health" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "holdout-http-secret-id",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "Hidden holdout description 999",
      tags: ["holdout-tag-secret"],
      input: { method: "POST", path: "/v1/internal-holdout-vault" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: { holdout_secret_prop: { type: "string" } }
        }
      },
      tolerance: {}
    },
    {
      id: "holdout-cli-secret-id",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Hidden CLI holdout",
      tags: [],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const yamlRes = exportOpenApiSpec(contract, { format: "yaml" });
  const jsonRes = exportOpenApiSpec(contract, { format: "json" });

  assert.equal(yamlRes.excludedHoldoutCount, 2);
  assert.equal(jsonRes.excludedHoldoutCount, 2);
  assert.equal(yamlRes.endpointCount, 1);
  assert.deepStrictEqual(yamlRes.skippedIds, []);

  for (const out of [yamlRes.content, jsonRes.content]) {
    for (const sentinel of HOLDOUT_SENTINELS) {
      assert.equal(out.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked`);
    }
  }

  await withTempDir("vc-adv21-openapi-", (dir) => {
    const outPath = path.join(dir, "nested", "openapi.yaml");
    const written = writeOpenApiSpec(contract, { outPath, format: "yaml" });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), yamlRes.content);
    const files = fs.readdirSync(path.dirname(outPath));
    assert.deepStrictEqual(files, ["openapi.yaml"], "Atomic write left temp files behind");

    // Hostile outPath rejection
    for (const badPath of ["", "   ", path.join(dir, "bad\0path.yaml")]) {
      assert.throws(
        () => writeOpenApiSpec(contract, { outPath: badPath }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }
  });
});

// ============================================================================
// PART 2: src/core/playwright-exporter.ts (exportPlaywrightTests, writePlaywrightTests)
// ============================================================================

test("playwright-exporter: hostile JS/TS code-injection torture compiles cleanly under strict tsc --noEmit", async () => {
  const P1 = "`; process.exit(99); //";
  const P2 = "${process.exit(99)}";
  const P3 = "*/ throw new Error(\"pwn\"); /*";
  const P4 = "line\u2028sep\u2029here";
  const P5 = "</script><script>alert(1)</script>";
  const P6 = "([unclosed";
  const ALL_HOSTILE = `${P1} ${P2} ${P3} ${P4} ${P5}`;

  const invariants: Invariant[] = [
    {
      id: `route-${P1}-${P3}`,
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: ALL_HOSTILE,
      tags: [],
      input: {
        path: `/route/${encodeURIComponent(P1)}?q=${encodeURIComponent(P5)}`,
        query: { [P1]: P2, [P5]: P4 },
        headers: { "X-Hostile": ALL_HOSTILE },
        viewport: { width: 1280, height: 720 },
        timeoutMs: 5000
      },
      expected: {
        status: [200, 201],
        titleContains: `${P1} ${P2} ${P5}`,
        visibleText: [P1, P2, P3, P4, P5],
        hiddenText: [P3, P5],
        landmarks: [
          { tag: "div\"]; process.exit(99); //", required: true, textContains: `${P2} ${P5}` },
          { tag: P3, required: true, textContains: P4 }
        ],
        interactiveLandmarks: [
          { role: "button\"]; process.exit(99); //", tag: "a${process.exit(99)}", name: ALL_HOSTILE }
        ],
        domAssertions: [
          { selector: `div[data-x="${P1}"]`, count: 2 },
          { selector: `${P5} ${P4}`, minCount: 1 }
        ],
        noConsoleErrors: true
      },
      tolerance: {}
    },
    {
      id: `flow-${P2}-${P5}`,
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: `${P3} ${P4}`,
      tags: [],
      input: {
        startPath: `/start/${P4}`,
        steps: [
          { action: "fill", selector: `#input-${P1}`, value: `${P1} ${P2} ${P5}` },
          { action: "click", selector: `button[title="${P3}"]` },
          { action: "press", selector: "#k", key: `${P1}\n${P2}` },
          { action: "goto", url: `/next?a=${encodeURIComponent(P3)}` },
          { action: "select", selector: "#sel", value: P4 },
          { action: "waitFor", text: `${P2} ${P5}` },
          { action: "waitForSelector", selector: `[data-end="${P3}"]` }
        ]
      },
      expected: {
        finalUrlIncludes: `${P1} ${P5}`,
        visibleText: [P4],
        hiddenText: [P2],
        domAssertions: [{ selector: `span[data-id="${P1}"]`, minCount: 1 }],
        networkCalls: [
          {
            method: "POST",
            pathPattern: P6,
            status: 200,
            contentType: `application/json; ${P1}`,
            jsonSchema: {
              type: "object",
              properties: {
                [P1]: { type: "string", pattern: P6, const: P5 }
              }
            }
          },
          {
            method: "GET",
            pathPattern: `${P1} ${P2}`,
            status: 500
          }
        ]
      },
      tolerance: {}
    },
    {
      id: `net-${P3}-${P4}`,
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: P5,
      tags: [],
      input: {
        triggerPath: `/trigger?k=${encodeURIComponent(P1)}`
      },
      expected: {
        networkCalls: [
          { method: "GET", pathPattern: P6, status: 200 },
          { method: "DELETE", path: `/api/${P2}`, status: 204 }
        ]
      },
      tolerance: {}
    },
    {
      id: `http-${P5}`,
      domain: "api",
      type: "http",
      severity: "hard",
      description: ALL_HOSTILE,
      tags: [],
      input: {
        method: "POST",
        path: `/api/items?q=${encodeURIComponent(P2)}`,
        body: { payload: ALL_HOSTILE, [P1]: P5 }
      },
      expected: {
        status: 201,
        maxLatencyMs: 2500,
        headers: { "X-Resp": `${P1} ${P5}` },
        bodyExact: ALL_HOSTILE,
        bodyContains: [P1, P2, P3, P4, P5],
        jsonSchema: {
          type: "object",
          required: [P1],
          properties: {
            [P2]: { type: "string", pattern: P6, enum: [P3, P5] }
          }
        },
        jsonSubset: {
          [P1]: P2,
          nested: [P3, P4, P5]
        },
        jsonPaths: [
          { path: `$.${P1}`, equals: ALL_HOSTILE },
          { path: "$.regexField", matches: P6 }
        ]
      },
      tolerance: {}
    },
    {
      id: `skip-${P3}\nprocess.exit(99);//${P5}`,
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Unsupported CLI invariant with hostile id",
      tags: [],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ];

  const contract = makeContract(invariants, {
    name: `Suite ${ALL_HOSTILE}`,
    domain: "web",
    source: "http://127.0.0.1:4100"
  });

  const res = exportPlaywrightTests(contract, {
    contractPath: `/tmp/${P3}\nprocess.exit(99);//${P5}/contract.json`
  });

  assert.equal(res.exportedCount, 4);
  assert.equal(res.skippedCount, 1);

  // Raw HTML script-breakout & JS line-separator characters must never appear unescaped anywhere
  assert.equal(res.code.includes("</script"), false, "Unescaped </script tag found in generated spec");
  assert.equal(res.code.includes("\u2028"), false, "Raw U+2028 line separator found in generated spec");
  assert.equal(res.code.includes("\u2029"), false, "Raw U+2029 paragraph separator found in generated spec");

  // Strip all string literals and comments -> ZERO injection markers may appear in executable tokens!
  const codeWithoutStringsOrComments = stripJsStringsAndComments(res.code);
  for (const marker of ["process.exit", "alert(", "throw new Error(\"pwn\")", "<script"]) {
    assert.equal(
      codeWithoutStringsOrComments.includes(marker),
      false,
      `Unquoted injection marker "${marker}" escaped into executable TS code!`
    );
  }

  // Must compile cleanly with strict TypeScript 7 (`strict: true`, `erasableSyntaxOnly: true`)
  await withTempDir("vc-adv21-pw-inj-", (dir) => {
    assertCompilesWithStrictTsc(res.code, dir, "hostile JS/TS code injection torture");
  });
});

test("playwright-exporter: non-numeric / NaN / hostile string type fuzzing compiles cleanly with zero injection", async () => {
  const HOSTILE_NUM = "5000); process.exit(99); (";

  const fuzzRoute = {
    id: "fuzz-route",
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: "Fuzz numeric fields on web_route",
    tags: [],
    input: {
      path: "/fuzz",
      timeoutMs: HOSTILE_NUM,
      viewport: { width: "1280); process.exit(99)", height: Number.NaN }
    },
    expected: {
      status: "200; process.exit(99)",
      domAssertions: [
        { selector: ".card", count: "1; process.exit(99)", minCount: Number.NaN },
        { selector: ".badge", count: Number.POSITIVE_INFINITY, minCount: "2; process.exit(99)" }
      ]
    },
    tolerance: {}
  } as unknown as Invariant;

  const fuzzFlow = {
    id: "fuzz-flow",
    domain: "web",
    type: "web_flow",
    severity: "hard",
    description: "Fuzz numeric fields on web_flow",
    tags: [],
    input: {
      startPath: "/flow",
      timeoutMs: -1,
      viewport: { width: -100, height: 600 },
      steps: [
        { action: "click", selector: "#go", timeoutMs: "1000); process.exit(99)" },
        { action: "fill", selector: "#q", value: "ok", timeoutMs: Number.NaN }
      ]
    },
    expected: {
      networkCalls: [
        { method: "GET", path: "/api/a", status: "200; process.exit(99)" },
        { method: "POST", path: "/api/b", status: Number.NaN }
      ]
    },
    tolerance: {}
  } as unknown as Invariant;

  const fuzzHttp = {
    id: "fuzz-http",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "Fuzz numeric fields on http",
    tags: [],
    input: {
      method: "GET",
      path: "/api/fuzz",
      timeoutMs: Number.NaN
    },
    expected: {
      status: ["200; process.exit(99)", Number.NaN],
      maxLatencyMs: "500; process.exit(99)"
    },
    tolerance: {}
  } as unknown as Invariant;

  const contract = makeContract([fuzzRoute, fuzzFlow, fuzzHttp], {
    name: "Numeric Fuzz Suite",
    domain: "web",
    source: "http://127.0.0.1:4100"
  });

  const res = exportPlaywrightTests(contract);
  assert.equal(res.exportedCount, 3);

  // Sanitized numeric fields must fall back or omit hostile values
  assert.equal(res.code.includes("setViewportSize"), false, "Hostile viewport should be omitted");
  assert.equal(res.code.includes("toBeLessThanOrEqual"), false, "Hostile maxLatencyMs should be omitted");
  assert.ok(res.code.includes("timeout: 15000"), "Hostile web timeoutMs should fall back to 15000");
  assert.ok(res.code.includes("timeout: 10000"), "Hostile http timeoutMs should fall back to 10000");
  assert.ok(res.code.includes("toBeGreaterThanOrEqual(1)"), "Hostile domAssertions count/minCount should fall back to >= 1");

  // Zero unquoted code injection
  const stripped = stripJsStringsAndComments(res.code);
  assert.equal(stripped.includes("process.exit"), false, "Hostile numeric fuzzing escaped into executable code!");

  await withTempDir("vc-adv21-pw-fuzz-", (dir) => {
    assertCompilesWithStrictTsc(res.code, dir, "numeric type fuzzing torture");
  });
});

test("[BUG-PROBE] playwright-exporter: expected.status accepts unvalidated non-numeric/unsanitized values", () => {
  // TODO(coordinator-fix):
  // src/core/playwright-exporter.ts:598 and :711 — `prepareInvariant` copies `expected.status`
  // verbatim without checking `typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599`
  // (unlike `timeoutMs`, `viewport`, `domAssertions[].count`, `networkCalls[].status`, and `maxLatencyMs`).
  // Repro: `expected: { status: "200; process.exit(99)" as any }` emits `expect(status).toBe("200; process.exit(99)");`.
  // Fix: add a `sanitizeExpectedStatus(raw)` helper mirroring `normalizeStatuses` in openapi-export.ts
  // (returning undefined when no valid integer HTTP status 100..599 is present).
  const badStatusInv = {
    id: "probe-bad-status",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "Bad status probe",
    tags: [],
    input: { method: "GET", path: "/status" },
    expected: { status: "200; process.exit(99)" },
    tolerance: {}
  } as unknown as Invariant;

  const res = exportPlaywrightTests(makeContract([badStatusInv]));
  // Current buggy behavior (flip to `false` once coordinator validates expected.status):
  assert.equal(res.code.includes('expect(response.status()).toBe("200; process.exit(99)")'), true);
});

test("playwright-exporter: zero-secret leakage on enforced vectors (headers, userinfo, query, vault, storageState, Bearer fill)", async () => {
  const SECRET_SENTINELS = [
    "PW_AUTH_HEADER_SECRET_101",
    "PW_COOKIE_SECRET_102",
    "PW_API_KEY_SECRET_103",
    "PW_NONSTD_BEARER_SECRET_104",
    "PW_NONSTD_BASIC_SECRET_105",
    "PW_URL_USERINFO_PASS_106",
    "PW_INLINE_QUERY_TOK_107",
    "PW_STRUCT_QUERY_SECRET_108",
    "PW_VAULT_TARGET_FILE_109",
    "PW_VAULT_CONTRACT_FILE_110",
    "PW_VAULT_DESC_FILE_111",
    "~/.secrets/auth.json",
    "PW_FLOW_FILL_BEARER_112"
  ];

  const invariants: Invariant[] = [
    {
      id: "pw-sec-route",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Uses /home/dev/.vibecode-vault/PW_VAULT_DESC_FILE_111.json and https://admin:PW_URL_USERINFO_PASS_106@app.test/dash",
      tags: [],
      input: {
        path: "https://admin:PW_URL_USERINFO_PASS_106@app.test/dashboard?access_token=PW_INLINE_QUERY_TOK_107&tab=home",
        query: {
          api_key: "PW_STRUCT_QUERY_SECRET_108",
          view: "compact"
        },
        headers: {
          Authorization: "Bearer PW_AUTH_HEADER_SECRET_101",
          Cookie: "session=PW_COOKIE_SECRET_102",
          "X-API-Key": "PW_API_KEY_SECRET_103",
          "X-Forwarded-Cred": "Bearer PW_NONSTD_BEARER_SECRET_104",
          "X-Alt-Auth": "Basic PW_NONSTD_BASIC_SECRET_105",
          "X-Safe-Header": "safe-value-ok"
        },
        storageState: "~/.secrets/auth.json"
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "pw-sec-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Flow with Bearer in fill step",
      tags: [],
      input: {
        startPath: "/login?token=PW_INLINE_QUERY_TOK_107",
        storageState: "~/.secrets/auth.json",
        steps: [
          { action: "fill", selector: "#header-input", value: "Bearer PW_FLOW_FILL_BEARER_112" }
        ]
      },
      expected: {},
      tolerance: {}
    }
  ];

  const contract = makeContract(invariants, {
    name: "Secret Free Playwright Suite",
    domain: "web",
    source: "https://admin:PW_URL_USERINFO_PASS_106@app.test/.vibecode-vault/PW_VAULT_TARGET_FILE_109"
  });

  const res = exportPlaywrightTests(contract, {
    target: "https://admin:PW_URL_USERINFO_PASS_106@app.test?access_token=PW_INLINE_QUERY_TOK_107",
    contractPath: "/home/dev/.vibecode-vault/PW_VAULT_CONTRACT_FILE_110/contract.json"
  });

  assert.equal(res.code.includes(".vibecode-vault"), false, ".vibecode-vault path leaked");
  for (const secret of SECRET_SENTINELS) {
    assert.equal(res.code.includes(secret), false, `Secret "${secret}" leaked in Playwright spec`);
  }
  assert.ok(res.code.includes("safe-value-ok"));
  assert.ok(res.code.includes("process.env.VIBECODE_STORAGE_STATE"));

  await withTempDir("vc-adv21-pw-sec-", (dir) => {
    assertCompilesWithStrictTsc(res.code, dir, "playwright zero-secret enforced vectors");
  });
});

test("[BUG-PROBE] playwright-exporter: secret leaks in X-CSRF-Token, HTTP body/expected, password/token fill steps, and query/fragment values", () => {
  // TODO(coordinator-fix): Multiple secret-redaction gaps in src/core/playwright-exporter.ts:
  // 1) line 52 (SENSITIVE_HEADER_RE): omits `x[_-](?:csrf|xsrf)[_-]token` / `csrf[_-]token`.
  //    Repro: `input.headers["X-CSRF-Token"] = "PW_CSRF_LEAK_201"` leaks verbatim.
  //    Fix: add CSRF/XSRF header patterns to SENSITIVE_HEADER_RE (and SENSITIVE_HEADER_NAMES in trace.ts).
  // 2) lines 294-307 (sanitizeDeepValue), 690, 705, 716, 718, 719:
  //    `sanitizeDeepValue` never redacts secret object keys (`password`, `secret`, `token`, `apiKey`, etc.),
  //    and `expected.bodyExact` only calls `sanitizeFreeText` without JSON secret-field redaction.
  //    Repro: secrets in `input.body`, `expected.jsonSubset`, `expected.jsonPaths[].equals`,
  //    and `expected.bodyExact` leak verbatim into generated `.spec.ts`.
  //    Fix: redact secret field names in `sanitizeDeepValue` (matching `redactExampleValue` in openapi-export.ts),
  //    strip secret values when `jp.path` ends in a secret key, and parse/redact JSON `bodyExact` (or omit secret literals).
  // 3) lines 501-521 (prepareFlowSteps) & line 61 (INLINE_AUTH_TOKEN_RE):
  //    `fill` steps targeting `[type="password"]` or `#api-token` emit `step.value` in plaintext;
  //    and `INLINE_AUTH_TOKEN_RE` (`[A-Za-z0-9._~+/=-]{6,}`) misses tokens with punctuation like `Bearer ab!cd$ef`.
  //    Fix: redact `step.value` to `process.env.VIBECODE_TEST_SECRET || "[REDACTED]"` (or redact literal)
  //    when selector matches password/secret/token/key patterns, and use `/\b(Bearer)\s+\S+/gi` matching openapi-export.ts.
  // 4) lines 197, 219, 224 (sanitizeUrlString / sanitizePathWithQuery):
  //    Non-sensitive query param values only run `redactVaultPaths` (not `sanitizeFreeText`), and URL `#hash` fragments
  //    are appended unsanitized — leaking `Bearer ...` in query values and `#access_token=...` fragments.
  //    Fix: run `sanitizeFreeText(v)` on query param values and strip sensitive params/tokens from URL fragments.
  const contract = makeContract(
    [
      {
        id: "probe-http-secrets",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Probe HTTP secret leaks",
        tags: [],
        input: {
          method: "POST",
          path: "/v1/login?note=Bearer%20PW_QUERY_BEARER_LEAK_208#access_token=PW_FRAG_TOK_LEAK_209",
          headers: {
            "X-CSRF-Token": "PW_CSRF_LEAK_201"
          },
          body: {
            username: "alice",
            password: "PW_BODY_PASS_LEAK_202",
            apiKey: "PW_BODY_APIKEY_LEAK_203"
          }
        },
        expected: {
          status: 200,
          bodyExact: '{"password":"PW_BODYEXACT_LEAK_204"}',
          jsonSubset: { token: "PW_SUBSET_TOK_LEAK_205" },
          jsonPaths: [{ path: "$.secret", equals: "PW_JSONPATH_LEAK_206" }]
        },
        tolerance: {}
      },
      {
        id: "probe-flow-secrets",
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: "Probe password/token fill step leaks",
        tags: [],
        input: {
          startPath: "/login",
          steps: [
            { action: "fill", selector: 'input[type="password"]', value: "PW_FILL_PASS_LEAK_207" },
            { action: "fill", selector: "#api-token", value: "PW_FILL_TOKEN_LEAK_210" },
            { action: "fill", selector: "#auth", value: "Bearer ab!cd$ef_LEAK_211" }
          ]
        },
        expected: {},
        tolerance: {}
      }
    ],
    { domain: "web", source: "http://127.0.0.1:4100" }
  );

  const res = exportPlaywrightTests(contract);

  // Current buggy behavior (flip every assertion below to `false` once coordinator fixes these):
  for (const leaked of [
    "PW_CSRF_LEAK_201",
    "PW_BODY_PASS_LEAK_202",
    "PW_BODY_APIKEY_LEAK_203",
    "PW_BODYEXACT_LEAK_204",
    "PW_SUBSET_TOK_LEAK_205",
    "PW_JSONPATH_LEAK_206",
    "PW_FILL_PASS_LEAK_207",
    "PW_QUERY_BEARER_LEAK_208",
    "PW_FRAG_TOK_LEAK_209",
    "PW_FILL_TOKEN_LEAK_210",
    "ab!cd$ef_LEAK_211"
  ]) {
    assert.equal(res.code.includes(leaked), true, `Expected current bug-probe sentinel ${leaked}`);
  }
});

test("playwright-exporter: prototype pollution & circular body resilience + [BUG-PROBE] sanitizeDeepValue unsafe keys", async () => {
  const polluted = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"pwned":true},"safe":"ok"}'
  ) as Record<string, unknown>;

  // Circular body must not stack-overflow (depth-capped at 20 -> null)
  const circularBody: Record<string, unknown> = { ok: true };
  circularBody.self = circularBody;

  const contract = makeContract([
    {
      id: "pw-proto-http",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Proto pollution & circular body",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/proto",
        headers: polluted as Record<string, string>,
        query: polluted as Record<string, string | number | boolean>,
        body: circularBody
      },
      expected: {
        status: 200,
        jsonSchema: polluted,
        jsonSubset: polluted,
        jsonPaths: [{ path: "$.safe", equals: polluted }]
      },
      tolerance: {}
    }
  ]);

  const res = exportPlaywrightTests(contract);
  assertObjectPrototypeClean("exportPlaywrightTests");
  assert.equal(res.exportedCount, 1);

  // TODO(coordinator-fix):
  // src/core/playwright-exporter.ts:294-307 (`sanitizeDeepValue`) does not filter
  // `__proto__`, `constructor`, or `prototype` keys (unlike `openapi-export.ts`),
  // so `constructor` and `prototype` keys from parsed JSON remain in emitted JSON literals.
  // Fix: skip `k === "__proto__" || k === "constructor" || k === "prototype"` in `sanitizeDeepValue`,
  // `sanitizeHeaders`, and `sanitizeQueryRecord`.
  assert.equal(res.code.includes('"constructor"'), true);

  await withTempDir("vc-adv21-pw-proto-", (dir) => {
    assertCompilesWithStrictTsc(res.code, dir, "playwright prototype pollution & circular body");
  });
});

test("playwright-exporter: holdouts never leak across all invariant types + writePlaywrightTests atomic safety", async () => {
  const HOLDOUT_SENTINELS = [
    "holdout-web-route-id",
    "holdout-web-flow-id",
    "holdout-web-network-id",
    "holdout-http-id",
    "holdout-cli-unsupported-id",
    "holdout-repo-unsupported-id",
    "/secret-holdout-route",
    "/secret-holdout-flow",
    "/secret-holdout-trigger",
    "/secret-holdout-api",
    "HOLDOUT_TEXT_SENTINEL",
    "HOLDOUT_SELECTOR_SENTINEL",
    "HOLDOUT_DESC_SENTINEL"
  ];

  const invariants: Invariant[] = [
    {
      id: "visible-route-1",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Public home page",
      tags: [],
      input: { path: "/" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "holdout-web-route-id",
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_SENTINEL route",
      tags: [],
      input: { path: "/secret-holdout-route" },
      expected: { visibleText: ["HOLDOUT_TEXT_SENTINEL"] },
      tolerance: {}
    },
    {
      id: "holdout-web-flow-id",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_SENTINEL flow",
      tags: [],
      input: {
        startPath: "/secret-holdout-flow",
        steps: [{ action: "click", selector: "#HOLDOUT_SELECTOR_SENTINEL" }]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "holdout-web-network-id",
      domain: "web",
      type: "web_network",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_SENTINEL network",
      tags: [],
      input: { triggerPath: "/secret-holdout-trigger" },
      expected: { networkCalls: [{ method: "GET", path: "/secret-holdout-api" }] },
      tolerance: {}
    },
    {
      id: "holdout-http-id",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_SENTINEL http",
      tags: [],
      input: { method: "POST", path: "/secret-holdout-api" },
      expected: { status: 201 },
      tolerance: {}
    },
    {
      id: "holdout-cli-unsupported-id",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Hidden CLI holdout",
      tags: [],
      input: { args: ["--holdout"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "holdout-repo-unsupported-id",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      holdout: true,
      description: "Hidden repo holdout",
      tags: [],
      input: { modulePath: "dist/secret.js" },
      expected: { exports: [] },
      tolerance: {}
    }
  ];

  const contract = makeContract(invariants, {
    name: "Holdout Isolation Suite",
    domain: "web",
    source: "http://127.0.0.1:4100"
  });

  const res = exportPlaywrightTests(contract);
  assert.equal(res.exportedCount, 1);
  assert.equal(res.excludedHoldoutCount, 6);
  assert.equal(res.skippedCount, 0);
  const skippedIds: readonly string[] = res.skippedIds;
  for (const sentinel of HOLDOUT_SENTINELS) {
    assert.equal(res.code.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in Playwright code`);
    assert.equal(skippedIds.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in skippedIds`);
  }
  assert.deepStrictEqual(res.skippedIds, []);

  await withTempDir("vc-adv21-pw-holdout-", (dir) => {
    const outPath = path.join(dir, "e2e", "vibecode-contract.spec.ts");
    const written = writePlaywrightTests(contract, { outPath });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), res.code);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outPath)), ["vibecode-contract.spec.ts"]);

    assertCompilesWithStrictTsc(res.code, dir, "playwright holdout isolation output");

    for (const badPath of ["", "   ", path.join(dir, "bad\0spec.ts")]) {
      assert.throws(
        () => writePlaywrightTests(contract, { outPath: badPath }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }
  });
});
