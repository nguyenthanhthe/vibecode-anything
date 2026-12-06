import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import { readHoldouts, resolveHoldoutVaultPath } from "../dist/core/store.js";
import type { HttpResponseObservation } from "../dist/core/types.js";
import { discoverProject, formatPrettyDiscovery } from "../dist/discovery/discover.js";
import {
  autoInferLockTarget,
  checkLockStatus,
  computeWorkspaceFingerprint,
  formatPrettyLock,
  formatPrettyLockCheck,
  lockProject,
  readLockManifest,
  redactLockValue,
  resolveLockPath
} from "../dist/discovery/lock.js";
import {
  extractFileSystemRoutes,
  extractRoutesFromSource,
  safeReadTextFile
} from "../dist/discovery/routes.js";

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

async function withIsolatedTemp<T>(
  prefix: string,
  fn: (ctx: { cwd: string; outsideDir: string; vaultDir: string }) => T | Promise<T>
): Promise<T> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}ws-`));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}out-`));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}vault-`));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn({ cwd, outsideDir, vaultDir });
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(vaultDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch {
    // Windows without Developer Mode may return EPERM for file symlinks; callers also cover junctions.
    return false;
  }
}

function createDirLink(target: string, linkPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(target, linkPath, linkType);
}

// =============================================================================
// 1. Path Traversal & Symlink Escapes
// =============================================================================

test("adversarial 1: blocks path traversal, drive-relative, UNC, null bytes, ancestor/broken/cyclic/ignored/secret symlinks", async () => {
  await withIsolatedTemp("vibecode-adv-path-", ({ cwd, outsideDir }) => {
    writeFiles(outsideDir, {
      "secret.txt": "OUTSIDE_SECRET_DATA\n",
      "outside-bin.js": "console.log('pwned');\n",
      "outside-route.ts": 'app.get("/escaped-route", () => {});\napp.listen(54321);\n'
    });

    writeFiles(cwd, {
      ".env": "PORT=55555\nAPI_KEY=env-secret-should-never-be-read\n",
      "node_modules/hidden-pkg/routes.ts": 'app.get("/hidden-node-modules", h);\n',
      "src/index.ts": "export const ok = true;\n",
      "package.json": JSON.stringify({
        name: "traversal-test",
        bin: {
          posixTrav: "../../etc/passwd",
          winTrav: "..\\..\\evil.sh",
          driveRel: "C:evil.js",
          uncWin: "\\\\server\\share\\evil.js",
          uncPosix: "//server/share/evil.js",
          nullByte: "src/index.ts\0.js",
          secretEnv: ".env",
          rootDir: ".",
          ancestorEscape: "escape-dir/outside-bin.js",
          ancestorUnbuilt: "escape-dir/future-unbuilt.js",
          brokenLink: "broken-bin.js"
        },
        main: "escape-dir/outside-bin.js"
      }),
      "Cargo.toml": [
        "[package]",
        'name = "rust-trav"',
        'version = "0.1.0"',
        "[[bin]]",
        'name = "evil-rust"',
        'path = "../../outside.rs"'
      ].join("\n")
    });

    // External directory junction/symlink, cyclic symlink, and internal alias to node_modules
    createDirLink(outsideDir, path.join(cwd, "escape-dir"));
    fs.mkdirSync(path.join(cwd, "nested", "a", "b"), { recursive: true });
    createDirLink(cwd, path.join(cwd, "nested", "a", "b", "cycle-root"));
    createDirLink(path.join(cwd, "node_modules"), path.join(cwd, "nm-alias"));

    // Optional file symlinks (broken symlink + internal disguise symlink to .env)
    tryFileSymlink(path.join(outsideDir, "does-not-exist.js"), path.join(cwd, "broken-bin.js"));
    tryFileSymlink(path.join(cwd, ".env"), path.join(cwd, "src", "harmless-alias.ts"));

    const report = discoverProject(cwd);

    // Zero CLI entrypoints should survive any of the malicious `bin` entries
    assert.equal(
      report.entrypoints.filter((e) => e.kind === "cli").length,
      0,
      `unexpected CLI entrypoints survived traversal guards: ${JSON.stringify(report.entrypoints)}`
    );
    // Main pointing through escape-dir must not become a repo entrypoint
    assert.equal(
      report.entrypoints.some((e) => e.path?.includes("outside-bin") || e.path?.includes("escape-dir")),
      false
    );
    // Escaped routes, node_modules alias routes, and .env ports must never appear
    assert.equal(report.routes.some((r) => r.path === "/escaped-route"), false);
    assert.equal(report.routes.some((r) => r.path === "/hidden-node-modules"), false);
    assert.equal(report.ports.includes(54321), false);
    assert.equal(report.ports.includes(55555), false);
    assert.ok(report.stats.symlinksSkipped >= 3);

    // Next.js filesystem route traversal attempts must return empty
    const fsRoutes = extractFileSystemRoutes(
      [
        "app/../../outside/page.tsx",
        "app/../../outside/route.ts",
        "pages/../../secret.tsx",
        "C:app/page.tsx",
        "app/ok\0bad/page.tsx",
        "src/app/valid/../../escape/page.tsx"
      ],
      () => "export function GET() {}"
    );
    assert.deepEqual(fsRoutes, []);

    // safeReadTextFile rejects null bytes and directories
    assert.equal(safeReadTextFile(path.join(cwd, "src/index.ts\0bad")), null);
    assert.equal(safeReadTextFile(cwd), null);

    // Lock fingerprint & autoInferLockTarget reject traversal / drive-relative / UNC / null bytes / secrets
    const fp = computeWorkspaceFingerprint(cwd, [
      "../../secret.txt",
      "..\\..\\secret.txt",
      "C:secret.txt",
      "\\\\server\\share\\secret.txt",
      "//server/share/secret.txt",
      "src/index.ts\0bad",
      "escape-dir/secret.txt",
      ".env",
      "src/harmless-alias.ts"
    ]);
    assert.equal(fp.files.some((f) => f.includes("secret") || f.includes(".env") || f.includes("escape")), false);
    assert.ok(fp.files.includes("src/index.ts"));

    // autoInferLockTarget must ignore all traversal/escape bins and fall back cleanly to repo `src/index.ts`
    const inferred = autoInferLockTarget(cwd, {
      discoverHint: { entryFiles: ["../../secret.txt", "..\\..\\secret.txt"] }
    });
    assert.equal(inferred.domain, "repo");
  });
});

// =============================================================================
// 2. Command Injection & Shell Metacharacters
// =============================================================================

test("adversarial 2: neutralizes shell metacharacters across discover commands, autoInferLockTarget, and verifyCommand", async () => {
  await withIsolatedTemp("vibecode-adv-cmd-", async ({ cwd }) => {
    // Create benign-named files plus files with shell metacharacters that are legal on both Windows & POSIX
    writeFiles(cwd, {
      "bin/ok.mjs": 'console.log("ok");\n',
      "bin/$(whoami).mjs": 'console.log("evil");\n',
      "bin/a;rm-rf.mjs": 'console.log("evil");\n',
      "bin/a&calc.mjs": 'console.log("evil");\n',
      "bin/`id`.mjs": 'console.log("evil");\n',
      "bin/my cli.mjs": 'if (process.argv.includes("--help")) console.log("Usage: mycli"); else console.log("ok");\n',
      "package.json": JSON.stringify({
        name: "cmd-inject-pkg",
        bin: {
          "$(whoami)": "bin/ok.mjs",
          "`id`": "bin/ok.mjs",
          "a; rm -rf /": "bin/ok.mjs",
          "a & calc": "bin/ok.mjs",
          "a | sh": "bin/ok.mjs",
          "line\nbreak": "bin/ok.mjs",
          "cr\rbreak": "bin/ok.mjs",
          badPathSub: "bin/$(whoami).mjs",
          badPathSemi: "bin/a;rm-rf.mjs",
          badPathAmp: "bin/a&calc.mjs",
          badPathTick: "bin/`id`.mjs"
        }
      }),
      "Cargo.toml": [
        "[package]",
        'name = "cargo-inject"',
        'version = "0.1.0"',
        "[[bin]]",
        'name = "x; $(whoami) & calc"',
        'path = "src/main.rs"'
      ].join("\n"),
      "pyproject.toml": [
        "[project]",
        'name = "py-inject"',
        'version = "0.1.0"',
        "[project.scripts]",
        '"$(whoami);rm" = "pkg:main"'
      ].join("\n"),
      "src/main.rs": "fn main() {}\n",
      "specs/api$(whoami);rm.yaml": "openapi: 3.0.3\ninfo:\n  title: x\n  version: '1'\npaths: {}\n"
    });

    const report = discoverProject(cwd);
    const allCommands = report.commands.map((c) => c.command).join("\n");
    for (const payload of ["$(whoami)", "`id`", "; rm -rf", "& calc", "| sh", "a;rm-rf", "a&calc"]) {
      assert.equal(
        allCommands.includes(payload),
        false,
        `Suggested commands leaked injectable payload ${payload}: ${allCommands}`
      );
    }
    assert.equal(report.entrypoints.filter((e) => e.kind === "cli").length, 0);

    // autoInferLockTarget must NEVER infer a CLI command from metacharacter bin paths
    assert.throws(
      () => autoInferLockTarget(cwd, { domain: "cli" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Null byte in explicit source/target throws CONFIG_INVALID
    assert.throws(
      () => autoInferLockTarget(cwd, { source: "node bin/ok.mjs\0; rm -rf /" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.throws(
      () => autoInferLockTarget(cwd, { source: "node bin/ok.mjs", target: "http://localhost:3000\0" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Hostile targets passed directly to lockProject must NEVER yield injectable verifyCommand
    const mockHttp = async (): Promise<HttpResponseObservation> => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: '{"ok":true}',
      json: { ok: true }
    });

    const hostileTargets = [
      "http://localhost:3000/$(whoami)",
      "http://localhost:3000/`id`",
      "http://localhost:3000/; rm -rf /",
      "http://localhost:3000/ & calc",
      "http://localhost:3000/ | sh",
      "http://localhost:3000/\nrm -rf /",
      "http://localhost:3000/\r\nwhoami",
      'http://localhost:3000/a\\"; rm -rf / #',
      "http://localhost:3000/%COMSPEC%"
    ];

    for (const hostile of hostileTargets) {
      const res = await lockProject(
        {
          cwd,
          domain: "api",
          source: "http://localhost:3000/",
          target: hostile,
          force: true,
          noSpec: true
        },
        { fetchWithTimeout: mockHttp }
      );
      if (/[\r\n]/.test(hostile)) {
        assert.equal(res.ok, false, `Expected baseline verification to reject control-char URL ${JSON.stringify(hostile)}`);
        assert.ok(
          res.baselineReport?.results.some((r) => r.failures?.some((f) => /control characters/i.test(f))),
          `Expected control characters failure for ${JSON.stringify(hostile)}`
        );
      } else {
        assert.equal(res.ok, true);
      }
      assert.equal(
        res.manifest.verifyCommand,
        'vibecode-anything verify --target "<target>"',
        `Expected sanitized placeholder for hostile target ${JSON.stringify(hostile)}, got: ${res.manifest.verifyCommand}`
      );
      assert.equal(/[\r\n\0]/.test(res.manifest.verifyCommand), false);
      assert.ok(res.warnings.some((w) => /shell metacharacters/i.test(w)));
    }

    // Even with noVerify: true, control-char targets must never leak raw newlines into verifyCommand
    const noVerifyControlRes = await lockProject(
      {
        cwd,
        domain: "api",
        source: "http://localhost:3000/",
        target: "http://localhost:3000/\r\nwhoami",
        force: true,
        noSpec: true,
        noVerify: true
      },
      { fetchWithTimeout: mockHttp }
    );
    assert.equal(noVerifyControlRes.ok, true);
    assert.equal(noVerifyControlRes.manifest.verifyCommand, 'vibecode-anything verify --target "<target>"');
    assert.equal(/[\r\n\0]/.test(noVerifyControlRes.manifest.verifyCommand), false);
    assert.ok(noVerifyControlRes.warnings.some((w) => /shell metacharacters/i.test(w)));

    // Legitimate space-containing CLI bin still works cleanly in autoInferLockTarget
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "space-cli", bin: { mycli: "./bin/my cli.mjs" } }),
      "utf8"
    );
    const spaceInferred = autoInferLockTarget(cwd, { domain: "cli" });
    assert.equal(spaceInferred.source, 'node "bin/my cli.mjs"');
  });
});

// =============================================================================
// 3. Prototype Pollution & Malformed JSON/TOML/YAML
// =============================================================================

test("adversarial 3: resists prototype pollution, Object.prototype lookup crashes, and malformed lock.json", async () => {
  await withIsolatedTemp("vibecode-adv-proto-", async ({ cwd }) => {
    const pollutedPkgJson = `{
      "__proto__": { "polluted": true },
      "constructor": { "prototype": { "polluted": true } },
      "name": "proto-test",
      "bin": { "__proto__": "x.js", "constructor": "y.js" },
      "scripts": { "__proto__": "echo pwn", "constructor": "echo ctor", "dev": "node index.js" },
      "dependencies": { "__proto__": "1.0.0", "constructor": "1.0.0", "toString": "1.0.0", "express": "^4.0.0" },
      "exports": { "__proto__": "./evil.js", "constructor": "./ctor.js", ".": "./src/index.ts" }
    }`;

    writeFiles(cwd, {
      "package.json": pollutedPkgJson,
      "pyproject.toml": [
        "[project]",
        'name = "py-proto"',
        "[project.scripts]",
        '__proto__ = "evil:main"',
        'constructor = "evil:ctor"',
        "[tool.poetry.dependencies]",
        'constructor = "1.0"',
        '__proto__ = "1.0"'
      ].join("\n"),
      "src/index.ts": [
        'import express from "express";',
        'app.constructor("/js-proto-crash");',
        'app.toString("/js-tostring-crash");',
        'app.get("/js-proto-crash", h);',
        'app.get("/real-js", h);'
      ].join("\n"),
      "app/main.py": [
        '@app.constructor("/py-proto-crash")',
        "def bad(): pass",
        '@app.get("/py-proto-crash")',
        "def good(): pass"
      ].join("\n")
    });

    const report = discoverProject(cwd);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);

    // Every extracted route must have a valid string HTTP method (never `[Function: Object]`)
    for (const r of report.routes) {
      assert.equal(typeof r.method, "string");
      assert.ok(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"].includes(r.method));
    }
    assert.ok(report.routes.some((r) => r.method === "GET" && r.path === "/real-js"));
    assert.ok(report.routes.some((r) => r.method === "GET" && r.path === "/py-proto-crash"));

    // Pretty formatter must render without TypeError
    const pretty = formatPrettyDiscovery(report);
    assert.ok(pretty.includes("proto-test"));

    // Package scripts manifest must not have own `__proto__` or `constructor` keys
    const pkgManifest = report.manifests.find((m) => m.kind === "package.json");
    assert.ok(pkgManifest?.scripts);
    assert.equal(Object.prototype.hasOwnProperty.call(pkgManifest.scripts, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pkgManifest.scripts, "constructor"), false);

    // Create a valid lock first, then fuzz `.vibecode/lock.json` with hostile payloads
    const locked = await lockProject({ cwd, domain: "repo", source: ".", noVerify: true });
    assert.equal(locked.ok, true);
    const lockPath = resolveLockPath(cwd);
    const validManifest = locked.manifest;

    // 3a. Valid lock.json with injected `__proto__` & extra property must return sanitized object with zero pollution
    const protoLockPayload = `{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"extraField":"evil",${JSON.stringify(validManifest).slice(1)}`;
    fs.writeFileSync(lockPath, protoLockPayload, "utf8");
    const parsedProto = readLockManifest(cwd);
    assert.ok(parsedProto);
    assert.equal(Object.prototype.hasOwnProperty.call(parsedProto, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsedProto, "extraField"), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // 3b. Malformed lock.json payloads must all be rejected cleanly with valid=false
    const invalidPayloads: Array<[string, string]> = [
      ["array root", "[]"],
      ["null root", "null"],
      ["number root", "42"],
      ["string root", '"hello"'],
      ["empty object", "{}"],
      ["invalid lockedAt date", JSON.stringify({ ...validManifest, lockedAt: "not-a-date" })],
      ["huge name string", JSON.stringify({ ...validManifest, name: "A".repeat(10_000) })],
      ["huge source string", JSON.stringify({ ...validManifest, source: "B".repeat(50_000) })],
      ["non-safe-int invariants", JSON.stringify({ ...validManifest, visibleInvariants: 1e30 })],
      ["negative invariants", JSON.stringify({ ...validManifest, holdoutInvariants: -1 })],
      ["out-of-range parity", JSON.stringify({ ...validManifest, baselineHardParity: 1.5 })],
      [
        "contradictory baselineVerified/baselineGate",
        JSON.stringify({ ...validManifest, baselineVerified: true, baselineGate: "unverified" })
      ],
      ["fingerprinted .env", JSON.stringify({ ...validManifest, fingerprintedFiles: [".env"] })],
      ["fingerprinted drive-relative", JSON.stringify({ ...validManifest, fingerprintedFiles: ["C:evil.js"] })],
      ["fingerprinted UNC", JSON.stringify({ ...validManifest, fingerprintedFiles: ["\\\\server\\share\\x"] })],
      ["fingerprinted null byte", JSON.stringify({ ...validManifest, fingerprintedFiles: ["src/a\0b.ts"] })],
      ["fingerprinted traversal", JSON.stringify({ ...validManifest, fingerprintedFiles: ["../../etc/passwd"] })],
      [
        "fingerprinted excessive count",
        JSON.stringify({
          ...validManifest,
          fingerprintedFiles: Array.from({ length: 150 }, (_, i) => `f${i}.ts`)
        })
      ],
      ["newline in verifyCommand", JSON.stringify({ ...validManifest, verifyCommand: "vibecode\nrm -rf /" })],
      ["oversized lock.json (>1 MiB)", `{"pad":"${"x".repeat(1024 * 1024 + 64)}"}`]
    ];

    for (const [label, payload] of invalidPayloads) {
      fs.writeFileSync(lockPath, payload, "utf8");
      const status = checkLockStatus(cwd);
      assert.equal(status.exists, true, `${label}: exists should be true`);
      assert.equal(status.valid, false, `${label}: malformed lock.json must be invalid`);
      assert.ok(status.issues.length > 0, `${label}: expected validation issues`);
      assert.equal(readLockManifest(cwd), null, `${label}: readLockManifest must return null`);
    }

    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

// =============================================================================
// 4. ReDoS & Resource Exhaustion (< 200ms SLA)
// =============================================================================

test("adversarial 4: finishes pathological 250KB inputs, deep dirs, >maxFiles, binary NULs, BOM, CRLF/CR in <200ms", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["JS repeated app.get(", () => extractRoutesFromSource("app.get(".repeat(30_000), "a.ts")],
    ["JS repeated app.route({", () => extractRoutesFromSource("app.route({".repeat(22_000), "b.ts")],
    [
      "JS deeply nested closed app.route({ ... })",
      () => extractRoutesFromSource("app.route({".repeat(8_000) + "})".repeat(8_000), "c.ts")
    ],
    ["JS unclosed quotes + parens", () => extractRoutesFromSource('app.get("'.repeat(25_000), "d.ts")],
    ["JS comment storm", () => extractRoutesFromSource("/* x */ // y\n".repeat(18_000), "e.ts")],
    [
      "Next App export { unclosed storm",
      () => extractFileSystemRoutes(["app/api/x/route.ts"], () => "export { ".repeat(25_000))
    ],
    ["Python repeated @app.route(", () => extractRoutesFromSource("@app.route(".repeat(22_000), "a.py")],
    [
      "Python deeply nested closed @app.route(...)",
      () => extractRoutesFromSource("@app.route(".repeat(10_000) + ")".repeat(10_000), "b.py")
    ],
    ["Python repeated APIRouter(", () => extractRoutesFromSource("r=APIRouter(".repeat(20_000), "c.py")],
    [
      "Python unclosed triple quote + comments",
      () => extractRoutesFromSource("# comment\n".repeat(20_000) + '"""' + "x".repeat(40_000), "d.py")
    ],
    ["redactLockValue 250KB a*", () => redactLockValue("a".repeat(250_000))],
    ["redactLockValue 250KB /*", () => redactLockValue("/".repeat(250_000))],
    [
      "redactLockValue 240KB vault token",
      () => redactLockValue(`${"a".repeat(120_000)}/.vibecode-vault/abc/holdouts.json ${"b".repeat(120_000)}`)
    ]
  ];

  for (const [label, fn] of cases) {
    const started = performance.now();
    fn();
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 200, `${label} exceeded 200ms ReDoS budget: ${elapsedMs.toFixed(1)}ms`);
  }

  // Long (>512 char) prefix before `.vibecode-vault` must STILL be redacted!
  const deepVaultPath = `${"a".repeat(650)}/.vibecode-vault/deadbeef/holdouts.json`;
  const redactedDeep = redactLockValue(deepVaultPath);
  assert.equal(redactedDeep.includes(".vibecode-vault"), false);
  assert.equal(redactedDeep.includes("holdouts.json"), false);

  // UTF-8 BOM, CRLF, standalone CR, and late NUL-byte binary rejection
  const bomAndCrJs = '\uFEFF// comment\rapp.get("/cr-route", h)\r\napp.post("/crlf-route", h)\n';
  const jsRoutes = extractRoutesFromSource(bomAndCrJs, "mixed.ts");
  const jsSigs = new Set(jsRoutes.map((r) => `${r.method} ${r.path}`));
  assert.ok(jsSigs.has("GET /cr-route"), "standalone CR comment must not swallow route");
  assert.ok(jsSigs.has("POST /crlf-route"));

  const bomAndCrPy = '\uFEFF# py comment\r@app.get("/py-cr")\rdef f(): pass\r\n@app.post("/py-crlf")\r\ndef g(): pass\n';
  const pyRoutes = extractRoutesFromSource(bomAndCrPy, "mixed.py");
  const pySigs = new Set(pyRoutes.map((r) => `${r.method} ${r.path}`));
  assert.ok(pySigs.has("GET /py-cr"), "standalone CR Python comment must not swallow route");
  assert.ok(pySigs.has("POST /py-crlf"));

  // Late NUL byte (> 8192 bytes into file) must still be treated as binary
  const lateNullContent = `app.get("/late-null", h);\n${" ".repeat(12_000)}\0binary`;
  assert.deepEqual(extractRoutesFromSource(lateNullContent, "late-null.ts"), []);

  // Deep nesting (>20 levels), >maxFiles (1100 files), PORT= storm, late NUL file on disk
  await withIsolatedTemp("vibecode-adv-res-", ({ cwd }) => {
    // 25 levels deep directory
    const deepRel = Array.from({ length: 25 }, (_, i) => `d${i}`).join("/");
    writeFiles(cwd, {
      [`${deepRel}/deep.ts`]: 'app.get("/too-deep", h);\n',
      "src/late-null.ts": Buffer.concat([Buffer.from('app.get("/late-bin", h);\n'), Buffer.alloc(10_000, 0x20), Buffer.from([0x00])]),
      "src/port-storm.ts": `// ${"PORT=".repeat(40_000)}\napp.listen(4321);\n`,
      ".env.example": "\uFEFFPORT=7777\rAPI_KEY=do-not-emit\r"
    });

    // 1100 tiny files in a sibling folder to exceed default maxFiles (500)
    const manyDir = path.join(cwd, "many");
    fs.mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 1100; i++) {
      fs.writeFileSync(path.join(manyDir, `f${String(i).padStart(4, "0")}.txt`), "x", "utf8");
    }

    const started = performance.now();
    const report = discoverProject(cwd, { maxDepth: 99 }); // clamped internally to MAX_ALLOWED_DEPTH (12)
    const elapsedMs = performance.now() - started;
    assert.equal(report.stats.truncated, true);
    assert.equal(report.stats.filesScanned, 500);
    assert.equal(report.routes.some((r) => r.path === "/too-deep"), false);
    assert.equal(report.routes.some((r) => r.path === "/late-bin"), false);
    assert.equal(safeReadTextFile(path.join(cwd, "src/late-null.ts")), null);
    assert.ok(report.ports.includes(7777), "BOM + CR .env.example PORT should be extracted");
    assert.ok(elapsedMs < 10_000, `bounded discovery took too long: ${elapsedMs.toFixed(1)}ms`);
  });
});

// =============================================================================
// 5. Secret & Holdout Vault Leakage
// =============================================================================

test("adversarial 5: zero raw secrets, headers, env creds, or holdout vault paths/IDs leak anywhere", async () => {
  await withIsolatedTemp("vibecode-adv-secrets-", async ({ cwd, vaultDir }) => {
    const secrets = [
      "sk-live-123",
      "supersecret",
      "jwt-top-secret-999",
      "prod-key-secret-456",
      "bearer-tok-xyz789",
      "x-api-key-val-888",
      "sess_cookie_secret_777",
      "query-tok-abc",
      "query-apikey-xyz",
      "query-access-123",
      "route-secret-tok",
      "basic-user:basic-pass",
      ".vibecode-vault",
      vaultDir
    ];

    writeFiles(cwd, {
      ".env": "PORT=9111\nAPI_KEY=sk-live-123\nDATABASE_URL=postgres://admin:supersecret@db:5432/prod\nJWT_SECRET=jwt-top-secret-999\n",
      ".env.local": "PORT=9112\nAPI_KEY_PROD=prod-key-secret-456\n",
      ".env.production": "PORT=9113\nJWT_SECRET=jwt-top-secret-999\n",
      ".env.example": "PORT=8080\nAPI_KEY=sk-live-123\nDATABASE_URL=postgres://admin:supersecret@db:5432/prod\nJWT_SECRET=jwt-top-secret-999\n",
      "package.json": JSON.stringify({
        name: "secret-app",
        scripts: {
          dev: `API_KEY=sk-live-123 API_KEY_PROD=prod-key-secret-456 JWT_SECRET=jwt-top-secret-999 DATABASE_URL=postgres://admin:supersecret@db:5432/prod node server.js`,
          probe: `curl -H "Authorization: Bearer bearer-tok-xyz789" -H "X-Api-Key: x-api-key-val-888" -H "Cookie: session=sess_cookie_secret_777" "https://basic-user:basic-pass@api.local/v1?token=query-tok-abc&api_key=query-apikey-xyz&access_token=query-access-123" ${vaultDir}/abc/holdouts.json`
        }
      }),
      "src/server.ts": [
        'import express from "express";',
        'app.get("/cb?token=route-secret-tok&api_key=query-apikey-xyz&access_token=query-access-123", h);',
        "app.listen(8080);"
      ].join("\n"),
      "broken-openapi.json": `{"openapi":"3.0.0", ${vaultDir}/abc/holdouts.json`
    });

    const discReport = discoverProject(cwd);
    const discPretty = formatPrettyDiscovery(discReport);
    const discAll = `${JSON.stringify(discReport)}\n${discPretty}`;

    assert.deepEqual(discReport.ports, [8080]);
    for (const secret of secrets) {
      assert.equal(discAll.includes(secret), false, `Discovery leaked secret/vault token: ${secret}`);
    }

    // Lock with secrets in source, name, headers, and real holdout invariants
    const mockHttp = async (): Promise<HttpResponseObservation> => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: '{"ok":true}',
      json: { ok: true }
    });

    // Also test a CLI lock so holdout invariants are created in vaultDir and checked for zero leakage
    writeFiles(cwd, {
      "bin/tool.mjs": [
        "const a = process.argv.slice(2);",
        'if (a.includes("--help") || a.length === 0) { console.log("Usage: tool run\\n\\nCommands:\\n  run  Run task\\n\\nOptions:\\n  --help  Show help"); process.exit(0); }',
        'if (a[0] === "run") { console.log(JSON.stringify({ ok: true })); process.exit(0); }',
        'console.error("unknown"); process.exit(2);'
      ].join("\n")
    });

    const cliLocked = await lockProject({
      cwd,
      domain: "cli",
      source: "node bin/tool.mjs",
      name: `tool-app JWT_SECRET=jwt-top-secret-999 ${vaultDir}/h/holdouts.json`,
      probes: ["run"]
    });
    assert.equal(cliLocked.ok, true);
    assert.ok(cliLocked.manifest.holdoutInvariants >= 1);

    const holdouts = readHoldouts(cwd);
    assert.ok(holdouts.length >= 1);
    const holdoutIds = holdouts.map((h) => h.id);
    const lockFileText = fs.readFileSync(cliLocked.lockPath, "utf8");
    const contractFileText = fs.readFileSync(cliLocked.contractPath, "utf8");
    const cliVisible = [
      lockFileText,
      contractFileText,
      cliLocked.manifest.verifyCommand,
      formatPrettyLock(cliLocked),
      formatPrettyLockCheck(checkLockStatus(cwd))
    ].join("\n");

    for (const hid of holdoutIds) {
      assert.equal(cliVisible.includes(hid), false, `Holdout invariant ID leaked into visible lock outputs: ${hid}`);
    }
    assert.equal(cliVisible.includes(vaultDir), false);
    assert.equal(cliVisible.includes(".vibecode-vault"), false);
    assert.equal(cliVisible.includes("jwt-top-secret-999"), false);

    // API lock with auth headers + userinfo + query tokens + cookie
    const apiLocked = await lockProject(
      {
        cwd,
        domain: "api",
        force: true,
        source:
          "https://basic-user:basic-pass@localhost:8080/v1?token=query-tok-abc&api_key=query-apikey-xyz&access_token=query-access-123",
        headers: {
          Authorization: "Bearer bearer-tok-xyz789",
          "X-Api-Key": "x-api-key-val-888",
          Cookie: "session=sess_cookie_secret_777"
        }
      },
      { fetchWithTimeout: mockHttp }
    );
    assert.equal(apiLocked.ok, true);
    const apiVisible = [
      fs.readFileSync(apiLocked.lockPath, "utf8"),
      fs.readFileSync(apiLocked.contractPath, "utf8"),
      apiLocked.manifest.verifyCommand,
      ...apiLocked.warnings,
      ...apiLocked.nextSteps,
      formatPrettyLock(apiLocked),
      formatPrettyLockCheck(checkLockStatus(cwd))
    ].join("\n");

    for (const secret of [
      "basic-user:basic-pass",
      "query-tok-abc",
      "query-apikey-xyz",
      "query-access-123",
      "bearer-tok-xyz789",
      "x-api-key-val-888",
      "sess_cookie_secret_777",
      ".vibecode-vault",
      vaultDir
    ]) {
      assert.equal(apiVisible.includes(secret), false, `API lock leaked secret/vault token: ${secret}`);
    }

    // Trivial VIBECODE_VAULT_DIR="/" must not destroy normal URLs in redactLockValue
    const prev = process.env.VIBECODE_VAULT_DIR;
    try {
      process.env.VIBECODE_VAULT_DIR = "/";
      assert.equal(redactLockValue("https://localhost:3000/api/health"), "https://localhost:3000/api/health");
    } finally {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  });
});

// =============================================================================
// 6. Lock Integrity, Tamper Bypasses, Symlinks, Concurrency & Path Normalization
// =============================================================================

test("adversarial 6: detects subtle contract edits, symlinked .vibecode/lock/contract, handles concurrency & cross-OS paths", async () => {
  await withIsolatedTemp("vibecode-adv-lock-", async ({ cwd, outsideDir, vaultDir }) => {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "integrity-lib", type: "module", main: "./src/index.mjs" }),
      "src/index.mjs": "export function alpha() { return 1; }\nexport function beta() { return 2; }\n"
    });

    // 6a. Windows vs POSIX path normalization in computeWorkspaceFingerprint
    const fpPosix = computeWorkspaceFingerprint(cwd, ["src/index.mjs"]);
    const fpWin = computeWorkspaceFingerprint(cwd, ["src\\index.mjs"]);
    assert.deepEqual(fpWin.files, fpPosix.files);
    assert.equal(fpWin.sha256, fpPosix.sha256);
    assert.equal(
      fpWin.files.every((f) => !f.includes("\\")),
      true,
      "fingerprintedFiles must always be normalized to POSIX forward slashes"
    );

    // 6b. Concurrent lockProject without force: exactly one succeeds, one throws CONFIG_INVALID
    const settledNoForce = await Promise.allSettled([
      lockProject({ cwd, domain: "repo", source: "." }),
      lockProject({ cwd, domain: "repo", source: "." })
    ]);
    const fulfilledNoForce = settledNoForce.filter((r) => r.status === "fulfilled");
    const rejectedNoForce = settledNoForce.filter((r) => r.status === "rejected");
    assert.equal(fulfilledNoForce.length, 1);
    assert.equal(rejectedNoForce.length, 1);
    assert.ok(
      rejectedNoForce[0].reason instanceof VibecodeError && rejectedNoForce[0].reason.code === "CONFIG_INVALID"
    );
    assert.equal(checkLockStatus(cwd).valid, true);

    // 6c. Concurrent & repeated lockProject WITH force=true: all succeed cleanly, zero leftover .tmp files
    const concurrentForced = await Promise.all([
      lockProject({ cwd, domain: "repo", source: ".", force: true, name: "run-1" }),
      lockProject({ cwd, domain: "repo", source: ".", force: true, name: "run-2" }),
      lockProject({ cwd, domain: "repo", source: ".", force: true, name: "run-3" })
    ]);
    for (const res of concurrentForced) assert.equal(res.ok, true);
    const vibecodeEntries = fs.readdirSync(path.join(cwd, ".vibecode"));
    assert.equal(
      vibecodeEntries.some((f) => f.endsWith(".tmp")),
      false,
      `Leftover .tmp files found after concurrent lockProject: ${vibecodeEntries.join(", ")}`
    );

    // Verify holdout vault isolation (strictly inside vaultDir, never home)
    const vaultPath = resolveHoldoutVaultPath(cwd);
    assert.ok(vaultPath.startsWith(path.resolve(vaultDir)));

    const baseContractRaw = fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8");

    // 6d. Subtle whitespace tamper in contract.json
    fs.writeFileSync(path.join(cwd, ".vibecode", "contract.json"), `${baseContractRaw} `, "utf8");
    const wsTamper = checkLockStatus(cwd);
    assert.equal(wsTamper.contractTampered, true);
    assert.equal(wsTamper.valid, false);

    // 6e. Subtle JSON property/invariant edit in contract.json
    const parsedContract = JSON.parse(baseContractRaw) as {
      target: { name: string };
      invariants: Array<Record<string, unknown>>;
    };
    parsedContract.target.name = "quietly-renamed";
    fs.writeFileSync(
      path.join(cwd, ".vibecode", "contract.json"),
      `${JSON.stringify(parsedContract, null, 2)}\n`,
      "utf8"
    );
    const propTamper = checkLockStatus(cwd);
    assert.equal(propTamper.contractTampered, true);
    assert.equal(propTamper.valid, false);

    // Restore original contract -> clean again
    fs.writeFileSync(path.join(cwd, ".vibecode", "contract.json"), baseContractRaw, "utf8");
    assert.equal(checkLockStatus(cwd).valid, true);

    // 6f. Directory masquerading as contract.json must NOT crash checkLockStatus
    fs.rmSync(path.join(cwd, ".vibecode", "contract.json"), { force: true });
    fs.mkdirSync(path.join(cwd, ".vibecode", "contract.json"));
    const dirContractCheck = checkLockStatus(cwd);
    assert.equal(dirContractCheck.valid, false);
    assert.equal(dirContractCheck.contractTampered, true);
    fs.rmSync(path.join(cwd, ".vibecode", "contract.json"), { recursive: true, force: true });
    fs.writeFileSync(path.join(cwd, ".vibecode", "contract.json"), baseContractRaw, "utf8");

    // 6g. Symlinked .vibecode/contract.json & .vibecode/lock.json (when OS allows file symlinks)
    const outsideContract = path.join(outsideDir, "fake-contract.json");
    const outsideLock = path.join(outsideDir, "fake-lock.json");
    fs.writeFileSync(outsideContract, baseContractRaw, "utf8");
    fs.writeFileSync(outsideLock, fs.readFileSync(resolveLockPath(cwd), "utf8"), "utf8");

    const contractFilePath = path.join(cwd, ".vibecode", "contract.json");
    fs.rmSync(contractFilePath, { force: true });
    if (tryFileSymlink(outsideContract, contractFilePath)) {
      const symContractCheck = checkLockStatus(cwd);
      assert.equal(symContractCheck.valid, false);
      assert.equal(symContractCheck.contractTampered, true);
      assert.ok(symContractCheck.issues.some((i) => /symlink/i.test(i)));

      await assert.rejects(
        () => lockProject({ cwd, domain: "repo", source: ".", force: true }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      fs.rmSync(contractFilePath, { force: true });
    }
    fs.writeFileSync(contractFilePath, baseContractRaw, "utf8");

    const lockFilePath = resolveLockPath(cwd);
    const savedLockRaw = fs.readFileSync(lockFilePath, "utf8");
    fs.rmSync(lockFilePath, { force: true });
    if (tryFileSymlink(outsideLock, lockFilePath)) {
      assert.equal(readLockManifest(cwd), null);
      const symLockCheck = checkLockStatus(cwd);
      assert.equal(symLockCheck.exists, true);
      assert.equal(symLockCheck.valid, false);
      assert.ok(symLockCheck.issues.some((i) => /symlink/i.test(i)));

      await assert.rejects(
        () => lockProject({ cwd, domain: "repo", source: ".", force: true }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      fs.rmSync(lockFilePath, { force: true });
    }
    fs.writeFileSync(lockFilePath, savedLockRaw, "utf8");

    // 6h. Symlinked `.vibecode` directory pointing outside workspace (works on Windows via junction AND POSIX!)
    fs.rmSync(path.join(cwd, ".vibecode"), { recursive: true, force: true });
    writeFiles(outsideDir, {
      "ext-vibecode/lock.json": savedLockRaw,
      "ext-vibecode/contract.json": baseContractRaw
    });
    createDirLink(path.join(outsideDir, "ext-vibecode"), path.join(cwd, ".vibecode"));

    assert.equal(readLockManifest(cwd), null);
    const symDirCheck = checkLockStatus(cwd);
    assert.equal(symDirCheck.valid, false);
    assert.ok(symDirCheck.issues.some((i) => /symlink/i.test(i)));
    await assert.rejects(
      () => lockProject({ cwd, domain: "repo", source: ".", force: true }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
});
