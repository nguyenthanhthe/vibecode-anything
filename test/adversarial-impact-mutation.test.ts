import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  MAX_IMPACT_FILES_INPUT,
  MAX_IMPACT_FILE_BYTES,
  MAX_IMPACT_GRAPH_FILES,
  analyzeImpact,
  buildLocalImportGraph,
  collectTransitiveImporters,
  extractLocalImportSpecifiers,
  formatPrettyImpact,
  getGitChangedFiles,
  isImportGraphTruncated,
  type ImpactAnalysisReport
} from "../dist/core/impact.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { ContractSlice, ContractV02, Invariant } from "../dist/core/types.js";
import {
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  auditContractStrength,
  formatPrettyMutationAudit,
  type MutationAuditReport
} from "../dist/diagnostics/mutation-audit.js";

// ---------------------------------------------------------------------------
// Helpers (synthetic secrets are always constructed dynamically, never literal)
// ---------------------------------------------------------------------------

function makeSyntheticSecrets() {
  const stripe = ["sk", "live", "AdvCycle8SecretToken0123456789"].join("_");
  const github = ["ghp", "AdvCycle8GithubToken0123456789"].join("_");
  const aws = ["AK", "IA", "IOSFODNN7ADVCYC8"].join("");
  const jwt = [
    ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
    ["eyJ", "zdWIiOiJhZHYtYzgifQ"].join(""),
    "AdvCycle8JwtSigPayload987654"
  ].join(".");
  const bearer = `Bearer ${jwt}`;
  const urlCredPass = ["Adv", "Cycle8", "DbPass", "998877"].join("");
  const urlCred = `https://svcadmin:${urlCredPass}@internal-db.example.test/v1/items`;
  return { stripe, github, aws, jwt, bearer, urlCredPass, urlCred };
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch {
      // ignore transient Windows cleanup locks
    }
  }
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function tryDirSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

function makeAllTrapProxy<T extends object>(target: T): T {
  const handler = new Proxy<ProxyHandler<T>>(
    {},
    {
      get(_h, trap) {
        return () => {
          throw new Error(`hostile proxy trap: ${String(trap)}`);
        };
      }
    }
  );
  return new Proxy(target, handler);
}

function inv(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `Invariant ${overrides.id}`,
    tags: [],
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeContract(invariants: Invariant[], slices?: ContractSlice[]): ContractV02 {
  const base = makeDefaultContract({ name: "adv-c8", domain: "api", source: "https://api.example.test" });
  return { ...base, invariants, ...(slices ? { slices } : {}) };
}

function fullImpactContract(): ContractV02 {
  return makeContract([
    inv({ id: "api-users-list", input: { method: "GET", path: "/users" } }),
    inv({ id: "api-orders-list", input: { method: "GET", path: "/orders" } }),
    inv({ id: "cli-build", domain: "cli", type: "command", input: { args: ["scripts/build.mjs"] } }),
    inv({ id: "web-home", domain: "web", type: "web_route", input: { path: "/" } }),
    inv({ id: "svg-logo", domain: "image", type: "plugin_svg_a11y", input: {} }),
    inv({ id: "state-db", domain: "repo", type: "plugin_state_file", input: {} })
  ]);
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted leaked (${context})`);
  assert.equal("jsonSchema" in ({} as Record<string, unknown>), false, `Object.prototype.jsonSchema leaked (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "jsonSchema"), false, `own jsonSchema (${context})`);
}

function assertNoTerminalEscapes(text: string, label: string): void {
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text), false, `${label}: raw C0/DEL/C1 control char leaked`);
  assert.equal(/[\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/.test(text), false, `${label}: raw bidi/LS/PS leaked`);
  assert.equal(text.includes("]0;PWNED"), false, `${label}: OSC title payload leaked`);
  assert.equal(text.includes("]8;;https://evil.test"), false, `${label}: OSC-8 hyperlink payload leaked`);
}

// ===========================================================================
// PART 1: src/core/impact.ts ADVERSARIAL ATTACK VECTORS
// ===========================================================================

test("impact adversarial 1: getGitChangedFiles rejects flag/arg/shell/control/bidi baseRef BEFORE spawning git", () => {
  // Guaranteed non-existent directory: if baseRef validation ran after fs/git checks, this would throw EXEC_ERROR.
  const missingDir = path.join(os.tmpdir(), `vibecode-nonexistent-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const hostileRefs: unknown[] = [
    "--exec=id",
    "-u",
    "--output=/tmp/pwn",
    "-c",
    "--upload-pack=touch pwn",
    "--no-index",
    "main..HEAD",
    "main...HEAD",
    "HEAD;echo pwn",
    "HEAD&&echo pwn",
    "HEAD|cat /etc/passwd",
    "$(whoami)",
    "`id`",
    "main\n--help",
    "main\r--help",
    "main\0HEAD",
    " main",
    "main ",
    "main\tHEAD",
    "a".repeat(129),
    "main\x9b31m",
    "main\x9d0;PWNED\x9c",
    "main\u202eHEAD",
    "main\x85HEAD",
    "main\x1b]0;PWNED\x07",
    "^HEAD",
    "~1",
    "/main",
    ".git",
    "main//dev",
    "refs/.hidden",
    "refs/heads/main.lock",
    "",
    42,
    Symbol("evil"),
    { toString() { throw new Error("boom-toString"); } }
  ];

  for (const baseRef of hostileRefs) {
    assert.throws(
      () => getGitChangedFiles(missingDir, { baseRef: baseRef as string }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        assert.equal(
          e.code,
          "CONFIG_INVALID",
          `expected CONFIG_INVALID for ${typeof baseRef === "string" ? JSON.stringify(baseRef) : typeof baseRef}`
        );
        if (typeof e.message === "string") {
          assertNoTerminalEscapes(e.message, "getGitChangedFiles error");
        }
        return true;
      }
    );
  }

  // Hostile cwd & options
  for (const badCwd of ["", "   ", "dir\0evil", "dir\n--help", null, 123]) {
    assert.throws(
      () => getGitChangedFiles(badCwd as unknown as string),
      (err: { code?: string }) => err.code === "CONFIG_INVALID"
    );
  }
  assert.throws(
    () => getGitChangedFiles(missingDir, makeAllTrapProxy({} as { baseRef?: string })),
    (err: { code?: string }) => err.code === "CONFIG_INVALID"
  );
  assert.throws(
    () => getGitChangedFiles(missingDir, "not-an-object" as unknown as { baseRef?: string }),
    (err: { code?: string }) => err.code === "CONFIG_INVALID"
  );
  // Inherited baseRef on prototype must be ignored (proceeds to EXEC_ERROR on missingDir, not CONFIG_INVALID for "--exec=id")
  const inheritedOpts = Object.create({ baseRef: "--exec=id" }) as { baseRef?: string };
  assert.throws(
    () => getGitChangedFiles(missingDir, inheritedOpts),
    (err: { code?: string }) => err.code === "EXEC_ERROR"
  );
});

test("impact adversarial 2: import scanner handles nested templates, regex literals, JSX, CRLF and stays strictly O(N) (<200ms)", () => {
  // Correctness on tricky parser edge cases
  const tricky = [
    `const t1 = \`outer \${\`inner \${"import x from './fake-inner'"}\`} import y from "./fake-outer"\`;`,
    `const t2 = \`backtick in str \${"\`"}\r\n\`;`,
    `const t3 = \`escaped \\\${ import z from "./fake-escaped" }\`;`,
    `const t4 = \`obj \${ { a: /from "./fake-obj-re"/ } } import w from "./fake-after-obj"\`;`,
    `const t5 = \`dyn \${await import("./real-in-tpl.js")}\`;`,
    `const re1 = /import a from "./fake-re1"/g;`,
    `const re2 = /'/; import realAfterSingleQuoteRe from "./real-after-sq-re.js";`,
    `const re3 = /\`/;`,
    `const re4 = /a\\/*/;`,
    `const re5 = /[/]import b from "./fake-re5"/;`,
    `const re6 = /[\\]\\/]import c from "./fake-re6"/i;`,
    `const div = a / b / c; import realAfterDiv from "./real-after-div.js";`,
    `const jsx = <div>hello</div>; import realAfterJsx from "./real-after-jsx.js"; // trailing`,
    `import\r\n  crlfMod\r\nfrom\r\n  './real-crlf.ts';\r\n`,
    `const unclosed = "oops\r\nimport realAfterUnclosed from "./real-after-unclosed.js";`
  ].join("\r\n");

  assert.deepEqual(extractLocalImportSpecifiers(tricky), [
    "./real-in-tpl.js",
    "./real-after-sq-re.js",
    "./real-after-div.js",
    "./real-after-jsx.js",
    "./real-crlf.ts",
    "./real-after-unclosed.js"
  ]);

  // 250KB+ pathological ReDoS & stack-exhaustion corpora
  const unclosedBlockComment = `/*${"import x from './nope';\n".repeat(12_000)}`;
  const fiftyKImports = "import ".repeat(50_000);
  const deepNestedTemplates = `${"`${".repeat(50_000)}${"}`".repeat(50_000)}\nimport real from "./deep-ok.js";`;
  const regexFlood = `${`const r = /import x from "./fake"/g;\n`.repeat(7_500)}import real from "./re-ok.js";`;
  const unclosedRegexLine = `${"/[".repeat(125_000)}\nimport real from "./slash-ok.js";`;
  const hugeString = `const big = "${"a".repeat(250_000)}";\nimport real from "./huge-ok.js";`;
  const crlfLarge = `${"// comment line\r\nconst v = 'nope';\r\n".repeat(7_000)}import real from "./crlf-ok.js";\r\n`;

  // JIT warmup before timing assertions
  for (let w = 0; w < 5; w++) {
    extractLocalImportSpecifiers(tricky);
    extractLocalImportSpecifiers(unclosedBlockComment.slice(0, 4096));
    extractLocalImportSpecifiers(deepNestedTemplates.slice(0, 4096));
    extractLocalImportSpecifiers(unclosedRegexLine.slice(0, 4096));
  }

  const cases: Array<{ name: string; input: string; expected: string[] }> = [
    { name: "250KB unclosed /*", input: unclosedBlockComment, expected: [] },
    { name: "50,000 import tokens", input: fiftyKImports, expected: [] },
    { name: "50,000 nested ${...} templates", input: deepNestedTemplates, expected: ["./deep-ok.js"] },
    { name: "250KB regex literals with fake imports", input: regexFlood, expected: ["./re-ok.js"] },
    { name: "250KB pathological unclosed /[ line", input: unclosedRegexLine, expected: ["./slash-ok.js"] },
    { name: "250KB huge string", input: hugeString, expected: ["./huge-ok.js"] },
    { name: "250KB CRLF file", input: crlfLarge, expected: ["./crlf-ok.js"] }
  ];

  for (const tc of cases) {
    const start = performance.now();
    const got = extractLocalImportSpecifiers(tc.input);
    const elapsed = performance.now() - start;
    assert.deepEqual(got, tc.expected, `${tc.name}: unexpected extracted imports`);
    assert.ok(elapsed < 200, `${tc.name}: took ${elapsed.toFixed(1)}ms (budget <200ms)`);
  }
});

test("impact adversarial 3: buildLocalImportGraph blocks circular symlinks, vault/outside symlinks, oversized files, and bad roots", () => {
  withTempDir("vibecode-adv-c8-fs-", (root) => {
    const cwd = path.join(root, "ws");
    const outside = path.join(root, "outside");
    const customVault = path.join(cwd, "custom-vault-dir");
    writeFiles(outside, {
      "secret.ts": `import "./other.js";\nexport const secret = 1;`,
      "other.ts": "export const o = 1;"
    });
    writeFiles(cwd, {
      "a/index.ts": `import { x } from "./leaf.js";\nexport const y = x;`,
      "a/leaf.ts": "export const x = 1;",
      ".vibecode-vault/holdouts.json": `{"secret":true}`,
      ".vibecode-vault/vault-code.ts": `import "./other.js";`,
      "custom-vault-dir/hidden.ts": "export const hidden = 1;",
      "node_modules/pkg/index.ts": "export const pkg = 1;"
    });

    // Circular symlink loops: a/b -> a, and a/root-loop -> cwd
    const hasDirLink = tryDirSymlink(path.join(cwd, "a"), path.join(cwd, "a", "b"));
    tryDirSymlink(cwd, path.join(cwd, "a", "root-loop"));
    // Symlinks escaping cwd, pointing into .vibecode-vault, custom vault, and node_modules
    tryDirSymlink(outside, path.join(cwd, "escape-outside"));
    tryDirSymlink(path.join(cwd, ".vibecode-vault"), path.join(cwd, "a", "vault-alias"));
    tryDirSymlink(path.join(cwd, "node_modules"), path.join(cwd, "a", "nm-alias"));
    tryFileSymlink(path.join(outside, "secret.ts"), path.join(cwd, "a", "outside-file.ts"));
    tryFileSymlink(path.join(cwd, ".vibecode-vault", "vault-code.ts"), path.join(cwd, "a", "vault-file.ts"));
    // Broken symlink
    tryFileSymlink(path.join(cwd, "does-not-exist.ts"), path.join(cwd, "a", "broken.ts"));

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = customVault;
    try {
      const g = buildLocalImportGraph(cwd);
      const keys = [...g.keys()].sort();
      // Must NOT duplicate a/index.ts as a/b/index.ts, and must NEVER include outside, vault, customVault, or node_modules files!
      assert.deepEqual(keys, ["a/index.ts", "a/leaf.ts"]);
      assert.deepEqual([...(g.get("a/index.ts") ?? [])], ["a/leaf.ts"]);
      assert.equal(isImportGraphTruncated(g), false);
      if (hasDirLink) {
        assert.equal(keys.some((k) => k.startsWith("a/b/")), false, "circular symlink duplicated subtree");
        assert.equal(keys.some((k) => k.includes("vault")), false, "vault symlink leaked into graph");
        assert.equal(keys.some((k) => k.includes("outside")), false, "outside symlink leaked into graph");
        assert.equal(keys.some((k) => k.includes("nm-alias")), false, "node_modules symlink leaked into graph");
      }
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // File exceeding MAX_IMPACT_FILE_BYTES -> truncated = true
    const bigWs = path.join(root, "big-ws");
    writeFiles(bigWs, {
      "src/big.ts": `${"//".padEnd(MAX_IMPACT_FILE_BYTES + 1024, "x")}\nimport "./dep.js";\n`,
      "src/dep.ts": "export const dep = 1;\n"
    });
    const bigGraph = buildLocalImportGraph(bigWs);
    assert.equal(isImportGraphTruncated(bigGraph), true, "file > MAX_IMPACT_FILE_BYTES must mark graph truncated");

    // Exceeding default MAX_IMPACT_GRAPH_FILES (1500) -> caps at MAX_IMPACT_GRAPH_FILES & marks truncated
    const manyWs = path.join(root, "many-ws");
    fs.mkdirSync(path.join(manyWs, "src"), { recursive: true });
    for (let i = 0; i < MAX_IMPACT_GRAPH_FILES + 5; i++) {
      fs.writeFileSync(path.join(manyWs, "src", `f${i}.ts`), "");
    }
    const overDefault = buildLocalImportGraph(manyWs);
    assert.equal(overDefault.size, MAX_IMPACT_GRAPH_FILES);
    assert.equal(isImportGraphTruncated(overDefault), true);
    const capped = buildLocalImportGraph(manyWs, { maxFiles: 4 });
    assert.equal(capped.size, 4);
    assert.equal(isImportGraphTruncated(capped), true);

    // Non-existent cwd, file-instead-of-directory cwd, NUL-byte cwd, null/Proxy options
    const fileAsCwd = path.join(cwd, "a", "leaf.ts");
    for (const badRoot of [path.join(root, "no-such-dir"), fileAsCwd, `${cwd}\0evil`, "", "   "]) {
      assert.throws(
        () => buildLocalImportGraph(badRoot),
        (err: { code?: string }) => err.code === "CONFIG_INVALID"
      );
    }
    assert.doesNotThrow(() => buildLocalImportGraph(manyWs, null as unknown as { maxFiles?: number }));
    assert.doesNotThrow(() => buildLocalImportGraph(manyWs, makeAllTrapProxy({})));
  });
});

test("impact adversarial 4: analyzeImpact resists prototype pollution, path traversal, null-proto contracts, and hostile Proxies", () => {
  withTempDir("vibecode-adv-c8-proto-", (cwd) => {
    const c = fullImpactContract();

    // Prototype-key filenames never pollute Object.prototype and fail closed when unmapped
    for (const fname of ["__proto__.ts", "constructor/index.ts", "toString.ts", "valueOf.ts", "hasOwnProperty.ts"]) {
      const r = analyzeImpact(c, [fname], { graph: new Map() });
      assert.equal(r.fallbackToFull, true, `${fname} should fail closed`);
      assert.equal(r.selectedInvariantIds.length, c.invariants.length);
      assertObjectPrototypeClean(fname);
    }

    // Traversal, vault, UNC, Windows drive, NUL-byte paths are rejected from changedFiles
    const rTrav = analyzeImpact(
      c,
      [
        "../../etc/passwd",
        "..\\.vibecode-vault\\holdouts.json",
        ".vibecode-vault/holdouts.json",
        ".vibecode/holdouts.json",
        "src/holdouts/secret.ts",
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "D:/outside/secret.ts",
        "C:drive-relative.ts",
        "\\\\server\\share\\file.ts",
        "//server/share/file.ts",
        "\\\\?\\C:\\Windows\\win.ini",
        "src/routes/users.ts\0.md",
        "src/routes/users.ts"
      ],
      { cwd, graph: new Map() }
    );
    assert.deepEqual(rTrav.changedFiles, ["src/routes/users.ts"]);
    assert.deepEqual(rTrav.selectedInvariantIds, ["api-users-list"]);

    // Null-prototype contract, invariant, input, and inherited options
    const nullInput = Object.assign(Object.create(null), { method: "GET", path: "/users" });
    const nullInv = Object.assign(Object.create(null), {
      id: "null-proto-users",
      domain: "api",
      type: "http",
      severity: "hard",
      input: nullInput,
      expected: Object.assign(Object.create(null), { status: 200 })
    });
    const nullContract = Object.assign(Object.create(null), { invariants: [nullInv] }) as ContractV02;
    const inheritedOpts = Object.create({ selectAllOnEmpty: true, cwd: "/nonexistent" }) as Record<string, unknown>;
    const rNull = analyzeImpact(nullContract, [], inheritedOpts);
    assert.equal(rNull.fallbackToFull, false, "inherited selectAllOnEmpty must be ignored");
    assert.deepEqual(rNull.selectedInvariantIds, []);
    const rNullHit = analyzeImpact(nullContract, ["src/routes/users.ts"], { graph: new Map() });
    assert.deepEqual(rNullHit.selectedInvariantIds, ["null-proto-users"]);

    // Hostile Proxy invariants (partial throwing getters, total-throwing Proxy, revoked Proxy, circular input)
    const partialProxyInv = new Proxy(
      { id: "proxy-partial" },
      {
        get(target, prop) {
          if (prop === "id") return target.id;
          throw new Error(`getter trap ${String(prop)}`);
        }
      }
    );
    const totalProxyInv = makeAllTrapProxy({ id: "invisible" });
    const revoked = Proxy.revocable({ id: "revoked" }, {});
    revoked.revoke();

    const circularInput: Record<string, unknown> = { path: "/users" };
    circularInput.request = circularInput;
    const circInv = inv({ id: "circ-users", input: circularInput });

    const hostileContract = makeContract([
      partialProxyInv as unknown as Invariant,
      totalProxyInv as unknown as Invariant,
      revoked.proxy as unknown as Invariant,
      circInv
    ]);
    const rProxy = analyzeImpact(hostileContract, ["src/routes/users.ts"], { graph: new Map() });
    assert.equal(rProxy.fallbackToFull, false);
    assert.deepEqual(rProxy.selectedInvariantIds, ["circ-users"]);

    // Hostile Proxy invariants array throws CONTRACT_INVALID cleanly
    const throwingArray = makeAllTrapProxy([] as Invariant[]);
    assert.throws(
      () => analyzeImpact({ invariants: throwingArray } as unknown as ContractV02, ["src/routes/users.ts"]),
      (err: { code?: string }) => err.code === "CONTRACT_INVALID"
    );

    // Revoked Proxy contract throws CONTRACT_INVALID cleanly
    const revokedContract = Proxy.revocable({ invariants: [] }, {});
    revokedContract.revoke();
    assert.throws(
      () => analyzeImpact(revokedContract.proxy as unknown as ContractV02, []),
      (err: { code?: string }) => err.code === "CONTRACT_INVALID"
    );

    // Hostile Proxy graph + vault-poisoned graph + hostile collectTransitiveImporters
    const badGraph = makeAllTrapProxy(new Map<string, Set<string>>());
    assert.doesNotThrow(() => analyzeImpact(c, ["src/routes/users.ts"], { graph: badGraph }));
    assert.deepEqual(collectTransitiveImporters(makeAllTrapProxy([] as string[]), badGraph), []);

    const vaultGraph = new Map<string, Set<string>>([
      [".vibecode-vault/holdouts.json", new Set(["src/routes/users.ts"])],
      ["src/routes/users.ts", new Set()]
    ]);
    const rVaultGraph = analyzeImpact(c, ["src/routes/users.ts"], { graph: vaultGraph });
    assert.deepEqual(rVaultGraph.transitiveFiles, []);
    assert.equal(JSON.stringify(rVaultGraph).includes(".vibecode-vault"), false);
    assertObjectPrototypeClean("after hostile proxy suite");
  });
});

test("impact adversarial 5: fail-closed soundness attacks always select 100% of contract invariants", () => {
  const c = fullImpactContract();
  const allIds = c.invariants.map((i) => i.id);

  const singleFileAttacks: Array<{ file: string; expectedReason: string }> = [
    { file: "package.json", expectedReason: "global_config" },
    { file: "tsconfig.base.json", expectedReason: "global_config" },
    { file: ".vibecode/contract.json", expectedReason: "contract_changed" },
    { file: ".vibecode/CONTRACT.JSON", expectedReason: "contract_changed" },
    { file: ".vibecode/contract.lock.json", expectedReason: "contract_changed" },
    { file: "requirements-dev.txt", expectedReason: "unmapped_code_change" },
    { file: "worker/reconcile.py", expectedReason: "unmapped_code_change" },
    { file: "cmd/scheduler.go", expectedReason: "unmapped_code_change" },
    { file: "src/internal/unmapped-core.ts", expectedReason: "unmapped_code_change" }
  ];

  for (const tc of singleFileAttacks) {
    const r = analyzeImpact(c, [tc.file], { graph: new Map() });
    assert.equal(r.fallbackToFull, true, `${tc.file} MUST fail closed`);
    assert.equal(r.fallbackReason, tc.expectedReason, `${tc.file} fallbackReason`);
    assert.deepEqual(r.selectedInvariantIds, allIds, `${tc.file} MUST select 100% of invariants`);
    assert.deepEqual(r.skippedInvariantIds, [], `${tc.file} MUST skip 0 invariants`);
    assert.equal(r.summary.reductionPct, 0);
  }

  // >500 changed files -> fail closed with 100% selected
  const over500 = Array.from({ length: MAX_IMPACT_FILES_INPUT + 1 }, (_, i) => `src/routes/users-${i}.ts`);
  const rMany = analyzeImpact(c, over500, { graph: new Map() });
  assert.equal(rMany.fallbackToFull, true);
  assert.deepEqual(rMany.selectedInvariantIds, allIds);
  assert.deepEqual(rMany.skippedInvariantIds, []);

  // Truncated import graph -> fail closed with 100% selected even when changed file matches
  withTempDir("vibecode-adv-c8-trunc-", (dir) => {
    writeFiles(dir, {
      "src/routes/users.ts": `export const u = 1;\n`,
      "src/routes/orders.ts": `export const o = 1;\n`,
      "src/extra.ts": `export const e = 1;\n`
    });
    const truncGraph = buildLocalImportGraph(dir, { maxFiles: 1 });
    assert.equal(isImportGraphTruncated(truncGraph), true);
    const rTrunc = analyzeImpact(c, ["src/routes/users.ts"], { graph: truncGraph });
    assert.equal(rTrunc.fallbackToFull, true);
    assert.equal(rTrunc.fallbackReason, "unmapped_code_change");
    assert.deepEqual(rTrunc.selectedInvariantIds, allIds);
  });
});

test("impact adversarial 6: scrubs vault paths, synthetic secrets, and ANSI/OSC/C1/bidi escapes in matches and formatPrettyImpact", () => {
  const sec = makeSyntheticSecrets();
  const poisonId = `api-users-${sec.stripe}\x1b[31m\x1b]0;PWNED\x07\x9b31m\u202e`;
  const poisonId2 = `api-orders_${sec.github} ${sec.urlCred} .vibecode-vault/holdouts.json`;
  const contract = makeContract([
    inv({ id: poisonId, input: { method: "GET", path: "/users" } }),
    inv({ id: poisonId2, input: { method: "GET", path: "/orders" } })
  ]);

  const files = [
    `src/routes/users/handler-${sec.stripe}.ts`,
    `src/routes/users/handler_${sec.github}.ts`,
    `src/routes/users/key_${sec.aws}.ts`,
    `src/routes/users/\x9b31m\x9d0;PWNED\x9c\u202efile.ts`,
    `src/routes/orders/index.ts`
  ];
  const report = analyzeImpact(contract, files, { graph: new Map() });
  const pretty = formatPrettyImpact(report);
  const matchesJson = JSON.stringify(report.matches);
  const filesJson = JSON.stringify({ changedFiles: report.changedFiles, transitiveFiles: report.transitiveFiles });

  for (const [label, blob] of [
    ["matches", matchesJson],
    ["changed/transitive files", filesJson],
    ["formatPrettyImpact", pretty]
  ] as const) {
    assert.equal(blob.includes(sec.stripe), false, `${label}: stripe token leaked`);
    assert.equal(blob.includes(sec.github), false, `${label}: github token leaked`);
    assert.equal(blob.includes(sec.aws), false, `${label}: aws token leaked`);
    assert.equal(blob.includes(sec.urlCredPass), false, `${label}: URL credential leaked`);
    assert.equal(blob.includes(".vibecode-vault"), false, `${label}: vault path leaked`);
    assertNoTerminalEscapes(blob, label);
  }

  // Direct poisoned report to formatPrettyImpact (OSC-8, DCS, C1, bidi, Symbol, Object.create(null), Proxy)
  const hostileReport = {
    changedFiles: [
      `src/\x1b]8;;https://evil.test\x1b\\click\x1b]8;;\x1b\\a.ts`,
      `\x1bP+q544e\x1b\\${sec.bearer}`,
      `tests/holdout/secret-probe`,
      Symbol("sym-file"),
      Object.create(null)
    ],
    transitiveFiles: [`\x9b31m\x9d0;PWNED\x9c${sec.stripe}.ts`],
    selectedInvariantIds: [poisonId, Symbol("sym-id")],
    skippedInvariantIds: [],
    affectedSliceIds: [`slice-\x9b31m-${sec.github}`],
    fallbackToFull: true,
    fallbackReason: `global\x1b]0;PWNED\x07\x9b31m`,
    docsOnly: false,
    matches: report.matches,
    summary: { total: 2, selected: 2, skipped: 0, reductionPct: 0 }
  } as unknown as ImpactAnalysisReport;

  const hostilePretty = formatPrettyImpact(hostileReport);
  assert.equal(hostilePretty.includes(sec.stripe), false);
  assert.equal(hostilePretty.includes(sec.github), false);
  assert.equal(hostilePretty.includes(sec.jwt), false);
  assert.equal(hostilePretty.includes("holdout/secret-probe"), false);
  assertNoTerminalEscapes(hostilePretty, "hostile formatPrettyImpact");

  // Totally hostile Proxy report/options must never throw
  assert.doesNotThrow(() => formatPrettyImpact(makeAllTrapProxy({} as ImpactAnalysisReport), makeAllTrapProxy({})));
});

// ===========================================================================
// PART 2: src/diagnostics/mutation-audit.ts ADVERSARIAL ATTACK VECTORS
// ===========================================================================

function auditContract(invariants: unknown[]): ContractV02 {
  return {
    schemaVersion: "0.2",
    createdAt: "2026-01-01T00:00:00.000Z",
    generator: { name: "adv-c8", version: "0" },
    target: { kind: "cli", entry: "app" },
    artifacts: {},
    thresholds: {},
    invariants
  } as unknown as ContractV02;
}

test("mutation-audit adversarial 7: survives primitives, circular refs, diamond DAGs, null-proto, __proto__ keys, Proxies, and bad numeric options", () => {
  // Primitives, null, undefined, arrays, symbols, functions
  for (const bad of [null, undefined, 0, 42, "str", true, Symbol("x"), 123n, [], [{}], () => {}]) {
    const r = auditContractStrength(bad as unknown as ContractV02);
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 1);
    assert.equal(r.score, 0);
    assert.equal(r.grade, "F");
  }

  // Circular references (self-referential invariant, expected, workflow step, contract inside invariants)
  const circInv: Record<string, unknown> = { id: "circ-1", type: "http_workflow", severity: "hard" };
  const circStep: Record<string, unknown> = { method: "POST", path: "/x" };
  circStep.expected = circStep;
  circInv.input = { steps: [circStep] };
  circInv.expected = circInv;
  const circContract: Record<string, unknown> = { invariants: [circInv] };
  (circContract.invariants as unknown[]).push(circContract);
  const rCirc = auditContractStrength(circContract as unknown as ContractV02, { holdoutCount: 1 });
  assert.equal(rCirc.summary.invariants, 2);

  // Diamond DAG (500 invariants sharing one deep shared object)
  let shared: Record<string, unknown> = { leaf: "ok" };
  for (let i = 0; i < 40; i++) shared = { left: shared, right: shared };
  const dagInvs = Array.from({ length: 500 }, (_, i) => ({
    id: `dag-${i}`,
    type: "http",
    severity: "hard",
    input: shared,
    expected: { status: 200, jsonSchema: shared }
  }));
  const rDag = auditContractStrength(auditContract(dagInvs), { holdoutCount: 2 });
  assert.equal(rDag.summary.invariants, 500);

  // Null-prototype contract/invariants/options + __proto__/constructor/prototype domain/id/expected keys
  const protoExpectedHttp = JSON.parse('{"status":200,"__proto__":{"jsonSchema":{"type":"object"}},"constructor":{},"prototype":{}}');
  const protoExpectedPlugin = JSON.parse('{"__proto__":{"ok":true},"constructor":{"ok":true},"prototype":{"ok":true}}');
  const nullContract = Object.assign(Object.create(null), {
    invariants: [
      Object.assign(Object.create(null), {
        id: "__proto__",
        domain: "__proto__",
        type: "http",
        severity: "hard",
        expected: protoExpectedHttp
      }),
      Object.assign(Object.create(null), {
        id: "constructor",
        domain: "constructor",
        type: "plugin_custom",
        severity: "hard",
        expected: protoExpectedPlugin
      }),
      Object.assign(Object.create(null), {
        id: "prototype",
        domain: "prototype",
        type: "command",
        severity: "hard",
        expected: Object.assign(Object.create(null), { exitCode: 0 })
      })
    ]
  });
  const rProto = auditContractStrength(nullContract as unknown as ContractV02, { holdoutCount: 1 });
  assert.equal(rProto.invariants[0].domain, "api");
  assert.equal(rProto.invariants[0].risks.some((r) => r.code === "HTTP_STATUS_ONLY"), true);
  assert.equal(rProto.invariants[1].risks.some((r) => r.code === "NO_ASSERTIONS"), true);
  assert.equal(Object.keys(rProto.byDomain).includes("__proto__"), false);
  assert.equal(Object.keys(rProto.byDomain).includes("constructor"), false);
  assert.equal(Object.keys(rProto.byDomain).includes("prototype"), false);
  assertObjectPrototypeClean("mutation-audit __proto__/constructor/prototype");

  // Total-throwing Proxies and revoked Proxies on every surface
  const revokedContract = Proxy.revocable({ invariants: [] }, {});
  revokedContract.revoke();
  const revokedInv = Proxy.revocable({ id: "rev" }, {});
  revokedInv.revoke();
  const revokedOpts = Proxy.revocable({ strict: true }, {});
  revokedOpts.revoke();

  assert.equal(auditContractStrength(makeAllTrapProxy({} as ContractV02)).ok, false);
  assert.equal(auditContractStrength(revokedContract.proxy as unknown as ContractV02).ok, false);
  assert.equal(
    auditContractStrength({ invariants: makeAllTrapProxy([] as unknown[]) } as unknown as ContractV02).ok,
    false
  );

  const rProxyMixed = auditContractStrength(
    auditContract([
      makeAllTrapProxy({}),
      revokedInv.proxy,
      { id: "proxy-exp", type: "plugin_custom", severity: "hard", expected: makeAllTrapProxy({}) },
      { id: "proxy-hdr", type: "http", severity: "hard", expected: { status: 200, jsonSchema: {}, headers: makeAllTrapProxy({}) } },
      { id: "proxy-args", type: "command", severity: "hard", input: { args: makeAllTrapProxy([]) }, expected: { exitCode: 0 } },
      { id: "good-cli", type: "command", severity: "hard", expected: { exitCode: 0, stdoutExact: "ok" } }
    ]),
    makeAllTrapProxy({})
  );
  assert.equal(rProxyMixed.summary.invariants, 6);
  assert.equal(rProxyMixed.invariants[0].risks[0].code, "MALFORMED_INVARIANT");
  assert.equal(rProxyMixed.invariants[1].risks[0].code, "MALFORMED_INVARIANT");
  assert.doesNotThrow(() => auditContractStrength(auditContract([]), revokedOpts.proxy));

  // NaN / Infinity / -Infinity / -50 / 0 / huge numeric options
  const validContract = auditContract([
    { id: "c1", type: "command", severity: "hard", expected: { exitCode: 0, stdoutExact: "ok" } },
    { id: "h1", type: "http", severity: "hard", expected: { status: 200 } }
  ]);
  for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -50, 0, 1e12]) {
    const r = auditContractStrength(validContract, {
      strict: true,
      minScore: n,
      maxBriefChars: n,
      holdoutCount: n
    });
    assert.ok(Number.isFinite(r.score) && r.score >= 0 && r.score <= 100);
    assert.ok(Number.isFinite(r.summary.holdouts) && r.summary.holdouts >= 0);
    assert.ok(r.hardeningBrief.length > 0 && r.hardeningBrief.length <= Math.max(DEFAULT_MAX_HARDENING_BRIEF_CHARS, 1_000_000));
  }

  // Hostile reports passed to formatPrettyMutationAudit never throw
  assert.doesNotThrow(() => formatPrettyMutationAudit(makeAllTrapProxy({} as MutationAuditReport), makeAllTrapProxy({})));
  assert.doesNotThrow(() =>
    formatPrettyMutationAudit({
      grade: "LONG_INVALID_GRADE",
      score: Number.NaN,
      ok: false,
      strict: false,
      summary: makeAllTrapProxy({}),
      byDomain: makeAllTrapProxy({}),
      topRisks: [
        {
          code: Symbol("code"),
          severity: Object.create(null),
          invariantId: { toString() { throw new Error("boom"); } },
          mutantScenario: "\x1b]0;PWNED\x07\x9b31m",
          recommendation: "\u202efix"
        }
      ]
    } as unknown as MutationAuditReport)
  );
});

test("mutation-audit adversarial 8: 5,000-invariant contract finishes strictly in O(N) (<200ms after JIT warmup)", () => {
  const buildLarge = (count: number): ContractV02 => {
    const types = ["http", "command", "web_route", "http_workflow", "plugin_state_file"] as const;
    const invs = Array.from({ length: count }, (_, i) => {
      const t = types[i % types.length];
      if (t === "http") return { id: `inv-http-${i}`, type: t, severity: "hard", expected: { status: 200 } };
      if (t === "command") return { id: `inv-cli-${i}`, type: t, severity: "hard", expected: { exitCode: 0, stdoutContains: ["ok"] } };
      if (t === "web_route") return { id: `inv-web-${i}`, type: t, severity: "hard", expected: { status: 200, titleContains: "App" } };
      if (t === "http_workflow") {
        return {
          id: `inv-wf-${i}`,
          type: t,
          severity: "hard",
          input: { steps: [{ method: "POST", path: "/x", expected: { status: 201 } }] },
          expected: {}
        };
      }
      return { id: `inv-st-${i}`, type: t, severity: "hard", expected: { jsonSchema: { type: "object" } } };
    });
    return auditContract(invs);
  };

  const c5000 = buildLarge(5000);
  const cWarm = buildLarge(200);

  // Set VIBECODE_VAULT_DIR during benchmark to prove fast-path avoids 15,000 fs syscalls!
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = path.join(os.tmpdir(), "vibecode-bench-vault");
  try {
    // V8 JIT warmup
    for (let w = 0; w < 5; w++) auditContractStrength(cWarm, { holdoutCount: 10 });

    const start = performance.now();
    const report = auditContractStrength(c5000, { holdoutCount: 10 });
    const elapsed = performance.now() - start;

    assert.equal(report.summary.invariants, 5000);
    assert.equal(report.topRisks.length, 10);
    assert.ok(report.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS);
    assert.ok(elapsed < 200, `5,000-invariant audit took ${elapsed.toFixed(1)}ms (budget <200ms)`);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }
});

test("mutation-audit adversarial 9: redacts synthetic secrets, Bearer tokens, URL creds, vault paths, and ANSI/OSC/C1/bidi escapes", () => {
  const sec = makeSyntheticSecrets();
  const ansiSplitKey = ["sk", "_", "\x1b[31m", "live", "_", "\x9b0m", "SplitAdvToken0123456789"].join("");
  const descSecret = ["sk", "live", "DescOnlySecret0123456789"].join("_");
  const inputSecret = ["ghp", "InputOnlySecret0123456789"].join("_");
  const expectedSecret = ["AK", "IA", "EXPONLYSECRET012"].join("");

  const c = auditContract([
    {
      id: `api_${sec.stripe} ${sec.bearer}`,
      type: "http",
      severity: "hard",
      description: `desc ${descSecret} .vibecode-vault/desc.json`,
      input: { url: sec.urlCred, token: inputSecret },
      expected: { status: 200, secret: expectedSecret }
    },
    {
      id: `cli_${sec.github} ${sec.urlCred}`,
      type: "command",
      severity: "hard",
      expected: { exitCode: 0 }
    },
    {
      id: `aws_${sec.aws} .vibecode-vault/holdouts/h1.json`,
      type: "web_route",
      severity: "hard",
      expected: { status: 200 }
    },
    {
      id: `${" ".repeat(450)}${sec.stripe}`,
      type: "http",
      severity: "hard",
      expected: { status: 200 }
    },
    {
      id: `esc-\x1b[31m\x1b]0;PWNED\x07\x1b]8;;https://evil.test\x1b\\x\x1b]8;;\x1b\\\x9b31m\x9d0;PWNED\x9c\u202e\u2028-${ansiSplitKey}`,
      type: "http",
      severity: "hard",
      expected: { status: 200 }
    }
  ]);

  const report = auditContractStrength(c);
  const pretty = formatPrettyMutationAudit(report);
  const allOutputs = [
    ["invariants", JSON.stringify(report.invariants)],
    ["contractRisks", JSON.stringify(report.contractRisks)],
    ["topRisks", JSON.stringify(report.topRisks)],
    ["hardeningBrief", report.hardeningBrief],
    ["formatPrettyMutationAudit", pretty]
  ] as const;

  const forbiddenNeedles = [
    sec.stripe,
    sec.github,
    sec.aws,
    sec.jwt,
    sec.urlCredPass,
    "SplitAdvToken0123456789",
    descSecret,
    inputSecret,
    expectedSecret,
    ".vibecode-vault",
    "holdouts/h1.json"
  ];

  for (const [label, blob] of allOutputs) {
    for (const needle of forbiddenNeedles) {
      assert.equal(blob.includes(needle), false, `${label}: leaked sensitive value (${needle.slice(0, 12)}...)`);
    }
    assertNoTerminalEscapes(blob, label);
  }
});

test("mutation-audit adversarial 10: holdout invariants are counted in summary.holdouts and remain 100% opaque everywhere", () => {
  const canaries = {
    id1: "HOLDOUT_CANARY_ID_ALPHA_9182",
    desc1: "HOLDOUT_CANARY_DESC_ALPHA_9182",
    in1: "/internal/holdout-canary-input-9182",
    exp1: "HOLDOUT_CANARY_EXPECTED_9182",
    id2: "HOLDOUT_CANARY_ID_BETA_7364",
    desc2: "HOLDOUT_CANARY_DESC_BETA_7364",
    in2: "holdout-canary-state-7364.json",
    exp2: "HOLDOUT_CANARY_EXPECTED_7364"
  };

  const visibleCli = {
    id: "visible-cli",
    type: "command",
    severity: "hard",
    expected: { exitCode: 0, stdoutExact: "ok" }
  };
  const visibleHttp = {
    id: "visible-http",
    type: "http",
    severity: "hard",
    expected: { status: 200 }
  };
  // Even critical/weak holdout invariants must NEVER surface in risks/topRisks/brief/pretty!
  const holdout1 = {
    id: canaries.id1,
    holdout: true,
    type: "web_ui_states",
    severity: "hard",
    description: canaries.desc1,
    input: { path: canaries.in1, checks: [] },
    expected: { secret: canaries.exp1 }
  };
  const holdout2 = {
    id: canaries.id2,
    holdout: true,
    type: "plugin_state_file",
    severity: "hard",
    description: canaries.desc2,
    input: { statePath: canaries.in2, ignorePaths: ["*"] },
    expected: { expectedJson: { token: canaries.exp2 } }
  };

  const report = auditContractStrength(auditContract([visibleCli, visibleHttp, holdout1, holdout2]));
  assert.equal(report.summary.invariants, 2);
  assert.equal(report.summary.holdouts, 2);
  assert.equal(report.summary.critical, 0, "holdout critical risks must not leak into visible summary");
  assert.equal(report.contractRisks.some((r) => r.code === "ZERO_HOLDOUTS"), false);

  const pretty = formatPrettyMutationAudit(report);
  const fullSerialized = `${JSON.stringify(report)}\n${pretty}`;
  for (const [k, canary] of Object.entries(canaries)) {
    assert.equal(fullSerialized.includes(canary), false, `holdout canary ${k} leaked!`);
  }

  // Negative holdoutCount must not erase counted holdout invariants
  const negOpt = auditContractStrength(auditContract([visibleCli, holdout1, holdout2]), { holdoutCount: -50 });
  assert.equal(negOpt.summary.holdouts, 2);

  // All-holdout contract: counts holdouts, 0 visible invariants, zero leakage
  const allHoldout = auditContractStrength(auditContract([holdout1, holdout2]));
  assert.equal(allHoldout.summary.invariants, 0);
  assert.equal(allHoldout.summary.holdouts, 2);
  const allHoldoutBlob = `${JSON.stringify(allHoldout)}\n${formatPrettyMutationAudit(allHoldout)}`;
  for (const [k, canary] of Object.entries(canaries)) {
    assert.equal(allHoldoutBlob.includes(canary), false, `all-holdout canary ${k} leaked!`);
  }
});
