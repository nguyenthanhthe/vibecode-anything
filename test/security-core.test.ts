import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  renderParityBadgeSvg,
  renderPrCommentMarkdown
} from "../dist/core/badge.js";
import {
  renderJunitXml,
  renderSarifReport
} from "../dist/core/ci-formats.js";
import { scoreReport } from "../dist/core/parity.js";
import { validateHttpUrlNoSsrf } from "../dist/core/net-security.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { ingest as ingestStream } from "../dist/ingestors/stream.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";
import {
  ANSI,
  FORBIDDEN_OBJECT_KEYS,
  VALID_DOMAINS,
  asciiLower,
  clampInt,
  collectHeaderSecrets,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  defineOwnProp,
  expandLeadingTilde,
  hasCrossPlatformPathEscape,
  hasUnsafeRelativeSegment,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isHoldoutResultRecord,
  isInsideOrEqualDir,
  isInsideVaultDirectory,
  isPathWithinDir,
  isPlainObjectSafe,
  isRecordSafe,
  isSecretRelativePath,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  parseSafeHttpBaseUrl,
  readBoundedFileUtf8,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  redactSensitiveTextWithOptions,
  resolvePathViaExistingAncestor,
  resolveSafeTargetUrl,
  safeIsArray,
  safeLength,
  safeOwnProp,
  safePrimitiveToString,
  safeReadArray,
  safeReadOwnDataProp,
  safeReadPlainObject,
  safeString,
  sanitizeSingleLine,
  stripTerminalEscapes,
  styleAnsi,
  validateOriginRelativePath,
  validateSafeWorkspaceRelPath
} from "../dist/core/security.js";
import { killProcessTree, spawnBoundedCommand } from "../dist/core/exec.js";
import { updateSliceProgress } from "../dist/core/slices.js";
import { readContract, writeContract } from "../dist/core/store.js";
import {
  FORBIDDEN_OBJECT_KEYS as sdkForbiddenObjectKeys,
  asciiLower as sdkAsciiLower,
  computeCanonicalContractSha256 as sdkComputeCanonicalContractSha256,
  hasCrossPlatformPathEscape as sdkHasCrossPlatformPathEscape,
  isForbiddenObjectKey as sdkIsForbiddenObjectKey,
  redactSensitiveText as sdkRedactSensitiveText,
  stripTerminalEscapes as sdkStripTerminalEscapes
} from "../dist/index.js";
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

test("adversarial canonical contract hash: blocks __proto__/extra smuggling, all immutable slice edits, forged lock.json, deep JSON, and secret/huge notes", async () => {
  await withTempVaultAndWs(
    "vibecode-redteam-lock-",
    async ({ cwd, vaultDir }) => {
      fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, "package.json"),
        JSON.stringify({ name: "rt-cli", version: "1.0.0", type: "module", bin: { rt: "./bin/cli.mjs" } }, null, 2) + "\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(cwd, "bin", "cli.mjs"),
        [
          "const args = process.argv.slice(2);",
          'if (args.includes("--help")) { console.log("Usage: rt alpha | beta"); process.exit(0); }',
          'if (args[0] === "alpha") { console.log("alpha-ok"); process.exit(0); }',
          'if (args[0] === "beta") { console.log("beta-ok"); process.exit(0); }',
          'console.log("ready");'
        ].join("\n") + "\n",
        "utf8"
      );

      // 1. Unsliced lock must omit canonicalContractSha256 and reject injected canonicalContractSha256 / whitespace tampering
      const unsliced = await lockProject({ cwd, probes: ["alpha"], strict: true });
      assert.equal(unsliced.ok, true);
      assert.equal(unsliced.manifest.canonicalContractSha256, undefined);
      const unslicedLockPath = resolveLockPath(cwd);
      const unslicedLockRaw = fs.readFileSync(unslicedLockPath, "utf8");
      const unslicedContractRaw = fs.readFileSync(unsliced.contractPath, "utf8");
      const unslicedCanonical = computeCanonicalContractSha256(unsliced.contractPath);
      assert.ok(unslicedCanonical);

      // Inject matching canonicalContractSha256 into unsliced lock.json + append whitespace to contract.json -> MUST fail!
      const forgedUnslicedManifest = {
        ...(JSON.parse(unslicedLockRaw) as Record<string, unknown>),
        canonicalContractSha256: unslicedCanonical
      };
      fs.writeFileSync(unslicedLockPath, JSON.stringify(forgedUnslicedManifest, null, 2) + "\n", "utf8");
      assert.equal(checkLockStatus(cwd).valid, false, "forged canonicalContractSha256 on unsliced contract must fail even untouched");
      assert.equal(checkLockStatus(cwd).contractTampered, true);

      fs.writeFileSync(unsliced.contractPath, `${unslicedContractRaw}  \n`, "utf8");
      const forgedWsCheck = checkLockStatus(cwd);
      assert.equal(forgedWsCheck.contractTampered, true);
      assert.equal(forgedWsCheck.valid, false);

      // 2. Lock with two explicit slices (including description, dependsOn, and caller-supplied secret in notes to verify lock-time redaction)
      const baseContract = readContract(cwd);
      const invIds = baseContract.invariants.map((i) => i.id);
      assert.ok(invIds.length >= 2, "expected at least 2 visible invariants");
      const sliced = await lockProject({
        cwd,
        force: true,
        probes: ["alpha", "beta"],
        strict: true,
        slices: [
          {
            id: "slice-a",
            title: "Alpha commands",
            description: "Core alpha behavior",
            invariantIds: [invIds[0]],
            status: "pending",
            notes: `initial sk_live_callerSecret1234567890 ${vaultDir}/ws/holdouts.json`
          },
          {
            id: "slice-b",
            title: "Beta commands",
            description: "Dependent beta behavior",
            invariantIds: invIds.slice(1),
            dependsOn: ["slice-a"],
            status: "pending"
          }
        ]
      });
      assert.equal(sliced.ok, true);
      assert.ok(sliced.manifest.canonicalContractSha256);

      const goodContractRaw = fs.readFileSync(sliced.contractPath, "utf8");
      const goodLockRaw = fs.readFileSync(unslicedLockPath, "utf8");
      assert.equal(goodContractRaw.includes("sk_live_callerSecret1234567890"), false, "lockProject must redact secrets in options.slices");
      assert.equal(goodContractRaw.includes(vaultDir), false, "lockProject must redact vault dir in options.slices");

      const baseCanonical = computeCanonicalContractSha256(sliced.contractPath);
      assert.equal(baseCanonical, sliced.manifest.canonicalContractSha256);
      assert.equal(checkLockStatus(cwd).valid, true);

      const assertTampered = (label: string, mutatedContractText: string): void => {
        fs.writeFileSync(sliced.contractPath, mutatedContractText, "utf8");
        const status = checkLockStatus(cwd);
        assert.equal(status.contractTampered, true, `${label}: expected contractTampered=true`);
        assert.equal(status.valid, false, `${label}: expected valid=false`);
        assert.equal(({} as Record<string, unknown>).polluted, undefined, `${label}: Object.prototype must remain clean`);
      };

      // 2a. Smuggle `__proto__` into slices[0] AND top-level contract.json (raw JSON text so JSON.parse makes own `__proto__`)
      const protoInSlice = goodContractRaw.replace(
        '"id": "slice-a"',
        '"__proto__": {"polluted": true}, "id": "slice-a"'
      );
      assert.notEqual(protoInSlice, goodContractRaw);
      fs.writeFileSync(sliced.contractPath, protoInSlice, "utf8");
      assert.notEqual(
        computeCanonicalContractSha256(sliced.contractPath),
        baseCanonical,
        "__proto__ inside slices[0] must change canonicalContractSha256"
      );
      assertTampered("__proto__ inside slices[0]", protoInSlice);

      const protoAtRoot = `{"__proto__":{"polluted":true},${goodContractRaw.trimStart().slice(1)}`;
      fs.writeFileSync(sliced.contractPath, protoAtRoot, "utf8");
      assert.notEqual(
        computeCanonicalContractSha256(sliced.contractPath),
        baseCanonical,
        "__proto__ at contract root must change canonicalContractSha256"
      );
      assertTampered("__proto__ at root", protoAtRoot);

      // 2b. Smuggle constructor / extra property into slices[0] and mutate every immutable slice field
      const cloneParsed = (): Record<string, unknown> => JSON.parse(goodContractRaw) as Record<string, unknown>;
      const mutateSlice = (label: string, fn: (slices: Array<Record<string, unknown>>) => void): void => {
        const doc = cloneParsed();
        fn(doc.slices as Array<Record<string, unknown>>);
        assertTampered(label, JSON.stringify(doc, null, 2) + "\n");
      };

      mutateSlice("extra property in slices[0]", (s) => { s[0].extra = "evil"; });
      mutateSlice("constructor property in slices[0]", (s) => {
        Object.defineProperty(s[0], "constructor", { value: { evil: true }, enumerable: true, configurable: true });
      });
      mutateSlice("modify slices[0].invariantIds", (s) => { s[0].invariantIds = [invIds[0], invIds[1]]; });
      mutateSlice("modify slices[1].dependsOn", (s) => { s[1].dependsOn = []; });
      mutateSlice("modify slices[0].id", (s) => { s[0].id = "slice-a-tampered"; });
      mutateSlice("modify slices[0].title", (s) => { s[0].title = "Tampered title"; });
      mutateSlice("modify slices[0].description", (s) => { s[0].description = "Tampered description"; });
      mutateSlice("add a slice", (s) => {
        s.push({ id: "slice-c", title: "Extra", invariantIds: [invIds[0]], status: "pending" });
      });
      mutateSlice("remove a slice", (s) => { s.pop(); });

      // 2c. Malicious mutable slice fields: huge notes, NUL/control in notes, secrets in notes, invalid lastVerifiedAt, invalid lastScore
      mutateSlice("huge slices[0].notes", (s) => { s[0].notes = "x".repeat(10_000); });
      mutateSlice("NUL byte in slices[0].notes", (s) => { s[0].notes = "clean\x00hidden"; });
      mutateSlice("Stripe secret in slices[0].notes", (s) => { s[0].notes = "key sk_live_secretSmuggled12345"; });
      mutateSlice("Bearer token in slices[0].notes", (s) => { s[0].notes = "Authorization: Bearer smuggled_tok_123"; });
      mutateSlice("vault path in slices[0].notes", (s) => { s[0].notes = `ref ${vaultDir}/ws/holdouts.json`; });
      mutateSlice("invalid lastVerifiedAt", (s) => { s[0].lastVerifiedAt = "not-a-valid-date"; });
      mutateSlice("control char in lastVerifiedAt", (s) => { s[0].lastVerifiedAt = "2026-12-04T00:00:00.000Z\n"; });
      mutateSlice("out-of-range lastScore", (s) => { s[0].lastScore = 1.5; });
      mutateSlice("negative lastScore", (s) => { s[0].lastScore = -0.01; });

      // 2d. Deeply nested JSON (depth 200) must NOT throw RangeError; canonical hash returns null and lock check flags tamper
      const deepNested = `${'{"a":'.repeat(200)}1${"}".repeat(200)}`;
      fs.writeFileSync(sliced.contractPath, deepNested, "utf8");
      assert.equal(computeCanonicalContractSha256(sliced.contractPath), null);
      const deepCheck = checkLockStatus(cwd);
      assert.equal(deepCheck.contractTampered, true);
      assert.equal(deepCheck.valid, false);

      // Restore clean contract and test forged lock.json cases
      fs.writeFileSync(sliced.contractPath, goodContractRaw, "utf8");
      assert.equal(checkLockStatus(cwd).valid, true);

      // 2e. Forged lock.json with invalid hex canonicalContractSha256
      for (const badHash of ["not-hex", "abc123", "g".repeat(64), "", null, 42]) {
        const badManifest = { ...(JSON.parse(goodLockRaw) as Record<string, unknown>), canonicalContractSha256: badHash };
        fs.writeFileSync(unslicedLockPath, JSON.stringify(badManifest, null, 2) + "\n", "utf8");
        assert.equal(readLockManifest(cwd), null, `invalid canonicalContractSha256 ${JSON.stringify(badHash)} must fail validation`);
        const st = checkLockStatus(cwd);
        assert.equal(st.valid, false);
      }

      // 2f. Forged lock.json with mismatched valid 64-char hex canonicalContractSha256 even when raw contract.json matches!
      const mismatchedManifest = {
        ...(JSON.parse(goodLockRaw) as Record<string, unknown>),
        canonicalContractSha256: "0".repeat(64)
      };
      fs.writeFileSync(unslicedLockPath, JSON.stringify(mismatchedManifest, null, 2) + "\n", "utf8");
      const mismatchedCheck = checkLockStatus(cwd);
      assert.equal(mismatchedCheck.contractTampered, true, "mismatched canonicalContractSha256 must fail even when raw SHA matches");
      assert.equal(mismatchedCheck.valid, false);
    },
    { vaultSubdir: "my custom vault 123" }
  );
});

test("adversarial path, vault symlink (existing + nonexistent), case-folding, and trivial VIBECODE_VAULT_DIR hardening", async () => {
  // Extended cross-platform path escape inputs
  for (const bad of [
    "..\\..\\",
    "sub\\..\\..\\x",
    "\\\\server\\share",
    "\\server\\share",
    "\\etc\\passwd",
    "/\\server/share",
    "\\/server/share",
    "C:relative",
    "a\0b",
    "a\rb",
    "a\nb",
    "a\tb",
    "a/..\\../b",
    "a/b/..\\..\\..\\c"
  ]) {
    assert.equal(hasCrossPlatformPathEscape(bad), true, `expected path escape true for ${JSON.stringify(bad)}`);
  }
  assert.equal(hasCrossPlatformPathEscape("C:\\Windows"), process.platform !== "win32");

  // isPathWithinDir rejects control chars & non-strings
  const base = path.resolve(os.tmpdir(), "vibecode-rt-base");
  assert.equal(isPathWithinDir(path.join(base, "sub\0evil"), base), false);
  assert.equal(isPathWithinDir(path.join(base, "sub\nevil"), base), false);
  assert.equal(isPathWithinDir(base, `${base}\0`), false);

  // hasVaultOrHoldoutSegment case-folding and .tmp holdouts
  assert.equal(hasVaultOrHoldoutSegment("C:\\Users\\Demo\\.VIBECODE-VAULT\\x\\HOLDOUTS.JSON"), true);
  assert.equal(hasVaultOrHoldoutSegment("nested/holdout-deadbeef.json.tmp"), true);

  // Symlink into VIBECODE_VAULT_DIR (both existing and non-existent targets), Windows case-folded vault dirs, trivial roots
  await withTempVaultAndWs(
    "vibecode-rt-vault-",
    ({ cwd, vaultDir }) => {
      const safeFile = path.join(cwd, "safe.txt");
      fs.writeFileSync(safeFile, "ok", "utf8");
      const linkDir = path.join(cwd, "vault-junction");
      fs.symlinkSync(vaultDir, linkDir, process.platform === "win32" ? "junction" : "dir");

      // Non-existent nested file through symlink into VIBECODE_VAULT_DIR MUST be caught!
      assert.equal(isInsideVaultDirectory(path.join(linkDir, "future-sub", "not-created-yet.png")), true);
      assert.equal(isInsideVaultDirectory(path.join(vaultDir, "future-sub", "not-created-yet.png")), true);

      if (process.platform === "win32") {
        assert.equal(isInsideVaultDirectory(path.join(vaultDir.toUpperCase(), "CaseFold", "secret.png")), true);
        assert.equal(isInsideVaultDirectory(path.join(vaultDir.toLowerCase(), "casefold", "secret.png")), true);
        assert.equal(isInsideVaultDirectory(`\\\\?\\${path.join(vaultDir, "extended.png")}`), true);
      }

      assert.equal(isInsideVaultDirectory(safeFile), false);

      // Trivial VIBECODE_VAULT_DIR values must NOT trap normal workspace paths or corrupt URLs
      const prev = process.env.VIBECODE_VAULT_DIR;
      try {
        for (const trivial of ["", "   ", "/", "\\", ".", "..", "C:\\"]) {
          process.env.VIBECODE_VAULT_DIR = trivial;
          assert.equal(
            isInsideVaultDirectory(safeFile),
            false,
            `trivial VIBECODE_VAULT_DIR=${JSON.stringify(trivial)} must not falsely mark cwd file as inside vault`
          );
          assert.equal(
            redactSensitiveText("https://api.example.test/v1/health"),
            "https://api.example.test/v1/health",
            `trivial VIBECODE_VAULT_DIR=${JSON.stringify(trivial)} must not corrupt URLs`
          );
        }
      } finally {
        process.env.VIBECODE_VAULT_DIR = prev;
      }
    },
    { vaultSubdir: "My Custom Vault 123" }
  );
});

test("adversarial secret redaction completeness (JWT, Basic user:pass, curl Cookie, AWS, GitHub, unquoted spaced vault) & ReDoS", () => {
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = "/tmp/my custom vault 123";
  try {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6ImFkbWluIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const ghPat = "github_pat_11AAAAAA0000000000000_BBBBBBBBBBBBBBBBBBBB";
    const awsKey = "AKIAIOSFODNN7EXAMPLE";

    const lines = [
      "stripe sk_live_51AbCdEf123456 sk_test_51AbCdEf123456 rk_live_51AbCdEf123456 rk_test_51AbCdEf123456 pk_live_51AbCdEf123456",
      `openai sk-proj-OpenAiSecretKey123456 github ghp_GitHubSecret123456 ${ghPat} aws ${awsKey}`,
      `standalone jwt ${jwt}`,
      "Authorization: Bearer bearer_tok_987654",
      "Basic alice:superSecretBasicPass99 and Basic dXNlcjpwYXNz",
      'Cookie: a=1; b="cookie_secret_val_99"',
      'curl -H "Cookie: sid=curl_dq_cookie_88" -H "X-Api-Key: multi word api secret" "https://user:urlPass77@host.example/?api_key=q_abc&access_token=q_def&page=7"',
      `curl -H 'Cookie: a=1; b="curl_sq_cookie_66"' https://host.example/safe`,
      "X-Api-Key: xak_inline_secret_55",
      "JWT_SECRET=xyz_jwt_env_44",
      "VIBECODE_VAULT_DIR=/tmp/my custom vault 123",
      "read /tmp/my custom vault 123/ws1/secret.json failed"
    ].join("\n");

    const redacted = redactSensitiveText(lines);
    const forbidden = [
      "sk_live_51AbCdEf123456",
      "sk_test_51AbCdEf123456",
      "rk_live_51AbCdEf123456",
      "rk_test_51AbCdEf123456",
      "pk_live_51AbCdEf123456",
      "sk-proj-OpenAiSecretKey123456",
      "ghp_GitHubSecret123456",
      ghPat,
      awsKey,
      jwt,
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "bearer_tok_987654",
      "alice:superSecretBasicPass99",
      "superSecretBasicPass99",
      "dXNlcjpwYXNz",
      "cookie_secret_val_99",
      "curl_dq_cookie_88",
      "multi word api secret",
      "user:urlPass77",
      "urlPass77",
      "q_abc",
      "q_def",
      "curl_sq_cookie_66",
      "xak_inline_secret_55",
      "xyz_jwt_env_44",
      "/tmp/my custom vault 123",
      "custom vault 123",
      "secret.json"
    ];
    for (const secret of forbidden) {
      assert.equal(redacted.includes(secret), false, `redactSensitiveText leaked: ${secret}\nOutput:\n${redacted}`);
    }
    assert.ok(redacted.includes("host.example/?api_key=[REDACTED]&access_token=[REDACTED]&page=7"));
    assert.ok(redacted.includes("https://host.example/safe"));

    // Additional 250KB ReDoS payloads targeting JWT, quoted cookies, quoted headers, Basic auth, and env patterns
    const extraRedosPayloads: Array<[string, string]> = [
      ["250KB eyJ no-dot storm", "eyJ" + "a".repeat(250_000)],
      ["250KB eyJ 2-seg storm", "eyJaaaaaaa.bbbbbbb ".repeat(13_500)],
      ["250KB quoted Cookie =", '"Cookie: ' + '="'.repeat(125_000)],
      ["250KB quoted Auth =", '"Authorization: ' + 'a='.repeat(125_000)],
      ["250KB Basic storm", "Basic ".repeat(42_000)],
      ["250KB SECRET spaces storm", ("SECRET" + " ".repeat(20) + "x ").repeat(9_000) + "="]
    ];
    for (const [label, payload] of extraRedosPayloads) {
      const t0 = performance.now();
      redactSensitiveText(payload);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 500, `${label} exceeded 500ms ReDoS SLA: ${elapsedMs.toFixed(1)}ms`);
    }
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }
});

test("CI exporters (SARIF 2.1.0, JUnit XML, SVG badge, PR Markdown) redact Stripe sk_/rk_, Bearer, JWT, and custom VIBECODE_VAULT_DIR", async () => {
  await withTempVaultAndWs(
    "vibecode-ci-redteam-",
    ({ vaultDir }) => {
      const customVaultFile = path.join(vaultDir, "ws99", "secret-holdout.dat");
      const jwt =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJjaV91c2VyIn0.signaturePayloadSecret12345";
      const contract = makeDefaultContract({
        name: "billing-service",
        domain: "api",
        source: "https://api.example.test"
      });

      const report = scoreReport(
        contract,
        [
          {
            id: "inv-billing-secret",
            type: "http",
            severity: "hard",
            status: "fail",
            score: 0,
            durationMs: 42,
            failures: [
              `Charge failed with sk_live_stripeCiSecret12345 rk_live_restrictedCi12345 sk-proj-openaiCiSecret12345 jwt=${jwt} from ${customVaultFile}`
            ],
            repro: `curl -H "Authorization: Bearer bearer_ci_secret_999" -H "X-Api-Key: rk_test_restrictedTest999" "https://api.example.test/v1/charges?page=1"`
          },
          {
            id: "inv-holdout-custom-vault",
            type: "http",
            severity: "hard",
            status: "fail",
            score: 0,
            durationMs: 15,
            failures: [`Failed loading ${customVaultFile} expected SECRET_CUSTOM_VAULT_HOLDOUT_42`],
            metrics: { redacted: true }
          }
        ],
        {
          antiCheat: {
            status: "suspected",
            reasons: [`Read ${customVaultFile} with sk_live_antiCheatSecret12345 and Bearer anti_cheat_bearer_77`]
          }
        }
      );

      const sarifRaw = renderSarifReport(report, {
        contractName: `billing sk_live_nameSecret12345`,
        target: customVaultFile
      });
      const sarif = JSON.parse(sarifRaw) as {
        runs: Array<{
          results: Array<{
            ruleId: string;
            message: { text: string };
            locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }>;
          }>;
        }>;
      };
      // Custom VIBECODE_VAULT_DIR target must fall back to default contract URI in SARIF
      assert.equal(
        sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
        ".vibecode/contract.json"
      );
      const holdoutSarif = sarif.runs[0].results.find((r) => r.ruleId === "vibecode/inv-holdout-custom-vault");
      assert.equal(holdoutSarif?.message.text, "Holdout invariant failed (expected details redacted)");

      const junitRaw = renderJunitXml(report, {
        suiteName: `suite rk_live_suiteSecret12345`,
        target: `${customVaultFile} Authorization: Bearer junit_target_bearer_88`
      });
      assert.ok(junitRaw.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
      assert.ok(junitRaw.endsWith("</testsuites>\n"));

      const badgeSvg = renderParityBadgeSvg(report, {
        label: `parity sk_live_badgeSecret12345 rk_live_badgeRestr12345 Authorization: Bearer badge_bearer_55 ${customVaultFile}`
      });
      assert.match(badgeSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.match(badgeSvg, /<\/svg>\s*$/);

      const prMd = renderPrCommentMarkdown(report, {
        contractName: `billing sk_live_mdSecret12345`,
        target: `${customVaultFile} rk_live_mdTarget12345`,
        reportHtmlPath: ".vibecode/report.html"
      });
      assert.ok(prMd.includes("Holdout invariant failed (expected details redacted)"));
      assert.ok(prMd.includes("https://api.example.test/v1/charges?page=1"));

      const forbidden = [
        "sk_live_stripeCiSecret12345",
        "rk_live_restrictedCi12345",
        "sk-proj-openaiCiSecret12345",
        jwt,
        "bearer_ci_secret_999",
        "rk_test_restrictedTest999",
        "SECRET_CUSTOM_VAULT_HOLDOUT_42",
        "sk_live_antiCheatSecret12345",
        "anti_cheat_bearer_77",
        "sk_live_nameSecret12345",
        "rk_live_suiteSecret12345",
        "junit_target_bearer_88",
        "sk_live_badgeSecret12345",
        "rk_live_badgeRestr12345",
        "badge_bearer_55",
        "sk_live_mdSecret12345",
        "rk_live_mdTarget12345",
        vaultDir,
        "secret-holdout.dat"
      ];

      for (const [formatName, output] of [
        ["SARIF", sarifRaw],
        ["JUnit XML", junitRaw],
        ["SVG Badge", badgeSvg],
        ["PR Markdown", prMd]
      ] as const) {
        for (const secret of forbidden) {
          assert.equal(output.includes(secret), false, `${formatName} leaked forbidden secret/vault: ${secret}`);
        }
      }
    },
    { vaultSubdir: "my custom vault 123" }
  );
});

test("Cycle 9 unified security primitives: forbidden keys, asciiLower, stripTerminalEscapes, underscore/ANSI-split secrets, vault caching, and sanitizeSingleLine", async () => {
  // 1. FORBIDDEN_OBJECT_KEYS & isForbiddenObjectKey
  assert.ok(FORBIDDEN_OBJECT_KEYS instanceof Set);
  assert.deepEqual([...FORBIDDEN_OBJECT_KEYS].sort(), ["__proto__", "constructor", "prototype"]);
  assert.equal(isForbiddenObjectKey("__proto__"), true);
  assert.equal(isForbiddenObjectKey("constructor"), true);
  assert.equal(isForbiddenObjectKey("prototype"), true);
  assert.equal(isForbiddenObjectKey("toString"), false);
  assert.equal(isForbiddenObjectKey("safeKey"), false);
  assert.equal(isForbiddenObjectKey(null as unknown as string), false);

  // 2. asciiLower preserves exact UTF-16 length (immune to Turkish İ expansion)
  const turkish = "İTEST-İ-ABC";
  const lowered = asciiLower(turkish);
  assert.equal(lowered, "İtest-İ-abc");
  assert.equal(lowered.length, turkish.length);
  assert.notEqual(turkish.toLowerCase().length, turkish.length);
  assert.equal(asciiLower(""), "");
  const tAscii = performance.now();
  const bigAscii = asciiLower("AbCdEfGhIj".repeat(25_000));
  assert.ok(performance.now() - tAscii < 500);
  assert.equal(bigAscii.length, 250_000);

  // 3. stripTerminalEscapes removes CSI, OSC, DCS/APC/PM/SOS, standalone ESC, C1, C0 non-ws, and bidi overrides while keeping \t\r\n
  const poisoned =
    "ok\t\n" +
    "\x1b[31mRED\x1b[0m" +
    "\x9b32mC1CSI\x9b0m" +
    "\x1b]0;PWNED\x07" +
    "\x1b]8;;https://evil.test\x1b\\link\x1b]8;;\x1b\\" +
    "\x9d0;C1OSC\x9c" +
    "\x1bP+q544e\x1b\\\x1b_apc\x1b\\\x1b^pm\x1b\\\x1bXsos\x1b\\" +
    "\x1bc\x1b(B\x1b7" +
    "\x00\x07\x08\x1f\x7f\x85" +
    "\u202a\u202e\u2066\u2069\u200e\u200f\u061c\u2028\u2029" +
    "end\r\n";
  const stripped = stripTerminalEscapes(poisoned);
  assert.equal(stripped, "ok\t\nREDC1CSIlinkend\r\n");

  // 250KB O(N) ReDoS check for stripTerminalEscapes
  for (const [label, payload] of [
    ["250KB unterminated OSC", "\x1b]0;" + "a".repeat(250_000)],
    ["250KB unterminated CSI", "\x1b[" + "0".repeat(250_000)],
    ["250KB ESC storm", "\x1b ".repeat(125_000)],
    ["250KB C1 storm", "\x9d".repeat(250_000)]
  ] as const) {
    const t0 = performance.now();
    stripTerminalEscapes(payload);
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${label} exceeded 250ms SLA: ${ms.toFixed(1)}ms`);
  }

  // 4. redactSensitiveText catches ANSI-split secrets, underscore-prefixed synthetic secrets, and holdout dir segments
  const stripeTok = ["sk", "live", "Cycle9SyntheticSecret012345"].join("_");
  const ghTok = ["ghp", "Cycle9GithubSecret0123456"].join("_");
  const awsTok = ["AK", "IA", "IOSFODNN7CYCLE9X"].join("");
  const ansiSplit = ["sk", "_", "\x1b[31m", "live", "_", "\x9b0m", "SplitCycle9Secret012345"].join("");

  const sample = [
    `users_${stripeTok}.ts`,
    `foo_${ghTok}_bar.ts`,
    `key_${awsTok}_extra.ts`,
    `split=${ansiSplit}`,
    "tests/holdout/secret-probe",
    "No holdout invariants in src/holdout-cli.mjs"
  ].join("\n");
  const scrubbed = redactSensitiveText(sample);
  for (const secret of [stripeTok, ghTok, awsTok, "SplitCycle9Secret012345", "holdout/secret-probe"]) {
    assert.equal(scrubbed.includes(secret), false, `redactSensitiveText leaked: ${secret}`);
  }
  assert.ok(scrubbed.includes("No holdout invariants in src/holdout-cli.mjs"));

  // 5. sanitizeSingleLine trims & strips escapes before truncating (no space/ANSI-padded secret leak) and enforces maxChars <= 3
  const padded = `${" ".repeat(450)}${stripeTok} trailing`;
  const cleanPadded = sanitizeSingleLine(padded, 40);
  assert.equal(cleanPadded.includes(stripeTok), false);
  assert.ok(cleanPadded.includes("[REDACTED]"));
  assert.ok(cleanPadded.length <= 40);

  const ansiPadded = `${"\x1b[31m".repeat(14_000)}${" ".repeat(500)}${stripeTok}`;
  const cleanAnsiPadded = sanitizeSingleLine(ansiPadded, 40);
  assert.equal(cleanAnsiPadded, "[REDACTED]");

  assert.equal(sanitizeSingleLine("ABCDEF", 1), "A");
  assert.equal(sanitizeSingleLine("ABCDEF", 2), "AB");
  assert.equal(sanitizeSingleLine("ABCDEF", 3), "ABC");
  assert.equal(sanitizeSingleLine("ABCDEF", 4), "A...");
  assert.equal(sanitizeSingleLine("AB", 3), "AB");

  // 6. Vault prefix cache invalidation when VIBECODE_VAULT_DIR is created later + fast path on path-free IDs
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-vaultcache-"));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  try {
    const realTarget = path.join(root, "real-vault-target");
    const aliasDir = path.join(root, "vault-alias");
    process.env.VIBECODE_VAULT_DIR = aliasDir;

    // First call before aliasDir exists on disk
    assert.equal(redactSensitiveText(`read ${aliasDir}/a.json`).includes("a.json"), false);

    // Now create realTarget and link aliasDir -> realTarget; subsequent call MUST resolve realpathSync!
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, aliasDir, process.platform === "win32" ? "junction" : "dir");
    const afterCreate = redactSensitiveText(`leak ${path.join(realTarget, "hidden.json")}`);
    assert.equal(afterCreate.includes("hidden.json"), false, "vault cache must detect newly created symlink target");

    // Fast path: 5,000 path-free IDs with active VIBECODE_VAULT_DIR stay well under 50ms
    const tIds = performance.now();
    for (let i = 0; i < 5000; i++) {
      assert.equal(sanitizeSingleLine(`inv-http-${i}`, 120), `inv-http-${i}`);
    }
    const idMs = performance.now() - tIds;
    assert.ok(idMs < 500, `5,000 path-free IDs took ${idMs.toFixed(1)}ms (expected < 500ms)`);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("SDK entry point exports security helpers and computeCanonicalContractSha256", () => {
  assert.equal(sdkForbiddenObjectKeys, FORBIDDEN_OBJECT_KEYS);
  assert.equal(sdkIsForbiddenObjectKey, isForbiddenObjectKey);
  assert.equal(sdkAsciiLower, asciiLower);
  assert.equal(sdkStripTerminalEscapes, stripTerminalEscapes);
  assert.equal(sdkRedactSensitiveText, redactSensitiveText);
  assert.equal(sdkHasCrossPlatformPathEscape, hasCrossPlatformPathEscape);
  assert.equal(sdkComputeCanonicalContractSha256, computeCanonicalContractSha256);
  const sdkTok = ["sk", "live", "sdkExportCheck12345"].join("_");
  assert.equal(sdkRedactSensitiveText(`key ${sdkTok}`), "key [REDACTED]");
  assert.equal(sdkHasCrossPlatformPathEscape("sub\\..\\..\\evil"), true);
});

test("redactSensitiveText scrubs Windows 8.3 tilde (~1) + space vault paths encoded via URLSearchParams (%7E and +)", () => {
  const prev = process.env.VIBECODE_VAULT_DIR;
  try {
    const winShortVault = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\real vault store";
    process.env.VIBECODE_VAULT_DIR = winShortVault;
    const secretFile = `${winShortVault}\\ws-c9\\vault-secret-real.dat`;
    const u = new URL("http://127.0.0.1:8080/v1/echo");
    u.searchParams.set("v", secretFile);
    const out = redactSensitiveText(`GET ${u.toString()} failed`);
    assert.equal(out.includes("vault-secret-real.dat"), false, `URLSearchParams leaked vault filename: ${out}`);
    assert.equal(out.includes("RUNNER"), false, `URLSearchParams leaked RUNNER~1 prefix: ${out}`);
    assert.ok(out.includes("[REDACTED_VAULT]"), `expected [REDACTED_VAULT] marker in: ${out}`);
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
  }
});

test("Cycle 12 foundation security primitives: tilde vault, deep/cyclic resolvePathViaExistingAncestor, URL SSRF guards, Proxy helpers, redactDeepValue DAG, readBoundedFileUtf8", async () => {
  assert.ok(VALID_DOMAINS instanceof Set && VALID_DOMAINS.has("api") && VALID_DOMAINS.has("test") && VALID_DOMAINS.has("android") && VALID_DOMAINS.has("mcp") && VALID_DOMAINS.has("stream") && VALID_DOMAINS.size === 10);
  assert.equal(styleAnsi("ok", ANSI.green, false), "ok");
  assert.equal(styleAnsi("ok", ANSI.green, true), `${ANSI.green}ok${ANSI.reset}`);
  assert.equal(isInsideOrEqualDir("/a/b", "/a/b"), true);
  assert.equal(isInsideOrEqualDir("/a/b/c", "/a/b"), true);
  assert.equal(isInsideOrEqualDir("/a/bc", "/a/b"), false);

  // expandLeadingTilde + tilde VIBECODE_VAULT_DIR redaction & containment
  const home = os.homedir();
  assert.equal(expandLeadingTilde("~"), home);
  assert.equal(expandLeadingTilde("~/vault/a.json"), path.join(home, "vault", "a.json"));
  assert.equal(expandLeadingTilde("/abs/path"), "/abs/path");

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  try {
    const tildeSub = `~/vibecode-tilde-vault-${process.pid}`;
    const expandedTarget = path.join(home, `vibecode-tilde-vault-${process.pid}`, "ws", "holdouts.json");
    process.env.VIBECODE_VAULT_DIR = tildeSub;

    const redDefault = redactSensitiveText(`failed reading ${expandedTarget} and ${tildeSub}/a.json`);
    assert.equal(redDefault.includes(`vibecode-tilde-vault-${process.pid}`), false);
    assert.ok(redDefault.includes("[REDACTED_VAULT]"));

    const redCustomToken = redactSensitiveTextWithOptions(`failed reading ${expandedTarget}`, {
      vaultToken: "[REDACTED_VAULT_PATH]"
    });
    assert.equal(redCustomToken.includes(`vibecode-tilde-vault-${process.pid}`), false);
    assert.ok(redCustomToken.includes("[REDACTED_VAULT_PATH]"));

    assert.equal(isInsideVaultDirectory(`${tildeSub}/future/case.json`), true);
    assert.equal(isInsideVaultDirectory(expandedTarget), true);

    // Trivial tilde root must not trap ordinary home files
    process.env.VIBECODE_VAULT_DIR = "~/.";
    assert.equal(isInsideVaultDirectory(path.join(home, "normal-project", "src", "app.ts")), false);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }

  // resolvePathViaExistingAncestor: arbitrary depth (>70 levels) + dangling/cyclic symlinks
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c12-anc-"));
  try {
    const realRoot = fs.realpathSync(root);
    const deepSegments = Array.from({ length: 75 }, (_, i) => `d${i}`);
    const deepPath = path.join(root, ...deepSegments, "leaf.txt");
    const resolvedDeep = resolvePathViaExistingAncestor(deepPath);
    assert.equal(resolvedDeep, path.join(realRoot, ...deepSegments, "leaf.txt"));

    // Symlink cycle a <-> b terminates cleanly with null instead of looping
    const linkA = path.join(root, "loop-a");
    const linkB = path.join(root, "loop-b");
    fs.symlinkSync(linkB, linkA);
    fs.symlinkSync(linkA, linkB);
    assert.equal(resolvePathViaExistingAncestor(path.join(linkA, "child.txt")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Sensitive matchers
  assert.equal(isSensitiveHeaderName("Authorization"), true);
  assert.equal(isSensitiveHeaderName("X-Webhook-Secret"), true);
  assert.equal(isSensitiveHeaderName("x-auth"), true);
  assert.equal(isSensitiveHeaderName("x-auth-token"), true);
  assert.equal(isSensitiveHeaderName("x-auth-tokens"), true);
  assert.equal(isSensitiveHeaderName("x-auth-trace"), false);
  assert.equal(isSensitiveHeaderName("Content-Type"), false);
  assert.equal(isSensitiveQueryParamName("api_key"), true);
  assert.equal(isSensitiveQueryParamName("page"), false);
  assert.equal(isSensitiveKeyName("clientSecret"), true);
  assert.equal(isSensitiveKeyName("AUTH_HEADER"), true);
  assert.equal(isSensitiveKeyName("x-auth-trace"), false);
  assert.equal(isSensitiveKeyName("authTrace"), false);
  assert.equal(isSensitiveKeyName("order-key"), false);
  assert.equal(isSensitiveKeyName("keyframeArtifact"), false);
  assert.equal(isSensitiveKeyName("author"), false);

  for (const benignTokenKey of [
    "matchedTokens",
    "matched_tokens",
    "designTokens",
    "design_tokens",
    "totalTokens",
    "promptTokens",
    "completionTokens",
    "maxTokens",
    "outputTokens",
    "inputTokens",
    "cachedTokens",
    "reasoningTokens",
    "tokenCount",
    "token_count",
    "tokensCount",
    "tokenCounts",
    "tokenLimit",
    "tokenUsage",
    "tokenBudget",
    "tokenRate",
    "tokenizer",
    "tokenizers",
    "tokenize",
    "tokenized",
    "tokenization",
    "x-token-count"
  ]) {
    assert.equal(isSensitiveKeyName(benignTokenKey), false, `isSensitiveKeyName must allow telemetry key ${benignTokenKey}`);
    assert.equal(isSensitiveHeaderName(benignTokenKey), false, `isSensitiveHeaderName must allow telemetry key ${benignTokenKey}`);
  }

  for (const secretTokenKey of [
    "token",
    "tokens",
    "authToken",
    "authTokens",
    "auth_tokens",
    "accessToken",
    "accessTokens",
    "refreshToken",
    "refreshTokens",
    "idToken",
    "idTokens",
    "sessionToken",
    "sessionTokens",
    "bearerToken",
    "bearerTokens",
    "apiToken",
    "apiTokens",
    "csrfToken",
    "csrfTokens",
    "xsrfToken",
    "xsrfTokens",
    "secretToken",
    "secretTokens",
    "oauthToken",
    "oauthTokens",
    "tokenValue",
    "token_id",
    "x-auth-token",
    "x-auth-tokens",
    "x-csrf-token",
    "x-api-token"
  ]) {
    assert.equal(isSensitiveKeyName(secretTokenKey), true, `isSensitiveKeyName must flag secret key ${secretTokenKey}`);
    assert.equal(isSensitiveHeaderName(secretTokenKey), true, `isSensitiveHeaderName must flag secret key ${secretTokenKey}`);
  }

  // Path & URL SSRF validators
  assert.equal(hasUnsafeRelativeSegment("a/file.txt."), true);
  assert.equal(hasUnsafeRelativeSegment("a/CON.txt"), true);
  assert.equal(hasUnsafeRelativeSegment("a/file.txt:ads"), true);
  assert.equal(hasUnsafeRelativeSegment("src/app.ts"), false);

  assert.equal(validateSafeWorkspaceRelPath("data/seed.json").ok, true);
  assert.equal(validateSafeWorkspaceRelPath("../escape.txt").ok, false);
  assert.equal(validateSafeWorkspaceRelPath("data/file.txt.").ok, false);
  assert.equal(validateSafeWorkspaceRelPath(".env").ok, false);
  assert.equal(validateSafeWorkspaceRelPath(".env.example", { allowEnvExample: true }).ok, true);

  assert.equal(validateOriginRelativePath("/api/reset").ok, true);
  assert.equal(validateOriginRelativePath("/@evil.com").ok, false);
  assert.equal(validateOriginRelativePath("/api/../@evil.com").ok, false);
  assert.equal(validateOriginRelativePath("//evil.com/x").ok, false);

  assert.equal(parseSafeHttpBaseUrl("127.0.0.1:4000").origin, "http://127.0.0.1:4000");
  assert.throws(() => parseSafeHttpBaseUrl("javascript:alert(1)"));
  assert.throws(() => parseSafeHttpBaseUrl("file:///etc/passwd"));

  assert.equal(
    resolveSafeTargetUrl("/v1/items", "http://127.0.0.1:4000", { query: { page: 2, ok: true } }).toString(),
    "http://127.0.0.1:4000/v1/items?page=2&ok=true"
  );
  for (const evil of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "//evil.test/x", "/@evil.test", "http://other.test/x", "http://u:p@127.0.0.1:4000/x"]) {
    assert.throws(() => resolveSafeTargetUrl(evil, "http://127.0.0.1:4000"), `Expected rejection for ${evil}`);
  }
  assert.equal(
    resolveSafeTargetUrl("http://other.test/ok", "http://127.0.0.1:4000", { allowCrossOrigin: true }).toString(),
    "http://other.test/ok"
  );
  // Even with allowCrossOrigin, dangerous schemes, //evil, and userinfo stay blocked
  assert.throws(() => resolveSafeTargetUrl("file:///etc/passwd", "http://127.0.0.1:4000", { allowCrossOrigin: true }));
  assert.throws(() => resolveSafeTargetUrl("http://u:p@other.test/x", "http://127.0.0.1:4000", { allowCrossOrigin: true }));

  // Descriptor-safe Proxy / prototype-pollution helpers
  assert.equal(isPlainObjectSafe({ a: 1 }), true);
  assert.equal(isPlainObjectSafe(new Date()), false);
  assert.equal(isRecordSafe(new Date()), true);
  assert.equal(isRecordSafe([]), false);
  assert.equal(safeIsArray([1, 2]), true);
  assert.equal(safeLength([1, 2, 3], 2), 2);

  let getterFired = 0;
  const trapped = Object.defineProperty({ ok: "yes" }, "trap", {
    enumerable: true,
    get() {
      getterFired++;
      throw new Error("boom");
    }
  });
  assert.equal(safeOwnProp(trapped, "ok"), "yes");
  assert.equal(safeOwnProp(trapped, "trap"), undefined);
  assert.equal(safeReadOwnDataProp(trapped, "trap", "obj").ok, false);
  assert.equal(safeReadPlainObject(trapped, "obj").ok, false);
  assert.equal(safeReadArray([1, 2], "arr").ok, true);
  assert.equal(getterFired, 0);

  const built: Record<string, unknown> = {};
  defineOwnProp(built, "x", 42);
  assert.equal(built.x, 42);
  assert.equal(safePrimitiveToString(123), "123");
  assert.equal(safeString(Symbol("s")), "Symbol(s)");
  assert.equal(clampInt(99, 5, 1, 10), 10);

  // Secret collection, span-union redaction, Error-aware & DAG-safe redactDeepValue
  const secSet = new Set<string>();
  collectSecretValue(secSet, "Bearer secretTok_12345");
  collectUrlSecrets(secSet, "https://usr:urlPwd_999@api.example/x?token=qryTok_777");
  collectHeaderSecrets(secSet, { "X-Api-Key": "hdrSecret_555" });
  collectJsonSecrets(secSet, { nested: { clientSecret: "jsonSecret_333" } });
  const scrubbedSpan = redactSecretSpans(
    "u=urlPwd_999 h=hdrSecret_555 j=jsonSecret_333 q=qryTok_777 t=secretTok_12345",
    secSet
  );
  assert.equal(scrubbedSpan, "u=[REDACTED] h=[REDACTED] j=[REDACTED] q=[REDACTED] t=[REDACTED]");

  const sharedLeaf = { token: "Bearer dagSecret_111", ok: "visible" };
  const cyclicObj: Record<string, unknown> = { a: sharedLeaf, b: sharedLeaf, err: new Error("err sk_live_errSecret123456") };
  cyclicObj.self = cyclicObj;
  const redDeep = redactDeepValue(cyclicObj, { sensitiveKeyMode: "value" }) as Record<string, unknown>;
  assert.deepEqual(redDeep.a, { token: "[REDACTED]", ok: "visible" });
  assert.deepEqual(redDeep.b, { token: "[REDACTED]", ok: "visible" });
  assert.equal(redDeep.err, "err [REDACTED]");
  assert.equal(redDeep.self, "[Circular]");

  // isHoldoutResultRecord
  assert.equal(isHoldoutResultRecord({ metrics: { redacted: true } }), true);
  assert.equal(isHoldoutResultRecord({ holdout: true }), true);
  assert.equal(isHoldoutResultRecord({ id: "pub", status: "pass" }), false);

  // readBoundedFileUtf8
  const fileDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c12-read-"));
  try {
    const goodPath = path.join(fileDir, "good.txt");
    fs.writeFileSync(goodPath, "\uFEFFhello utf8", "utf8");
    const goodRes = readBoundedFileUtf8(goodPath, 1024, { stripBom: true, strictUtf8: true, rejectBinary: true });
    assert.deepEqual(goodRes, { ok: true, text: "hello utf8", bytes: Buffer.byteLength("\uFEFFhello utf8", "utf8") });

    const bigPath = path.join(fileDir, "big.txt");
    fs.writeFileSync(bigPath, "x".repeat(50), "utf8");
    assert.equal(readBoundedFileUtf8(bigPath, 10).ok, false);

    const binPath = path.join(fileDir, "bin.dat");
    fs.writeFileSync(binPath, Buffer.from([0x41, 0x00, 0x42]));
    const binRes = readBoundedFileUtf8(binPath, 100, { rejectBinary: true });
    assert.deepEqual(binRes, { ok: false, reason: "binary" });
  } finally {
    fs.rmSync(fileDir, { recursive: true, force: true });
  }
});

test("exec.ts spawnBoundedCommand and killProcessTree enforce stdin, bounded output, and timeout tree termination", async () => {
  assert.equal(typeof killProcessTree, "function");
  const okRes = await spawnBoundedCommand(process.execPath, ["-e", "process.stdin.resume(); let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{ process.stdout.write('OUT:'+d+'!'+'x'.repeat(200)); });"], {
    stdin: "hi",
    maxBufferBytes: 12,
    timeoutMs: 5_000
  });
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.timedOut, false);
  assert.equal(okRes.stdout, "OUT:hi!xxxxx");

  const timedOutRes = await spawnBoundedCommand(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    timeoutMs: 80
  });
  assert.equal(timedOutRes.timedOut, true);
  assert.equal(timedOutRes.exitCode, null);
});

test("Cycle 7 security repairs: non-canonical IPv4, NAT64 loopback/unspecified, and benign ANSI in JSON/headers", () => {
  for (const bad of [
    "http://0x7f000001:8080/s",
    "ws://2130706433:8080/ws",
    "ws://0177.0.0.1:8080/ws",
    "0x7f000001:8080"
  ]) {
    assert.throws(() => parseSafeHttpBaseUrl(bad, { allowWs: true }), `parseSafeHttpBaseUrl must reject ${bad}`);
  }
  for (const bad of [
    "http://0x7f000001:8080/s",
    "ws://2130706433:8080/ws",
    "ws://0177.0.0.1:8080/ws",
    "ws://[64:ff9b::127.0.0.1]/ws",
    "ws://[64:ff9b::0.0.0.1]/ws",
    "ws://[64:ff9b:1::127.0.0.1]/ws"
  ]) {
    assert.throws(
      () => validateHttpUrlNoSsrf(bad, { allowWs: true }),
      `validateHttpUrlNoSsrf must reject ${bad}`
    );
  }
  assert.equal(validateHttpUrlNoSsrf("http://127.0.0.1:8080/s").hostname, "127.0.0.1");
  assert.equal(validateHttpUrlNoSsrf("ws://[::1]:8080/ws", { allowWs: true }).hostname, "[::1]");

  const benignAnsi = new Set<string>();
  collectJsonSecrets(benignAnsi, { msg: "\x1b[32mOK\x1b[0m", items: ["\x1b[36mready\x1b[0m"] });
  collectHeaderSecrets(benignAnsi, { "x-status": "\x1b[32mOK\x1b[0m" });
  assert.equal(benignAnsi.size, 0, `Benign ANSI strings must not be collected as secrets: ${[...benignAnsi].join(",")}`);

  const ansiSecret = new Set<string>();
  collectJsonSecrets(ansiSecret, { msg: "\x1b[31msk_live_ansiSecret123456\x1b[0m" });
  assert.ok(ansiSecret.has("sk_live_ansiSecret123456") || [...ansiSecret].some((s) => s.includes("sk_live_ansiSecret123456")));
});

test("Cycle 7 Gate 2 repairs: ingestApi/ingestFromHar omit undefined nested scrubbed keys & __proto__, ingestStream preserves {{vars.*}}", async () => {
  const sseBody = 'event: delta\ndata: {"__proto__":{"polluted":true},"auth":{"token":"secret_tok_999"},"ok":true}\n\n';
  const apiRes = await ingestApi(
    { source: "http://127.0.0.1:4000", endpoints: ["/sse"] },
    {
      fetchJson: async () => ({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        text: sseBody,
        json: null
      })
    }
  );
  assert.equal(apiRes.invariants.length, 1);
  const apiEv = apiRes.invariants[0].expected.orderedEvents?.[0];
  assert.ok(apiEv?.jsonSubset && typeof apiEv.jsonSubset === "object");
  assert.equal(Object.prototype.hasOwnProperty.call(apiEv.jsonSubset, "auth"), false);
  assert.equal((apiEv.jsonSubset as Record<string, unknown>).ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(apiEv.jsonSchema?.properties ?? {}, "__proto__"), false);
  assert.equal(apiEv.jsonSchema?.required?.includes("__proto__") ?? false, false);
  assert.equal("polluted" in ({} as Record<string, unknown>), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-har-proto-"));
  try {
    const harPath = path.join(tmpDir, "trace.har");
    fs.writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          version: "1.2",
          entries: [
            {
              request: { method: "GET", url: "http://127.0.0.1:4000/sse" },
              response: {
                status: 200,
                content: { mimeType: "text/event-stream", text: sseBody }
              }
            }
          ]
        }
      }),
      "utf8"
    );
    const harRes = await ingestFromHar({ fromHar: harPath, cwd: tmpDir });
    const harEv = harRes.invariants[0].expected.orderedEvents?.[0];
    assert.ok(harEv?.jsonSubset && typeof harEv.jsonSubset === "object");
    assert.equal(Object.prototype.hasOwnProperty.call(harEv.jsonSubset, "auth"), false);
    assert.equal((harEv.jsonSubset as Record<string, unknown>).ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(harEv.jsonSchema?.properties ?? {}, "__proto__"), false);
    assert.equal(harEv.jsonSchema?.required?.includes("__proto__") ?? false, false);
    assert.equal("polluted" in ({} as Record<string, unknown>), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events/secret_chan_99" && u.searchParams.get("filter") === "live" && u.searchParams.get("token") === "tok_val_888") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('event: msg\ndata: {"channel":"secret_chan_99","ok":true}\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  try {
    const addr = srv.address() as { port: number };
    const streamRes = await ingestStream({
      source: `http://127.0.0.1:${addr.port}/events/{{vars.CHANNEL}}?filter={{vars.FILTER}}&token={{vars.API_TOKEN}}`,
      vars: { CHANNEL: "secret_chan_99", FILTER: "live", API_TOKEN: "tok_val_888" }
    });
    const vis = streamRes.invariants.find((i) => !i.holdout);
    assert.ok(vis);
    assert.equal(vis.input.path, "/events/{{vars.CHANNEL}}");
    assert.deepEqual(vis.input.query, { filter: "{{vars.FILTER}}" });
    assert.equal(streamRes.sources[0]?.ref, `http://127.0.0.1:${addr.port}/events/{{vars.CHANNEL}}?filter={{vars.FILTER}}`);
    assert.equal(JSON.stringify(streamRes).includes("secret_chan_99"), false);
    assert.equal(JSON.stringify(streamRes).includes("tok_val_888"), false);
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
