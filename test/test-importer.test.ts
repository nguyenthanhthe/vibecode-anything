import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import { lintContract } from "../dist/core/lint.js";
import { readContract, readHoldouts, resolveWorkspace } from "../dist/core/store.js";
import {
  MAX_IMPORT_INVARIANTS,
  MAX_IMPORT_SCAN_DEPTH,
  MAX_IMPORT_TEST_FILES,
  MAX_IMPORT_TEST_FILE_BYTES,
  buildContractFromTests,
  detectTestFramework,
  formatPrettyTestImport,
  ingestFromTests,
  parseTestSuiteText,
  scanTestSuitePath
} from "../dist/discovery/test-importer.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempWorkspace<T>(prefix: string, fn: (dir: string, vaultDir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}vault-`));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn(dir, vaultDir);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(vaultDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

test("exported constants match required safety bounds", () => {
  assert.equal(MAX_IMPORT_TEST_FILES, 200);
  assert.equal(MAX_IMPORT_TEST_FILE_BYTES, 512 * 1024);
  assert.equal(MAX_IMPORT_INVARIANTS, 500);
  assert.equal(MAX_IMPORT_SCAN_DEPTH, 8);
});

test("detectTestFramework accurately classifies pytest, vitest, node-test, supertest, jest, and unknown", () => {
  assert.equal(detectTestFramework("def test_ok():\n  assert True\n", "test_api.py"), "pytest");
  assert.equal(detectTestFramework("import pytest\ndef test_ping(): pass\n"), "pytest");
  assert.equal(detectTestFramework('import { describe, it, expect } from "vitest";\n'), "vitest");
  assert.equal(detectTestFramework('import test from "node:test";\nimport assert from "node:assert/strict";\n'), "node-test");
  assert.equal(detectTestFramework('import request from "supertest";\ndescribe("a", () => {});\n'), "supertest");
  assert.equal(detectTestFramework('describe("api", () => { it("ok", () => { expect(1).toBe(1); }); });\n'), "jest");
  assert.equal(detectTestFramework("export const x = 42;\n", "helper.ts"), "unknown");
  // Comments must not spoof framework detection
  assert.equal(
    detectTestFramework('// import { test } from "vitest";\nimport test from "node:test";\n', "a.test.ts"),
    "node-test"
  );
});

test("node:test HTTP (fetch + assert) and CLI (execFileSync / spawnSync) static parsing", () => {
  const source = `
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";

const BASE_URL = "http://127.0.0.1:4100";

test("GET /health returns ok payload", async () => {
  const res = await fetch(\`\${BASE_URL}/health?verbose=true\`);
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(body, { ok: true, service: "api" });
  assert.strictEqual(body.service, "api");
});

test("POST /items creates record", { timeout: 5000 }, async () => {
  const payload = { name: "widget", count: 3 };
  const res = await fetch(\`\${BASE_URL}/api/items\`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  assert.equal(res.status, 201);
  assert.strictEqual(data.name, "widget");
});

test("CLI --version outputs semver", () => {
  const out = execFileSync(process.execPath, ["dist/cli.js", "--version"], { encoding: "utf8" });
  assert.ok(out.includes("0.4.0"));
});

test("CLI invalid flag fails with exit code 2", () => {
  const res = spawnSync("node", ["./bin/tool.mjs", "lint", "--unknown-flag"], { encoding: "utf8" });
  assert.strictEqual(res.status, 2);
  assert.ok(res.stderr.includes("unknown flag"));
});

test.skip("skipped test must not be imported", async () => {
  const res = await fetch(\`\${BASE_URL}/ignored\`);
  assert.strictEqual(res.status, 200);
});
`;

  const parsed = parseTestSuiteText(source, "test/api-and-cli.test.ts");
  assert.equal(parsed.framework, "node-test");
  assert.equal(parsed.skippedTests, 1);
  assert.equal(parsed.cases.length, 4);

  const [c1, c2, c3, c4] = parsed.cases;
  assert.equal(c1.kind, "http");
  assert.equal(c1.line, 8);
  assert.equal(c1.holdoutCandidate, false);
  assert.equal(c1.invariant.domain, "api");
  assert.equal(c1.invariant.type, "http");
  assert.equal(c1.invariant.severity, "hard");
  assert.equal(c1.invariant.input.method, "GET");
  assert.equal(c1.invariant.input.path, "/health");
  assert.deepEqual(c1.invariant.input.query, { verbose: "true" });
  assert.equal(c1.invariant.expected.status, 200);
  assert.deepEqual(c1.invariant.expected.jsonSubset, { ok: true, service: "api" });
  assert.deepEqual(c1.invariant.expected.jsonPaths, [{ path: "$.service", equals: "api" }]);

  assert.equal(c2.kind, "http");
  assert.equal(c2.invariant.input.method, "POST");
  assert.equal(c2.invariant.input.path, "/api/items");
  assert.deepEqual(c2.invariant.input.headers, { "Content-Type": "application/json" });
  assert.deepEqual(c2.invariant.input.body, { name: "widget", count: 3 });
  assert.equal(c2.invariant.expected.status, 201);
  assert.deepEqual(c2.invariant.expected.jsonPaths, [{ path: "$.name", equals: "widget" }]);

  assert.equal(c3.kind, "command");
  assert.equal(c3.invariant.domain, "cli");
  assert.equal(c3.invariant.type, "command");
  assert.deepEqual(c3.invariant.input.args, ["--version"]);
  assert.equal(c3.invariant.expected.exitCode, 0);
  assert.deepEqual(c3.invariant.expected.stdoutContains, ["0.4.0"]);
  assert.equal(c3.holdoutCandidate, false);

  assert.equal(c4.kind, "command");
  assert.deepEqual(c4.invariant.input.args, ["lint", "--unknown-flag"]);
  assert.equal(c4.invariant.expected.exitCode, 2);
  assert.deepEqual(c4.invariant.expected.stderrContains, ["unknown flag"]);
  assert.equal(c4.holdoutCandidate, true);
});

test("Jest + Supertest chained calls, toMatchObject, expression-bodied arrows, and axios", () => {
  const source = `
import request from "supertest";
import axios from "axios";

describe("Orders API", () => {
  it("creates an order", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("X-Request-Id", "req-42")
      .query({ dryRun: "false" })
      .send({ sku: "book-1", qty: 2 })
      .expect(201);

    expect(res.body).toMatchObject({ ok: true, sku: "book-1" });
    expect(res.body.qty).toBe(2);
  });

  it("health probe inline arrow", () =>
    request(app).get("/api/health").expect(200, { status: "up" })
  );

  it("rejects missing order with 404", async () => {
    const res = await axios.get("http://localhost:3000/api/orders/missing");
    expect(res.status).toBe(404);
    expect(res.data.error).toBe("not_found");
  });
});
`;

  const parsed = parseTestSuiteText(source, "orders.spec.ts");
  assert.equal(parsed.framework, "supertest");
  assert.equal(parsed.cases.length, 3);

  const [createOrder, healthProbe, missingOrder] = parsed.cases;
  assert.equal(createOrder.suite, "Orders API");
  assert.equal(createOrder.invariant.input.method, "POST");
  assert.equal(createOrder.invariant.input.path, "/api/orders");
  assert.deepEqual(createOrder.invariant.input.headers, { "X-Request-Id": "req-42" });
  assert.deepEqual(createOrder.invariant.input.query, { dryRun: "false" });
  assert.deepEqual(createOrder.invariant.input.body, { sku: "book-1", qty: 2 });
  assert.equal(createOrder.invariant.expected.status, 201);
  assert.deepEqual(createOrder.invariant.expected.jsonSubset, { ok: true, sku: "book-1" });
  assert.deepEqual(createOrder.invariant.expected.jsonPaths, [{ path: "$.qty", equals: 2 }]);
  assert.equal(createOrder.holdoutCandidate, false);

  assert.equal(healthProbe.invariant.input.method, "GET");
  assert.equal(healthProbe.invariant.input.path, "/api/health");
  assert.equal(healthProbe.invariant.expected.status, 200);
  assert.deepEqual(healthProbe.invariant.expected.jsonSubset, { status: "up" });

  assert.equal(missingOrder.invariant.input.method, "GET");
  assert.equal(missingOrder.invariant.input.path, "/api/orders/missing");
  assert.equal(missingOrder.invariant.expected.status, 404);
  assert.deepEqual(missingOrder.invariant.expected.jsonPaths, [{ path: "$.error", equals: "not_found" }]);
  assert.equal(missingOrder.holdoutCandidate, true);
});

test("Vitest describe/it slice grouping and BASE_URL constant resolution", () => {
  const source = `
import { describe, it, expect } from "vitest";

const BASE_URL = "http://localhost:5173";

describe("Users", () => {
  it("lists users", async () => {
    const res = await fetch(\`\${BASE_URL}/v1/users\`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("reads user profile text", async () => {
    const res = await fetch(BASE_URL + "/v1/users/1/bio");
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain("engineer");
  });
});

describe("Billing", () => {
  it("lists invoices", async () => {
    const res = await fetch(\`\${BASE_URL}/v1/invoices\`);
    expect(res.status).toBe(200);
  });
});
`;

  const parsed = parseTestSuiteText(source, "src/api.test.ts");
  assert.equal(parsed.framework, "vitest");
  assert.equal(parsed.cases.length, 3);
  assert.equal(parsed.cases[0].invariant.input.path, "/v1/users");
  assert.equal(parsed.cases[1].invariant.input.path, "/v1/users/1/bio");
  assert.deepEqual(parsed.cases[1].invariant.expected.bodyContains, ["engineer"]);
  assert.equal(parsed.cases[2].invariant.input.path, "/v1/invoices");

  const built = buildContractFromTests([parsed], { name: "vitest-app" });
  assert.deepEqual(built.frameworks, ["vitest"]);
  assert.equal(built.holdouts.length, 0);
  assert.equal(built.contract.slices?.length, 2);
  assert.equal(built.contract.slices?.[0].id, "slice-users");
  assert.equal(built.contract.slices?.[0].invariantIds.length, 2);
  assert.equal(built.contract.slices?.[1].id, "slice-billing");
  assert.equal(built.contract.slices?.[1].invariantIds.length, 1);

  const lint = lintContract(built.contract);
  assert.equal(lint.ok, true);
  assert.equal(lint.summary.errors, 0);
});

test("Pytest requests, client, httpx, and subprocess.run static parsing", () => {
  const source = `
import pytest
import requests
import subprocess
import sys

BASE_URL = "http://127.0.0.1:8000"

class TestCatalogApi:
    def test_list_products(self):
        resp = requests.get(f"{BASE_URL}/api/products", params={"category": "books"})
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["items"][0]["title"] == "Clean Code"

    def test_create_product(self, client):
        response = client.post("/api/products", json={"title": "Dune", "price": 15})
        assert response.status_code in (200, 201)
        assert response.json()["title"] == "Dune"

    def test_missing_product_not_found(self):
        resp = requests.get(f"{BASE_URL}/api/products/999")
        assert resp.status_code == 404
        assert "not found" in resp.text

    @pytest.mark.skip(reason="wip")
    def test_skipped_case(self):
        resp = requests.get(f"{BASE_URL}/api/skip")
        assert resp.status_code == 200

def test_cli_status():
    result = subprocess.run([sys.executable, "cli.py", "status", "--json"], capture_output=True, text=True)
    assert result.returncode == 0
    assert "ready" in result.stdout
`;

  const parsed = parseTestSuiteText(source, "tests/test_catalog.py");
  assert.equal(parsed.framework, "pytest");
  assert.equal(parsed.skippedTests, 1);
  assert.equal(parsed.cases.length, 4);

  const [listCase, createCase, notFoundCase, cliCase] = parsed.cases;
  assert.equal(listCase.suite, "TestCatalogApi");
  assert.equal(listCase.invariant.input.method, "GET");
  assert.equal(listCase.invariant.input.path, "/api/products");
  assert.deepEqual(listCase.invariant.input.query, { category: "books" });
  assert.equal(listCase.invariant.expected.status, 200);
  assert.deepEqual(listCase.invariant.expected.jsonPaths, [
    { path: "$.ok", equals: true },
    { path: "$.items[0].title", equals: "Clean Code" }
  ]);
  assert.equal(listCase.holdoutCandidate, false);

  assert.equal(createCase.invariant.input.method, "POST");
  assert.equal(createCase.invariant.input.path, "/api/products");
  assert.deepEqual(createCase.invariant.input.body, { title: "Dune", price: 15 });
  assert.deepEqual(createCase.invariant.expected.status, [200, 201]);
  assert.deepEqual(createCase.invariant.expected.jsonPaths, [{ path: "$.title", equals: "Dune" }]);

  assert.equal(notFoundCase.invariant.expected.status, 404);
  assert.deepEqual(notFoundCase.invariant.expected.bodyContains, ["not found"]);
  assert.equal(notFoundCase.holdoutCandidate, true);

  assert.equal(cliCase.kind, "command");
  assert.deepEqual(cliCase.invariant.input.args, ["status", "--json"]);
  assert.equal(cliCase.invariant.expected.exitCode, 0);
  assert.deepEqual(cliCase.invariant.expected.stdoutContains, ["ready"]);
});

test("secret header stripping and value scrubbing produce zero SECRET_EXPOSED lint issues", () => {
  const fakeStripeKey = ["sk", "live", "99887766554433221100"].join("_");
  const fakeGithubToken = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
  const fakeAwsKey = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
  const fakeBearer = ["Bearer", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sigvalue123456"].join(" ");

  const source = `
import test from "node:test";
import assert from "node:assert/strict";

const BASE_URL = "http://admin:superpass123@127.0.0.1:3000";

test("authorized request with ${fakeStripeKey}", async () => {
  const res = await fetch(\`\${BASE_URL}/api/private?api_key=${fakeGithubToken}&page=1\`, {
    method: "POST",
    headers: {
      Authorization: "${fakeBearer}",
      "X-API-Key": "${fakeStripeKey}",
      "X-Auth-Token": "${fakeGithubToken}",
      Cookie: "session=topsecretcookie123",
      "Content-Type": "application/json",
      "X-Custom-Note": "aws=${fakeAwsKey}"
    },
    body: JSON.stringify({
      title: "public item",
      secretNote: "${fakeBearer}",
      api_key: "${fakeStripeKey}",
      awsKey: "${fakeAwsKey}"
    })
  });
  assert.strictEqual(res.status, 200);
});
`;

  const parsed = parseTestSuiteText(source, "test/secrets.test.ts");
  assert.equal(parsed.cases.length, 1);

  const built = buildContractFromTests([parsed], { name: "secret-hygiene" });
  const lint = lintContract(built.contract);
  const secretIssues = lint.issues.filter((i) => i.code === "SECRET_EXPOSED");
  assert.equal(secretIssues.length, 0, `Unexpected SECRET_EXPOSED issues: ${JSON.stringify(secretIssues)}`);
  assert.equal(lint.ok, true);

  const inv = built.contract.invariants[0];
  assert.equal(inv.input.headers?.Authorization, undefined);
  assert.equal(inv.input.headers?.["X-API-Key"], undefined);
  assert.equal(inv.input.headers?.["X-Auth-Token"], undefined);
  assert.equal(inv.input.headers?.Cookie, undefined);
  assert.equal(inv.input.headers?.["Content-Type"], "application/json");
  assert.deepEqual(inv.input.query, { page: "1" });

  const serialized = JSON.stringify(built.contract);
  assert.equal(serialized.includes(fakeStripeKey), false);
  assert.equal(serialized.includes(fakeGithubToken), false);
  assert.equal(serialized.includes(fakeAwsKey), false);
  assert.equal(serialized.includes("superpass123"), false);
  assert.equal(serialized.includes("topsecretcookie123"), false);
});

test("holdout partitioning isolates negative/boundary tests with balanced 40% cap", () => {
  const source = `
import test from "node:test";
import assert from "node:assert/strict";

test("lists widgets", async () => {
  const res = await fetch("http://localhost:3000/widgets");
  assert.strictEqual(res.status, 200);
});

test("creates widget", async () => {
  const res = await fetch("http://localhost:3000/widgets", { method: "POST", body: JSON.stringify({ name: "a" }) });
  assert.strictEqual(res.status, 201);
});

test("fetches widget by id", async () => {
  const res = await fetch("http://localhost:3000/widgets/1");
  assert.strictEqual(res.status, 200);
});

test("rejects unauthorized access", async () => {
  const res = await fetch("http://localhost:3000/admin");
  assert.strictEqual(res.status, 401);
});

test("missing widget returns 404", async () => {
  const res = await fetch("http://localhost:3000/widgets/999");
  assert.strictEqual(res.status, 404);
});

test("invalid payload returns 400", async () => {
  const res = await fetch("http://localhost:3000/widgets", { method: "POST", body: JSON.stringify({}) });
  assert.strictEqual(res.status, 400);
});
`;

  const parsed = parseTestSuiteText(source, "test/widgets.test.ts");
  assert.equal(parsed.cases.length, 6);
  assert.equal(parsed.cases.filter((c) => c.holdoutCandidate).length, 3);

  // Cap: Math.max(1, Math.floor(6 * 0.4)) === 2 holdouts, 4 visible
  const built = buildContractFromTests([parsed], { name: "widgets" });
  assert.equal(built.holdouts.length, 2);
  assert.equal(built.contract.invariants.length, 4);
  assert.ok(built.holdouts.every((h) => h.holdout === true));
  assert.ok(built.contract.invariants.every((inv) => inv.holdout !== true));

  const lint = lintContract(built.contract);
  assert.equal(lint.ok, true);
  assert.equal(lint.issues.filter((i) => i.code === "INLINE_HOLDOUT").length, 0);
  assert.equal(lint.issues.filter((i) => i.code === "SLICE_UNKNOWN_INVARIANT").length, 0);
  assert.equal(lint.issues.filter((i) => i.code === "SLICE_ORPHAN_INVARIANT").length, 0);

  // partitionHoldouts: false keeps all 6 visible
  const unpartitioned = buildContractFromTests([parsed], { name: "widgets", partitionHoldouts: false });
  assert.equal(unpartitioned.holdouts.length, 0);
  assert.equal(unpartitioned.contract.invariants.length, 6);
});

test("directory traversal, symlink escape rejection, .env/vault rejection, circular symlinks, oversized skip, and zero code execution", async () => {
  await withTempWorkspace("vibecode-ti-sec-", (dir, vaultDir) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ti-outside-"));
    try {
      const pwnMarker = path.join(dir, "pwned.txt");
      writeFiles(outsideDir, {
        "outside.test.ts": `
import test from "node:test";
import assert from "node:assert/strict";
test("outside", async () => {
  const res = await fetch("http://localhost:3000/outside");
  assert.strictEqual(res.status, 200);
});
`
      });

      writeFiles(dir, {
        ".env": "SECRET_TOKEN=must_never_be_read\n",
        "node_modules/pkg/ignored.test.js": `
test("ignored", async () => {
  const res = await fetch("http://localhost:3000/ignored");
  assert.strictEqual(res.status, 200);
});
`,
        "dist/compiled.test.js": `
test("dist ignored", async () => {
  const res = await fetch("http://localhost:3000/dist");
  assert.strictEqual(res.status, 200);
});
`,
        "test/safe.test.ts": `
import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
// Adversarial top-level side effects that MUST NEVER execute during static import:
fs.writeFileSync(${JSON.stringify(pwnMarker)}, "executed!");
throw new Error("UNTRUSTED_CODE_EXECUTED");

test("safe ping", async () => {
  const res = await fetch("http://localhost:3000/ping");
  assert.strictEqual(res.status, 200);
});
`,
        "test/oversized.test.ts":
          `import test from "node:test";\n// ${"x".repeat(4096)}\ntest("big", async () => { const res = await fetch("http://localhost:3000/big"); assert.strictEqual(res.status, 200); });\n`
      });

      // Create directory junction / symlink for escape & circular loop tests (works cleanly on Windows & POSIX)
      const escapeDirLink = path.join(dir, "test", "escape-dir");
      const loopDirLink = path.join(dir, "test", "loop-dir");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(outsideDir, escapeDirLink, linkType);
      fs.symlinkSync(path.join(dir, "test"), loopDirLink, linkType);

      // Optional file symlink escape (if OS privileges allow)
      try {
        fs.symlinkSync(path.join(outsideDir, "outside.test.ts"), path.join(dir, "test", "escape-file.test.ts"), "file");
      } catch {
        // Unprivileged Windows without Developer Mode may disallow file symlinks; directory junction above still verifies escape rejection.
      }

      // 1. Directory scan skips node_modules, dist, .env, escaping symlinks, circular symlinks, and oversized files
      const scanned = scanTestSuitePath("test", { cwd: dir, maxFileBytes: 1024 });
      assert.equal(fs.existsSync(pwnMarker), false, "Static scanner MUST NEVER execute test files!");
      assert.equal(scanned.files.length, 1);
      assert.equal(scanned.files[0].file, "test/safe.test.ts");
      assert.equal(scanned.files[0].cases.length, 1);
      assert.ok(scanned.warnings.some((w) => w.includes("oversized")));
      assert.ok(scanned.warnings.some((w) => w.includes("escaping workspace boundary")));
      assert.ok(scanned.warnings.some((w) => w.includes("circular directory symlink")));

      // 2. Rejects path traversal escaping cwd
      assert.throws(
        () => scanTestSuitePath("../outside.test.ts", { cwd: dir }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      // 3. Rejects direct symlink escape pointing outside cwd
      assert.throws(
        () => scanTestSuitePath("test/escape-dir", { cwd: dir }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      // 4. Rejects .env secret file
      assert.throws(
        () => scanTestSuitePath(".env", { cwd: dir }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      // 5. Rejects vault directory and holdout paths
      writeFiles(vaultDir, { "holdouts.json": '{"invariants":[]}' });
      assert.throws(
        () => scanTestSuitePath(vaultDir),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      assert.throws(
        () => scanTestSuitePath(path.join(vaultDir, "holdouts.json")),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("O(N) performance on 250KB adversarial test file stays under 150ms", () => {
  const chunks: string[] = [
    'import test from "node:test";\nimport assert from "node:assert/strict";\n'
  ];
  // Adversarial mix: deep nesting, repeated consts without semicolons, huge comments, fake test("...") strings
  chunks.push(`/* ${'test("fake", () => { fetch("/x"); }) '.repeat(2500)} */\n`);
  chunks.push(`const deep = ${"(".repeat(200)}1${")".repeat(200)};\n`);
  chunks.push(`const nestedObj = ${"{a:".repeat(60)}1${"}".repeat(60)};\n`);
  chunks.push(`${"const v = 1\n".repeat(4000)}`);
  chunks.push(`
test("real health check after adversarial padding", async () => {
  const res = await fetch("http://localhost:3000/health");
  assert.strictEqual(res.status, 200);
});
`);
  const padUnit = `// ${"a".repeat(200)} fetch("http://x") test("y")\n`;
  let source = chunks.join("");
  const remaining = Math.max(0, 260 * 1024 - Buffer.byteLength(source, "utf8"));
  if (remaining > 0) {
    source += padUnit.repeat(Math.ceil(remaining / Buffer.byteLength(padUnit, "utf8")));
  }

  assert.ok(Buffer.byteLength(source, "utf8") >= 250 * 1024);

  const started = performance.now();
  const parsed = parseTestSuiteText(source, "adversarial-250kb.test.ts");
  const elapsedMs = performance.now() - started;

  assert.equal(parsed.cases.length, 1);
  assert.equal(parsed.cases[0].invariant.input.path, "/health");
  assert.ok(elapsedMs < 150, `Expected 250KB adversarial parse < 150ms, took ${elapsedMs.toFixed(1)}ms`);
});

test("prototype pollution, ANSI/CRLF injection, duplicate IDs across files, and empty suite handling", () => {
  const fileA = parseTestSuiteText(
    `
import test from "node:test";
import assert from "node:assert/strict";
test("returns ok \\x1b[31mRED\\x1b[0m\\r\\ninjected", async () => {
  const res = await fetch("http://localhost:3000/api/items\\r\\nX-Bad: 1?__proto__=pollute&safe=1", {
    method: "POST",
    headers: {
      "__proto__": "bad",
      "constructor": "bad",
      "X-Bad-Header": "val\\r\\nInjected: 1",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ "__proto__": { polluted: true }, "constructor": "bad", ok: true })
  });
  assert.strictEqual(res.status, 200);
});
`,
    "test/a.test.ts"
  );

  const fileB = parseTestSuiteText(
    `
import test from "node:test";
import assert from "node:assert/strict";
test("returns ok", async () => {
  const res = await fetch("http://localhost:3000/api/other");
  assert.strictEqual(res.status, 200);
});
`,
    "test/b.test.ts"
  );

  const fileC = parseTestSuiteText(
    `
import test from "node:test";
import assert from "node:assert/strict";
test("returns ok", async () => {
  const res = await fetch("http://localhost:3000/api/third");
  assert.strictEqual(res.status, 200);
});
`,
    "test/c.test.ts"
  );

  assert.equal(fileA.cases.length, 1);
  const invA = fileA.cases[0].invariant;
  assert.equal(ANSI_RE.test(invA.description), false);
  assert.equal(invA.description.includes("\n"), false);
  assert.equal(invA.input.path?.includes("\r"), false);
  assert.equal(invA.input.path?.includes("\n"), false);
  assert.equal(invA.input.headers?.["X-Bad-Header"], undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(invA.input.headers ?? {}, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(invA.input.headers ?? {}, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(invA.input.query ?? {}, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call((invA.input.body as Record<string, unknown>) ?? {}, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call((invA.input.body as Record<string, unknown>) ?? {}, "constructor"), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const built = buildContractFromTests([fileA, fileB, fileC], { name: "multi-file" });
  const ids = built.contract.invariants.map((inv) => inv.id);
  assert.equal(new Set(ids).size, 3, "Global invariant IDs must be unique across files");
  assert.equal(lintContract(built.contract).ok, true);

  // Empty suite produces valid contract and [EMPTY] pretty output
  const emptyParsed = parseTestSuiteText("// no tests here\n", "test/empty.test.ts");
  const emptyBuilt = buildContractFromTests([emptyParsed], { name: "empty-suite" });
  assert.equal(emptyBuilt.contract.invariants.length, 0);
  assert.equal(emptyBuilt.holdouts.length, 0);
  const prettyEmpty = formatPrettyTestImport({
    contract: emptyBuilt.contract,
    holdoutCount: 0,
    filesScanned: 1,
    frameworks: [],
    warnings: [],
    importedCount: 0
  });
  assert.ok(prettyEmpty.includes("[EMPTY]"));
});

test("ingestFromTests writes contract.json, isolated vault holdouts.json, SPEC.md, enforces force, and formats pretty output", async () => {
  await withTempWorkspace("vibecode-ti-ingest-", async (dir, vaultDir) => {
    const fakeToken = ["sk", "live", "11223344556677889900"].join("_");
    writeFiles(dir, {
      "tests/api.test.ts": `
import test from "node:test";
import assert from "node:assert/strict";

const BASE_URL = "http://127.0.0.1:4000";

test("health returns 200", async () => {
  const res = await fetch(\`\${BASE_URL}/health\`, {
    headers: { Authorization: "Bearer ${fakeToken}", Accept: "application/json" }
  });
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.ok, true);
});

test("list users returns 200", async () => {
  const res = await fetch(\`\${BASE_URL}/users\`);
  assert.strictEqual(res.status, 200);
});

test("unauthorized admin endpoint returns 401", async () => {
  const res = await fetch(\`\${BASE_URL}/admin\`);
  assert.strictEqual(res.status, 401);
});
`,
      "tests/test_cli.py": `
import subprocess

def test_cli_help():
    result = subprocess.run(["python3", "app.py", "--help"], capture_output=True, text=True)
    assert result.returncode == 0
    assert "usage" in result.stdout
`
    });

    const result = await ingestFromTests("tests", {
      cwd: dir,
      name: "demo-service"
    });

    assert.equal(result.filesScanned, 2);
    assert.equal(result.importedCount, 4);
    assert.equal(result.holdoutCount, 1);
    assert.equal(result.contract.invariants.length, 3);
    assert.deepEqual(result.contract.target.domains, ["api", "cli"]);
    assert.ok(result.frameworks.includes("node-test"));
    assert.ok(result.frameworks.includes("pytest"));

    const ws = resolveWorkspace(dir);
    assert.equal(result.contractPath, ws.contractPath);
    assert.equal(result.specPath, ws.specPath);
    assert.equal(fs.existsSync(ws.contractPath), true);
    assert.equal(fs.existsSync(ws.specPath), true);
    assert.equal(fs.existsSync(ws.holdoutsPath), true);
    assert.ok(ws.holdoutsPath.startsWith(path.resolve(vaultDir)), "holdouts must live in isolated VIBECODE_VAULT_DIR");

    // Verify visible contract.json on disk has ZERO holdouts and ZERO secrets
    const diskContract = readContract(dir);
    assert.equal(diskContract.invariants.length, 3);
    assert.ok(diskContract.invariants.every((inv) => inv.holdout !== true));
    const diskText = fs.readFileSync(ws.contractPath, "utf8");
    assert.equal(diskText.includes(fakeToken), false);
    assert.equal(diskText.includes("/admin"), false, "holdout endpoint must not leak into visible contract.json");

    const lint = lintContract(diskContract);
    assert.equal(lint.ok, true);
    assert.equal(lint.issues.filter((i) => i.code === "SECRET_EXPOSED").length, 0);

    // Verify isolated vault holdouts
    const holdouts = readHoldouts(dir);
    assert.equal(holdouts.length, 1);
    assert.equal(holdouts[0].holdout, true);
    assert.equal(holdouts[0].input.path, "/admin");
    assert.equal(holdouts[0].expected.status, 401);

    // Verify SPEC.md written and does not leak vault path or secret
    const specText = fs.readFileSync(ws.specPath, "utf8");
    assert.ok(specText.includes("demo-service"));
    assert.ok(specText.includes("1 unseen holdout invariants"));
    assert.equal(specText.includes(fakeToken), false);
    assert.equal(specText.includes(vaultDir), false);

    // Second run without force throws CONTRACT_EXISTS
    await assert.rejects(
      () => ingestFromTests("tests", { cwd: dir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_EXISTS"
    );

    // Second run with force: true & noSpec: true overwrites contract without rewriting SPEC.md
    fs.rmSync(ws.specPath);
    const forced = await ingestFromTests("tests", { cwd: dir, force: true, noSpec: true });
    assert.equal(forced.specPath, undefined);
    assert.equal(fs.existsSync(ws.specPath), false);
    assert.equal(fs.existsSync(ws.contractPath), true);

    // Pretty formatter checks (plain & color, no vault path leakage)
    const plain = formatPrettyTestImport(result, { color: false });
    assert.equal(ANSI_RE.test(plain), false);
    assert.ok(plain.includes("demo-service"));
    assert.ok(plain.includes("4 imported (3 visible, 1 vault holdouts)"));
    assert.equal(plain.includes(vaultDir), false);
    assert.equal(plain.includes(fakeToken), false);

    const colored = formatPrettyTestImport(result, { color: true });
    assert.equal(ANSI_RE.test(colored), true);
  });
});
