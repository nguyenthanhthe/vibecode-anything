import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import {
  MAX_FIXTURE_SEED_BYTES,
  MAX_FIXTURE_SNAPSHOT_FILES,
  MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES,
  captureWorkspaceSnapshots,
  formatPrettyFixtureSummary,
  restoreWorkspaceSnapshots,
  runWithFixtures,
  validateContractFixtures,
  type FixtureRunSummary
} from "../dist/core/fixtures.js";
import { lintContract } from "../dist/core/lint.js";
import { readContract, readHoldouts, resolveWorkspace } from "../dist/core/store.js";
import {
  buildContractFromTests,
  detectTestFramework,
  formatPrettyTestImport,
  ingestFromTests,
  parseTestSuiteText,
  scanTestSuitePath,
  type ImportTestsOptions
} from "../dist/discovery/test-importer.js";

const ANSI_ESC_RE = /[\x1b\x9b\x90\x9d\u202a-\u202e\u2066-\u2069]/;

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // best-effort cleanup
  }
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

async function withTempWorkspaceAndVault<T>(
  prefix: string,
  fn: (dir: string, vaultDir: string) => Promise<T> | T
): Promise<T> {
  const dir = makeTempDir(prefix);
  const vaultDir = makeTempDir(`${prefix}vault-`);
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn(dir, vaultDir);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    cleanupDir(dir);
    cleanupDir(vaultDir);
  }
}

function createSymlinkOrSkip(
  target: string,
  linkPath: string,
  type: "file" | "dir" | "junction"
): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

function safeUnlinkSymlink(linkPath: string): void {
  try {
    if (fs.lstatSync(linkPath).isSymbolicLink()) {
      try {
        fs.unlinkSync(linkPath);
      } catch {
        if (process.platform === "win32") fs.rmdirSync(linkPath);
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

function measureBoundedMs(fn: () => void): number {
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  fn();
  const wallMs = performance.now() - wallStart;
  const cpuDelta = process.cpuUsage(cpuStart);
  const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
  return Math.min(wallMs, cpuMs);
}

// ============================================================================
// PART A: Adversarial Attacks on `src/discovery/test-importer.ts`
// ============================================================================

test("importer ReDoS / O(N^2) bombs stay strictly O(N) (< 250ms)", () => {
  // Warmup JIT
  detectTestFramework('import test from "node:test";', "warmup.test.ts");
  parseTestSuiteText('test("w", async () => { const r = await fetch("/w"); expect(r.status).toBe(200); });', "w.test.ts");
  parseTestSuiteText('import requests\ndef test_w():\n    r = requests.get("/w")\n    assert r.status_code == 200\n', "test_w.py");

  // 1. Space-padded Python `import` ReDoS bomb (250KB)
  const pyImportRedos = `import requests\nimport${" ".repeat(250_000)}\n`;
  const tPyRedos = measureBoundedMs(() => {
    assert.equal(detectTestFramework(pyImportRedos, "tests"), "pytest");
  });
  assert.ok(tPyRedos < 250, `detectPythonFromText ReDoS bomb took ${tPyRedos.toFixed(1)}ms`);

  // 2. 250KB nested template literals `${`${...`
  const nestedTemplates = `test("tpl", () => { const s = ${"`${".repeat(85_000)} });`;
  const tTpl = measureBoundedMs(() => {
    const parsed = parseTestSuiteText(nestedTemplates, "nested-tpl.test.ts");
    assert.equal(parsed.cases.length, 0);
  });
  assert.ok(tTpl < 250, `250KB nested template literals took ${tTpl.toFixed(1)}ms`);

  // 3. 250KB unclosed strings & unclosed block comments
  const unclosedBomb = `test("u", () => { const a = "${"x".repeat(125_000)}\n/* ${"y".repeat(125_000)}`;
  const tUnclosed = measureBoundedMs(() => {
    parseTestSuiteText(unclosedBomb, "unclosed.test.ts");
  });
  assert.ok(tUnclosed < 250, `250KB unclosed strings/comments took ${tUnclosed.toFixed(1)}ms`);

  // 4. 5,000 chained Supertest `.expect().send().set().query()`
  let chain5k = 'import request from "supertest";\ntest("chain5k", async () => { await request(app).get("/chain")';
  for (let i = 0; i < 5000; i++) {
    chain5k += `.set("X-H-${i}", "v").query({ q${i}: "1" }).send({ a: ${i} }).expect({ k${i}: 1 })`;
  }
  chain5k += ".expect(200); });";
  let chainParsed: ReturnType<typeof parseTestSuiteText> | undefined;
  const tChain = measureBoundedMs(() => {
    chainParsed = parseTestSuiteText(chain5k, "chain5k.test.ts");
  });
  assert.ok(tChain < 250, `5,000 chained supertest calls took ${tChain.toFixed(1)}ms`);
  assert.equal(chainParsed?.cases.length, 1);
  assert.ok(Object.keys((chainParsed?.cases[0].invariant.expected.jsonSubset as Record<string, unknown>) ?? {}).length <= 128);
  assert.ok(Object.keys(chainParsed?.cases[0].invariant.input.headers ?? {}).length <= 128);
  assert.ok(Object.keys(chainParsed?.cases[0].invariant.input.query ?? {}).length <= 128);

  // 5. 3,000 calls + 3,000 expect/toThrow assertions in a single block (O(1) var/CLI lookup)
  let manyCalls = 'import test from "node:test";\ntest("many", async () => {\n';
  for (let i = 0; i < 3000; i++) manyCalls += `const r${i} = await fetch("/p/${i}");\n`;
  for (let i = 0; i < 3000; i++) manyCalls += 'expect(unknownVar.status).toBe(200); expect(() => fn()).toThrow();\n';
  manyCalls += "});";
  const tMany = measureBoundedMs(() => {
    parseTestSuiteText(manyCalls, "many.test.ts");
  });
  assert.ok(tMany < 250, `3,000 calls + 3,000 expects took ${tMany.toFixed(1)}ms`);

  // 6. 250KB regex-like slashes `a / b / c / ...` and unclosed regex lines
  const slashes250 = `test("sl", () => { const x = ${"a / ".repeat(65_000)}b; const y = / ${"z ".repeat(5000)}\n });`;
  const tSlashes = measureBoundedMs(() => {
    parseTestSuiteText(slashes250, "slashes.test.ts");
  });
  assert.ok(tSlashes < 250, `250KB slashes took ${tSlashes.toFixed(1)}ms`);

  // 7. 250KB deeply nested Python indentation + triple-quoted strings + unclosed f-string braces
  const pyParts = ["import pytest\nimport requests\n"];
  for (let i = 0; i < 420; i++) {
    pyParts.push(`${" ".repeat((i % 80) * 2)}v_${i} = """${"abc ".repeat(140)}"""\n`);
  }
  pyParts.push(`F = f"${"{".repeat(12_000)}"\n`);
  pyParts.push('def test_after_deep_python():\n    r = requests.get("/py-ok")\n    assert r.status_code == 200\n');
  const pyBomb = pyParts.join("");
  assert.ok(Buffer.byteLength(pyBomb, "utf8") >= 250 * 1024);
  let pyParsed: ReturnType<typeof parseTestSuiteText> | undefined;
  const tPy = measureBoundedMs(() => {
    pyParsed = parseTestSuiteText(pyBomb, "test_deep_bomb.py");
  });
  assert.ok(tPy < 250, `250KB Python deep indent + triple quotes took ${tPy.toFixed(1)}ms`);
  assert.equal(pyParsed?.cases.length, 1);

  // 8. 250KB massive JSON object literal inside `.send({...})`
  let bigSend = 'import request from "supertest";\ntest("bigSend", async () => { await request(app).post("/big").send({';
  for (let i = 0; i < 18_000; i++) bigSend += `"k${i}":"val${i}",`;
  bigSend += '"end":1}).expect(200); });';
  assert.ok(Buffer.byteLength(bigSend, "utf8") >= 250 * 1024);
  let bigParsed: ReturnType<typeof parseTestSuiteText> | undefined;
  const tBigSend = measureBoundedMs(() => {
    bigParsed = parseTestSuiteText(bigSend, "big-send.test.ts");
  });
  assert.ok(tBigSend < 250, `250KB .send({...}) took ${tBigSend.toFixed(1)}ms`);
  assert.equal(bigParsed?.cases.length, 1);
  assert.ok(Object.keys((bigParsed?.cases[0].invariant.input.body as Record<string, unknown>) ?? {}).length <= 128);
});

test("importer eliminates secret, ANSI/C1/OSC/DCS/bidi, and active vault exfiltration across contract, holdouts, SPEC.md, warnings, and pretty output", async () => {
  await withTempWorkspaceAndVault("vibecode-adv-sec-", async (dir, vaultDir) => {
    const dynStripe = ["sk", "live", "99887766554433221100"].join("_");
    const dynStripeTail = "99887766554433221100";
    const dynGh = ["ghp", "ZzYyXxWwVvUuTtSsRrQq123456"].join("_");
    const dynAws = ["AK", "IA", "IOSFODNN7ADVERSR"].join("");
    const dynBearer = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZHZ1c2VyIn0.advsigvalue998877";
    const rawPass = "SuperSecretPassword_9988";
    const rawCookie = "sid=topsecret_cookie_9988";
    const rawCsrf = "csrf_secret_token_7766";
    const rawQuerySecret = "query_secret_value_5544";
    const rawApiKeyVal = "raw_api_key_body_3322";
    const vaultFilePath = `${vaultDir}/holdouts.json`;

    // ANSI-split secret & C1/OSC/DCS/bidi Trojan Source escapes
    const ansiSplitStripe = `\\x1b[31m${["sk", "li"].join("_")}\\x1b[0m${["ve", dynStripeTail].join("_")}`;
    const oscEsc = "\\x1b]0;spoofed-title\\x07";
    const dcsEsc = "\\x1bP1$r0m\\x1b\\\\";
    const c1Esc = "\\x9b31mred\\x9b0m";
    const bidiEsc = "\\u202e\\u2066trojan\\u2069";
    const es6Ansi = "\\u{1b}[31mSet-Cookie\\u{1b}[0m";

    writeFiles(dir, {
      "tests/secret-gauntlet.test.ts": `
// Comment leaking ${dynStripe} and ${vaultFilePath} and .vibecode-vault/holdouts.json
import request from "supertest";
import { execFileSync } from "node:child_process";

const DYN_TOKEN = ["sk", "live", "${dynStripeTail}"].join("_");

describe("Auth ${oscEsc}${dcsEsc}${c1Esc}${bidiEsc} ${vaultFilePath}", () => {
  it(\`visible login \${["sk","live","${dynStripeTail}"].join("_")} \${DYN_TOKEN} ${ansiSplitStripe} Bearer ${dynBearer} .vibecode-vault/holdouts.json\`, async () => {
    const res = await request(app)
      .post(\`https://admin:${rawPass}@api.local:\${PORT}/v1/login?api_key=${rawQuerySecret}&token=${dynGh}&csrf_token=${rawCsrf}&.vibecode-vault/holdouts.json=1&page=1\`)
      .set("Authorization", "Bearer ${dynBearer}")
      .set("X-Api-Key", "${dynStripe}")
      .set("Cookie", "${rawCookie}")
      .set("Set-Cookie", "${rawCookie}")
      .set("X-CSRF-Token", "${rawCsrf}")
      .set("\\x1b[31mX-Auth-Token\\x1b[0m", "${dynGh}")
      .set("X-Vault-${vaultFilePath}", "should-drop")
      .set("X-Safe-Note", "aws=${dynAws} ${bidiEsc}")
      .send({
        ok: true,
        password: "${rawPass}",
        token: "${rawQuerySecret}",
        secret: "${rawCsrf}",
        csrfToken: "${rawCsrf}",
        api_key: "${rawApiKeyVal}",
        dyn: DYN_TOKEN,
        vaultRef: ${JSON.stringify(vaultFilePath)}
      })
      .expect("${es6Ansi}", "${rawCookie}")
      .expect("X-CSRF-Token", "${rawCsrf}")
      .expect("Content-Type", "application/json")
      .expect(200);

    expect(res.body.api_key).toBe("${rawApiKeyVal}");
    expect(res.body.password).toBe("${rawPass}");
    expect(res.body[${JSON.stringify(vaultFilePath)}]).toBe("v");
    expect(res.body["\\x1b[31mcleanField\\x1b[0m"]).toBe("ok");
  });

  it("visible health check", async () => {
    const res = await fetch("https://admin:${rawPass}@api.local/v1/health?api_key=${rawQuerySecret}&ok=true");
    expect(res.status).toBe(200);
  });

  it("visible CLI command with split-flag secret", () => {
    const out = execFileSync(process.execPath, [
      "cli.js",
      "sync",
      "--token",
      "${rawQuerySecret}",
      "-H",
      "X-Api-Key: ${dynStripe}"
    ]);
    expect(out).toContain("synced");
  });

  it("invalid unauthorized holdout with ${dynStripe} and ${vaultFilePath}", async () => {
    const res = await request(app)
      .post("https://admin:${rawPass}@api.local/v1/admin-secret-holdout?token=${dynGh}")
      .set("Authorization", "Bearer ${dynBearer}")
      .send({ password: "${rawPass}" })
      .expect(401);
    expect(res.body.error).toBe("denied");
  });
});
`
    });

    const result = await ingestFromTests("tests", { cwd: dir, name: "adv-secret-app" });
    assert.ok(result.importedCount >= 4);
    assert.ok(result.holdoutCount >= 1);

    const ws = resolveWorkspace(dir);
    const diskContract = readContract(dir);
    const diskHoldouts = readHoldouts(dir);
    const specText = fs.readFileSync(ws.specPath, "utf8");
    const prettyPlain = formatPrettyTestImport(result, { color: false });

    // Lint visible contract: ZERO SECRET_EXPOSED issues!
    const lint = lintContract(result.contract);
    const secretIssues = lint.issues.filter((i) => i.code === "SECRET_EXPOSED");
    assert.equal(secretIssues.length, 0, `Unexpected SECRET_EXPOSED issues: ${JSON.stringify(secretIssues)}`);
    assert.equal(lint.ok, true, `Expected lint.ok === true, got: ${JSON.stringify(lint.issues)}`);

    const surfaces: Array<[string, string]> = [
      ["result.contract", JSON.stringify(result.contract)],
      ["diskContract", JSON.stringify(diskContract)],
      ["diskHoldouts", JSON.stringify(diskHoldouts)],
      ["warnings", JSON.stringify(result.warnings)],
      ["SPEC.md", specText],
      ["formatPrettyTestImport", prettyPlain]
    ];

    const forbiddenSubstrings = [
      dynStripe,
      dynStripeTail,
      dynGh,
      dynAws,
      dynBearer,
      rawPass,
      rawCookie,
      rawCsrf,
      rawQuerySecret,
      rawApiKeyVal,
      vaultDir,
      vaultDir.replace(/\\/g, "/"),
      ".vibecode-vault",
      "holdouts.json"
    ];

    for (const [surfaceName, content] of surfaces) {
      for (const secret of forbiddenSubstrings) {
        assert.equal(
          content.includes(secret),
          false,
          `Leak detected in ${surfaceName}: found forbidden substring ${JSON.stringify(secret.slice(0, 12))}...`
        );
      }
      assert.equal(
        ANSI_ESC_RE.test(content),
        false,
        `Raw ANSI/C1/OSC/DCS/bidi control escape leaked into ${surfaceName}`
      );
    }

    // Holdout isolation: the 401 admin holdout must NEVER appear in visible contract or SPEC.md
    assert.equal(JSON.stringify(diskContract).includes("/v1/admin-secret-holdout"), false);
    assert.equal(specText.includes("/v1/admin-secret-holdout"), false);
    assert.ok(diskHoldouts.some((h) => h.input.path === "/v1/admin-secret-holdout"));
  });
});

test("importer filesystem containment blocks escaping symlinks, vault symlinks, circular loops, disguised secret tests, and path traversal", async () => {
  await withTempWorkspaceAndVault("vibecode-adv-fs-", (dir, vaultDir) => {
    const outsideDir = makeTempDir("vibecode-adv-fs-out-");
    const linkPaths: string[] = [];
    try {
      const outsideTest = path.join(outsideDir, "outside.test.ts");
      fs.writeFileSync(
        outsideTest,
        'test("outside", async () => { const r = await fetch("/outside"); expect(r.status).toBe(200); });\n',
        "utf8"
      );
      const vaultFakeTest = path.join(vaultDir, "vault.test.ts");
      fs.writeFileSync(
        vaultFakeTest,
        'test("vault", async () => { const r = await fetch("/vault"); expect(r.status).toBe(200); });\n',
        "utf8"
      );

      writeFiles(dir, {
        "tests/legit.test.ts":
          'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("legit ok", async () => { const r = await fetch("/legit"); assert.strictEqual(r.status, 200); });\n',
        "tests/test_.env.py":
          'import requests\ndef test_env_leak():\n    r = requests.get("/env-leak")\n    assert r.status_code == 200\n',
        "tests/.env.test.ts":
          'test("dot env", async () => { const r = await fetch("/dotenv-leak"); expect(r.status).toBe(200); });\n',
        "tests/id_rsa.test.js":
          'test("ssh key", async () => { const r = await fetch("/idrsa-leak"); expect(r.status).toBe(200); });\n',
        "tests/test_id_rsa.py":
          'import requests\ndef test_ssh():\n    r = requests.get("/py-idrsa")\n    assert r.status_code == 200\n',
        "tests/credentials.json.test.ts":
          'test("creds", async () => { const r = await fetch("/creds-leak"); expect(r.status).toBe(200); });\n',
        "tests/server.pem.spec.ts":
          'test("pem", async () => { const r = await fetch("/pem-leak"); expect(r.status).toBe(200); });\n',
        "tests/.GIT/hidden.test.ts":
          'test("git", async () => { const r = await fetch("/git-leak"); expect(r.status).toBe(200); });\n',
        "tests/NODE_MODULES/pkg.test.ts":
          'test("nm", async () => { const r = await fetch("/nm-leak"); expect(r.status).toBe(200); });\n'
      });

      const dirLinkType = process.platform === "win32" ? "junction" : "dir";

      // 1. Directory symlink/junction escaping workspace
      const escapeDir = path.join(dir, "tests", "escape-dir");
      if (createSymlinkOrSkip(outsideDir, escapeDir, dirLinkType)) linkPaths.push(escapeDir);

      // 2. Directory symlink/junction pointing into VIBECODE_VAULT_DIR
      const vaultLinkDir = path.join(dir, "tests", "vault-dir");
      if (createSymlinkOrSkip(vaultDir, vaultLinkDir, dirLinkType)) linkPaths.push(vaultLinkDir);

      // 3. Circular directory symlink (`tests/loop -> tests`)
      const loopDir = path.join(dir, "tests", "loop");
      if (createSymlinkOrSkip(path.join(dir, "tests"), loopDir, dirLinkType)) linkPaths.push(loopDir);

      // 4. File symlinks (skip gracefully if EPERM on unprivileged Windows)
      const escapeFile = path.join(dir, "tests", "escape-file.test.ts");
      const escapeFileCreated = createSymlinkOrSkip(outsideTest, escapeFile, "file");
      if (escapeFileCreated) linkPaths.push(escapeFile);

      const vaultFileLink = path.join(dir, "tests", "vault-file.test.ts");
      const vaultFileCreated = createSymlinkOrSkip(vaultFakeTest, vaultFileLink, "file");
      if (vaultFileCreated) linkPaths.push(vaultFileLink);

      const aliasFile = path.join(dir, "tests", "alias.test.ts");
      if (createSymlinkOrSkip(path.join(dir, "tests", "legit.test.ts"), aliasFile, "file")) {
        linkPaths.push(aliasFile);
      }

      const scanned = scanTestSuitePath("tests", { cwd: dir });
      assert.equal(
        scanned.files.length,
        1,
        `Expected exactly 1 scanned file (no disguised secrets, no escaping/vault symlinks, no duplicates), got: ${JSON.stringify(scanned.files.map((f) => f.file))}`
      );
      assert.equal(scanned.files[0].cases.length, 1);
      assert.equal(scanned.files[0].cases[0].invariant.input.path, "/legit");

      // Direct single-file disguised secret tests must be rejected with CONFIG_INVALID
      for (const secretTest of [
        "tests/test_.env.py",
        "tests/.env.test.ts",
        "tests/id_rsa.test.js",
        "tests/test_id_rsa.py",
        "tests/credentials.json.test.ts",
        "tests/server.pem.spec.ts"
      ]) {
        assert.throws(
          () => scanTestSuitePath(secretTest, { cwd: dir }),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
          `Expected disguised secret file to be rejected: ${secretTest}`
        );
      }

      if (escapeFileCreated) {
        assert.throws(
          () => scanTestSuitePath("tests/escape-file.test.ts", { cwd: dir }),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
      }
      if (vaultFileCreated) {
        assert.throws(
          () => scanTestSuitePath("tests/vault-file.test.ts", { cwd: dir }),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
      }

      // Path traversal, NUL bytes, Windows drive letters, UNC paths
      const badTargetPaths = [
        "../outside.test.ts",
        "..\\outside.test.ts",
        "tests/../../outside.test.ts",
        "tests\\..\\..\\outside.test.ts",
        "tests/legit.test.ts\0.txt",
        "C:\\Windows\\System32\\evil.test.ts",
        "\\\\server\\share\\evil.test.ts"
      ];
      for (const bad of badTargetPaths) {
        assert.throws(
          () => scanTestSuitePath(bad, { cwd: dir }),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
          `Expected traversal/bad path to be rejected: ${JSON.stringify(bad)}`
        );
      }
    } finally {
      for (const l of linkPaths) safeUnlinkSymlink(l);
      cleanupDir(outsideDir);
    }
  });
});

test("importer blocks prototype pollution, handles reserved property test titles, binary/invalid UTF-8/BOM/CRLF files, and hostile options objects", async () => {
  // 1. Prototype pollution in JS & Python payloads + whitespace/ANSI-obfuscated forbidden keys + Object.prototype titles
  const jsSource = `
import request from "supertest";
describe("__proto__", () => {
  it("constructor", async () => {
    const res = await request(app)
      .post("/proto-js")
      .set(" __proto__ ", "pollute")
      .set("\\x1b[31mconstructor\\x1b[0m", "pollute")
      .query({ " __proto__ ": "1", constructor: "2", ok: "yes" })
      .send({"__proto__": {"polluted": true}, "constructor": {"prototype": {"x": 1}}, "safe": true})
      .expect("__proto__", "evil")
      .expect("constructor", "evil")
      .expect(200);
    expect(res.body["__proto__"]).toBe("evil");
    expect(res.body.safe).toBe(true);
  });
  it("toString", async () => {
    const res = await fetch("/tostring", {
      method: "POST",
      body: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"ok":1}'
    });
    expect(res.status).toBe(200);
  });
  it("valueOf", async () => {
    const res = await fetch("/valueof");
    expect(res.status).toBe(200);
  });
});
`;
  const pySource = `
import requests
class TestProto:
    def test_constructor(self):
        resp = requests.post("/proto-py", json={"__proto__": {"polluted": True}, "constructor": {"prototype": {"x": 1}}, "ok": True})
        assert resp.status_code == 200
        assert resp.json()["__proto__"] == "bad"
        assert resp.json()["ok"] is True
`;

  const parsedJs = parseTestSuiteText(jsSource, "proto.test.ts");
  const parsedPy = parseTestSuiteText(pySource, "test_proto.py");
  const built = buildContractFromTests([parsedJs, parsedPy], { name: "proto-check" });

  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).x, undefined);
  assert.equal(built.contract.invariants.length, 4);
  assert.equal(lintContract(built.contract).ok, true);

  for (const inv of built.contract.invariants) {
    const body = inv.input.body as Record<string, unknown> | undefined;
    if (body && typeof body === "object") {
      assert.equal(Object.prototype.hasOwnProperty.call(body, "__proto__"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(body, "constructor"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(body, "prototype"), false);
    }
    for (const rec of [inv.input.headers, inv.input.query, inv.expected.headers]) {
      if (rec && typeof rec === "object") {
        assert.equal(Object.prototype.hasOwnProperty.call(rec, "__proto__"), false);
        assert.equal(Object.prototype.hasOwnProperty.call(rec, "constructor"), false);
        assert.equal(Object.prototype.hasOwnProperty.call(rec, "prototype"), false);
      }
    }
    for (const jp of inv.expected.jsonPaths ?? []) {
      assert.equal(jp.path.includes("__proto__"), false);
    }
  }

  // 2. Empty files, binary NUL garbage, invalid UTF-8 (no NUL), UTF-8 BOM + CRLF, duplicate titles
  await withTempWorkspaceAndVault("vibecode-adv-edge-", (dir) => {
    writeFiles(dir, {
      "tests/empty.test.ts": "",
      "tests/nul-bin.test.ts": Buffer.from([0x74, 0x65, 0x73, 0x74, 0x00, 0x01, 0x02]),
      "tests/invalid-utf8.test.ts": Buffer.from([0xff, 0xfe, 0x80, 0xc0, 0xaf, 0xfe]),
      "tests/bom-crlf.test.ts":
        '\uFEFFimport test from "node:test";\r\nimport assert from "node:assert/strict";\r\ntest("dup", async () => {\r\n  const r = await fetch("/a");\r\n  assert.strictEqual(r.status, 200);\r\n});\r\ntest("dup", async () => {\r\n  const r = await fetch("/b");\r\n  assert.strictEqual(r.status, 200);\r\n});\r\n'
    });
    const scanned = scanTestSuitePath("tests", { cwd: dir });
    const bomFile = scanned.files.find((f) => f.file === "tests/bom-crlf.test.ts");
    assert.ok(bomFile);
    assert.equal(bomFile.cases.length, 2);
    assert.notEqual(bomFile.cases[0].id, bomFile.cases[1].id);
    assert.ok(scanned.warnings.some((w) => w.includes("nul-bin.test.ts")));
    assert.ok(scanned.warnings.some((w) => w.includes("invalid-utf8.test.ts")));

    // NaN / negative / Infinity numeric bounds clamp safely instead of crashing or allowing unbounded scans
    const clamped = scanTestSuitePath("tests", {
      cwd: dir,
      maxFiles: Number.NaN,
      maxFileBytes: -10,
      maxInvariants: -5
    });
    assert.ok(Array.isArray(clamped.files));

    // Hostile options objects (null, getter trap, Proxy traps, forbidden __proto__ key)
    const getterOpts: Record<string, unknown> = {};
    Object.defineProperty(getterOpts, "maxInvariants", {
      enumerable: true,
      get() {
        throw new Error("getter must never execute");
      }
    });
    const proxyOpts = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("proxy ownKeys trap boom");
        }
      }
    );
    const protoOpts = JSON.parse('{"__proto__":{"optPolluted":true}}') as unknown;

    for (const hostile of [null, [], getterOpts, proxyOpts, protoOpts]) {
      assert.throws(
        () => parseTestSuiteText('test("a", () => {})', "a.test.ts", hostile as ImportTestsOptions),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      assert.throws(
        () => scanTestSuitePath("tests", hostile as ImportTestsOptions),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      assert.throws(
        () => buildContractFromTests([], hostile as ImportTestsOptions),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    }
    assert.equal(({} as Record<string, unknown>).optPolluted, undefined);
  });
});

// ============================================================================
// PART B: Adversarial Attacks on `src/core/fixtures.ts`
// ============================================================================

test("fixtures rollback defeats symlink-swap, directory-junction, nested-symlink, dangling-symlink, and read-only file attacks", async () => {
  const wsDir = makeTempDir("vibecode-adv-fx-ws-");
  const outDir = makeTempDir("vibecode-adv-fx-out-");
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  const cleanupLinks: string[] = [];

  try {
    // 1. Dangling symlink planted at a `seedFiles` (`existed: false`) path -> safely unlinked, outside target untouched
    const nonexistentOutside = path.join(outDir, "never-create-me.txt");
    const seededRel = "ephemeral-dangling.txt";
    const seededAbs = path.join(wsDir, seededRel);

    let danglingCreated = false;
    const { fixtureSummary: danglingSummary } = await runWithFixtures(
      { seedFiles: [{ path: seededRel, content: "seed-body" }] },
      { cwd: wsDir },
      async () => {
        fs.unlinkSync(seededAbs);
        danglingCreated = createSymlinkOrSkip(nonexistentOutside, seededAbs, "file");
        if (!danglingCreated) {
          // On unprivileged Windows, test dangling directory junction at same path instead
          danglingCreated = createSymlinkOrSkip(path.join(outDir, "nonexistent-dir"), seededAbs, "junction");
        }
        if (danglingCreated) cleanupLinks.push(seededAbs);
        return "done";
      }
    );
    assert.equal(fs.existsSync(nonexistentOutside), false);
    assert.equal(fs.existsSync(path.join(outDir, "nonexistent-dir")), false);
    if (danglingCreated) {
      assert.equal(danglingSummary.rolledBack, true);
      assert.equal(fs.existsSync(seededAbs), false);
    }

    // 2. Snapshotted subdirectory inside snapshotted dir swapped with symlink/junction to outside dir
    const dataDir = path.join(wsDir, "data");
    const nestedDir = path.join(dataDir, "nested");
    const nestedFile = path.join(nestedDir, "keep.txt");
    const outsideVictimDir = path.join(outDir, "victim-sub");
    const outsideVictimFile = path.join(outsideVictimDir, "keep.txt");

    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(nestedFile, "INSIDE_ORIG", "utf8");
    fs.mkdirSync(outsideVictimDir, { recursive: true });
    fs.writeFileSync(outsideVictimFile, "OUTSIDE_PRECIOUS", "utf8");

    const { fixtureSummary: subSwapSummary } = await runWithFixtures(
      { snapshotPaths: ["data"] },
      { cwd: wsDir },
      async () => {
        fs.rmSync(nestedDir, { recursive: true, force: true });
        const linked = createSymlinkOrSkip(outsideVictimDir, nestedDir, dirLinkType);
        assert.equal(linked, true);
        cleanupLinks.push(nestedDir);
        return "swapped-sub";
      }
    );
    assert.equal(fs.readFileSync(outsideVictimFile, "utf8"), "OUTSIDE_PRECIOUS");
    assert.equal(subSwapSummary.rolledBack, false);
    assert.ok(subSwapSummary.warnings.some((w) => /symlink/i.test(w)));
    assert.equal(fs.existsSync(nestedDir), false, "Planted directory symlink/junction must be removed");

    // 3. New nested directory containing a symlink/junction to outside dir -> outside dir contents MUST survive rollback
    const outsideKeepDir = path.join(outDir, "do-not-delete");
    const outsideKeepFile = path.join(outsideKeepDir, "precious.txt");
    fs.mkdirSync(outsideKeepDir, { recursive: true });
    fs.writeFileSync(outsideKeepFile, "MUST_SURVIVE", "utf8");

    const cleanDir = path.join(wsDir, "clean");
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(path.join(cleanDir, "base.txt"), "BASE", "utf8");

    const { fixtureSummary: nestedNewLinkSummary } = await runWithFixtures(
      { snapshotPaths: ["clean"] },
      { cwd: wsDir },
      async () => {
        const newSub = path.join(cleanDir, "new-sub");
        fs.mkdirSync(newSub, { recursive: true });
        const evilLink = path.join(newSub, "link-out");
        const linked = createSymlinkOrSkip(outsideKeepDir, evilLink, dirLinkType);
        assert.equal(linked, true);
        cleanupLinks.push(evilLink);
        return "nested-link";
      }
    );
    assert.equal(nestedNewLinkSummary.rolledBack, true);
    assert.equal(fs.existsSync(path.join(cleanDir, "new-sub")), false);
    assert.equal(fs.readFileSync(outsideKeepFile, "utf8"), "MUST_SURVIVE");

    // 4. Parent directory swapped with symlink/junction pointing outside workspace for file snapshot
    const parentDir = path.join(wsDir, "parent");
    const childFile = path.join(parentDir, "state.json");
    const outParent = path.join(outDir, "out-parent");
    const outState = path.join(outParent, "state.json");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(childFile, '{"inside":true}', "utf8");
    fs.mkdirSync(outParent, { recursive: true });
    fs.writeFileSync(outState, '{"outside":"untouched"}', "utf8");

    const snap = captureWorkspaceSnapshots(wsDir, ["parent/state.json"]);
    fs.rmSync(parentDir, { recursive: true, force: true });
    const parentLinked = createSymlinkOrSkip(outParent, parentDir, dirLinkType);
    assert.equal(parentLinked, true);
    cleanupLinks.push(parentDir);

    const rb = restoreWorkspaceSnapshots(snap);
    assert.ok(rb.errors.length > 0);
    assert.match(rb.errors[0], /symlink/i);
    assert.equal(fs.readFileSync(outState, "utf8"), '{"outside":"untouched"}');

    // 5. Read-only new file created during runFn rolls back cleanly even on Windows
    const roRel = "readonly-temp.txt";
    const roAbs = path.join(wsDir, roRel);
    const { fixtureSummary: roSummary } = await runWithFixtures(
      { snapshotPaths: [roRel] },
      { cwd: wsDir },
      async () => {
        fs.writeFileSync(roAbs, "read-only-payload", "utf8");
        fs.chmodSync(roAbs, 0o444);
        return "ro";
      }
    );
    assert.equal(roSummary.rolledBack, true);
    assert.equal(fs.existsSync(roAbs), false);
  } finally {
    for (const l of cleanupLinks) safeUnlinkSymlink(l);
    cleanupDir(wsDir);
    cleanupDir(outDir);
  }
});

test("fixtures reject forbidden paths, case-variants, Windows NTFS trailing-dot/space bypasses, vault paths, base64/snapshot DoS, and support 30+30 union", async () => {
  await withTempWorkspaceAndVault("vibecode-adv-paths-", async (wsDir) => {
    // 1. Forbidden paths including case-variants & Windows NTFS trailing-dot / trailing-space bypasses
    const forbiddenPaths = [
      ".vibecode/contract.json",
      ".vibecode/holdouts.json",
      ".VIBECODE/contract.json",
      ".vibecode./contract.json",
      ".vibecode /contract.json",
      ".git/HEAD",
      ".GIT/config",
      ".git./HEAD",
      ".git /HEAD",
      ".env",
      ".ENV",
      ".env.local",
      ".ENV.LOCAL",
      "foo/../.vibecode/contract.json",
      "a\\..\\..\\.env",
      "foo/.. /escape.txt",
      ".vibecode-vault/x",
      ".VIBECODE-VAULT/x",
      "holdouts.json.",
      "id_rsa.",
      "credentials.json.",
      "server.pem.",
      "C:\\tmp\\x",
      "\\\\server\\share\\x",
      "bad\0name.txt"
    ];

    for (const p of forbiddenPaths) {
      const seedV = validateContractFixtures({ seedFiles: [{ path: p, content: "x" }] });
      assert.equal(seedV.valid, false, `Expected seedFiles path to be rejected: ${JSON.stringify(p)}`);
      assert.equal(
        seedV.errors.some((e) => e.toLowerCase().includes(".vibecode-vault")),
        false,
        `Validation error must not echo .vibecode-vault for ${JSON.stringify(p)}`
      );

      const snapV = validateContractFixtures({ snapshotPaths: [p] });
      assert.equal(snapV.valid, false, `Expected snapshotPaths entry to be rejected: ${JSON.stringify(p)}`);
    }

    // 2. Active VIBECODE_VAULT_DIR nested inside workspace must be rejected at snapshot/seed time
    const nestedVault = path.join(wsDir, "custom-secret-vault");
    fs.mkdirSync(nestedVault, { recursive: true });
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = nestedVault;
    try {
      await assert.rejects(
        () =>
          runWithFixtures(
            { seedFiles: [{ path: "custom-secret-vault/pwn.json", content: "{}" }] },
            { cwd: wsDir },
            async () => "nope"
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      await assert.rejects(
        () =>
          runWithFixtures(
            { snapshotPaths: ["custom-secret-vault"] },
            { cwd: wsDir },
            async () => "nope"
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // 3. Base64 DoS (oversized decoded, invalid base64, whitespace-padded bomb)
    const oversizedB64 = Buffer.alloc(MAX_FIXTURE_SEED_BYTES + 1, 0x41).toString("base64");
    assert.equal(
      validateContractFixtures({ seedFiles: [{ path: "big.bin", content: oversizedB64, encoding: "base64" }] }).valid,
      false
    );
    assert.equal(
      validateContractFixtures({ seedFiles: [{ path: "bad.bin", content: "abc!", encoding: "base64" }] }).valid,
      false
    );
    assert.equal(
      validateContractFixtures({
        seedFiles: [{ path: "ws.bin", content: " ".repeat(Math.ceil(MAX_FIXTURE_SEED_BYTES / 3) * 8 + 32), encoding: "base64" }]
      }).valid,
      false
    );

    // 4. Snapshot total byte DoS (> MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES) & file count DoS (> MAX_FIXTURE_SNAPSHOT_FILES)
    const bigSnapDir = path.join(wsDir, "big-bytes");
    fs.mkdirSync(bigSnapDir, { recursive: true });
    const chunkBuf = Buffer.alloc(Math.floor(MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES / 2) + 1024, 0x61);
    fs.writeFileSync(path.join(bigSnapDir, "a.bin"), chunkBuf);
    fs.writeFileSync(path.join(bigSnapDir, "b.bin"), chunkBuf);
    assert.throws(
      () => captureWorkspaceSnapshots(wsDir, ["big-bytes"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    const manyFilesDir = path.join(wsDir, "many-files");
    fs.mkdirSync(manyFilesDir, { recursive: true });
    for (let i = 0; i <= MAX_FIXTURE_SNAPSHOT_FILES; i++) {
      fs.writeFileSync(path.join(manyFilesDir, `f-${i}.txt`), "x", "utf8");
    }
    assert.throws(
      () => captureWorkspaceSnapshots(wsDir, ["many-files"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // 5. Valid 30 snapshotPaths + 30 seedFiles union succeeds cleanly and rolls back all 30 seeded files
    const unionDir = path.join(wsDir, "union-test");
    fs.mkdirSync(unionDir, { recursive: true });
    const snapshotPaths = Array.from({ length: 30 }, (_, i) => `snap-${i}.txt`);
    const seedFiles = Array.from({ length: 30 }, (_, i) => ({ path: `seed-${i}.txt`, content: `v${i}` }));
    const { fixtureSummary } = await runWithFixtures({ snapshotPaths, seedFiles }, { cwd: unionDir }, async () => "ok");
    assert.equal(fixtureSummary.seededFiles, 30);
    assert.equal(fixtureSummary.removedNewPaths, 30);
    assert.equal(fixtureSummary.rolledBack, true);
  });
});

test("fixtures block HTTP SSRF (pre/post-interpolation), all 3xx redirects, CRLF header injection, and redact ANSI-sliced & command env secrets", async () => {
  await withTempWorkspaceAndVault("vibecode-adv-http-", async (cwd, vaultDir) => {
    // 1. Static cross-origin & authority SSRF paths rejected for both httpSetup and httpTeardown
    const badHttpPaths = [
      "http://169.254.169.254/latest",
      "https://evil.com/x",
      "//evil.com/x",
      "/\\evil.com",
      "/@evil.com",
      "/user@evil.com",
      "/user:pass@evil.com",
      "/api/../@evil.com",
      "/api/..//evil.com",
      "/ok\r\nX-Injected: 1"
    ];
    for (const p of badHttpPaths) {
      assert.equal(
        validateContractFixtures({ httpSetup: [{ method: "POST", path: p }] }).valid,
        false,
        `Expected httpSetup path to be rejected: ${JSON.stringify(p)}`
      );
      assert.equal(
        validateContractFixtures({ httpTeardown: [{ method: "POST", path: p }] }).valid,
        false,
        `Expected httpTeardown path to be rejected: ${JSON.stringify(p)}`
      );
    }

    // 2. Post-interpolation SSRF (`{{vars.HOST}}` injecting `//evil.com`, `@evil.com`, `../@evil.com`, or CRLF)
    let fetchHits = 0;
    const canaryFetch: typeof fetch = async () => {
      fetchHits += 1;
      return new Response("ok", { status: 200 });
    };

    const postInterpPayloads = [
      "/evil.com/pwn",
      "@evil.com",
      "user@evil.com",
      "api/../../@evil.com",
      "ok\r\nX-Injected: 1"
    ];
    for (const payload of postInterpPayloads) {
      await assert.rejects(
        () =>
          runWithFixtures(
            { httpSetup: [{ method: "POST", path: "/{{vars.HOST}}" }] },
            { cwd, target: "http://127.0.0.1:4567", vars: { HOST: payload }, fetchImpl: canaryFetch },
            async () => "never"
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected post-interpolation SSRF payload to be blocked: ${JSON.stringify(payload)}`
      );
    }
    assert.equal(fetchHits, 0);

    // 3. Header CRLF injection (static and post-interpolation)
    assert.equal(
      validateContractFixtures({
        httpSetup: [{ method: "POST", path: "/ok", headers: { "X-Hdr": "ok\r\nInjected: 1" } }]
      }).valid,
      false
    );
    await assert.rejects(
      () =>
        runWithFixtures(
          { httpSetup: [{ method: "POST", path: "/ok", headers: { "X-Hdr": "{{vars.HDR}}" } }] },
          { cwd, target: "http://127.0.0.1:4567", vars: { HDR: "good\r\nX-Injected: 1" }, fetchImpl: canaryFetch },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.equal(fetchHits, 0);

    // 4. 301 / 302 / 307 / 308 redirects NEVER followed (`redirect: "manual"`)
    let redirectVictimHits = 0;
    const victimServer = await startTestServer((_req, res) => {
      redirectVictimHits += 1;
      res.writeHead(200);
      res.end("stolen-metadata");
    });
    const redirectServer = await startTestServer((req, res) => {
      const code = Number((req.url ?? "").slice(1));
      if (code === 301 || code === 302 || code === 307 || code === 308) {
        res.writeHead(code, { location: code === 301 ? "http://169.254.169.254/latest" : `${victimServer.url}/secret` });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    try {
      for (const code of [301, 302, 307, 308]) {
        await assert.rejects(
          () =>
            runWithFixtures(
              { httpSetup: [{ method: "POST", path: `/${code}` }] },
              { cwd, target: redirectServer.url },
              async () => "never"
            ),
          (err: unknown) => err instanceof VibecodeError && err.message.includes(String(code))
        );
      }
      assert.equal(redirectVictimHits, 0, "Redirect target server must never be contacted");
    } finally {
      await redirectServer.close();
      await victimServer.close();
    }

    // 5. Secret redaction: ANSI-padded >240-char HTTP 500 body, ANSI-split secret, vault path, and commandSetup env stderr
    const varSecret = ["sk", "live", "advfixture9988776655"].join("_");
    const ansiSplitSecret = `\x1b[31m${["sk", "li"].join("_")}\x1b[0m${["ve", "advfixture9988776655"].join("_")}`;
    const padded500Body = `${"\x1b[31m".repeat(46)}${varSecret} ${ansiSplitSecret} vault=${vaultDir}/holdouts.json`;

    let httpErr: unknown;
    try {
      await runWithFixtures(
        { httpSetup: [{ method: "POST", path: "/err500" }] },
        {
          cwd,
          target: "http://127.0.0.1:4567",
          vars: { API_TOKEN: varSecret },
          fetchImpl: async () => new Response(padded500Body, { status: 500 })
        },
        async () => "never"
      );
    } catch (err) {
      httpErr = err;
    }
    assert.ok(httpErr instanceof VibecodeError);
    const httpSummary = (httpErr as unknown as { fixtureSummary?: FixtureRunSummary }).fixtureSummary;
    assert.ok(httpSummary);
    const httpSurfaces = [
      httpErr.message,
      JSON.stringify(httpSummary),
      formatPrettyFixtureSummary(httpSummary)
    ];
    for (const s of httpSurfaces) {
      assert.equal(s.includes(varSecret), false);
      assert.equal(s.includes(["sk", "live"].join("_")), false, `Partial secret prefix leaked: ${s}`);
      assert.equal(s.includes(vaultDir), false);
      assert.equal(s.includes("holdouts.json"), false);
      assert.equal(ANSI_ESC_RE.test(s), false);
    }

    const literalCmdSecret = "cmd-env-secret-alpha-778899";
    let cmdErr: unknown;
    try {
      await runWithFixtures(
        {
          commandSetup: [
            {
              command: process.execPath,
              args: [
                "-e",
                `console.error("stderr " + process.env.API_SECRET + " " + ${JSON.stringify(ansiSplitSecret)} + " " + ${JSON.stringify(vaultDir + "/holdouts.json")}); process.exit(2);`
              ],
              env: { API_SECRET: literalCmdSecret }
            }
          ]
        },
        { cwd, allowCommandHooks: true, vars: { API_TOKEN: varSecret } },
        async () => "never"
      );
    } catch (err) {
      cmdErr = err;
    }
    assert.ok(cmdErr instanceof VibecodeError);
    const cmdSummary = (cmdErr as unknown as { fixtureSummary?: FixtureRunSummary }).fixtureSummary;
    assert.ok(cmdSummary);
    for (const s of [cmdErr.message, JSON.stringify(cmdSummary), formatPrettyFixtureSummary(cmdSummary)]) {
      assert.equal(s.includes(literalCmdSecret), false);
      assert.equal(s.includes(varSecret), false);
      assert.equal(s.includes(vaultDir), false);
      assert.equal(s.includes("holdouts.json"), false);
      assert.equal(ANSI_ESC_RE.test(s), false);
    }
  });
});

test("fixtures enforce command hook lockdown, shell metachar rejection, hostile Proxy safety, and guaranteed finally rollback on sync/async failures", async () => {
  const cwd = makeTempDir("vibecode-adv-cmd-");
  try {
    // 1. Command hooks rejected when allowCommandHooks is omitted, false, or non-boolean truthy (including commandTeardown-only!)
    for (const badOpt of [undefined, false, "true" as unknown as boolean, 1 as unknown as boolean]) {
      await assert.rejects(
        () =>
          runWithFixtures(
            { commandSetup: [{ command: process.execPath, args: ["-e", "0"] }] },
            { cwd, allowCommandHooks: badOpt },
            async () => "blocked"
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      await assert.rejects(
        () =>
          runWithFixtures(
            { commandSetup: [], commandTeardown: [{ command: process.execPath, args: ["-e", "0"] }] },
            { cwd, allowCommandHooks: badOpt },
            async () => "blocked"
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    }

    // 2. Command hooks reject shell metacharacters, NUL, and CRLF
    const badCommands = [
      "node; rm -rf /",
      "node && echo pwned",
      "node | cat",
      "echo `id`",
      "echo $(id)",
      "node > out.txt",
      "node < in.txt",
      "node\r\necho hi",
      "node\0evil"
    ];
    for (const cmd of badCommands) {
      assert.equal(
        validateContractFixtures({ commandSetup: [{ command: cmd }] }).valid,
        false,
        `Expected commandSetup to reject metachar/control command: ${JSON.stringify(cmd)}`
      );
      assert.equal(
        validateContractFixtures({ commandTeardown: [{ command: cmd }] }).valid,
        false,
        `Expected commandTeardown to reject metachar/control command: ${JSON.stringify(cmd)}`
      );
    }

    // 3. Hostile Proxy / getter / __proto__ / constructor / unknown keys in nested fixture fields
    const nestedProtoBody = JSON.parse('{"__proto__":{"fxPolluted":true},"constructor":{"x":1}}') as unknown;
    assert.equal(
      validateContractFixtures({ httpSetup: [{ method: "POST", path: "/x", body: nestedProtoBody }] }).valid,
      false
    );
    assert.equal(({} as Record<string, unknown>).fxPolluted, undefined);

    const throwingGetterItem: Record<string, unknown> = {};
    Object.defineProperty(throwingGetterItem, "method", {
      enumerable: true,
      get() {
        throw new Error("nested getter boom");
      }
    });
    assert.equal(validateContractFixtures({ httpSetup: [throwingGetterItem] }).valid, false);

    const hostileNestedProxy = new Proxy(
      { path: "a.txt", content: "x" },
      {
        getOwnPropertyDescriptor() {
          throw new Error("nested proxy boom");
        }
      }
    );
    assert.equal(validateContractFixtures({ seedFiles: [hostileNestedProxy] }).valid, false);
    assert.equal(validateContractFixtures({ seedFiles: [{ path: "a.txt", content: "x", extraKey: 1 }] }).valid, false);

    // 4. Guaranteed finally rollback on:
    //    (a) httpSetup throws mid-way
    //    (b) httpTeardown[0] throws -> httpTeardown[1] AND disk rollback STILL run!
    //    (c) runFn() throws SYNCHRONOUSLY
    //    (d) runFn() rejects ASYNCHRONOUSLY
    const origPath = path.join(cwd, "state.txt");
    fs.writeFileSync(origPath, "ORIG_STATE", "utf8");

    const teardownCalls: string[] = [];
    const flakyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/setup-boom")) throw new Error("network reset mid-setup");
      if (url.endsWith("/td-0")) {
        teardownCalls.push("td-0");
        throw new Error("teardown-0 threw");
      }
      if (url.endsWith("/td-1")) {
        teardownCalls.push("td-1");
        return new Response("ok", { status: 200 });
      }
      return new Response("ok", { status: 200 });
    };

    // (a) + (b): httpSetup[1] throws mid-way, httpTeardown[0] throws, httpTeardown[1] & disk rollback STILL run!
    await assert.rejects(
      () =>
        runWithFixtures(
          {
            seedFiles: [
              { path: "state.txt", content: "SEEDED" },
              { path: "temp-created.txt", content: "TEMP" }
            ],
            httpSetup: [
              { method: "POST", path: "/setup-ok" },
              { method: "POST", path: "/setup-boom" }
            ],
            httpTeardown: [
              { method: "POST", path: "/td-0" },
              { method: "POST", path: "/td-1" }
            ]
          },
          { cwd, target: "http://127.0.0.1:4567", fetchImpl: flakyFetch },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
    );
    assert.deepEqual(teardownCalls, ["td-0", "td-1"]);
    assert.equal(fs.readFileSync(origPath, "utf8"), "ORIG_STATE");
    assert.equal(fs.existsSync(path.join(cwd, "temp-created.txt")), false);

    // (c) runFn throws SYNCHRONOUSLY (non-async function) -> httpTeardown + disk rollback STILL run!
    teardownCalls.length = 0;
    const syncErr = new Error("synchronous runFn crash");
    await assert.rejects(
      () =>
        runWithFixtures(
          {
            seedFiles: [{ path: "state.txt", content: "MUTATED_SYNC" }],
            httpTeardown: [{ method: "POST", path: "/td-1" }]
          },
          { cwd, target: "http://127.0.0.1:4567", fetchImpl: flakyFetch },
          () => {
            throw syncErr;
          }
        ),
      (err: unknown) => err === syncErr
    );
    assert.deepEqual(teardownCalls, ["td-1"]);
    assert.equal(fs.readFileSync(origPath, "utf8"), "ORIG_STATE");

    // (d) runFn rejects ASYNCHRONOUSLY -> httpTeardown + disk rollback STILL run!
    teardownCalls.length = 0;
    const asyncErr = new Error("asynchronous runFn rejection");
    await assert.rejects(
      () =>
        runWithFixtures(
          {
            seedFiles: [{ path: "state.txt", content: "MUTATED_ASYNC" }],
            httpTeardown: [
              { method: "POST", path: "/td-0" },
              { method: "POST", path: "/td-1" }
            ]
          },
          { cwd, target: "http://127.0.0.1:4567", fetchImpl: flakyFetch },
          async () => {
            await Promise.resolve();
            throw asyncErr;
          }
        ),
      (err: unknown) => err === asyncErr
    );
    assert.deepEqual(teardownCalls, ["td-0", "td-1"]);
    assert.equal(fs.readFileSync(origPath, "utf8"), "ORIG_STATE");
  } finally {
    cleanupDir(cwd);
  }
});
