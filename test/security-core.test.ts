import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  redactSensitiveText,
  sanitizeSingleLine
} from "../dist/core/security.js";
import { updateSliceProgress } from "../dist/core/slices.js";
import { readContract, writeContract } from "../dist/core/store.js";
import { verifyContract } from "../dist/oracles/index.js";
import {
  checkLockStatus,
  computeCanonicalContractSha256,
  lockProject,
  readLockManifest,
  resolveLockPath
} from "../dist/discovery/lock.js";

async function withTempVaultAndWs<T>(
  prefix: string,
  fn: (ctx: { cwd: string; vaultDir: string }) => T | Promise<T>,
  options: { vaultSubdir?: string } = {}
): Promise<T> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}ws-`));
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}vault-`));
  const vaultDir = options.vaultSubdir ? path.join(vaultRoot, options.vaultSubdir) : vaultRoot;
  fs.mkdirSync(vaultDir, { recursive: true });
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn({ cwd, vaultDir });
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(vaultRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

test("redactSensitiveText strips all secret classes, Stripe sk_/rk_ keys, quoted cookies, auth schemes, and vault paths", async () => {
  await withTempVaultAndWs(
    "vibecode-sec-redact-",
    ({ vaultDir }) => {
      const vaultFile = path.join(vaultDir, "ws123", "secret-artifact.json");
      const secrets = [
        "alice:superSecretPass1",
        "bare_user:barePass99",
        "q_tok_111",
        "q_apikey_222",
        "q_key_333",
        "q_access_444",
        "bearer_secret_555",
        "dXNlcjpwYXNzOTk5",
        "basic_u:basic_p",
        "tok_scheme_666",
        "apikey_scheme_777",
        "digest_tok_888",
        "6629fae49393a05397450978507c4ef1",
        "proxy_auth_secret_101",
        "x_api_key_secret_202",
        "x_auth_tok_secret_303",
        "quoted_cookie_val_404",
        "set_cookie_val_505",
        "jwt_env_secret_606",
        "prod_api_key_707",
        "/opt/custom-vault-env-808",
        "sk_live_stripeSecretKey12345",
        "sk_test_stripeTestKey12345",
        "rk_live_restrictedKey12345",
        "rk_test_restrictedTest12345",
        "pk_live_publicStripeKey12345",
        "sk-proj-openaiSecretKey12345",
        "ghp_githubSecretToken123456",
        vaultDir,
        "secret-artifact.json",
        ".vibecode-vault",
        "holdouts.json",
        "holdout-9f8e7d6c.json"
      ];

      const sample = [
        "https://alice:superSecretPass1@api.example.test/v1?token=q_tok_111&api_key=q_apikey_222&key=q_key_333&access_token=q_access_444&page=3",
        "db=bare_user:barePass99@db.internal",
        "Authorization: Bearer bearer_secret_555",
        "Basic dXNlcjpwYXNzOTk5 and Basic basic_u:basic_p",
        "Token tok_scheme_666 | ApiKey apikey_scheme_777 | Digest digest_tok_888",
        'Authorization: Digest username="Mufasa", realm="test", response="6629fae49393a05397450978507c4ef1"',
        "Proxy-Authorization: Bearer proxy_auth_secret_101",
        "X-Api-Key: x_api_key_secret_202",
        "X-Auth-Token: x_auth_tok_secret_303",
        'Cookie: sid="quoted_cookie_val_404"; theme=dark',
        "Set-Cookie: session=set_cookie_val_505; HttpOnly; Secure",
        "JWT_SECRET=jwt_env_secret_606 API_KEY_PROD=prod_api_key_707 VIBECODE_VAULT_DIR=/opt/custom-vault-env-808",
        "stripe keys: sk_live_stripeSecretKey12345 sk_test_stripeTestKey12345 rk_live_restrictedKey12345 rk_test_restrictedTest12345 pk_live_publicStripeKey12345",
        "other keys: sk-proj-openaiSecretKey12345 ghp_githubSecretToken123456",
        `vault file ${vaultFile}`,
        "paths /home/ci/.vibecode-vault/abc/holdouts.json and holdout-9f8e7d6c.json"
      ].join("\n");

      const redacted = redactSensitiveText(sample);
      for (const secret of secrets) {
        assert.equal(redacted.includes(secret), false, `redactSensitiveText leaked: ${secret}`);
      }
      assert.ok(redacted.includes("page=3"), "non-sensitive query parameter must be preserved");
      assert.ok(redacted.includes("\n"), "redactSensitiveText must preserve multiline structure");
      assert.ok(redacted.includes("[REDACTED]"));
      assert.ok(redacted.includes("[REDACTED_VAULT]"));

      // Single-line sanitizer collapses newlines, strips ANSI, and bounds length
      const single = sanitizeSingleLine("\x1b[31mError:\x1b[0m\n  sk_live_stripeSecretKey12345   details", 24);
      assert.equal(single.includes("\n"), false);
      assert.equal(single.includes("\x1b"), false);
      assert.equal(single.includes("sk_live_stripeSecretKey12345"), false);
      assert.ok(single.length <= 24);

      // Trivial-root guard: VIBECODE_VAULT_DIR="/" must NOT destroy normal URLs
      const prev = process.env.VIBECODE_VAULT_DIR;
      try {
        process.env.VIBECODE_VAULT_DIR = "/";
        assert.equal(
          redactSensitiveText("https://localhost:3000/api/health"),
          "https://localhost:3000/api/health"
        );
      } finally {
        process.env.VIBECODE_VAULT_DIR = prev;
      }
    },
    { vaultSubdir: "my secret vault dir" }
  );
});

test("redactSensitiveText stays strictly O(N) (< 50ms) on 250KB pathological ReDoS inputs", () => {
  const payloads: Array<[string, string]> = [
    ["250KB alpha", "a".repeat(250_000)],
    ["250KB slashes", "/".repeat(250_000)],
    ["250KB Bearer storm", "Bearer ".repeat(36_000)],
    ["250KB http:// storm", "http://".repeat(36_000)],
    ["250KB ?token= storm", "?token=".repeat(36_000)],
    ["250KB Cookie: storm", "Cookie:".repeat(36_000)],
    ["250KB Digest storm", "Digest ".repeat(36_000)],
    ["250KB bare creds parens", "(a:b".repeat(62_500)],
    ["250KB bare creds + @", "(a:b".repeat(62_500) + "@host"],
    ["250KB A*= storm", "A".repeat(250_000) + "="],
    ["250KB 48-char word storm + =", ("A".repeat(48) + " ").repeat(5_100) + "="],
    ["250KB unterminated ANSI CSI", "\x1b[" + "0".repeat(250_000)],
    ["250KB vault path token", `${"a".repeat(125_000)}/.vibecode-vault/abc/holdouts.json ${"b".repeat(125_000)}`]
  ];

  // Warm up JIT once
  redactSensitiveText("warmup Authorization: Bearer abcdef123456");

  for (const [label, input] of payloads) {
    assert.ok(input.length >= 245_000, `${label} should be ~250KB`);
    const t0 = performance.now();
    const out = redactSensitiveText(input);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `${label} exceeded 50ms ReDoS SLA: ${elapsedMs.toFixed(1)}ms`);
    if (label === "250KB vault path token") {
      assert.equal(out.includes(".vibecode-vault"), false);
      assert.equal(out.includes("holdouts.json"), false);
    }
  }
});

test("cross-platform path escape, dir containment, vault/holdout segment, and vault directory guards", async () => {
  // hasCrossPlatformPathEscape
  for (const bad of [
    "safe.ts\0.js",
    "safe.ts\n",
    "safe.ts\r",
    "safe\x1f.ts",
    "\\Windows\\System32",
    "\\\\server\\share\\file.png",
    "//server/share/file.png",
    "\\\\?\\C:\\Windows\\x.png",
    "C:relative-drive.js",
    "..",
    "../outside.js",
    "../../etc/passwd",
    "..\\..\\evil.sh",
    "subdir\\..\\..\\secret.png"
  ]) {
    assert.equal(hasCrossPlatformPathEscape(bad), true, `expected escape rejection for ${JSON.stringify(bad)}`);
  }

  for (const good of ["src/index.ts", "src\\index.ts", "./bin/cli.mjs", "sub/../safe.ts"]) {
    assert.equal(hasCrossPlatformPathEscape(good), false, `expected safe path for ${JSON.stringify(good)}`);
  }

  // Windows drive-letter absolute path: rejected on POSIX, permitted on Windows
  assert.equal(hasCrossPlatformPathEscape("C:\\Users\\demo\\file.png"), process.platform !== "win32");

  // isPathWithinDir (allowEqual default true vs false, sibling prefix, Windows case-insensitivity)
  const base = path.resolve(os.tmpdir(), "vibecode-within-base");
  const child = path.join(base, "sub", "file.ts");
  const sibling = path.resolve(os.tmpdir(), "vibecode-within-base-other", "file.ts");
  assert.equal(isPathWithinDir(child, base), true);
  assert.equal(isPathWithinDir(base, base), true);
  assert.equal(isPathWithinDir(base, base, { allowEqual: false }), false);
  assert.equal(isPathWithinDir(sibling, base), false);
  if (process.platform === "win32") {
    assert.equal(isPathWithinDir(child.toUpperCase(), base.toLowerCase()), true);
  }

  // hasVaultOrHoldoutSegment
  for (const vaultish of [
    ".vibecode-vault/abc/holdouts.json",
    "a\\.vibecode-vault\\img.png",
    "holdout/secret.png",
    "a/holdouts/baseline.json",
    "holdouts.json",
    "nested/holdout-deadbeef.json"
  ]) {
    assert.equal(hasVaultOrHoldoutSegment(vaultish), true, `expected vault/holdout hit for ${vaultish}`);
  }
  for (const benign of ["src/index.ts", "vibecode-adv-holdout-ws-123/in-cwd.png", "src/holdout-cli.mjs"]) {
    assert.equal(hasVaultOrHoldoutSegment(benign), false, `unexpected false positive for ${benign}`);
  }

  // isSecretRelativePath
  assert.equal(isSecretRelativePath(".env", { allowEnvExample: true }), true);
  assert.equal(isSecretRelativePath(".env.example", { allowEnvExample: true }), false);
  assert.equal(isSecretRelativePath(".env.example", { allowEnvExample: false }), true);
  assert.equal(isSecretRelativePath(".git/.env.example", { allowEnvExample: true, ignoredSegments: new Set([".git"]) }), true);
  assert.equal(isSecretRelativePath("secrets.json"), true);
  assert.equal(isSecretRelativePath("certs/server.pem"), true);
  assert.equal(isSecretRelativePath("src/app.ts"), false);

  // isInsideVaultDirectory (env vault, symlink/junction into vault, default ~/.vibecode-vault)
  await withTempVaultAndWs("vibecode-sec-vault-", ({ cwd, vaultDir }) => {
    const insideVault = path.join(vaultDir, "ws1", "holdouts.json");
    const safeFile = path.join(cwd, "safe.png");
    fs.mkdirSync(path.dirname(insideVault), { recursive: true });
    fs.writeFileSync(insideVault, "{}", "utf8");
    fs.writeFileSync(safeFile, "ok", "utf8");

    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(vaultDir, path.join(cwd, "vault-link"), linkType);

    assert.equal(isInsideVaultDirectory(insideVault), true);
    assert.equal(isInsideVaultDirectory(path.join(cwd, "vault-link", "ws1", "holdouts.json")), true);
    assert.equal(isInsideVaultDirectory(path.join(os.homedir(), ".vibecode-vault", "abc", "x.png")), true);
    assert.equal(isInsideVaultDirectory(safeFile), false);
  });
});

test("Lock + Slices integrity: slice progress updates preserve valid lock while invariant or slice tampering is caught", async () => {
  await withTempVaultAndWs("vibecode-lock-slices-", async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "sliced-cli", version: "1.0.0", type: "module", bin: { sliced: "./bin/cli.mjs" } }, null, 2) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(cwd, "bin", "cli.mjs"),
      [
        "const args = process.argv.slice(2);",
        'if (args.includes("--help")) { console.log("Usage: sliced run"); process.exit(0); }',
        'if (args[0] === "run") { console.log(JSON.stringify({ ok: true })); process.exit(0); }',
        'console.log("ready");'
      ].join("\n") + "\n",
      "utf8"
    );

    // 1. Lock project with auto-derived slices enabled
    const locked = await lockProject({ cwd, probes: ["run"], strict: true, slices: true });
    assert.equal(locked.ok, true);
    assert.ok(locked.manifest.canonicalContractSha256, "manifest should include canonicalContractSha256");
    assert.deepEqual(readLockManifest(cwd), locked.manifest);

    const lockedContract = readContract(cwd);
    assert.ok(Array.isArray(lockedContract.slices) && lockedContract.slices.length > 0, "contract should contain slices");

    const initialCheck = checkLockStatus(cwd);
    assert.equal(initialCheck.valid, true);
    assert.equal(initialCheck.contractTampered, false);

    const initialRawSha = locked.manifest.contractSha256;
    const initialCanonicalSha = computeCanonicalContractSha256(locked.contractPath);
    assert.equal(initialCanonicalSha, locked.manifest.canonicalContractSha256);

    // 2. Run verify + updateSliceProgress -> updates slice.status, slice.lastVerifiedAt, slice.lastScore (+ notes)
    const verifyReport = await verifyContract(lockedContract, {
      target: locked.manifest.target!,
      cwd,
      strict: true
    });
    assert.equal(verifyReport.gate.passed, true);

    const updatedContract = updateSliceProgress(lockedContract, verifyReport, {
      timestamp: "2026-12-04T21:00:00.000Z"
    });
    updatedContract.slices![0].notes = "verified clean in CI";
    writeContract(updatedContract, cwd, { force: true, preserveHoldouts: true });

    const afterSliceUpdateCheck = checkLockStatus(cwd);
    assert.notEqual(
      afterSliceUpdateCheck.currentContractSha256,
      initialRawSha,
      "raw SHA-256 should change when slice metadata updates"
    );
    assert.equal(
      computeCanonicalContractSha256(locked.contractPath),
      initialCanonicalSha,
      "canonical SHA-256 must stay invariant across mutable slice progress updates"
    );
    assert.equal(afterSliceUpdateCheck.valid, true, `expected valid=true, issues=${JSON.stringify(afterSliceUpdateCheck.issues)}`);
    assert.equal(afterSliceUpdateCheck.contractTampered, false);
    assert.deepEqual(afterSliceUpdateCheck.issues, []);

    const savedGoodSlicedJson = fs.readFileSync(locked.contractPath, "utf8");

    // 3a. Mutate slice invariantIds -> MUST be flagged as tampered!
    const badSliceMembership = JSON.parse(savedGoodSlicedJson) as Record<string, unknown>;
    (badSliceMembership.slices as Array<{ invariantIds: string[] }>)[0].invariantIds = [];
    fs.writeFileSync(locked.contractPath, JSON.stringify(badSliceMembership, null, 2) + "\n", "utf8");
    const sliceIdTamper = checkLockStatus(cwd);
    assert.equal(sliceIdTamper.contractTampered, true);
    assert.equal(sliceIdTamper.valid, false);

    // 3b. Mutate slice title -> MUST be flagged as tampered!
    const badSliceTitle = JSON.parse(savedGoodSlicedJson) as Record<string, unknown>;
    (badSliceTitle.slices as Array<{ title: string }>)[0].title = "Tampered Slice Title";
    fs.writeFileSync(locked.contractPath, JSON.stringify(badSliceTitle, null, 2) + "\n", "utf8");
    const sliceTitleTamper = checkLockStatus(cwd);
    assert.equal(sliceTitleTamper.contractTampered, true);
    assert.equal(sliceTitleTamper.valid, false);

    // 3c. Mutate an invariant -> MUST be flagged as tampered!
    const badInvariant = JSON.parse(savedGoodSlicedJson) as Record<string, unknown>;
    (badInvariant.invariants as Array<{ severity: string }>)[0].severity = "soft";
    fs.writeFileSync(locked.contractPath, JSON.stringify(badInvariant, null, 2) + "\n", "utf8");
    const invTamper = checkLockStatus(cwd);
    assert.equal(invTamper.contractTampered, true);
    assert.equal(invTamper.valid, false);

    // 3d. Inject invalid slice status value -> MUST be flagged as tampered!
    const badSliceStatus = JSON.parse(savedGoodSlicedJson) as Record<string, unknown>;
    (badSliceStatus.slices as Array<{ status: string }>)[0].status = "not_a_real_status";
    fs.writeFileSync(locked.contractPath, JSON.stringify(badSliceStatus, null, 2) + "\n", "utf8");
    const statusTamper = checkLockStatus(cwd);
    assert.equal(statusTamper.contractTampered, true);
    assert.equal(statusTamper.valid, false);

    // 3e. Malformed JSON -> MUST be flagged as tampered and canonical hash returns null!
    fs.writeFileSync(locked.contractPath, "{broken-json", "utf8");
    assert.equal(computeCanonicalContractSha256(locked.contractPath), null);
    const corruptTamper = checkLockStatus(cwd);
    assert.equal(corruptTamper.contractTampered, true);
    assert.equal(corruptTamper.valid, false);

    // 4. Backward compatibility: legacy lock.json without canonicalContractSha256 still works
    fs.writeFileSync(locked.contractPath, savedGoodSlicedJson, "utf8");
    assert.equal(checkLockStatus(cwd).valid, true);
    const lockPath = resolveLockPath(cwd);
    const legacyManifest = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    delete legacyManifest.canonicalContractSha256;
    fs.writeFileSync(lockPath, JSON.stringify(legacyManifest, null, 2) + "\n", "utf8");
    const legacyMismatch = checkLockStatus(cwd);
    assert.equal(legacyMismatch.contractTampered, true);
    assert.equal(legacyMismatch.valid, false);
  });
});
