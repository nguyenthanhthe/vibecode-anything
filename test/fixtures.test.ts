import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { VibecodeError } from "../dist/core/errors.js";
import {
  DEFAULT_FIXTURE_HOOK_TIMEOUT_MS,
  MAX_FIXTURE_HOOK_TIMEOUT_MS,
  MAX_FIXTURE_HOOKS,
  MAX_FIXTURE_SEED_BYTES,
  MAX_FIXTURE_SEED_FILES,
  MAX_FIXTURE_SNAPSHOT_FILES,
  MAX_FIXTURE_SNAPSHOT_PATHS,
  MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES,
  captureWorkspaceSnapshots,
  formatPrettyFixtureSummary,
  isSensitiveHeaderName,
  restoreWorkspaceSnapshots,
  runWithFixtures,
  validateContractFixtures,
  type ContractFixtures,
  type FixtureRunSummary
} from "../dist/core/fixtures.js";

function makeTempDir(prefix = "vibecode-fixtures-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      handler(req, res, body);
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

test("exported constants and no-op / skipFixtures behavior", async () => {
  assert.equal(MAX_FIXTURE_SEED_FILES, 50);
  assert.equal(MAX_FIXTURE_SEED_BYTES, 1024 * 1024);
  assert.equal(MAX_FIXTURE_SNAPSHOT_PATHS, 50);
  assert.equal(MAX_FIXTURE_SNAPSHOT_FILES, 200);
  assert.equal(MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_FIXTURE_HOOKS, 20);
  assert.equal(DEFAULT_FIXTURE_HOOK_TIMEOUT_MS, 10_000);
  assert.equal(MAX_FIXTURE_HOOK_TIMEOUT_MS, 30_000);

  const cwd = makeTempDir();
  try {
    const resUndefined = await runWithFixtures(undefined, { cwd }, async () => "ok-undefined");
    assert.equal(resUndefined.result, "ok-undefined");
    assert.equal(resUndefined.fixtureSummary.applied, false);
    assert.equal(resUndefined.fixtureSummary.rolledBack, false);
    assert.match(formatPrettyFixtureSummary(resUndefined.fixtureSummary), /SKIPPED/);

    const resEmpty = await runWithFixtures(
      { seedFiles: [], snapshotPaths: [], httpSetup: [], httpTeardown: [] },
      { cwd },
      async () => 42
    );
    assert.equal(resEmpty.result, 42);
    assert.equal(resEmpty.fixtureSummary.applied, false);
    assert.equal(resEmpty.fixtureSummary.rolledBack, false);

    const resSkipped = await runWithFixtures(
      { seedFiles: [{ path: "should-not-exist.txt", content: "nope" }] },
      { cwd, skipFixtures: true },
      async () => "skipped-run"
    );
    assert.equal(resSkipped.result, "skipped-run");
    assert.equal(resSkipped.fixtureSummary.applied, false);
    assert.equal(resSkipped.fixtureSummary.rolledBack, false);
    assert.equal(fs.existsSync(path.join(cwd, "should-not-exist.txt")), false);
  } finally {
    cleanupDir(cwd);
  }
});

test("validateContractFixtures enforces plain objects, descriptor safety, path boundaries, SSRF guards, and sensitive header warnings", () => {
  // Non-objects, unknown top-level keys, prototype pollution, hostile getters & Proxies
  assert.equal(validateContractFixtures(null).valid, false);
  assert.equal(validateContractFixtures(undefined).valid, false);
  assert.equal(validateContractFixtures([]).valid, false);
  assert.equal(validateContractFixtures(new Date()).valid, false);

  const unknownKey = validateContractFixtures({ unknownSection: [] });
  assert.equal(unknownKey.valid, false);
  assert.match(unknownKey.errors[0], /unknown top-level property/i);

  const protoPayload = JSON.parse('{"__proto__":{"fixturePolluted":true}}');
  assert.equal(validateContractFixtures(protoPayload).valid, false);
  assert.equal((Object.prototype as Record<string, unknown>).fixturePolluted, undefined);

  const getterTrap = {};
  Object.defineProperty(getterTrap, "seedFiles", {
    enumerable: true,
    get() {
      throw new Error("getter should never run");
    }
  });
  const getterRes = validateContractFixtures(getterTrap);
  assert.equal(getterRes.valid, false);
  assert.match(getterRes.errors[0], /accessor/i);

  const hostileProxyDesc = new Proxy(
    { seedFiles: [] },
    {
      getOwnPropertyDescriptor() {
        throw new Error("proxy descriptor trap boom");
      }
    }
  );
  assert.equal(validateContractFixtures(hostileProxyDesc).valid, false);

  const hostileProxyKeys = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("proxy ownKeys trap boom");
      }
    }
  );
  assert.equal(validateContractFixtures(hostileProxyKeys).valid, false);

  const hostileProxyProto = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("proxy proto trap boom");
      }
    }
  );
  assert.equal(validateContractFixtures(hostileProxyProto).valid, false);

  // Path traversal, absolute paths, protected directories, vault & secret files
  const badPaths = [
    "../escape.txt",
    "a/../../escape.txt",
    "a/../b.txt",
    "/etc/passwd",
    "\\Windows\\win.ini",
    "C:\\temp\\evil.txt",
    "C:relative.txt",
    "\\\\server\\share\\file.txt",
    ".",
    "./",
    ".vibecode/contract.json",
    "nested/.vibecode/state.json",
    ".git/config",
    "node_modules/pkg/index.js",
    ".vibecode-vault/holdouts.json",
    "holdouts.json",
    "sub/holdout/cases.json",
    ".env",
    "config/.env.production",
    "certs/server.pem",
    "certs/private.key",
    "id_rsa",
    "credentials.json",
    "secrets.json",
    "bad\0file.txt",
    "bad\nfile.txt",
    "CON.txt",
    "file.txt:ads"
  ];
  for (const badPath of badPaths) {
    const seedCheck = validateContractFixtures({ seedFiles: [{ path: badPath, content: "x" }] });
    assert.equal(seedCheck.valid, false, `Expected seedFiles path to be rejected: ${JSON.stringify(badPath)}`);
    const snapCheck = validateContractFixtures({ snapshotPaths: [badPath] });
    assert.equal(snapCheck.valid, false, `Expected snapshotPaths entry to be rejected: ${JSON.stringify(badPath)}`);
  }

  // Size bounds for UTF-8 and base64 decoded bytes
  const tooLargeUtf8 = validateContractFixtures({
    seedFiles: [{ path: "big.txt", content: "a".repeat(MAX_FIXTURE_SEED_BYTES + 1) }]
  });
  assert.equal(tooLargeUtf8.valid, false);

  const tooLargeB64 = validateContractFixtures({
    seedFiles: [
      {
        path: "big.bin",
        content: Buffer.alloc(MAX_FIXTURE_SEED_BYTES + 1, 7).toString("base64"),
        encoding: "base64"
      }
    ]
  });
  assert.equal(tooLargeB64.valid, false);

  const invalidB64 = validateContractFixtures({
    seedFiles: [{ path: "bad.bin", content: "not-valid-base64!!!", encoding: "base64" }]
  });
  assert.equal(invalidB64.valid, false);

  // HTTP hook validation: SSRF paths, verbs, headers, timeouts, sensitive header warnings
  const badHttpPaths = [
    "http://evil.com/reset",
    "https://evil.com/reset",
    "//evil.com/reset",
    "/\\evil.com/reset",
    "user:pass@evil.com/reset",
    "/user:pass@evil.com/reset",
    "reset",
    "/reset\r\nX-Injected: true",
    "/reset\0"
  ];
  for (const badUrl of badHttpPaths) {
    const res = validateContractFixtures({ httpSetup: [{ method: "POST", path: badUrl }] });
    assert.equal(res.valid, false, `Expected HTTP hook path to be rejected: ${JSON.stringify(badUrl)}`);
  }

  assert.equal(validateContractFixtures({ httpSetup: [{ method: "TRACE", path: "/ok" }] }).valid, false);
  assert.equal(validateContractFixtures({ httpSetup: [{ method: "POST", path: "/ok", timeoutMs: 10 }] }).valid, false);
  assert.equal(
    validateContractFixtures({ httpSetup: [{ method: "POST", path: "/ok", timeoutMs: MAX_FIXTURE_HOOK_TIMEOUT_MS + 1 }] }).valid,
    false
  );
  assert.equal(
    validateContractFixtures({ httpSetup: [{ method: "POST", path: "/ok", headers: { "X-Test": "ok\r\nEvil: 1" } }] }).valid,
    false
  );
  assert.equal(
    validateContractFixtures({ httpSetup: [{ method: "POST", path: "/ok", targetDomain: "invalid" }] }).valid,
    false
  );

  // Sensitive header warning (NOT error) when literal value is used without {{vars.NAME}}
  assert.equal(isSensitiveHeaderName("Authorization"), true);
  assert.equal(isSensitiveHeaderName("X-API-Key"), true);
  assert.equal(isSensitiveHeaderName("Content-Type"), false);

  const dynamicRawToken = ["fixture", "literal", "tok", "88990011"].join("-");
  const withLiteralSecret = validateContractFixtures({
    httpSetup: [
      {
        method: "POST",
        path: "/test/seed",
        headers: { Authorization: `Bearer ${dynamicRawToken}` }
      }
    ]
  });
  assert.equal(withLiteralSecret.valid, true);
  assert.equal(withLiteralSecret.warnings.length, 1);
  assert.match(withLiteralSecret.warnings[0], /\{\{vars\.NAME\}\}/);
  assert.equal(withLiteralSecret.warnings[0].includes(dynamicRawToken), false);

  const withVarPlaceholder = validateContractFixtures({
    httpSetup: [
      {
        method: "POST",
        path: "/test/seed",
        headers: { Authorization: "Bearer {{vars.ADMIN_KEY}}" }
      }
    ]
  });
  assert.equal(withVarPlaceholder.valid, true);
  assert.equal(withVarPlaceholder.warnings.length, 0);
});

test("seedFiles creates new files and overwrites existing UTF-8 & base64 binary files, then rolls back byte-for-byte", async () => {
  const cwd = makeTempDir();
  try {
    const existingTextPath = path.join(cwd, "config.json");
    const existingBinPath = path.join(cwd, "assets", "blob.bin");
    const newTextPath = path.join(cwd, "seeded.txt");
    const newBinPath = path.join(cwd, "tmp-seed", "nested", "payload.bin");

    const origText = '{"mode":"production"}\n';
    const origBin = Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x01]);
    const seededBin = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42, 0x99]);
    const newBin = Buffer.from([0x01, 0x02, 0x03, 0x00, 0xfe, 0xff]);

    fs.writeFileSync(existingTextPath, origText, "utf8");
    fs.mkdirSync(path.dirname(existingBinPath), { recursive: true });
    fs.writeFileSync(existingBinPath, origBin);

    const fixtures: ContractFixtures = {
      seedFiles: [
        { path: "config.json", content: '{"mode":"test-fixture"}\n' },
        { path: "assets/blob.bin", content: seededBin.toString("base64"), encoding: "base64" },
        { path: "seeded.txt", content: "ephemeral fixture data" },
        { path: "tmp-seed/nested/payload.bin", content: newBin.toString("base64"), encoding: "base64" }
      ]
    };

    const { result, fixtureSummary } = await runWithFixtures(fixtures, { cwd }, async () => {
      assert.equal(fs.readFileSync(existingTextPath, "utf8"), '{"mode":"test-fixture"}\n');
      assert.deepEqual(fs.readFileSync(existingBinPath), seededBin);
      assert.equal(fs.readFileSync(newTextPath, "utf8"), "ephemeral fixture data");
      assert.deepEqual(fs.readFileSync(newBinPath), newBin);
      return "verified-seeded-state";
    });

    assert.equal(result, "verified-seeded-state");
    assert.equal(fixtureSummary.applied, true);
    assert.equal(fixtureSummary.rolledBack, true);
    assert.equal(fixtureSummary.seededFiles, 4);
    assert.equal(fixtureSummary.restoredPaths, 2);
    assert.equal(fixtureSummary.removedNewPaths, 2);
    assert.equal(fixtureSummary.failedHooks, 0);

    // Pre-existing files restored byte-for-byte; newly created files and empty scaffold dirs removed
    assert.equal(fs.readFileSync(existingTextPath, "utf8"), origText);
    assert.deepEqual(fs.readFileSync(existingBinPath), origBin);
    assert.equal(fs.existsSync(newTextPath), false);
    assert.equal(fs.existsSync(newBinPath), false);
    assert.equal(fs.existsSync(path.join(cwd, "tmp-seed")), false);
  } finally {
    cleanupDir(cwd);
  }
});

test("snapshotPaths restores mutated files, deleted files, empty subdirs, and removes newly created nested files", async () => {
  const cwd = makeTempDir();
  try {
    const standaloneFile = path.join(cwd, "state.json");
    const dataDir = path.join(cwd, "data");
    const keepFile = path.join(dataDir, "keep.txt");
    const deletedFile = path.join(dataDir, "deleted.txt");
    const deepBin = path.join(dataDir, "sub", "deep.bin");
    const emptySub = path.join(dataDir, "empty-sub");

    const origState = '{"counter":1}';
    const origKeep = "original keep content";
    const origDeleted = "will be deleted by candidate";
    const origDeepBin = Buffer.from([0x10, 0x20, 0x00, 0x30, 0xff]);

    fs.writeFileSync(standaloneFile, origState, "utf8");
    fs.mkdirSync(path.dirname(deepBin), { recursive: true });
    fs.mkdirSync(emptySub, { recursive: true });
    fs.writeFileSync(keepFile, origKeep, "utf8");
    fs.writeFileSync(deletedFile, origDeleted, "utf8");
    fs.writeFileSync(deepBin, origDeepBin);

    const { fixtureSummary } = await runWithFixtures(
      { snapshotPaths: ["state.json", "data"] },
      { cwd },
      async () => {
        fs.writeFileSync(standaloneFile, '{"counter":999}', "utf8");
        fs.writeFileSync(keepFile, "mutated content", "utf8");
        fs.unlinkSync(deletedFile);
        fs.writeFileSync(deepBin, Buffer.from([0xaa, 0xbb]));
        fs.rmdirSync(emptySub);
        fs.writeFileSync(path.join(dataDir, "extra.txt"), "new file", "utf8");
        fs.mkdirSync(path.join(dataDir, "new-nested", "inner"), { recursive: true });
        fs.writeFileSync(path.join(dataDir, "new-nested", "inner", "artifact.log"), "junk", "utf8");
        return "mutated";
      }
    );

    assert.equal(fixtureSummary.applied, true);
    assert.equal(fixtureSummary.rolledBack, true);
    assert.ok(fixtureSummary.restoredPaths >= 4);
    assert.ok(fixtureSummary.removedNewPaths >= 2);

    assert.equal(fs.readFileSync(standaloneFile, "utf8"), origState);
    assert.equal(fs.readFileSync(keepFile, "utf8"), origKeep);
    assert.equal(fs.readFileSync(deletedFile, "utf8"), origDeleted);
    assert.deepEqual(fs.readFileSync(deepBin), origDeepBin);
    assert.equal(fs.existsSync(emptySub) && fs.statSync(emptySub).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(dataDir, "extra.txt")), false);
    assert.equal(fs.existsSync(path.join(dataDir, "new-nested")), false);
  } finally {
    cleanupDir(cwd);
  }
});

test("crash/throw safety: when runFn throws, httpTeardown and disk rollback STILL execute 100%", async () => {
  const cwd = makeTempDir();
  const calls: string[] = [];
  const server = await startTestServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    const existingPath = path.join(cwd, "db.json");
    fs.writeFileSync(existingPath, '{"items":["orig"]}', "utf8");

    const boom = new Error("verification callback crashed");
    let caught: unknown;
    try {
      await runWithFixtures(
        {
          seedFiles: [{ path: "seeded-before-crash.txt", content: "temp" }],
          snapshotPaths: ["db.json"],
          httpSetup: [{ method: "POST", path: "/test/setup" }],
          httpTeardown: [{ method: "POST", path: "/test/teardown" }]
        },
        { cwd, target: server.url },
        async () => {
          fs.writeFileSync(existingPath, '{"items":["corrupted"]}', "utf8");
          throw boom;
        }
      );
    } catch (err) {
      caught = err;
    }

    assert.equal(caught, boom);
    assert.deepEqual(calls, ["POST /test/setup", "POST /test/teardown"]);
    assert.equal(fs.readFileSync(existingPath, "utf8"), '{"items":["orig"]}');
    assert.equal(fs.existsSync(path.join(cwd, "seeded-before-crash.txt")), false);

    const attached = (caught as { fixtureSummary?: FixtureRunSummary }).fixtureSummary;
    assert.ok(attached);
    assert.equal(attached.applied, true);
    assert.equal(attached.rolledBack, true);
    assert.equal(attached.httpSetupCount, 1);
    assert.equal(attached.httpTeardownCount, 1);
    assert.equal(attached.restoredPaths, 1);
    assert.equal(attached.removedNewPaths, 1);
  } finally {
    await server.close();
    cleanupDir(cwd);
  }
});

test("partial setup failure: httpSetup[0] succeeds, httpSetup[1] returns 500 -> httpTeardown & disk rollback STILL run with secret scrubbing", async () => {
  const cwd = makeTempDir();
  const calls: string[] = [];
  const dynamicAdminKey = ["fixture", "admin", "secret", "77665544"].join("-");

  const server = await startTestServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === "/test/step2") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`internal failure echoing ${dynamicAdminKey}`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });

  try {
    const existingPath = path.join(cwd, "existing.txt");
    fs.writeFileSync(existingPath, "before-partial-setup", "utf8");
    let runFnCalled = false;

    let caught: unknown;
    try {
      await runWithFixtures(
        {
          seedFiles: [
            { path: "existing.txt", content: "overwritten-during-setup" },
            { path: "new-during-setup.txt", content: "should-be-removed" }
          ],
          httpSetup: [
            { method: "POST", path: "/test/step1" },
            {
              method: "POST",
              path: "/test/step2",
              headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" }
            }
          ],
          httpTeardown: [{ method: "POST", path: "/test/cleanup" }]
        },
        {
          cwd,
          target: server.url,
          vars: { ADMIN_KEY: dynamicAdminKey }
        },
        async () => {
          runFnCalled = true;
          return "should-not-run";
        }
      );
    } catch (err) {
      caught = err;
    }

    assert.equal(runFnCalled, false);
    assert.ok(caught instanceof VibecodeError);
    assert.equal(caught.code, "EXEC_ERROR");
    assert.equal(caught.message.includes(dynamicAdminKey), false);

    // Teardown ran and disk returned to exact pre-run state
    assert.deepEqual(calls, ["POST /test/step1", "POST /test/step2", "POST /test/cleanup"]);
    assert.equal(fs.readFileSync(existingPath, "utf8"), "before-partial-setup");
    assert.equal(fs.existsSync(path.join(cwd, "new-during-setup.txt")), false);

    const attached = (caught as unknown as { fixtureSummary?: FixtureRunSummary }).fixtureSummary;
    assert.ok(attached);
    assert.equal(attached.applied, true);
    assert.equal(attached.rolledBack, true);
    assert.equal(attached.httpSetupCount, 2);
    assert.equal(attached.httpTeardownCount, 1);
    assert.equal(attached.failedHooks, 1);
    assert.equal(attached.restoredPaths, 1);
    assert.equal(attached.removedNewPaths, 1);
    assert.equal(JSON.stringify(attached).includes(dynamicAdminKey), false);
    assert.equal(formatPrettyFixtureSummary(attached).includes(dynamicAdminKey), false);
  } finally {
    await server.close();
    cleanupDir(cwd);
  }
});

test("live ephemeral HTTP server: httpSetup with {{vars.ADMIN_KEY}}, state verification, httpTeardown, and full redaction", async () => {
  const cwd = makeTempDir();
  const dynamicAdminKey = ["sk", "live", "fixture998877665544"].join("_");
  const dynamicTenantSecret = "tenant-secret-alpha-445566";
  let items: string[] = ["stale-item"];
  const receivedHeaders: Array<string | undefined> = [];

  const server = await startTestServer((req, res, body) => {
    if (req.method === "POST" && req.url === "/test/reset") {
      items = [];
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/test/seed")) {
      receivedHeaders.push(req.headers["x-admin-key"] as string | undefined);
      if (req.headers["x-admin-key"] !== dynamicAdminKey) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"error":"unauthorized"}');
        return;
      }
      const parsed = JSON.parse(body) as { item: string; secret: string };
      assert.equal(parsed.secret, dynamicTenantSecret);
      items.push(parsed.item);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ seeded: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const { result, fixtureSummary } = await runWithFixtures(
      {
        httpSetup: [
          { method: "POST", path: "/test/reset", expectStatus: 204 },
          {
            method: "POST",
            path: "/test/seed?key={{vars.ADMIN_KEY}}",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            body: { item: "seeded-widget", secret: "{{vars.TENANT_SECRET}}" },
            expectStatus: [200, 201],
            targetDomain: "api"
          }
        ],
        httpTeardown: [{ method: "POST", path: "/test/reset", expectStatus: 204 }]
      },
      {
        cwd,
        targets: { api: server.url },
        vars: { ADMIN_KEY: dynamicAdminKey, TENANT_SECRET: dynamicTenantSecret }
      },
      async () => {
        const res = await fetch(`${server.url}/state`);
        const json = (await res.json()) as { items: string[] };
        return json.items;
      }
    );

    assert.deepEqual(result, ["seeded-widget"]);
    assert.deepEqual(receivedHeaders, [dynamicAdminKey]);
    assert.equal(fixtureSummary.applied, true);
    assert.equal(fixtureSummary.rolledBack, true);
    assert.equal(fixtureSummary.httpSetupCount, 2);
    assert.equal(fixtureSummary.httpTeardownCount, 1);
    assert.equal(fixtureSummary.failedHooks, 0);

    // Server state was cleaned up by httpTeardown
    const postRes = await fetch(`${server.url}/state`);
    const postJson = (await postRes.json()) as { items: string[] };
    assert.deepEqual(postJson.items, []);

    // Secrets must NEVER appear anywhere in summary or pretty output
    const serialized = JSON.stringify(fixtureSummary);
    const prettyPlain = formatPrettyFixtureSummary(fixtureSummary);
    const prettyColor = formatPrettyFixtureSummary(fixtureSummary, { color: true });

    assert.equal(serialized.includes(dynamicAdminKey), false);
    assert.equal(serialized.includes(dynamicTenantSecret), false);
    assert.equal(prettyPlain.includes(dynamicAdminKey), false);
    assert.equal(prettyPlain.includes(dynamicTenantSecret), false);
    assert.equal(prettyColor.includes(dynamicAdminKey), false);
    assert.equal(prettyColor.includes(dynamicTenantSecret), false);
    assert.equal(prettyPlain.includes("\x1b["), false);
    assert.match(prettyPlain, /\[FIXTURES\] ROLLED BACK/);
    assert.match(prettyColor, /\x1b\[/);
  } finally {
    await server.close();
    cleanupDir(cwd);
  }
});

test("redirect SSRF defense: 302 redirect is never followed (redirect: manual) and fails setup cleanly", async () => {
  const cwd = makeTempDir();
  let internalHits = 0;

  const internalServer = await startTestServer((_req, res) => {
    internalHits += 1;
    res.writeHead(200);
    res.end("metadata-secret");
  });

  const targetServer = await startTestServer((req, res) => {
    if (req.url === "/redirect-metadata") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/redirect-local") {
      res.writeHead(302, { location: `${internalServer.url}/secret` });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  try {
    for (const trapPath of ["/redirect-metadata", "/redirect-local"]) {
      await assert.rejects(
        () =>
          runWithFixtures(
            { httpSetup: [{ method: "POST", path: trapPath }] },
            { cwd, target: targetServer.url },
            async () => "should-not-reach"
          ),
        (err: unknown) => {
          assert.ok(err instanceof VibecodeError);
          assert.match(err.message, /302/);
          assert.match(err.message, /redirects disabled/i);
          return true;
        }
      );
    }
    assert.equal(internalHits, 0, "Redirect target server must receive zero requests");
  } finally {
    await targetServer.close();
    await internalServer.close();
    cleanupDir(cwd);
  }
});

test("command hooks are rejected by default (fail-closed) and run shell-free when allowCommandHooks is true", async () => {
  const cwd = makeTempDir();
  try {
    const cmdFixtures: ContractFixtures = {
      snapshotPaths: ["cmd-setup.txt"],
      commandSetup: [
        {
          command: process.execPath,
          args: [
            "-e",
            "const fs=require('node:fs'); fs.writeFileSync('cmd-setup.txt', process.env.FIXTURE_TAG + ':' + process.argv[1]);",
            "arg-with-metachars;echo-not-shell"
          ],
          env: { FIXTURE_TAG: "{{vars.TAG}}" }
        }
      ],
      commandTeardown: [
        {
          command: process.execPath,
          args: ["-e", "const fs=require('node:fs'); fs.writeFileSync('teardown-ran.txt', 'yes');"]
        }
      ]
    };

    // Fail-closed by default (omitted and explicit false)
    for (const flag of [undefined, false] as const) {
      await assert.rejects(
        () =>
          runWithFixtures(
            cmdFixtures,
            { cwd, allowCommandHooks: flag, vars: { TAG: "v1" } },
            async () => "blocked"
          ),
        (err: unknown) => {
          assert.ok(err instanceof VibecodeError);
          assert.equal(err.code, "CONFIG_INVALID");
          assert.match(err.message, /allowCommandHooks/);
          return true;
        }
      );
    }
    assert.equal(fs.existsSync(path.join(cwd, "cmd-setup.txt")), false);

    // Also fail-closed for commandTeardown-only fixtures
    await assert.rejects(
      () =>
        runWithFixtures(
          { commandTeardown: [{ command: process.execPath, args: ["-e", "0"] }] },
          { cwd },
          async () => "blocked"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Opt-in execution succeeds shell-free and rolls back snapshotted paths
    const { result, fixtureSummary } = await runWithFixtures(
      {
        ...cmdFixtures,
        snapshotPaths: ["cmd-setup.txt", "teardown-ran.txt"]
      },
      { cwd, allowCommandHooks: true, vars: { TAG: "opt-in-ok" } },
      async () => fs.readFileSync(path.join(cwd, "cmd-setup.txt"), "utf8")
    );

    assert.equal(result, "opt-in-ok:arg-with-metachars;echo-not-shell");
    assert.equal(fixtureSummary.applied, true);
    assert.equal(fixtureSummary.rolledBack, true);
    assert.equal(fixtureSummary.commandSetupCount, 1);
    assert.equal(fixtureSummary.commandTeardownCount, 1);
    assert.equal(fixtureSummary.failedHooks, 0);
    // Both setup and teardown files were removed by final disk rollback (runs after commandTeardown!)
    assert.equal(fs.existsSync(path.join(cwd, "cmd-setup.txt")), false);
    assert.equal(fs.existsSync(path.join(cwd, "teardown-ran.txt")), false);
  } finally {
    cleanupDir(cwd);
  }
});

test("anti-symlink-swap defense: rollback refuses to follow file symlink or directory symlink/junction pointing outside workspace", async () => {
  const workspaceDir = makeTempDir("vibecode-ws-");
  const outsideDir = makeTempDir("vibecode-outside-");

  try {
    // Part 1: Snapshotted file swapped with a file symlink pointing outside workspace
    const insideFile = path.join(workspaceDir, "data.txt");
    const outsideFile = path.join(outsideDir, "secret-outside.txt");
    fs.writeFileSync(insideFile, "ORIGINAL_INSIDE_CONTENT", "utf8");
    fs.writeFileSync(outsideFile, "OUTSIDE_DO_NOT_OVERWRITE", "utf8");

    let fileSymlinkCreated = false;
    const { fixtureSummary: fileSwapSummary } = await runWithFixtures(
      { snapshotPaths: ["data.txt"] },
      { cwd: workspaceDir },
      async () => {
        fs.unlinkSync(insideFile);
        fileSymlinkCreated = createSymlinkOrSkip(outsideFile, insideFile, "file");
        if (!fileSymlinkCreated) {
          // Restore file so assertion below only checks symlink case when OS permitted file symlink
          fs.writeFileSync(insideFile, "MUTATED_WITHOUT_SYMLINK", "utf8");
        }
        return "swapped";
      }
    );

    assert.equal(fs.readFileSync(outsideFile, "utf8"), "OUTSIDE_DO_NOT_OVERWRITE");
    if (fileSymlinkCreated) {
      assert.equal(fileSwapSummary.rolledBack, false);
      assert.ok(fileSwapSummary.warnings.some((w) => /symlink/i.test(w)));
      assert.equal(fs.existsSync(insideFile), false, "Planted symlink should be unlinked safely");
    }

    // Part 2: Parent directory swapped with a symlink/junction pointing outside workspace
    const insideSubDir = path.join(workspaceDir, "sub");
    const insideNestedFile = path.join(insideSubDir, "target.txt");
    const outsideSubDir = path.join(outsideDir, "outside-sub");
    const outsideTargetFile = path.join(outsideSubDir, "target.txt");

    fs.mkdirSync(insideSubDir, { recursive: true });
    fs.writeFileSync(insideNestedFile, "INSIDE_NESTED_ORIG", "utf8");
    fs.mkdirSync(outsideSubDir, { recursive: true });
    fs.writeFileSync(outsideTargetFile, "OUTSIDE_SUB_ORIGINAL", "utf8");

    const snapshot = captureWorkspaceSnapshots(workspaceDir, ["sub/target.txt"]);
    fs.rmSync(insideSubDir, { recursive: true, force: true });
    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    const dirLinkCreated = createSymlinkOrSkip(outsideSubDir, insideSubDir, dirLinkType);
    assert.equal(dirLinkCreated, true, "Directory symlink/junction creation should succeed");

    const restoreRes = restoreWorkspaceSnapshots(snapshot);
    assert.equal(fs.readFileSync(outsideTargetFile, "utf8"), "OUTSIDE_SUB_ORIGINAL");
    assert.ok(restoreRes.errors.length > 0);
    assert.match(restoreRes.errors[0], /symlink/i);

    // Part 3: captureWorkspaceSnapshots itself refuses to snapshot symlinks/junctions
    assert.throws(
      () => captureWorkspaceSnapshots(workspaceDir, ["sub/target.txt"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  } finally {
    // Clean up junction safely before rmSync
    const subLink = path.join(workspaceDir, "sub");
    try {
      if (fs.lstatSync(subLink).isSymbolicLink()) {
        if (process.platform === "win32") fs.rmdirSync(subLink);
        else fs.unlinkSync(subLink);
      }
    } catch {
      // ignore
    }
    cleanupDir(workspaceDir);
    cleanupDir(outsideDir);
  }
});

test("best-effort httpTeardown continues across all hooks even when an earlier teardown hook fails", async () => {
  const cwd = makeTempDir();
  const calls: string[] = [];
  const server = await startTestServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === "/teardown-fail") {
      res.writeHead(500);
      res.end("boom");
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  try {
    const { fixtureSummary } = await runWithFixtures(
      {
        seedFiles: [{ path: "ephemeral.txt", content: "hi" }],
        httpTeardown: [
          { method: "POST", path: "/teardown-fail" },
          { method: "POST", path: "/teardown-second" }
        ]
      },
      { cwd, target: server.url },
      async () => "ran"
    );

    assert.deepEqual(calls, ["POST /teardown-fail", "POST /teardown-second"]);
    assert.equal(fixtureSummary.httpTeardownCount, 2);
    assert.equal(fixtureSummary.failedHooks, 1);
    assert.equal(fixtureSummary.rolledBack, false);
    assert.ok(fixtureSummary.warnings.length >= 1);
    assert.equal(fixtureSummary.removedNewPaths, 1);
    assert.equal(fs.existsSync(path.join(cwd, "ephemeral.txt")), false);
  } finally {
    await server.close();
    cleanupDir(cwd);
  }
});

test("HTTP hook template injection guards, missing vars, custom fetchImpl, and AbortController timeout", async () => {
  const cwd = makeTempDir();
  try {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async (_input, init) => {
      fetchCalls += 1;
      assert.equal(init?.redirect, "manual");
      assert.ok(init?.signal instanceof AbortSignal);
      return new Response("ok", { status: 200 });
    };

    // Missing runtime var fails cleanly with CONFIG_INVALID and still rolls back seeded file
    await assert.rejects(
      () =>
        runWithFixtures(
          {
            seedFiles: [{ path: "seeded-on-missing-var.txt", content: "temp" }],
            httpSetup: [{ method: "POST", path: "/reset/{{vars.MISSING}}" }]
          },
          { cwd, target: "http://127.0.0.1:4567", vars: {}, fetchImpl: fakeFetch },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(path.join(cwd, "seeded-on-missing-var.txt")), false);

    // Runtime var attempting protocol-relative SSRF is blocked post-interpolation
    await assert.rejects(
      () =>
        runWithFixtures(
          { httpSetup: [{ method: "POST", path: "/{{vars.PATH_INJECT}}" }] },
          {
            cwd,
            target: "http://127.0.0.1:4567",
            vars: { PATH_INJECT: "/evil.com/pwn" },
            fetchImpl: fakeFetch
          },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.equal(fetchCalls, 0);

    // Runtime var attempting CRLF header injection is blocked post-interpolation
    await assert.rejects(
      () =>
        runWithFixtures(
          {
            httpSetup: [
              {
                method: "POST",
                path: "/reset",
                headers: { "X-Custom": "{{vars.BAD_HDR}}" }
              }
            ]
          },
          {
            cwd,
            target: "http://127.0.0.1:4567",
            vars: { BAD_HDR: "safe\r\nX-Injected: 1" },
            fetchImpl: fakeFetch
          },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.equal(fetchCalls, 0);

    // Non-HTTP target is rejected with CONFIG_INVALID
    await assert.rejects(
      () =>
        runWithFixtures(
          { httpSetup: [{ method: "POST", path: "/reset" }] },
          { cwd, target: "file:///etc/passwd", fetchImpl: fakeFetch },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.equal(fetchCalls, 0);

    // Valid custom fetchImpl succeeds with redirect: "manual"
    const okRes = await runWithFixtures(
      { httpSetup: [{ method: "POST", path: "/reset" }] },
      { cwd, target: "http://127.0.0.1:4567", fetchImpl: fakeFetch },
      async () => "custom-fetch-ok"
    );
    assert.equal(okRes.result, "custom-fetch-ok");
    assert.equal(fetchCalls, 1);

    // AbortController timeout triggers EXEC_TIMEOUT cleanly
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("The operation was aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });

    await assert.rejects(
      () =>
        runWithFixtures(
          { httpSetup: [{ method: "POST", path: "/slow", timeoutMs: 60 }] },
          { cwd, target: "http://127.0.0.1:4567", fetchImpl: hangingFetch },
          async () => "never"
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
    );
  } finally {
    cleanupDir(cwd);
  }
});

test("directory snapshot rollback blocks planted symlinks inside snapshotted directory and capture rejects secret/oversized trees", async () => {
  const workspaceDir = makeTempDir("vibecode-dir-ws-");
  const outsideDir = makeTempDir("vibecode-dir-out-");

  try {
    const dataDir = path.join(workspaceDir, "data");
    const keepFile = path.join(dataDir, "keep.txt");
    const outsideVictimDir = path.join(outsideDir, "victim-dir");
    const outsideVictimFile = path.join(outsideVictimDir, "precious.txt");

    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keepFile, "ORIG_KEEP", "utf8");
    fs.mkdirSync(outsideVictimDir, { recursive: true });
    fs.writeFileSync(outsideVictimFile, "PRECIOUS_OUTSIDE", "utf8");

    // During runFn, plant a new directory symlink/junction inside snapshotted `data/` pointing to outsideVictimDir
    const { fixtureSummary } = await runWithFixtures(
      { snapshotPaths: ["data"] },
      { cwd: workspaceDir },
      async () => {
        const dirLinkType = process.platform === "win32" ? "junction" : "dir";
        const linked = createSymlinkOrSkip(outsideVictimDir, path.join(dataDir, "evil-junction"), dirLinkType);
        assert.equal(linked, true);
        fs.writeFileSync(keepFile, "MUTATED_KEEP", "utf8");
        return "planted";
      }
    );

    assert.equal(fixtureSummary.rolledBack, true);
    assert.equal(fs.readFileSync(keepFile, "utf8"), "ORIG_KEEP");
    assert.equal(fs.existsSync(path.join(dataDir, "evil-junction")), false);
    // CRITICAL: outside directory contents MUST NOT have been deleted!
    assert.equal(fs.readFileSync(outsideVictimFile, "utf8"), "PRECIOUS_OUTSIDE");

    // Capture rejects a directory containing a secret file (.env)
    const secretDir = path.join(workspaceDir, "has-secret");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, ".env"), "SECRET=1", "utf8");
    assert.throws(
      () => captureWorkspaceSnapshots(workspaceDir, ["has-secret"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Capture rejects exceeding MAX_FIXTURE_SNAPSHOT_FILES
    const manyDir = path.join(workspaceDir, "too-many");
    fs.mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i <= MAX_FIXTURE_SNAPSHOT_FILES; i++) {
      fs.writeFileSync(path.join(manyDir, `f-${i}.txt`), "x", "utf8");
    }
    assert.throws(
      () => captureWorkspaceSnapshots(workspaceDir, ["too-many"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  } finally {
    cleanupDir(workspaceDir);
    cleanupDir(outsideDir);
  }
});

test("bare-Node HTTP hook timeout regression: unresolved fetchImpl still aborts and rejects with EXEC_TIMEOUT", () => {
  const cwd = makeTempDir("vibecode-bare-http-timeout-");
  try {
    const fixturesUrl = pathToFileURL(path.resolve("dist/core/fixtures.js")).href;
    const bareScript = [
      `import { runWithFixtures } from ${JSON.stringify(fixturesUrl)};`,
      "const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {",
      "  init?.signal?.addEventListener('abort', () => {",
      "    const err = new Error('The operation was aborted');",
      "    err.name = 'AbortError';",
      "    reject(err);",
      "  });",
      "});",
      "let code = null;",
      "try {",
      "  await runWithFixtures(",
      "    { httpSetup: [{ method: 'POST', path: '/hang', timeoutMs: 60 }] },",
      `    { cwd: ${JSON.stringify(cwd)}, target: "http://127.0.0.1:4567", fetchImpl: hangingFetch },`,
      "    async () => 'never'",
      "  );",
      "} catch (err) {",
      "  code = err && typeof err === 'object' ? err.code : null;",
      "}",
      "if (code !== 'EXEC_TIMEOUT') { console.error('UNEXPECTED:', code); process.exit(2); }",
      "console.log('BARE_FIXTURE_TIMEOUT_OK');"
    ].join("\n");

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", bareScript], {
      encoding: "utf8",
      timeout: 5_000
    });
    assert.equal(child.status, 0, `Bare Node fixture timeout process failed (stderr=${child.stderr}, stdout=${child.stdout})`);
    assert.match(child.stdout, /BARE_FIXTURE_TIMEOUT_OK/);
  } finally {
    cleanupDir(cwd);
  }
});

test("Node 22 regression: hung fetchImpl with no other live handles still surfaces EXEC_TIMEOUT (abort timer stays ref'd)", async () => {
  const { spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const cwd = makeTempDir("vibecode-fixtures-ref-");
  try {
    const fixturesUrl = pathToFileURL(path.resolve("dist", "core", "fixtures.js")).href;
    const scriptPath = path.join(cwd, "hung-fetch.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `import { runWithFixtures } from ${JSON.stringify(fixturesUrl)};`,
        "const hung = (_u, init) => new Promise((_res, rej) => {",
        "  init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });",
        "});",
        "try {",
        `  await runWithFixtures({ httpSetup: [{ method: 'POST', path: '/slow', timeoutMs: 60 }] }, { cwd: ${JSON.stringify(cwd)}, target: 'http://127.0.0.1:4567', fetchImpl: hung }, async () => 'never');`,
        "  process.stdout.write('UNEXPECTED_PASS');",
        "} catch (err) {",
        "  process.stdout.write('CODE=' + (err && err.code));",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    const res = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8", timeout: 20_000 });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), "CODE=EXEC_TIMEOUT", `event loop exited before abort fired; stderr=${res.stderr}`);
  } finally {
    cleanupDir(cwd);
  }
});
