import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportClientCode,
  writeClientCode,
  formatPrettyClientExport,
  type ClientExportFormat
} from "../dist/core/client-codegen.js";
import {
  exportHarArchive,
  writeHarArchive,
  formatPrettyHarExport
} from "../dist/core/har-export.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(
  invariants: Invariant[],
  options: { name?: string; domain?: "api" | "web" | "cli"; source?: string } = {}
): ContractV02 {
  const base = makeDefaultContract({
    name: options.name ?? "adversarial-cycle25",
    domain: options.domain ?? "api",
    source: options.source ?? "https://api.example.test"
  });
  return {
    ...base,
    invariants
  };
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-1",
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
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

function runStrictTsc(dir: string, code: string, filename = "client.ts"): { status: number | null; stdout: string; stderr: string } {
  const clientPath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, `tsconfig.${filename}.json`);
  fs.writeFileSync(clientPath, code, "utf8");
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
          skipLibCheck: true,
          erasableSyntaxOnly: true,
          typeRoots: [TYPE_ROOTS],
          types: ["node"]
        },
        include: [filename]
      },
      null,
      2
    ),
    "utf8"
  );

  const res = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath], {
    encoding: "utf8",
    windowsHide: true
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

function assertStrictTscPasses(dir: string, code: string, filename = "client.ts"): void {
  const res = runStrictTsc(dir, code, filename);
  assert.equal(
    res.status,
    0,
    `Generated ts-fetch client failed strict tsc --noEmit (${filename}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

function findPythonCommand(): string | null {
  for (const candidate of ["python", "python3"]) {
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info.major)"], {
      encoding: "utf8",
      windowsHide: true
    });
    if (probe.status === 0 && probe.stdout.trim() === "3") {
      return candidate;
    }
  }
  return null;
}

function assertPythonSyntaxAndImportSafe(dir: string, code: string, filename = "client_mod.py"): void {
  assert.equal(code.includes("\0"), false, "Python output must not contain NUL bytes");
  assert.equal(code.includes("\u2028"), false, "Python output must not contain raw U+2028");
  assert.equal(code.includes("\u2029"), false, "Python output must not contain raw U+2029");

  const pyCmd = findPythonCommand();
  if (!pyCmd) return;

  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, code, "utf8");

  // 1. Parse AST & verify no injected top-level calls/imports beyond stdlib allowlist
  const verifierScript = [
    "import ast, importlib.util, sys",
    "p = sys.argv[1]",
    "src = open(p, 'r', encoding='utf-8').read()",
    "tree = ast.parse(src, filename=p)",
    "allowed_imports = {'__future__', 'dataclasses', 'json', 'typing', 'urllib.error', 'urllib.parse', 'urllib.request'}",
    "for node in ast.walk(tree):",
    "    if isinstance(node, ast.Import):",
    "        for alias in node.names:",
    "            assert alias.name in allowed_imports, f'Unexpected import: {alias.name}'",
    "    elif isinstance(node, ast.ImportFrom):",
    "        assert node.module in allowed_imports, f'Unexpected import-from: {node.module}'",
    "spec = importlib.util.spec_from_file_location('generated_client_test', p)",
    "mod = importlib.util.module_from_spec(spec)",
    "sys.modules['generated_client_test'] = mod",
    "spec.loader.exec_module(mod)",
    "assert hasattr(mod, 'create_client'), 'Missing create_client'",
    "c = mod.create_client()",
    "assert c is not None"
  ].join("\n");

  const res = spawnSync(pyCmd, ["-c", verifierScript, filePath], {
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(
    res.status,
    0,
    `Generated Python client failed AST/import safety check:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

/**
 * Structural Go lexer/validator for generated Go source when `go` toolchain is unavailable:
 * verifies package clause, zero raw control chars/NUL/U+2028/U+2029, properly closed string
 * literals and struct tags, balanced braces/parens, and zero injected top-level statements.
 */
function assertGoSourceSafe(code: string, expectedPackage: string): void {
  assert.equal(code.includes("\0"), false, "Go output must not contain NUL bytes");
  assert.equal(code.includes("\u2028"), false, "Go output must not contain raw U+2028");
  assert.equal(code.includes("\u2029"), false, "Go output must not contain raw U+2029");
  assert.equal(code.includes("\r"), false, "Go output must not contain raw CR");

  assert.match(
    code,
    new RegExp(`^package ${expectedPackage}$`, "m"),
    `Go output missing valid package declaration for ${expectedPackage}`
  );

  // Verify every struct tag backtick literal (outside double-quoted strings & line comments)
  // is single-line and matches `json:"[^"`\\,]*(,omitempty)?"`
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("//")) continue;
    let inDouble = false;
    const tagBacktickCols: number[] = [];
    for (let c = 0; c < line.length; c++) {
      if (inDouble) {
        if (line[c] === "\\") {
          c += 1;
          continue;
        }
        if (line[c] === "\"") inDouble = false;
        continue;
      }
      if (line[c] === "/" && line[c + 1] === "/") break;
      if (line[c] === "\"") {
        inDouble = true;
        continue;
      }
      if (line[c] === "`") {
        tagBacktickCols.push(c);
      }
    }
    if (tagBacktickCols.length > 0) {
      assert.equal(tagBacktickCols.length, 2, `Unbalanced struct-tag backticks on Go line ${i + 1}: ${line}`);
      const tagSlice = line.slice(tagBacktickCols[0], tagBacktickCols[1] + 1);
      assert.match(
        tagSlice,
        /^`json:"[^"`\\,\r\n]+(,omitempty)?"`$/,
        `Malformed Go json struct tag on line ${i + 1}: ${tagSlice}`
      );
    }
  }

  // Lex strings, comments, and verify balanced braces & parens
  let braceDepth = 0;
  let parenDepth = 0;
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i);
      i = nl === -1 ? code.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      assert.fail(`Unexpected block comment in Go output at index ${i}`);
    }
    if (ch === "\"") {
      i += 1;
      let closed = false;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "\n") {
          assert.fail(`Unterminated Go double-quoted string before newline at index ${i}`);
        }
        if (code[i] === "\"") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      assert.equal(closed, true, "Unterminated Go string literal at EOF");
      continue;
    }
    if (ch === "`") {
      i += 1;
      let closed = false;
      while (i < code.length) {
        if (code[i] === "\n") {
          assert.fail(`Newline inside Go backtick struct tag at index ${i}`);
        }
        if (code[i] === "`") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      assert.equal(closed, true, "Unterminated Go backtick literal at EOF");
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      assert.ok(braceDepth >= 0, `Negative Go brace depth at index ${i}`);
    } else if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      assert.ok(parenDepth >= 0, `Negative Go paren depth at index ${i}`);
    }
    i += 1;
  }
  assert.equal(braceDepth, 0, "Unbalanced Go braces");
  assert.equal(parenDepth, 0, "Unbalanced Go parentheses");
  assert.equal(/^\s*func\s+init\s*\(/m.test(code), false, "Injected Go init() detected");
}

function buildDeepObject(depth: number, leaf: unknown = "leaf"): Record<string, unknown> {
  let curr: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    curr = { [`level_${i}`]: curr };
  }
  return curr as Record<string, unknown>;
}

function buildDeepSchema(depth: number): JsonSchema {
  let curr: JsonSchema = { type: "string" };
  for (let i = 0; i < depth; i++) {
    curr = {
      type: "object",
      required: [`n${i}`],
      properties: { [`n${i}`]: curr }
    };
  }
  return curr;
}

// ============================================================================
// PART A: src/core/client-codegen.ts
// ============================================================================

test("client-codegen: ts-fetch resists template-literal, JSDoc, unicode, and identifier breakout (strict tsc --noEmit)", async () => {
  const hostileContract = makeContract(
    [
      makeHttpInvariant({
        id: "ts-breakout-1 */ ; process.exit(1); /* \r\n\u2028\u2029\0",
        description: "Desc ${process.exit(1)} */; throw new Error('pwn'); /* *\0/ \u2028export const PWN=1;\u2029 `backtick`",
        input: {
          method: "POST",
          path: "/v1/${process.exit(1)}/items*/;pwn()/*?safe=${process.exit(1)}&weird\"key'=val\r\n\u2028\u2029",
          query: {
            "q-key\"; process.exit(1); //": "val`${process.exit(1)}`\u2028\u2029\0"
          },
          headers: {
            "X-Custom-Header": "val\"; process.exit(1); // ${process.exit(1)} */ \r\n\u2028\u2029\0"
          },
          body: {
            "normalKey": "ok",
            "weird\"; process.exit(1); //": "value",
            "${process.exit(1)}": 42,
            "line\nbreak\r\t\"quote'backtick`*/": true
          }
        },
        expected: {
          status: [200, 201],
          jsonSchema: {
            type: "object",
            required: ["status", "hostile\"; /*"],
            properties: {
              status: {
                type: "string",
                enum: [
                  "${process.exit(1)}",
                  "\" | (process.exit(1) as any) | \"",
                  "*/; process.exit(1); /*",
                  "line1\nline2\u2028line3\u2029\0end"
                ]
              },
              "hostile\"; /*": {
                type: "string",
                const: "`${process.exit(1)}`\r\n\u2028\u2029"
              },
              default: { type: "number" },
              class: { type: "boolean" },
              delete: { type: ["string", "null"] }
            }
          }
        }
      }),
      makeHttpInvariant({
        id: "class",
        description: "Reserved word method collision",
        input: { method: "GET", path: "/constructor" },
        expected: { status: 204 }
      }),
      makeHttpInvariant({
        id: "dup-route",
        description: "Duplicate route collision",
        input: { method: "GET", path: "/constructor" },
        expected: { status: 200, headers: { "Content-Type": "text/plain" }, bodyContains: "ok" }
      })
    ],
    {
      name: "Hostile */; process.exit(1); /* ${1+1}\r\n\u2028\u2029",
      source: "https://api.example.test/v1"
    }
  );

  const res = exportClientCode(hostileContract, {
    format: "ts-fetch",
    title: "Title */; export const EVIL = 1; /* \r\n\u2028\u2029",
    className: "123 class {}; export const PWN = 1; //",
    includeSkippedComments: true
  });

  assert.equal(res.exportedCount, 3);
  assert.equal(res.content.includes("\0"), false, "ts-fetch output must contain zero NUL bytes");
  assert.equal(res.content.includes("\u2028"), false, "ts-fetch output must contain zero raw U+2028");
  assert.equal(res.content.includes("\u2029"), false, "ts-fetch output must contain zero raw U+2029");
  assert.equal(/^\s*export const PWN\b/m.test(res.content), false, "Injected export statement detected");
  assert.equal(/^\s*export const EVIL\b/m.test(res.content), false, "Injected EVIL export detected");

  await withTempDir("vibecode-adv25-ts-", async (dir) => {
    assertStrictTscPasses(dir, res.content, "hostile-client.ts");
  });
});

test("client-codegen: python resists triple-quote, newline/indentation, comment, and reserved-word breakout", async () => {
  const hostileContract = makeContract([
    makeHttpInvariant({
      id: "py-breakout \"\"\"\nimport os\nos.system('pwn')\n\"\"\"",
      description: "Desc \"\"\"\n    import subprocess\n    raise SystemExit(1)\n\"\"\" # comment\r\nimport sys\u2028\u2029\0",
      input: {
        method: "POST",
        path: "/v1/\"\"\"/items?safe=\"\"\"\nimport os&def=1",
        query: {
          "class": "val\"\"\"\nimport os\n\"\"\"",
          "k\nimport os": "v\r\n\u2028\u2029\0"
        },
        headers: {
          "X-Hostile": "val\"\"\" \r\n    import os\n    os.system('x') \u2028\u2029\0"
        },
        body: {
          "\"\"\"\nimport os\n\"\"\"": "x",
          "def": "y",
          "class": 1,
          "None": true
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["status", "class"],
          properties: {
            status: {
              type: "string",
              enum: [
                "\"\"\"\nimport os\n\"\"\"",
                "a'\"\\b\r\n\t\u2028\u2029\0"
              ]
            },
            class: {
              type: "string",
              const: "\"\"\" + str(__import__('os').system('id')) + \"\"\""
            },
            "bad-key\"'\\\n\r": { type: "integer" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "def",
      description: "Reserved Python keywords",
      input: { method: "GET", path: "/lambda/async/await/None/True/False" },
      expected: { status: 204 }
    })
  ]);

  const res = exportClientCode(hostileContract, {
    format: "python",
    title: "Title\nimport os\nos.system('pwn')\r\n\"\"\"",
    className: "None",
    includeSkippedComments: true
  });

  assert.equal(res.exportedCount, 2);
  assert.equal(res.className, "NoneClient");
  assert.equal(/^\s*import os\b/m.test(res.content), false, "Injected Python import os detected");
  assert.equal(/^\s*import subprocess\b/m.test(res.content), false, "Injected Python import subprocess detected");

  await withTempDir("vibecode-adv25-py-", async (dir) => {
    assertPythonSyntaxAndImportSafe(dir, res.content, "hostile_client.py");
  });
});

test("client-codegen: go resists backtick, struct-tag quote/newline, comment, and keyword breakout", () => {
  const hostileContract = makeContract([
    makeHttpInvariant({
      id: "go-breakout `json:\"x\"`\nfunc init() { panic(1) } */ \r\n\u2028\u2029\0",
      description: "Go desc */\r\nfunc init() { panic(1) }\u2028\u2029\0 `backtick` \"quote\"",
      input: {
        method: "POST",
        path: "/v1/func/type/struct/interface/map/chan/go",
        query: {
          "k\"`\\\n": "v\"`\\\r\n\u2028\u2029\0"
        },
        headers: {
          "X-Go-Test": "v\"`\\\r\nfunc init(){}\u2028\u2029\0"
        },
        body: {
          "a`json:\"pwn\"`\nfunc init(){}": "x",
          "b\",omitempty` // pwn": 1,
          "c\\d,e\"f`g": true,
          "type": "kw",
          "func": "kw2",
          "---": "non-ascii-1",
          "+++": "non-ascii-2"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["safe", "tag`break\"\\,\r\n\u2028\u2029\0"],
          properties: {
            safe: { type: "string" },
            "tag`break\"\\,\r\n\u2028\u2029\0": { type: "string" },
            "`\"\\,": { type: "integer" }
          }
        }
      }
    }),
    makeHttpInvariant({
      id: "go-reserved",
      description: "Reserved Go keywords",
      input: { method: "GET", path: "/package/import/select/defer" },
      expected: { status: 204 }
    })
  ]);

  for (const hostilePkg of ["func", "main", "package", "123\nimport \"os\"", "a`b\"c\r\nfunc init(){}"]) {
    const res = exportClientCode(hostileContract, {
      format: "go",
      title: "Go Title\r\nfunc init() { panic(1) } */",
      className: "ApiError",
      packageName: hostilePkg,
      includeSkippedComments: true
    });
    assert.equal(res.exportedCount, 2);
    assert.ok(res.packageName && /^[a-z][a-z0-9]*$/.test(res.packageName), `Invalid Go packageName: ${res.packageName}`);
    assert.notEqual(res.packageName, "func");
    assert.notEqual(res.packageName, "main");
    assert.notEqual(res.packageName, "package");
    assertGoSourceSafe(res.content, res.packageName);
  }
});

test("client-codegen: baseline secret redaction across ts-fetch, python, go, and formatPrettyClientExport", () => {
  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "sec-inv",
        description:
          "Desc ~/.vibecode-vault/holdouts.json Bearer DESC_BEARER_1 Basic REVTQ19CQVNJQ18y Token DESC_TOK_3 ApiKey DESC_APIKEY_4 Digest DESC_DIGEST_OPAQUE_5 https://alice:DESC_PASS_6@evil.test/cb?api_key=DESC_Q_7#access_token=DESC_HASH_8 https://DESC_USERONLY_9@evil.test/u",
        input: {
          method: "POST",
          path: "https://bob:PATH_PASS_10@api.example.test/v1/proxy/https://svc:RELPATH_PASS_11@inner.test/ep?api_key=Q_KEY_12&token=Q_TOK_13&password=Q_PASS_14&x-csrf-token=Q_CSRF_15&xsrf_token=Q_XSRF_16&safe=ok#id_token=PATH_HASH_17",
          query: {
            access_token: "Q_ACCESS_18",
            secret: "Q_SECRET_19",
            jwt: "Q_JWT_20",
            "x-xsrf-token": "Q_XSRF_21",
            auth_val: "Bearer Q_BEARER_22",
            vault_q: "~/.vibecode-vault/q.json",
            page: 2
          },
          headers: {
            Authorization: "Bearer HDR_BEARER_23",
            "Proxy-Authorization": "Basic SEFSX0JBU0lDXzI0",
            Cookie: "sid=HDR_COOKIE_25",
            "Set-Cookie": "sid=HDR_SETCOOKIE_26",
            "X-API-Key": "HDR_APIKEY_27",
            "X-CSRF-Token": "HDR_CSRF_28",
            "X-XSRF-Token": "HDR_XSRF_29",
            "XSRF-Token": "HDR_XSRF2_30",
            "X-Inline-Scheme": "Token HDR_SCHEME_TOK_31",
            "X-Inline-Mid": "prefix ApiKey HDR_MID_APIKEY_32 and https://u:HDR_URL_PASS_33@h.test/x#HDR_URL_HASH_34",
            "X-Vault": "C:\\Users\\admin\\.vibecode-vault\\keys.json",
            "X-Safe": "keep-safe-header"
          },
          body: {
            password: "BODY_PASS_35",
            access_token: "BODY_ACCESS_36",
            jwt: "BODY_JWT_37",
            apiKey: "BODY_APIKEY_38",
            safeField: "visible"
          }
        },
        expected: {
          status: 200,
          jsonSchema: {
            type: "object",
            properties: {
              password: {
                type: "string",
                example: "SCH_EX_PASS_39",
                examples: ["SCH_EXS_PASS_40"],
                default: "SCH_DEF_PASS_41",
                const: "SCH_CONST_PASS_42",
                enum: ["SCH_ENUM_PASS_43"]
              },
              apiKey: {
                type: "string",
                example: "SCH_EX_APIKEY_44",
                examples: ["SCH_EXS_APIKEY_45"],
                const: "SCH_CONST_APIKEY_46",
                enum: ["SCH_ENUM_APIKEY_47"]
              },
              access_token: {
                type: "string",
                default: "SCH_DEF_TOK_48",
                const: "SCH_CONST_TOK_49"
              },
              jwt: {
                type: "string",
                enum: ["SCH_ENUM_JWT_50"]
              },
              nonSecretWithExample: {
                type: "string",
                example: "NONSEC_EX_51",
                examples: ["NONSEC_EXS_52"],
                default: "NONSEC_DEF_53",
                const: "https://u:NONSEC_CONST_PASS_54@evil.test/x?token=NONSEC_CONST_Q_55#NONSEC_CONST_HASH_56"
              }
            }
          }
        }
      })
    ],
    {
      name: "Vault ~/.vibecode-vault/c.json Bearer TITLE_BEARER_57",
      source: "https://root:SRC_PASS_58@api.example.test/base?token=SRC_Q_59#SRC_HASH_60"
    }
  );

  const SENTINELS = [
    ".vibecode-vault",
    "DESC_BEARER_1",
    "REVTQ19CQVNJQ18y",
    "DESC_TOK_3",
    "DESC_APIKEY_4",
    "DESC_DIGEST_OPAQUE_5",
    "DESC_PASS_6",
    "DESC_Q_7",
    "DESC_HASH_8",
    "DESC_USERONLY_9",
    "PATH_PASS_10",
    "RELPATH_PASS_11",
    "Q_KEY_12",
    "Q_TOK_13",
    "Q_PASS_14",
    "Q_CSRF_15",
    "Q_XSRF_16",
    "PATH_HASH_17",
    "Q_ACCESS_18",
    "Q_SECRET_19",
    "Q_JWT_20",
    "Q_XSRF_21",
    "Q_BEARER_22",
    "HDR_BEARER_23",
    "SEFSX0JBU0lDXzI0",
    "HDR_COOKIE_25",
    "HDR_SETCOOKIE_26",
    "HDR_APIKEY_27",
    "HDR_CSRF_28",
    "HDR_XSRF_29",
    "HDR_XSRF2_30",
    "HDR_SCHEME_TOK_31",
    "HDR_MID_APIKEY_32",
    "HDR_URL_PASS_33",
    "HDR_URL_HASH_34",
    "BODY_PASS_35",
    "BODY_ACCESS_36",
    "BODY_JWT_37",
    "BODY_APIKEY_38",
    "SCH_EX_PASS_39",
    "SCH_EXS_PASS_40",
    "SCH_DEF_PASS_41",
    "SCH_CONST_PASS_42",
    "SCH_ENUM_PASS_43",
    "SCH_EX_APIKEY_44",
    "SCH_EXS_APIKEY_45",
    "SCH_CONST_APIKEY_46",
    "SCH_ENUM_APIKEY_47",
    "SCH_DEF_TOK_48",
    "SCH_CONST_TOK_49",
    "SCH_ENUM_JWT_50",
    "NONSEC_EX_51",
    "NONSEC_EXS_52",
    "NONSEC_DEF_53",
    "NONSEC_CONST_PASS_54",
    "NONSEC_CONST_Q_55",
    "NONSEC_CONST_HASH_56",
    "TITLE_BEARER_57",
    "SRC_PASS_58",
    "SRC_Q_59",
    "SRC_HASH_60"
  ];

  for (const format of ["ts-fetch", "python", "go"] as const satisfies readonly ClientExportFormat[]) {
    const res = exportClientCode(contract, {
      format,
      baseUrl: "https://optuser:OPT_BASE_PASS@api.example.test/api?api_key=OPT_BASE_Q#OPT_BASE_HASH"
    });
    assert.equal(res.exportedCount, 1);
    assert.equal(res.baseUrl, "https://api.example.test/api");
    const pretty = formatPrettyClientExport(res, "~/.vibecode-vault/out.ts", false);

    for (const secret of [...SENTINELS, "OPT_BASE_PASS", "OPT_BASE_Q", "OPT_BASE_HASH"]) {
      assert.equal(res.content.includes(secret), false, `Secret "${secret}" leaked in ${format} content`);
      assert.equal(pretty.includes(secret), false, `Secret "${secret}" leaked in ${format} pretty output`);
    }
    assert.equal(res.content.includes("X-Safe"), true, `Non-sensitive header X-Safe should be preserved in ${format}`);
    assert.equal(res.content.includes("keep-safe-header"), true);
    assert.equal(res.content.includes("safe"), true);
  }

  // Also test username-only baseUrl (tok@host) and crafted hostile ExportClientResult in formatPrettyClientExport
  const tokRes = exportClientCode(contract, {
    format: "ts-fetch",
    baseUrl: "https://ghp_USERNAME_ONLY_SECRET@api.example.test"
  });
  assert.equal(tokRes.baseUrl, "https://api.example.test");
  assert.equal(tokRes.content.includes("ghp_USERNAME_ONLY_SECRET"), false);

  const hostilePretty = formatPrettyClientExport(
    {
      ...tokRes,
      baseUrl: "https://u:CRAFTED_PASS@api.example.test/x?token=CRAFTED_Q#CRAFTED_HASH",
      warnings: ["Warn Bearer CRAFTED_BEARER ~/.vibecode-vault/w.json \x1b[31mRED\r\nINJECTED"],
      methodNames: ["getOk\r\n\u2028\u2029\x1b[31m"]
    },
    "C:\\Users\\admin\\.vibecode-vault\\secret.ts\r\nINJECTED_LINE",
    false
  );
  for (const s of ["CRAFTED_PASS", "CRAFTED_Q", "CRAFTED_HASH", "CRAFTED_BEARER", ".vibecode-vault", "\x1b[31m", "\u2028", "\u2029"]) {
    assert.equal(hostilePretty.includes(s), false, `formatPrettyClientExport leaked "${s}"`);
  }
});

test("client-codegen: holdout invisibility across content, methodNames, counts, warnings, and pretty output", () => {
  const HOLDOUT_SENTINELS = [
    "holdout-secret-admin",
    "holdout-bad-method",
    "holdout-cli-hidden",
    "/internal/holdout-vault",
    "HOLDOUT_DESC_MARKER_771",
    "HOLDOUT_PROP_MARKER_772"
  ];

  const visibleOnly = makeContract([
    makeHttpInvariant({
      id: "public-users",
      description: "List public users",
      input: { method: "GET", path: "/users" },
      expected: { status: 200, jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } } }
    }),
    {
      id: "public-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Public CLI check",
      tags: [],
      input: { command: "echo hi" },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const withHoldouts = makeContract([
    // Place colliding holdout route BEFORE public-users to verify zero numbering-oracle leak (must still be getUsers, not getUsers2)
    makeHttpInvariant({
      id: "holdout-secret-admin",
      holdout: true,
      description: "HOLDOUT_DESC_MARKER_771",
      input: { method: "GET", path: "/users" },
      expected: {
        status: 200,
        jsonSchema: { type: "object", properties: { HOLDOUT_PROP_MARKER_772: { type: "string" } } }
      }
    }),
    makeHttpInvariant({
      id: "holdout-bad-method",
      holdout: true,
      description: "Holdout with unsupported HTTP method should not warn or increment skippedCount",
      input: { method: "BREW", path: "/internal/holdout-vault" },
      expected: { status: 418 }
    }),
    {
      id: "holdout-cli-hidden",
      holdout: true,
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Holdout CLI",
      tags: [],
      input: { command: "secret" },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    ...visibleOnly.invariants
  ]);

  for (const format of ["ts-fetch", "python", "go"] as const) {
    const clean = exportClientCode(visibleOnly, { format, includeSkippedComments: true });
    const mixed = exportClientCode(withHoldouts, { format, includeSkippedComments: true });

    // Byte-for-byte identical output proves zero count, naming, warning, or comment side-channel!
    assert.equal(mixed.content, clean.content, `Holdout changed generated ${format} content`);
    assert.deepEqual(mixed.methodNames, clean.methodNames, `Holdout changed ${format} methodNames`);
    assert.equal(mixed.exportedCount, clean.exportedCount);
    assert.equal(mixed.skippedCount, clean.skippedCount);
    assert.deepEqual(mixed.warnings, clean.warnings);

    const pretty = formatPrettyClientExport(mixed, undefined, false);
    for (const sentinel of HOLDOUT_SENTINELS) {
      assert.equal(mixed.content.includes(sentinel), false, `Holdout "${sentinel}" leaked in ${format} content`);
      assert.equal(pretty.includes(sentinel), false, `Holdout "${sentinel}" leaked in ${format} pretty`);
      assert.equal(mixed.warnings.join("\n").includes(sentinel), false);
    }
  }

  // Holdout-only contract must look identical to empty contract
  const empty = makeContract([]);
  const holdoutOnly = makeContract([
    makeHttpInvariant({
      id: "only-holdout",
      holdout: true,
      input: { method: "GET", path: "/secret" },
      expected: { status: 200 }
    })
  ]);
  for (const format of ["ts-fetch", "python", "go"] as const) {
    const emptyRes = exportClientCode(empty, { format, includeSkippedComments: true });
    const hoRes = exportClientCode(holdoutOnly, { format, includeSkippedComments: true });
    assert.equal(hoRes.content, emptyRes.content);
    assert.equal(hoRes.exportedCount, 0);
    assert.equal(hoRes.skippedCount, 0);
    assert.deepEqual(hoRes.warnings, emptyRes.warnings);
  }
});

test("client-codegen: prototype pollution, circular schemas/bodies/$ref, and deep/wide DoS bounds", async () => {
  // Build prototype-pollution objects via JSON.parse so "__proto__" is a real own enumerable property
  const pollutedBody = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"polluted":true},"ok":"yes"}'
  ) as Record<string, unknown>;
  const pollutedHeaders = JSON.parse(
    '{"__proto__":"evil","constructor":"evil","prototype":"evil","X-Clean":"ok"}'
  ) as Record<string, string>;
  const pollutedQuery = JSON.parse(
    '{"__proto__":"evil","constructor":"evil","prototype":"evil","safe":"1"}'
  ) as Record<string, string>;
  const pollutedSchema = JSON.parse(
    '{"type":"object","__proto__":{"polluted":true},"required":["__proto__","constructor","prototype","ok"],"properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"string"},"ok":{"type":"string"}}}'
  ) as JsonSchema;

  // Circular schema & circular body & circular $ref
  const circularSchema: JsonSchema = { type: "object", properties: { name: { type: "string" } } };
  circularSchema.properties!.self = circularSchema;

  const circularRefSchema: JsonSchema = {
    $defs: {
      Node: {
        type: "object",
        properties: {
          id: { type: "string" },
          next: { $ref: "#/$defs/Node" }
        }
      }
    },
    $ref: "#/$defs/Node"
  };

  const circularBody: Record<string, unknown> = { label: "loop" };
  circularBody.self = circularBody;

  // Deep (>20) schema & body + wide (>128) properties
  const deepSchema = buildDeepSchema(28);
  const deepBody = buildDeepObject(28);
  const wideProps: Record<string, JsonSchema> = {};
  for (let i = 0; i < 180; i++) {
    wideProps[`field_${i}`] = { type: "string" };
  }

  const contract = makeContract([
    makeHttpInvariant({
      id: "proto-pollute",
      input: {
        method: "POST",
        path: "/v1/proto?__proto__=evil&constructor=evil&prototype=evil&safe=1",
        headers: pollutedHeaders,
        query: pollutedQuery,
        body: pollutedBody
      },
      expected: { status: 200, jsonSchema: pollutedSchema }
    }),
    makeHttpInvariant({
      id: "circular-and-deep",
      input: { method: "POST", path: "/v1/circular", body: circularBody },
      expected: { status: 200, jsonSchema: circularSchema }
    }),
    makeHttpInvariant({
      id: "circular-ref",
      input: { method: "POST", path: "/v1/ref", body: deepBody },
      expected: { status: 200, jsonSchema: circularRefSchema }
    }),
    makeHttpInvariant({
      id: "deep-and-wide",
      input: { method: "GET", path: "/v1/wide" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            deep: deepSchema,
            ...wideProps
          }
        }
      }
    })
  ]);

  await withTempDir("vibecode-adv25-dos-", async (dir) => {
    const tsRes = exportClientCode(contract, { format: "ts-fetch" });
    assertObjectPrototypeClean("client-codegen ts-fetch");
    assertStrictTscPasses(dir, tsRes.content, "dos-client.ts");
    // Property cap MAX_SCHEMA_PROPERTIES = 128 must bound wide schema output
    assert.equal(tsRes.content.includes("field_179"), false, "MAX_SCHEMA_PROPERTIES cap should truncate >128 properties");

    const pyRes = exportClientCode(contract, { format: "python" });
    assertObjectPrototypeClean("client-codegen python");
    assertPythonSyntaxAndImportSafe(dir, pyRes.content, "dos_client.py");

    const goRes = exportClientCode(contract, { format: "go" });
    assertObjectPrototypeClean("client-codegen go");
    assertGoSourceSafe(goRes.content, goRes.packageName!);
  });
});

test("client-codegen: writeClientCode rejects NUL/empty/directory/invalid paths & writes atomically", async () => {
  const contract = makeContract([makeHttpInvariant({ id: "ping" })]);

  // Invalid contract / format
  assert.throws(
    () => exportClientCode(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportClientCode(contract, { format: "rust" as unknown as ClientExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  // Invalid outPath
  for (const badPath of ["", "   ", "client\0.ts", null as unknown as string, undefined as unknown as string]) {
    assert.throws(
      () => writeClientCode(contract, badPath),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  await withTempDir("vibecode-adv25-write-client-", (dir) => {
    // Existing directory rejected cleanly before creating temp files
    assert.throws(
      () => writeClientCode(contract, dir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.deepEqual(fs.readdirSync(dir), [], "No temp files should be left in rejected directory");

    // Atomic write into nested nonexistent directory succeeds cleanly with zero leftover .tmp files
    const outFile = path.join(dir, "nested", "sdk", "client.ts");
    const res = writeClientCode(contract, outFile, { format: "ts-fetch" });
    assert.equal(res.outPath, path.resolve(outFile));
    assert.equal(fs.readFileSync(outFile, "utf8"), res.content);
    const parentFiles = fs.readdirSync(path.dirname(outFile));
    assert.deepEqual(parentFiles, ["client.ts"]);
  });
});

// ----------------------------------------------------------------------------
// PART A [BUG-PROBE] TESTS — Real vulnerabilities/bugs in src/core/client-codegen.ts
// ----------------------------------------------------------------------------

test("client-codegen [BUG-PROBE C1]: sanitizeJsonValue does not parse stringified JSON in jsonSchema const/enum, leaking secrets into TS & Python", () => {
  // BUG-PROBE C1 (HIGH — Secret Leakage):
  // File: src/core/client-codegen.ts, sanitizeJsonValue() line 438
  // Root cause: Unlike har-export.ts (lines 318-334), client-codegen.ts's sanitizeJsonValue()
  //   only runs sanitizeText(value) on string values and never parses stringified JSON objects/arrays.
  //   When a non-secret jsonSchema property has `const` or `enum` containing stringified JSON with
  //   secret fields (`password`, `access_token`, `jwt`, `apiKey`), the raw secrets are emitted
  //   verbatim into generated TypeScript literal types and Python Literal[...] types.
  // Minimal fix: In sanitizeJsonValue(), when `typeof value === "string"` and `depth < MAX_BODY_DEPTH`,
  //   if trimmed value is `{...}` or `[...]`, JSON.parse -> sanitizeJsonValue(parsed, depth + 1, seen)
  //   -> JSON.stringify before falling back to sanitizeText(value).
  const contract = makeContract([
    makeHttpInvariant({
      id: "stringified-json-const-enum",
      input: { method: "GET", path: "/v1/audit" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            constPayload: {
              type: "string",
              const: '{"password":"LEAKED_STR_JSON_PASS_C1","access_token":"LEAKED_STR_JSON_TOK_C1"}'
            },
            enumPayload: {
              type: "string",
              enum: ['{"jwt":"LEAKED_STR_JSON_JWT_C1","apiKey":"LEAKED_STR_JSON_KEY_C1"}']
            }
          }
        }
      }
    })
  ]);

  const tsRes = exportClientCode(contract, { format: "ts-fetch" });
  const pyRes = exportClientCode(contract, { format: "python" });

  // Current buggy behavior: all 4 stringified JSON secrets leak verbatim in TS and Python
  assert.equal(tsRes.content.includes("LEAKED_STR_JSON_PASS_C1"), true);
  assert.equal(tsRes.content.includes("LEAKED_STR_JSON_TOK_C1"), true);
  assert.equal(tsRes.content.includes("LEAKED_STR_JSON_JWT_C1"), true);
  assert.equal(tsRes.content.includes("LEAKED_STR_JSON_KEY_C1"), true);
  assert.equal(pyRes.content.includes("LEAKED_STR_JSON_PASS_C1"), true);
  assert.equal(pyRes.content.includes("LEAKED_STR_JSON_JWT_C1"), true);
});

test("client-codegen [BUG-PROBE C2]: $ref to $defs/definitions bypasses inSecretField redaction of const/enum in TS & Python", () => {
  // BUG-PROBE C2 (HIGH — Secret Leakage via $ref):
  // File: src/core/client-codegen.ts, sanitizeSchemaNode() lines 558-566 (specifically line 562)
  //   and schemaToTsType() lines 1104-1110 / schemaToPyType() lines 1620-1626.
  // Root cause: sanitizeSchemaNode() always sanitizes `$defs`/`definitions` entries with
  //   `inSecretField = false` (never checking isSecretFieldName(defKey) and never suppressing
  //   `$ref` resolution when a secret property references a definition). During codegen,
  //   `properties.apiKey: { $ref: "#/$defs/ApiKey" }` and `properties.token: { $ref: "#/$defs/Opaque" }`
  //   resolve the unsanitized `const`/`enum` and emit raw secret literals into TS and Python!
  // Minimal fix: In sanitizeSchemaNode(), pass `isSecretFieldName(defKey)` for `$defs`/`definitions`
  //   entries AND when `inSecretField` is true, drop `$ref` (or propagate `inSecretField` through
  //   resolveLocalRef so `const`/`enum` are suppressed on secret target properties).
  const contract = makeContract([
    makeHttpInvariant({
      id: "ref-secret-bypass",
      input: { method: "GET", path: "/v1/creds" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          $defs: {
            ApiKey: { type: "string", const: "LEAKED_DEF_APIKEY_C2" },
            OpaqueVal: { type: "string", enum: ["LEAKED_DEF_ENUM_TOK_C2"] }
          },
          properties: {
            apiKey: { $ref: "#/$defs/ApiKey" },
            token: { $ref: "#/$defs/OpaqueVal" }
          }
        }
      }
    })
  ]);

  const tsRes = exportClientCode(contract, { format: "ts-fetch" });
  const pyRes = exportClientCode(contract, { format: "python" });

  // Current buggy behavior: both $defs secrets leak verbatim as literal types in TS and Python
  assert.equal(tsRes.content.includes("LEAKED_DEF_APIKEY_C2"), true);
  assert.equal(tsRes.content.includes("LEAKED_DEF_ENUM_TOK_C2"), true);
  assert.equal(pyRes.content.includes("LEAKED_DEF_APIKEY_C2"), true);
  assert.equal(pyRes.content.includes("LEAKED_DEF_ENUM_TOK_C2"), true);
});

test("client-codegen [BUG-PROBE C3]: sanitizeHeaders checks isForbiddenKey before stripping whitespace/control chars, emitting __proto__/constructor/prototype", () => {
  // BUG-PROBE C3 (MEDIUM — Prototype-Pollution Header Key Bypass):
  // File: src/core/client-codegen.ts, sanitizeHeaders() lines 377-381.
  // Root cause: `isForbiddenKey(rawKey)` runs BEFORE `rawKey.replace(/[\r\n\0\x00-\x1f\x7f]+/g, "").trim()`.
  //   Whitespace- or control-char-padded keys (`" __proto__ "`, `"\0constructor\n"`, `" prototype\r"`)
  //   bypass the forbidden-key check, normalize to `"__proto__"`, `"constructor"`, `"prototype"`,
  //   pass `HEADER_NAME_TOKEN_RE`, and are emitted verbatim into `defaultHeaders` across TS, Python, and Go.
  // Minimal fix: Re-check `if (isForbiddenKey(cleanKey) || isForbiddenKey(cleanKey.toLowerCase())) continue;`
  //   after stripping control characters and trimming.
  const contract = makeContract([
    makeHttpInvariant({
      id: "padded-proto-headers",
      input: {
        method: "GET",
        path: "/v1/items",
        headers: {
          " __proto__ ": "pwn-proto",
          "\0constructor\n": "pwn-ctor",
          " prototype\r": "pwn-prototype"
        }
      },
      expected: { status: 200 }
    })
  ]);

  for (const format of ["ts-fetch", "python", "go"] as const) {
    const res = exportClientCode(contract, { format });
    // Current buggy behavior: normalized forbidden keys are emitted into default headers
    assert.equal(res.content.includes("\"__proto__\": \"pwn-proto\""), true, `Expected C3 probe in ${format}`);
    assert.equal(res.content.includes("\"constructor\": \"pwn-ctor\""), true, `Expected C3 probe in ${format}`);
    assert.equal(res.content.includes("\"prototype\": \"pwn-prototype\""), true, `Expected C3 probe in ${format}`);
  }
});

test("client-codegen [BUG-PROBE C4]: unsanitized object/schema property keys leak credentials, Bearer tokens, vault paths, and NUL bytes", () => {
  // BUG-PROBE C4 (MEDIUM — Secret & Vault-Path Leakage via Property Keys):
  // File: src/core/client-codegen.ts, sanitizeSchemaNode() line 516, sanitizeJsonValue() lines 449-462,
  //   and inferSchemaFromValue() lines 600-610.
  // Root cause:
  //   1. sanitizeSchemaNode() only calls redactVaultPaths(propKey).replace(/\0/g, ""), NOT sanitizeText(propKey),
  //      leaving URL credentials and Bearer tokens inside jsonSchema.properties keys unredacted.
  //   2. sanitizeJsonValue() and inferSchemaFromValue() do not sanitize object keys at all, leaking
  //      vault paths (~/.vibecode-vault/...), URL creds, Bearer tokens, and even NUL escapes from
  //      input.body / expected.jsonSubset / expected.bodyExact keys into TS and Python outputs.
  // Minimal fix: Sanitize keys with `sanitizeText(key).replace(/\0/g, "")` (and re-check isForbiddenKey)
  //   in sanitizeSchemaNode(), sanitizeJsonValue(), and inferSchemaFromValue().
  const contract = makeContract([
    makeHttpInvariant({
      id: "secret-prop-keys",
      input: {
        method: "POST",
        path: "/v1/keys",
        body: {
          "~/.vibecode-vault/body_key.json": "x",
          "https://admin:BODY_KEY_PASS_C4@evil.test/x": "y",
          "Bearer BODY_KEY_BEARER_C4": "z"
        }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            "https://admin:SCHEMA_KEY_PASS_C4@evil.test/x": { type: "string" },
            "Bearer SCHEMA_KEY_BEARER_C4": { type: "string" }
          }
        }
      }
    })
  ]);

  const tsRes = exportClientCode(contract, { format: "ts-fetch" });
  const pyRes = exportClientCode(contract, { format: "python" });

  // Current buggy behavior: secrets and vault paths inside keys leak verbatim in TS and Python
  assert.equal(tsRes.content.includes(".vibecode-vault/body_key.json"), true);
  assert.equal(tsRes.content.includes("BODY_KEY_PASS_C4"), true);
  assert.equal(tsRes.content.includes("BODY_KEY_BEARER_C4"), true);
  assert.equal(tsRes.content.includes("SCHEMA_KEY_PASS_C4"), true);
  assert.equal(tsRes.content.includes("SCHEMA_KEY_BEARER_C4"), true);
  assert.equal(pyRes.content.includes(".vibecode-vault/body_key.json"), true);
  assert.equal(pyRes.content.includes("SCHEMA_KEY_PASS_C4"), true);
});

test("client-codegen [BUG-PROBE C5]: sanitizeUrlInText leaks sensitive query params and multi-@ password credentials on malformed URLs", () => {
  // BUG-PROBE C5 (MEDIUM — Secret Leakage on Malformed URLs):
  // File: src/core/client-codegen.ts, URL_BASIC_AUTH_RE line 64 and sanitizeUrlInText() lines 182-204.
  // Root cause:
  //   1. When `new URL(withoutAuth)` throws (e.g. invalid bracketed host), the `catch` fallback only
  //      strips `#hash`, leaving sensitive query params (`api_key=...`, `token=...`) verbatim.
  //   2. `URL_BASIC_AUTH_RE` uses `([^/\s@"'`<>]+)@`, which stops at the first `@`; even though
  //      sanitizeText runs URL_BASIC_AUTH_RE twice (inside sanitizeUrlInText and again at line 210),
  //      a malformed URL with 2+ `@` inside the password (`https://u:a@b@PASS_AT2_C5@[bad-host/api`)
  //      only strips `u:a@` and `b@`, leaking `PASS_AT2_C5@`.
  // Minimal fix: Strip authority creds greedily up to the last `@` before `/` (`([^/\s"'`<>]+)@`),
  //   and in the `catch` fallback split at `?` and filter query params via URLSearchParams + isSensitiveQueryName().
  const contract = makeContract([
    makeHttpInvariant({
      id: "malformed-url-secrets",
      description:
        "See https://[bad-host/cb?api_key=MALFORMED_Q_KEY_C5&token=MALFORMED_Q_TOK_C5#frag",
      input: { method: "GET", path: "/v1/malformed" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            url: {
              type: "string",
              const: "https://u:a@b@PASS_AT2_C5@[bad-host/api"
            }
          }
        }
      }
    })
  ]);

  const tsRes = exportClientCode(contract, { format: "ts-fetch" });

  // Current buggy behavior: malformed URL query secrets and multi-@ password suffix leak verbatim
  assert.equal(tsRes.content.includes("MALFORMED_Q_KEY_C5"), true);
  assert.equal(tsRes.content.includes("MALFORMED_Q_TOK_C5"), true);
  assert.equal(tsRes.content.includes("PASS_AT2_C5"), true);
});

test("client-codegen [BUG-PROBE C6]: ts-fetch fails strict tsc --noEmit when className shadows TS globals (Promise/Record/URL) or collides with endpoint type alias", async () => {
  // BUG-PROBE C6 (MEDIUM — Generated TypeScript Compilation Breakage):
  // File: src/core/client-codegen.ts, TS_RESERVED_WORDS lines 71-85, sanitizeClassName() lines 697-712,
  //   and usedPascalBases line 2581.
  // Root cause:
  //   1. TS_RESERVED_WORDS omits global types used by the generated client (`Promise`, `Record`,
  //      `Omit`, `URL`, `Map`, `RequestInit`, `Response`, `Array`). Setting `className: "Promise"`
  //      or `"Record"` emits `export class Promise` / `export class Record`, shadowing the generic
  //      globals and failing strict `tsc --noEmit` (TS2315).
  //   2. `usedPascalBases` only blocks `className` itself, not `${pascalBaseName}Response` /
  //      `${pascalBaseName}Request` / `${pascalBaseName}Query`. Setting `className: "GetUsersResponse"`
  //      on an endpoint that emits `export type GetUsersResponse = void` (or array/string/unknown)
  //      fails strict `tsc --noEmit` with `TS2300: Duplicate identifier 'GetUsersResponse'`.
  // Minimal fix: Add TS/DOM globals (`Promise`, `Record`, `Omit`, `URL`, `Map`, `Set`, `Array`,
  //   `RequestInit`, `Response`, `Headers`) to TS_RESERVED_WORDS, and ensure `${pascalBaseName}Query`,
  //   `${pascalBaseName}Request`, `${pascalBaseName}Response` do not collide with `className`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "get-users",
      input: { method: "GET", path: "/users" },
      expected: { status: 204 }
    })
  ]);

  await withTempDir("vibecode-adv25-c6-", (dir) => {
    const promiseRes = exportClientCode(contract, { format: "ts-fetch", className: "Promise" });
    assert.equal(promiseRes.className, "Promise");
    const tscPromise = runStrictTsc(dir, promiseRes.content, "shadow-promise.ts");
    // Current buggy behavior: strict tsc fails because `export class Promise` shadows generic Promise<T>
    assert.notEqual(tscPromise.status, 0);
    assert.match(tscPromise.stdout + tscPromise.stderr, /TS2315|not generic|Promise/i);

    const recordRes = exportClientCode(contract, { format: "ts-fetch", className: "Record" });
    assert.equal(recordRes.className, "Record");
    const tscRecord = runStrictTsc(dir, recordRes.content, "shadow-record.ts");
    assert.notEqual(tscRecord.status, 0);
    assert.match(tscRecord.stdout + tscRecord.stderr, /TS2315|not generic|Record/i);

    const collideRes = exportClientCode(contract, { format: "ts-fetch", className: "GetUsersResponse" });
    assert.equal(collideRes.className, "GetUsersResponse");
    const tscCollide = runStrictTsc(dir, collideRes.content, "collide-response.ts");
    // Current buggy behavior: strict tsc fails with duplicate identifier GetUsersResponse
    assert.notEqual(tscCollide.status, 0);
    assert.match(tscCollide.stdout + tscCollide.stderr, /TS2300|Duplicate identifier|GetUsersResponse/i);
  });
});

test("client-codegen [BUG-PROBE C7]: INLINE_DIGEST_TOKEN_RE alternation order leaks RFC 7616 Digest response/username/nonce parameters", () => {
  // BUG-PROBE C7 (HIGH — HTTP Digest Credential Leakage):
  // File: src/core/client-codegen.ts, INLINE_DIGEST_TOKEN_RE lines 68-69.
  // Root cause: In `/\b(Digest)\s+(?:[A-Za-z0-9._~+/=:-]{6,}|[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")...)/gi`,
  //   JS regex alternation is ordered left-to-right. Because `=` is included in the first opaque-token
  //   character class `[A-Za-z0-9._~+/=:-]{6,}`, any 6+ char parameter prefix like `realm=` or `username=`
  //   matches the FIRST branch and stops before the quoted value and all subsequent parameters!
  //   Thus `Digest realm="api", response="SECRET_DIGEST_C7"` becomes `Digest [REDACTED]"api", response="SECRET_DIGEST_C7"`,
  //   leaking the Digest response hash verbatim across all 3 generated SDK formats!
  // Minimal fix: Put the key=value parameter-list branch FIRST before the opaque-token branch in
  //   INLINE_DIGEST_TOKEN_RE (and disallow `=` inside opaque tokens or match key=value pairs first).
  const contract = makeContract([
    makeHttpInvariant({
      id: "digest-auth-leak",
      description: 'Auth header: Digest realm="api", username="alice", nonce="NONCE_C7", response="LEAKED_DIGEST_RESP_C7"',
      input: {
        method: "GET",
        path: "/v1/digest",
        headers: {
          "X-Auth-Trace": 'prefix Digest username="bob", response="LEAKED_HDR_DIGEST_C7"'
        }
      },
      expected: { status: 200 }
    })
  ]);

  for (const format of ["ts-fetch", "python", "go"] as const) {
    const res = exportClientCode(contract, { format });
    // Current buggy behavior: RFC 7616 Digest response hash & nonce leak verbatim
    assert.equal(res.content.includes("LEAKED_DIGEST_RESP_C7"), true, `Expected C7 probe in ${format}`);
    assert.equal(res.content.includes("NONCE_C7"), true, `Expected C7 nonce probe in ${format}`);
    assert.equal(res.content.includes("LEAKED_HDR_DIGEST_C7"), true, `Expected C7 header probe in ${format}`);
  }
});

// ============================================================================
// PART B: src/core/har-export.ts
// ============================================================================

test("har-export: holdout zero-leakage across entries, pages, warnings, skippedCount, and pretty output", () => {
  const HOLDOUT_SENTINELS = [
    "holdout-http-admin",
    "holdout-web-secret",
    "holdout-cli-secret",
    "/internal/holdout-api",
    "/internal/holdout-page",
    "HOLDOUT_HAR_DESC_881",
    "HOLDOUT_HAR_BODY_882",
    "HOLDOUT_HAR_TITLE_883",
    "HOLDOUT_HAR_REQ_884"
  ];

  const visibleOnly = makeContract([
    makeHttpInvariant({
      id: "public-health",
      description: "Public health endpoint",
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { status: "ok" } }
    }),
    {
      id: "public-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Non-HTTP skipped invariant",
      tags: [],
      input: { command: "echo ok" },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const withHoldouts = makeContract([
    makeHttpInvariant({
      id: "holdout-http-admin",
      holdout: true,
      description: "HOLDOUT_HAR_DESC_881",
      input: { method: "POST", path: "/internal/holdout-api", body: { secret: "HOLDOUT_HAR_REQ_884" } },
      expected: { status: 200, jsonSubset: { marker: "HOLDOUT_HAR_BODY_882" } }
    }),
    {
      id: "holdout-web-secret",
      holdout: true,
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Holdout web page",
      tags: [],
      input: { urlPath: "/internal/holdout-page" },
      expected: { status: 200, titleContains: "HOLDOUT_HAR_TITLE_883" },
      tolerance: {}
    },
    {
      id: "holdout-cli-secret",
      holdout: true,
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Holdout CLI should not appear in skippedCount or log.comment",
      tags: [],
      input: { command: "secret" },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    ...visibleOnly.invariants
  ]);

  const clean = exportHarArchive(visibleOnly, { includeWebRoutes: true, includeSkippedComments: true });
  const mixed = exportHarArchive(withHoldouts, { includeWebRoutes: true, includeSkippedComments: true });

  assert.equal(mixed.content, clean.content, "Holdouts must not alter HAR output byte-for-byte");
  assert.equal(mixed.exportedCount, 1);
  assert.equal(mixed.skippedCount, 1);
  assert.deepEqual(mixed.warnings, clean.warnings);

  const pretty = formatPrettyHarExport(mixed, undefined, false);
  for (const sentinel of HOLDOUT_SENTINELS) {
    assert.equal(mixed.content.includes(sentinel), false, `Holdout "${sentinel}" leaked in HAR content`);
    assert.equal(pretty.includes(sentinel), false, `Holdout "${sentinel}" leaked in pretty HAR summary`);
  }

  // Holdout-only contract must match empty contract
  const emptyRes = exportHarArchive(makeContract([]));
  const holdoutOnlyRes = exportHarArchive(
    makeContract([
      makeHttpInvariant({
        id: "only-holdout",
        holdout: true,
        input: { method: "GET", path: "/secret" },
        expected: { status: 200 }
      })
    ])
  );
  assert.equal(holdoutOnlyRes.content, emptyRes.content);
  assert.equal(holdoutOnlyRes.exportedCount, 0);
  assert.equal(holdoutOnlyRes.skippedCount, 0);
});

test("har-export: baseline secret redaction across request & response (headers, query, JSON/form bodies, schemas, bodyExact, comments, titles, pretty)", () => {
  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "har-secrets-json",
        description:
          "Desc ~/.vibecode-vault/h.json Bearer HAR_DESC_BEARER_1 Basic SEFSX0RFU0NfQkFTSUNfMg== Token HAR_DESC_TOK_3 ApiKey HAR_DESC_APIKEY_4 Digest HAR_DESC_DIGEST_OPAQUE_5 https://u:HAR_DESC_PASS_6@evil.test/cb?api_key=HAR_DESC_Q_7#access_token=HAR_DESC_HASH_8 https://HAR_USERONLY_9@evil.test/u",
        input: {
          method: "POST",
          path: "https://alice:HAR_PATH_PASS_10@api.example.test/v1/login?api_key=HAR_Q_KEY_11&token=HAR_Q_TOK_12&password=HAR_Q_PASS_13&x-csrf-token=HAR_Q_CSRF_14&xsrf_token=HAR_Q_XSRF_15&safe=ok#id_token=HAR_PATH_HASH_16",
          query: {
            access_token: "HAR_Q_ACCESS_17",
            secret: "HAR_Q_SECRET_18",
            jwt: "HAR_Q_JWT_19",
            auth_val: "Bearer HAR_Q_BEARER_20",
            page: 1
          },
          headers: {
            Authorization: "Bearer HAR_REQ_BEARER_21",
            "Proxy-Authorization": "Basic SEFSX1JFUV9CQVNJQ18yMg==",
            Cookie: "sid=HAR_REQ_COOKIE_23",
            "Set-Cookie": "sid=HAR_REQ_SETCOOKIE_24",
            "X-API-Key": "HAR_REQ_APIKEY_25",
            "X-CSRF-Token": "HAR_REQ_CSRF_26",
            "X-XSRF-Token": "HAR_REQ_XSRF_27",
            "XSRF-Token": "HAR_REQ_XSRF2_28",
            "X-Inline-Hdr": "prefix Bearer HAR_REQ_INLINE_BEARER_29 https://u:HAR_REQ_HDR_PASS_30@h.test/x#HAR_REQ_HDR_HASH_31",
            "X-Safe-Req": "keep-req"
          },
          body: {
            password: "HAR_REQ_BODY_PASS_32",
            access_token: "HAR_REQ_BODY_ACCESS_33",
            jwt: "HAR_REQ_BODY_JWT_34",
            apiKey: "HAR_REQ_BODY_APIKEY_35",
            nestedJson: '{"password":"HAR_NESTED_PASS_36","token":"HAR_NESTED_TOK_37"}',
            vault: "C:\\Users\\admin\\.vibecode-vault\\req.json",
            redirect: "https://u:HAR_BODY_URL_PASS_38@evil.test/cb?token=HAR_BODY_URL_Q_39#HAR_BODY_URL_HASH_40",
            safe: "visible-req"
          }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": "sid=HAR_RESP_SETCOOKIE_41",
            Authorization: "Bearer HAR_RESP_BEARER_42",
            "X-API-Key": "HAR_RESP_APIKEY_43",
            "X-CSRF-Token": "HAR_RESP_CSRF_44",
            "X-XSRF-Token": "HAR_RESP_XSRF_45",
            "X-Resp-Safe": "keep-resp"
          },
          jsonSchema: {
            type: "object",
            required: ["password", "apiKey", "token", "safe"],
            properties: {
              password: {
                type: "string",
                const: "HAR_SCH_CONST_PASS_46",
                example: "HAR_SCH_EX_PASS_47",
                default: "HAR_SCH_DEF_PASS_48",
                enum: ["HAR_SCH_ENUM_PASS_49"],
                pattern: "^HAR_SCH_PAT_PASS_50$"
              },
              apiKey: { type: "string", const: "HAR_SCH_APIKEY_51" },
              token: { type: "string", default: "HAR_SCH_TOK_52" },
              safe: { type: "string", const: "visible-resp" }
            }
          }
        }
      }),
      makeHttpInvariant({
        id: "har-secrets-form-and-exact",
        input: {
          method: "POST",
          path: "/v1/form",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "user=alice&password=HAR_FORM_PASS_53&api_key=HAR_FORM_KEY_54&note=Bearer%20HAR_FORM_BEARER_55"
        },
        expected: {
          status: 200,
          headers: { "Content-Type": "application/json" },
          bodyExact: '{"password":"HAR_EXACT_PASS_56","access_token":"HAR_EXACT_TOK_57","url":"https://u:HAR_EXACT_URL_PASS_58@h.test/x#HAR_EXACT_HASH_59","ok":true}'
        }
      })
    ],
    {
      name: "HAR Title ~/.vibecode-vault/title.json Bearer HAR_TITLE_BEARER_60 https://u:HAR_TITLE_PASS_61@h.test#HAR_TITLE_HASH_62",
      source: "https://root:HAR_SRC_PASS_63@api.example.test/base?token=HAR_SRC_Q_64#HAR_SRC_HASH_65"
    }
  );

  const res = exportHarArchive(contract, {
    baseUrl: "https://opt:HAR_OPT_BASE_PASS_66@api.example.test/api?api_key=HAR_OPT_BASE_Q_67#HAR_OPT_BASE_HASH_68"
  });
  assert.equal(res.exportedCount, 2);

  const pretty = formatPrettyHarExport(res, "~/.vibecode-vault/export.har", false);

  const SENTINELS = [
    ".vibecode-vault",
    "HAR_DESC_BEARER_1",
    "SEFSX0RFU0NfQkFTSUNfMg==",
    "HAR_DESC_TOK_3",
    "HAR_DESC_APIKEY_4",
    "HAR_DESC_DIGEST_OPAQUE_5",
    "HAR_DESC_PASS_6",
    "HAR_DESC_Q_7",
    "HAR_DESC_HASH_8",
    "HAR_USERONLY_9",
    "HAR_PATH_PASS_10",
    "HAR_Q_KEY_11",
    "HAR_Q_TOK_12",
    "HAR_Q_PASS_13",
    "HAR_Q_CSRF_14",
    "HAR_Q_XSRF_15",
    "HAR_PATH_HASH_16",
    "HAR_Q_ACCESS_17",
    "HAR_Q_SECRET_18",
    "HAR_Q_JWT_19",
    "HAR_Q_BEARER_20",
    "HAR_REQ_BEARER_21",
    "SEFSX1JFUV9CQVNJQ18yMg==",
    "HAR_REQ_COOKIE_23",
    "HAR_REQ_SETCOOKIE_24",
    "HAR_REQ_APIKEY_25",
    "HAR_REQ_CSRF_26",
    "HAR_REQ_XSRF_27",
    "HAR_REQ_XSRF2_28",
    "HAR_REQ_INLINE_BEARER_29",
    "HAR_REQ_HDR_PASS_30",
    "HAR_REQ_HDR_HASH_31",
    "HAR_REQ_BODY_PASS_32",
    "HAR_REQ_BODY_ACCESS_33",
    "HAR_REQ_BODY_JWT_34",
    "HAR_REQ_BODY_APIKEY_35",
    "HAR_NESTED_PASS_36",
    "HAR_NESTED_TOK_37",
    "HAR_BODY_URL_PASS_38",
    "HAR_BODY_URL_Q_39",
    "HAR_BODY_URL_HASH_40",
    "HAR_RESP_SETCOOKIE_41",
    "HAR_RESP_BEARER_42",
    "HAR_RESP_APIKEY_43",
    "HAR_RESP_CSRF_44",
    "HAR_RESP_XSRF_45",
    "HAR_SCH_CONST_PASS_46",
    "HAR_SCH_EX_PASS_47",
    "HAR_SCH_DEF_PASS_48",
    "HAR_SCH_ENUM_PASS_49",
    "HAR_SCH_PAT_PASS_50",
    "HAR_SCH_APIKEY_51",
    "HAR_SCH_TOK_52",
    "HAR_FORM_PASS_53",
    "HAR_FORM_KEY_54",
    "HAR_FORM_BEARER_55",
    "HAR_EXACT_PASS_56",
    "HAR_EXACT_TOK_57",
    "HAR_EXACT_URL_PASS_58",
    "HAR_EXACT_HASH_59",
    "HAR_TITLE_BEARER_60",
    "HAR_TITLE_PASS_61",
    "HAR_TITLE_HASH_62",
    "HAR_SRC_PASS_63",
    "HAR_SRC_Q_64",
    "HAR_SRC_HASH_65",
    "HAR_OPT_BASE_PASS_66",
    "HAR_OPT_BASE_Q_67",
    "HAR_OPT_BASE_HASH_68"
  ];

  for (const secret of SENTINELS) {
    assert.equal(res.content.includes(secret), false, `Secret "${secret}" leaked in HAR content`);
    assert.equal(pretty.includes(secret), false, `Secret "${secret}" leaked in pretty HAR summary`);
  }

  assert.equal(res.content.includes("X-Safe-Req"), true);
  assert.equal(res.content.includes("keep-req"), true);
  assert.equal(res.content.includes("x-resp-safe"), true);
  assert.equal(res.content.includes("keep-resp"), true);
  assert.equal(res.content.includes("visible-req"), true);
  assert.equal(res.content.includes("visible-resp"), true);
});

test("har-export: control chars, CRLF, NUL, U+2028/U+2029 in headers, paths, titles, comments, and formatPrettyHarExport", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "ctrl-inv\r\n\0\u2028\u2029",
      description: "Desc\r\nInjected: yes\0\u2028\u2029\x1b[31mRED",
      input: {
        method: "GET\r\n",
        path: "/v1/ctrl\r\n\0/path?safe=val\r\n\0",
        headers: {
          "X-Ctrl": "val\r\nX-Injected: evil\0\u2028\u2029\x1b[31m"
        }
      },
      expected: {
        status: 200,
        headers: {
          "X-Resp-Ctrl": "ok\r\nSet-Cookie: evil=1\0\u2028\u2029"
        },
        jsonSubset: { ok: true }
      }
    })
  ]);

  const res = exportHarArchive(contract, {
    title: "HAR\r\nTitle\0\u2028\u2029\x1b[31m"
  });

  const parsed = JSON.parse(res.content) as {
    log: {
      pages: Array<{ title: string }>;
      entries: Array<{
        comment: string;
        request: { method: string; url: string; headers: Array<{ name: string; value: string }> };
        response: { headers: Array<{ name: string; value: string }> };
      }>;
    };
  };

  assert.equal(res.content.includes("\0"), false, "HAR output must not contain NUL bytes");
  assert.equal(/[\r\n\u2028\u2029\x00-\x1f\x7f]/.test(parsed.log.pages[0].title), false);
  assert.equal(/[\r\n\u2028\u2029\x00-\x1f\x7f]/.test(parsed.log.entries[0].comment), false);
  assert.equal(parsed.log.entries[0].request.method, "GET");

  for (const h of [...parsed.log.entries[0].request.headers, ...parsed.log.entries[0].response.headers]) {
    assert.equal(/[\r\n\u2028\u2029\x00-\x1f\x7f]/.test(h.name), false, `Control char in header name: ${JSON.stringify(h.name)}`);
    assert.equal(/[\r\n\u2028\u2029\x00-\x1f\x7f]/.test(h.value), false, `Control char in header value: ${JSON.stringify(h.value)}`);
  }

  const craftedPretty = formatPrettyHarExport(
    {
      ...res,
      warnings: ["Warn \x1b[31mANSI\r\nLINE2\u2028\u2029\0 Bearer CRAFTED_HAR_BEARER ~/.vibecode-vault/x.har"]
    },
    "out\r\n\u2028\u2029\0~/.vibecode-vault/out.har",
    false
  );
  for (const bad of ["\x1b", "\r", "\0", "\u2028", "\u2029", "CRAFTED_HAR_BEARER", ".vibecode-vault"]) {
    assert.equal(craftedPretty.includes(bad), false, `formatPrettyHarExport leaked ${JSON.stringify(bad)}`);
  }
});

test("har-export: prototype pollution, circular objects/schemas, and depth bombs (>20 and >35)", () => {
  const pollutedBody = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"polluted":true},"safe":"ok"}'
  ) as Record<string, unknown>;
  const pollutedSchema = JSON.parse(
    '{"type":"object","__proto__":{"polluted":true},"required":["__proto__","ok"],"properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"string"},"ok":{"type":"string","const":"clean"}}}'
  ) as JsonSchema;
  const pollutedHeaders = JSON.parse(
    '{"__proto__":"evil","constructor":"evil","prototype":"evil","X-Clean":"ok"}'
  ) as Record<string, string>;
  const pollutedQuery = JSON.parse(
    '{"__proto__":"evil","constructor":"evil","prototype":"evil","safe":"1"}'
  ) as Record<string, string>;

  const circularBody: Record<string, unknown> = { name: "cycle" };
  circularBody.self = circularBody;

  const circularSchema: JsonSchema = { type: "object", properties: { name: { type: "string" } } };
  circularSchema.properties!.self = circularSchema;

  const deepBody = buildDeepObject(40);
  const deepSchema = buildDeepSchema(24);

  const contract = makeContract([
    makeHttpInvariant({
      id: "har-proto",
      input: {
        method: "POST",
        path: "/v1/proto?__proto__=evil&constructor=evil&prototype=evil&safe=1",
        headers: pollutedHeaders,
        query: pollutedQuery,
        body: pollutedBody
      },
      expected: {
        status: 200,
        jsonSchema: pollutedSchema,
        jsonPaths: [
          { path: "$.__proto__.polluted", equals: true },
          { path: "$.constructor.prototype.pwned", equals: true },
          { path: "$.ok", equals: "clean" }
        ]
      }
    }),
    makeHttpInvariant({
      id: "har-circular-deep",
      input: {
        method: "POST",
        path: "/v1/dos",
        body: { circular: circularBody, deep: deepBody }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            circular: circularSchema,
            deep: deepSchema
          }
        }
      }
    })
  ]);

  const res = exportHarArchive(contract);
  assertObjectPrototypeClean("har-export");
  assert.equal(res.exportedCount, 2);

  const parsed = JSON.parse(res.content) as {
    log: {
      entries: Array<{
        request: { postData?: { text: string } };
        response: { content: { text: string } };
      }>;
    };
  };
  assertNoUnsafeOwnKeys(parsed, "har");

  const req0 = JSON.parse(parsed.log.entries[0].request.postData!.text) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(req0, "har.entry[0].request.postData");
  assert.equal(req0.safe, "ok");

  const resp0 = JSON.parse(parsed.log.entries[0].response.content.text) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(resp0, "har.entry[0].response.content");
  assert.equal(resp0.ok, "clean");

  const req1Text = parsed.log.entries[1].request.postData!.text;
  assert.equal(req1Text.includes("[CIRCULAR]"), true);
  assert.equal(req1Text.includes("[TRUNCATED]"), true);
  assert.equal(res.warnings.some((w) => /circular/i.test(w)), true);
  assert.equal(res.warnings.some((w) => /deep|truncated/i.test(w)), true);
});

test("har-export: writeHarArchive rejects NUL/empty/invalid/directory inputs & cleans up atomically", async () => {
  const contract = makeContract([makeHttpInvariant({ id: "ping" })]);

  assert.throws(
    () => exportHarArchive(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  for (const badPath of ["", "   ", "out\0.har", null as unknown as string, undefined as unknown as string]) {
    assert.throws(
      () => writeHarArchive(contract, badPath),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  await withTempDir("vibecode-adv25-write-har-", (dir) => {
    const existingDir = path.join(dir, "existing-dir");
    fs.mkdirSync(existingDir);

    // Writing to an existing directory must fail and leave zero .tmp files behind
    assert.throws(() => writeHarArchive(contract, existingDir));
    const entriesAfterFail = fs.readdirSync(dir);
    assert.deepEqual(entriesAfterFail, ["existing-dir"]);

    // Atomic write into nested path succeeds cleanly
    const outFile = path.join(dir, "nested", "archive.har");
    const res = writeHarArchive(contract, outFile);
    assert.equal(fs.readFileSync(outFile, "utf8"), res.content);
    assert.deepEqual(fs.readdirSync(path.dirname(outFile)), ["archive.har"]);
  });
});

test("har-export: W3C HAR 1.2 invariants & accurate multi-byte UTF-8 byte lengths", () => {
  const utf8ReqText = "Xin chào thế giới 🚀 日本語 Привет";
  const utf8RespText = "Phản hồi UTF-8 🎉 漢字 العربية";
  assert.ok(Buffer.byteLength(utf8ReqText, "utf8") > utf8ReqText.length);
  assert.ok(Buffer.byteLength(utf8RespText, "utf8") > utf8RespText.length);

  const contract = makeContract([
    makeHttpInvariant({
      id: "utf8-post",
      input: {
        method: "POST",
        path: "/v1/unicode",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: utf8ReqText
      },
      expected: {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        bodyExact: utf8RespText
      }
    }),
    makeHttpInvariant({
      id: "no-content-204",
      input: { method: "DELETE", path: "/v1/items/1" },
      expected: { status: 204 }
    }),
    makeHttpInvariant({
      id: "get-ignores-body",
      input: { method: "GET", path: "/v1/readonly", body: { ignored: true } },
      expected: { status: 200, jsonSubset: { ok: true } }
    })
  ]);

  const res = exportHarArchive(contract);
  const parsed = JSON.parse(res.content) as {
    log: {
      version: string;
      creator: { name: string; version: string };
      pages: Array<{ id: string; startedDateTime: string; title: string }>;
      entries: Array<{
        pageref: string;
        startedDateTime: string;
        request: { method: string; bodySize: number; postData?: { text: string; mimeType: string } };
        response: {
          status: number;
          statusText: string;
          bodySize: number;
          headers: Array<{ name: string; value: string }>;
          content: { size: number; mimeType: string; text: string };
        };
      }>;
    };
  };

  assert.equal(parsed.log.version, "1.2");
  assert.equal(parsed.log.creator.name, "vibecode-anything");
  assert.equal(parsed.log.pages.length, 1);
  assert.equal(parsed.log.entries.length, 3);

  // Entry 0: exact multi-byte UTF-8 byte lengths
  const e0 = parsed.log.entries[0];
  const expectedReqBytes = Buffer.byteLength(utf8ReqText, "utf8");
  const expectedRespBytes = Buffer.byteLength(utf8RespText, "utf8");
  assert.equal(e0.request.postData?.text, utf8ReqText);
  assert.equal(e0.request.bodySize, expectedReqBytes);
  assert.equal(e0.response.content.text, utf8RespText);
  assert.equal(e0.response.content.size, expectedRespBytes);
  assert.equal(e0.response.bodySize, expectedRespBytes);
  const clHeader = e0.response.headers.find((h) => h.name.toLowerCase() === "content-length");
  assert.equal(clHeader?.value, String(expectedRespBytes));

  // Entry 1: 204 No Content has empty body, size 0, no Content-Length
  const e1 = parsed.log.entries[1];
  assert.equal(e1.response.status, 204);
  assert.equal(e1.response.content.text, "");
  assert.equal(e1.response.content.size, 0);
  assert.equal(e1.response.bodySize, 0);
  assert.equal(e1.response.headers.some((h) => h.name.toLowerCase() === "content-length"), false);

  // Entry 2: GET omits postData and has bodySize 0
  const e2 = parsed.log.entries[2];
  assert.equal(e2.request.method, "GET");
  assert.equal(e2.request.postData, undefined);
  assert.equal(e2.request.bodySize, 0);
});

// ----------------------------------------------------------------------------
// PART B [BUG-PROBE] TESTS — Real vulnerabilities/bugs in src/core/har-export.ts
// ----------------------------------------------------------------------------

test("har-export [BUG-PROBE H1]: sanitizePathname leaks inline credentials in relative paths (/proxy/https://u:p@h) and preserves U+2028/U+2029", () => {
  // BUG-PROBE H1 (HIGH — Secret Leakage in Relative Path URLs):
  // File: src/core/har-export.ts, sanitizePathname() lines 544-552.
  // Root cause: parsePathAndInlineQuery() only strips URL_BASIC_AUTH_RE when `rawPath` starts with
  //   `https?://`. Relative paths embedding URLs with credentials (`/proxy/https://u:p@h` or
  //   `/fetch/https://tok@h`) go to sanitizePathname(), which only runs redactVaultPaths() (NOT
  //   sanitizeText()). Raw credentials leak into HAR `request.url`, duplicate `warnings`, and
  //   formatPrettyHarExport()! Line 547 also omits `\u2028\u2029` from control-char stripping.
  // Minimal fix: Call `sanitizeText(noHash)` instead of `redactVaultPaths(noHash)` in sanitizePathname()
  //   and add `\u2028\u2029` to the control-character stripping regex on line 547.
  const contract = makeContract([
    makeHttpInvariant({
      id: "relpath-creds-1",
      input: {
        method: "GET",
        path: "/v1/proxy/https://svc:LEAKED_RELPATH_PASS_H1@internal.test/api"
      },
      expected: { status: 200 }
    }),
    makeHttpInvariant({
      id: "relpath-creds-dup",
      input: {
        method: "GET",
        path: "/v1/proxy/https://svc:LEAKED_RELPATH_PASS_H1@internal.test/api"
      },
      expected: { status: 200 }
    }),
    makeHttpInvariant({
      id: "relpath-useronly",
      input: {
        method: "GET",
        path: "/v1/fetch/https://ghp_LEAKED_USERONLY_H1@github.com/org/repo"
      },
      expected: { status: 200 }
    })
  ]);

  const res = exportHarArchive(contract);

  // Current buggy behavior: inline credentials inside relative paths leak in HAR content, har object, and warnings
  assert.equal(res.content.includes("LEAKED_RELPATH_PASS_H1"), true);
  assert.equal(res.content.includes("ghp_LEAKED_USERONLY_H1"), true);
  assert.equal(res.warnings.join("\n").includes("LEAKED_RELPATH_PASS_H1"), true);
});

test("har-export [BUG-PROBE H2]: sanitizeHeaders checks isForbiddenKey before trimming/stripping control chars, emitting __proto__/constructor/prototype", () => {
  // BUG-PROBE H2 (MEDIUM — Prototype-Pollution Header Key Bypass):
  // File: src/core/har-export.ts, sanitizeHeaders() lines 518-522.
  // Root cause: `if (isForbiddenKey(rawKey)) continue;` runs BEFORE `rawKey.replace(/[\r\n\0]+/g, "").trim()`.
  //   Padded keys (`" __proto__ "`, `"\0constructor\r\n"`, `" prototype "`) bypass the check, normalize
  //   to `"__proto__"`, `"constructor"`, `"prototype"`, pass HEADER_NAME_TOKEN_RE, and are emitted into
  //   `request.headers` (and `"constructor"`/`"prototype"` into `response.headers`).
  // Minimal fix: Check `if (isForbiddenKey(cleanName) || isForbiddenKey(cleanName.toLowerCase())) continue;`
  //   after stripping control chars and trimming.
  const contract = makeContract([
    makeHttpInvariant({
      id: "har-padded-proto-headers",
      input: {
        method: "GET",
        path: "/v1/items",
        headers: {
          " __proto__ ": "pwn-proto",
          "\0constructor\r\n": "pwn-ctor",
          " prototype ": "pwn-prototype"
        }
      },
      expected: {
        status: 200,
        headers: {
          "\0constructor\n": "resp-ctor",
          " prototype ": "resp-prototype"
        }
      }
    })
  ]);

  const res = exportHarArchive(contract);
  const parsed = JSON.parse(res.content) as {
    log: {
      entries: Array<{
        request: { headers: Array<{ name: string; value: string }> };
        response: { headers: Array<{ name: string; value: string }> };
      }>;
    };
  };
  const reqHeaderNames = parsed.log.entries[0].request.headers.map((h) => h.name);

  // Current buggy behavior: normalized forbidden keys appear in HAR request.headers
  assert.equal(reqHeaderNames.includes("__proto__"), true);
  assert.equal(reqHeaderNames.includes("constructor"), true);
  assert.equal(reqHeaderNames.includes("prototype"), true);
});

test("har-export [BUG-PROBE H3]: case-sensitive INLINE_BASIC_TOKEN_RE & INLINE_SCHEME_TOKEN_RE leak lowercase/all-alpha basic/token/apikey secrets", () => {
  // BUG-PROBE H3 (HIGH — Secret Leakage via Case-Sensitive Auth Scheme Regexes):
  // File: src/core/har-export.ts, INLINE_BASIC_TOKEN_RE line 140 and INLINE_SCHEME_TOKEN_RE line 141.
  // Root cause: Both regexes use `/g` (case-sensitive) with narrow alternations (`Basic|BASIC`,
  //   `Token|TOKEN|ApiKey|APIKEY|apiKey`) plus restrictive lookaheads and `{6,}` length bounds.
  //   Lowercase `basic ...`, `token ...`, `apikey ...`, and all-lowercase `Basic abcdefgh` leak
  //   verbatim into HAR `comment`, `pages[].title`, `postData.text`, `response.content.text`, and
  //   non-sensitive headers.
  // Minimal fix: Align lines 140-141 with client-codegen.ts lines 66-67 using `/gi`:
  //   `/\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi` and `/\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{4,}/gi`.
  const contract = makeContract([
    makeHttpInvariant({
      id: "lowercase-schemes",
      description: "Notes: basic dXNlcjpwYXNz_H3 and token secret_tok_h3 and apikey secret_key_h3 and Basic alllowercasebasic",
      input: {
        method: "POST",
        path: "/v1/schemes",
        headers: {
          "X-Note": "prefix token hdr_secret_h3"
        },
        body: "plain body with apikey body_secret_h3 and basic Ym9keV9oMw=="
      },
      expected: {
        status: 200,
        bodyExact: "resp with token r5tok"
      }
    })
  ]);

  const res = exportHarArchive(contract);

  // Current buggy behavior: lowercase/all-alpha Basic/Token/ApiKey credentials leak in comments/headers/request body,
  // and short (5-char) inline Token leaks in response body too
  assert.equal(res.content.includes("dXNlcjpwYXNz_H3"), true);
  assert.equal(res.content.includes("secret_tok_h3"), true);
  assert.equal(res.content.includes("secret_key_h3"), true);
  assert.equal(res.content.includes("alllowercasebasic"), true);
  assert.equal(res.content.includes("hdr_secret_h3"), true);
  assert.equal(res.content.includes("body_secret_h3"), true);
  assert.equal(res.content.includes("r5tok"), true);
});

test("har-export [BUG-PROBE H4]: sanitizeUrlInText leaks sensitive query params and multi-@ password credentials on malformed URLs", () => {
  // BUG-PROBE H4 (MEDIUM — Secret Leakage on Malformed URLs):
  // File: src/core/har-export.ts, URL_BASIC_AUTH_RE line 138 and sanitizeUrlInText() lines 199-239.
  // Root cause: Identical to C5 — when `new URL(withoutAuth)` throws, the `catch` fallback only
  //   strips `#hash`, leaving sensitive query params (`api_key=...`, `token=...`) verbatim; and
  //   `URL_BASIC_AUTH_RE` stops at the first `@`, leaking multi-`@` password suffixes on malformed URLs.
  // Minimal fix: Strip authority credentials greedily up to the last `@` before `/` (`([^/\s"'`<>]+)@`),
  //   and filter query parameters in the `catch` fallback with URLSearchParams + isSensitiveQueryName().
  const contract = makeContract([
    makeHttpInvariant({
      id: "har-malformed-url",
      description:
        "Ref https://[bad-host/cb?api_key=HAR_MALFORMED_KEY_H4&token=HAR_MALFORMED_TOK_H4#frag and https://u:a@b@HAR_AT2_H4@[bad-host/api",
      input: { method: "GET", path: "/v1/malformed" },
      expected: {
        status: 200,
        bodyExact: "See https://[bad-host/r?password=HAR_RESP_MALFORMED_PASS_H4#h"
      }
    })
  ]);

  const res = exportHarArchive(contract);

  // Current buggy behavior: malformed URL query secrets and multi-@ password suffix leak verbatim
  assert.equal(res.content.includes("HAR_MALFORMED_KEY_H4"), true);
  assert.equal(res.content.includes("HAR_MALFORMED_TOK_H4"), true);
  assert.equal(res.content.includes("HAR_AT2_H4"), true);
  assert.equal(res.content.includes("HAR_RESP_MALFORMED_PASS_H4"), true);
});

test("har-export [BUG-PROBE H5]: sanitizeQueryEntries fails to strip U+2028/U+2029 line separators from HAR queryString", () => {
  // BUG-PROBE H5 (LOW/MEDIUM — Unicode Line-Separator Survival in HAR queryString):
  // File: src/core/har-export.ts, sanitizeQueryEntries() lines 617 & 621.
  // Root cause: Both control-char stripping regexes match `[\r\n\0\x00-\x1f\x7f]+` but omit
  //   `\u2028\u2029` (unlike sanitizeSingleLine() on line 254). Raw U+2028/U+2029 survive into
  //   `entry.request.queryString` and serialized HAR JSON (`JSON.stringify` does not escape them).
  // Minimal fix: Include `\u2028\u2029` in the control-char regexes on lines 617 and 621.
  const contract = makeContract([
    makeHttpInvariant({
      id: "har-unicode-query",
      input: {
        method: "GET",
        path: "/v1/search",
        query: {
          "q\u2028name": "val\u2029line"
        }
      },
      expected: { status: 200 }
    })
  ]);

  const res = exportHarArchive(contract);
  const parsed = JSON.parse(res.content) as {
    log: { entries: Array<{ request: { queryString: Array<{ name: string; value: string }> } }> };
  };

  // Current buggy behavior: U+2028 and U+2029 survive verbatim in HAR queryString and serialized JSON
  assert.equal(parsed.log.entries[0].request.queryString[0].name.includes("\u2028"), true);
  assert.equal(parsed.log.entries[0].request.queryString[0].value.includes("\u2029"), true);
  assert.equal(res.content.includes("\u2028"), true);
  assert.equal(res.content.includes("\u2029"), true);
});

test("har-export [BUG-PROBE H6]: sanitizeJsonValue does not sanitize secrets or vault paths inside JSON object keys", () => {
  // BUG-PROBE H6 (MEDIUM — Secret & Vault-Path Leakage via JSON Object Keys):
  // File: src/core/har-export.ts, sanitizeJsonValue() lines 351-364 (and sanitizeJsonSchema() lines 395-412).
  // Root cause: sanitizeJsonValue() sanitizes string values and redacts values of secret-named keys,
  //   but copies object keys verbatim without calling sanitizeText(key). Keys embedding vault paths,
  //   URL credentials, or Bearer tokens leak verbatim into HAR `postData.text` and `response.content.text`.
  // Minimal fix: Sanitize object keys with `sanitizeText(key)` (and re-check isForbiddenKey) in
  //   sanitizeJsonValue() and sanitizeJsonSchema().
  const contract = makeContract([
    makeHttpInvariant({
      id: "har-secret-obj-keys",
      input: {
        method: "POST",
        path: "/v1/objkeys",
        body: {
          "~/.vibecode-vault/har_key.json": "v1",
          "https://admin:HAR_KEY_PASS_H6@evil.test/x": "v2",
          "Bearer HAR_KEY_BEARER_H6": "v3"
        }
      },
      expected: {
        status: 200,
        jsonSubset: {
          "~/.vibecode-vault/resp_key.json": "r1",
          "https://admin:HAR_RESP_KEY_PASS_H6@evil.test/x": "r2"
        }
      }
    })
  ]);

  const res = exportHarArchive(contract);

  // Current buggy behavior: vault paths, URL creds, and Bearer tokens inside JSON keys leak verbatim
  assert.equal(res.content.includes(".vibecode-vault/har_key.json"), true);
  assert.equal(res.content.includes("HAR_KEY_PASS_H6"), true);
  assert.equal(res.content.includes("HAR_KEY_BEARER_H6"), true);
  assert.equal(res.content.includes(".vibecode-vault/resp_key.json"), true);
  assert.equal(res.content.includes("HAR_RESP_KEY_PASS_H6"), true);
});

test("har-export [BUG-PROBE H7]: INLINE_DIGEST_TOKEN_RE alternation order leaks RFC 7616 Digest response/username/nonce parameters", () => {
  // BUG-PROBE H7 (HIGH — HTTP Digest Credential Leakage):
  // File: src/core/har-export.ts, INLINE_DIGEST_TOKEN_RE lines 142-143.
  // Root cause: Identical to C7 — `[A-Za-z0-9._~+/=:-]{6,}` precedes the key=value parameter-list
  //   branch in the alternation. Because `=` is inside the opaque-token class, `realm=` (6 chars) or
  //   `username=` matches the FIRST branch and stops before the quoted value and remaining params,
  //   leaving `response="..."`, `nonce="..."`, and `username="..."` verbatim across HAR `comment`,
  //   `postData.text`, `response.content.text`, and non-sensitive headers!
  // Minimal fix: Move the key=value parameter-list branch FIRST before the opaque-token branch in
  //   INLINE_DIGEST_TOKEN_RE (and exclude `=` from opaque tokens unless trailing base64 padding).
  const contract = makeContract([
    makeHttpInvariant({
      id: "har-digest-leak",
      description: 'Auth: Digest realm="api", username="alice", nonce="HAR_NONCE_H7", response="LEAKED_HAR_DIGEST_DESC_H7"',
      input: {
        method: "POST",
        path: "/v1/digest",
        headers: {
          "X-Trace": 'prefix Digest username="bob", response="LEAKED_HAR_DIGEST_HDR_H7"'
        },
        body: 'Request trace Digest realm="api", response="LEAKED_HAR_DIGEST_REQ_H7"'
      },
      expected: {
        status: 200,
        bodyExact: 'Response trace Digest realm="api", response="LEAKED_HAR_DIGEST_RESP_H7"'
      }
    })
  ]);

  const res = exportHarArchive(contract);

  // Current buggy behavior: RFC 7616 Digest response hash & nonce leak verbatim across HAR fields
  assert.equal(res.content.includes("LEAKED_HAR_DIGEST_DESC_H7"), true);
  assert.equal(res.content.includes("HAR_NONCE_H7"), true);
  assert.equal(res.content.includes("LEAKED_HAR_DIGEST_HDR_H7"), true);
  assert.equal(res.content.includes("LEAKED_HAR_DIGEST_REQ_H7"), true);
  assert.equal(res.content.includes("LEAKED_HAR_DIGEST_RESP_H7"), true);
});

