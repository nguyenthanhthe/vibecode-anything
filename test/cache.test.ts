import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REPLAY_CACHE_SCHEMA_VERSION,
  computeInvariantCacheKey,
  computeTargetFingerprint,
  loadReplayCache,
  lookupCachedResult,
  saveReplayCache,
  stableHash,
  storeCachedResult,
  type ReplayCacheEntry,
  type ReplayCacheStore
} from "../dist/core/cache.js";
import type { Invariant, InvariantResult, OracleContext } from "../dist/core/types.js";

function makeTempWorkspace(prefix = "vibecode-cache-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCliInvariant(overrides: Partial<Invariant> = {}): Invariant {
  return {
    id: "inv-cli-help",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "prints help text",
    tags: ["cli"],
    input: { args: ["--help"] },
    expected: { exitCode: 0, stdoutContains: ["Usage"] },
    tolerance: {},
    ...overrides
  };
}

function makePassingResult(id = "inv-cli-help"): InvariantResult {
  return {
    id,
    type: "command",
    severity: "hard",
    status: "pass",
    score: 1,
    metrics: { exitCode: 0 },
    durationMs: 42
  };
}

test("stableHash produces identical SHA-256 hex regardless of object key order", () => {
  const a = stableHash({ b: 2, a: 1, nested: { z: true, y: [3, 4], omitted: undefined } });
  const b = stableHash({ nested: { y: [3, 4], z: true }, a: 1, b: 2 });
  const c = stableHash({ nested: { y: [4, 3], z: true }, a: 1, b: 2 });

  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("cache hit on unchanged local CLI and file targets sets cached=true and durationMs=0", () => {
  const dir = makeTempWorkspace();
  try {
    fs.writeFileSync(path.join(dir, "app.mjs"), "console.log('Usage: app');\n", "utf8");
    const invariant = makeCliInvariant();
    const ctx: OracleContext = { target: "node app.mjs", cwd: dir, strict: false };
    const store = loadReplayCache(dir);

    assert.equal(lookupCachedResult(store, invariant, ctx), null);

    const stored = storeCachedResult(store, invariant, ctx, makePassingResult());
    assert.equal(stored, true);

    const savedPath = saveReplayCache(dir, store);
    assert.equal(fs.existsSync(savedPath), true);
    assert.equal(fs.existsSync(`${savedPath}.tmp`), false);

    const reloaded = loadReplayCache(dir);
    const hit = lookupCachedResult(reloaded, invariant, ctx);
    assert.ok(hit);
    assert.equal(hit.status, "pass");
    assert.equal(hit.durationMs, 0);
    assert.equal(hit.metrics?.cached, true);
    assert.equal(hit.metrics?.exitCode, 0);

    // Mutating returned clone must not corrupt stored entry.
    hit.metrics!.exitCode = 999;
    const hit2 = lookupCachedResult(reloaded, invariant, ctx);
    assert.equal(hit2?.metrics?.exitCode, 0);

    // Direct local file target also caches cleanly.
    const imgPath = path.join(dir, "candidate.png");
    fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 1, 2, 3]));
    const imgInv = makeCliInvariant({ id: "inv-img", domain: "image", type: "image_layout" });
    const imgCtx: OracleContext = { target: imgPath, cwd: dir, strict: false };
    assert.equal(storeCachedResult(reloaded, imgInv, imgCtx, makePassingResult("inv-img")), true);
    const imgHit = lookupCachedResult(reloaded, imgInv, imgCtx);
    assert.ok(imgHit);
    assert.equal(imgHit.metrics?.cached, true);
    assert.equal(imgHit.durationMs, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic cache invalidation on target file edit, dist edit, invariant change, and strict toggle", () => {
  const dir = makeTempWorkspace();
  try {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    const distFile = path.join(dir, "dist", "cli.js");
    fs.writeFileSync(distFile, "console.log('v1');\n", "utf8");

    const invariant = makeCliInvariant();
    const ctx: OracleContext = { target: "node dist/cli.js", cwd: dir, strict: false };
    const store = loadReplayCache(dir);

    assert.equal(storeCachedResult(store, invariant, ctx, makePassingResult()), true);
    assert.ok(lookupCachedResult(store, invariant, ctx));

    // Ignored directories (.vibecode, .git, node_modules, .vibecode-vault) must NOT invalidate cache.
    for (const ignored of [".vibecode", ".git", "node_modules", ".vibecode-vault"]) {
      fs.mkdirSync(path.join(dir, ignored), { recursive: true });
      fs.writeFileSync(path.join(dir, ignored, "noise.txt"), "changed", "utf8");
    }
    assert.ok(lookupCachedResult(store, invariant, ctx));

    // Toggling strict flag invalidates cache.
    assert.equal(lookupCachedResult(store, invariant, { ...ctx, strict: true }), null);

    // Changing invariant expected output invalidates cache.
    const changedInv = makeCliInvariant({
      expected: { exitCode: 0, stdoutContains: ["Usage", "--version"] }
    });
    assert.equal(lookupCachedResult(store, changedInv, ctx), null);

    // Editing dist/cli.js invalidates cache.
    fs.writeFileSync(distFile, "console.log('v2');\n", "utf8");
    assert.equal(lookupCachedResult(store, invariant, ctx), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fingerprint folds headers and storageState file changes", () => {
  const dir = makeTempWorkspace();
  try {
    fs.writeFileSync(path.join(dir, "app.mjs"), "console.log('ok');\n", "utf8");
    const stateFile = path.join(dir, "auth.json");
    fs.writeFileSync(stateFile, JSON.stringify({ cookies: [{ name: "a", value: "1" }] }), "utf8");

    const fp1 = computeTargetFingerprint("node app.mjs", dir, {
      headers: { Authorization: "Bearer tok1" },
      storageState: "auth.json",
      strict: false
    });
    const fp2 = computeTargetFingerprint("node app.mjs", dir, {
      headers: { Authorization: "Bearer tok2" },
      storageState: "auth.json",
      strict: false
    });
    assert.ok(fp1);
    assert.ok(fp2);
    assert.notEqual(fp1, fp2);

    fs.writeFileSync(stateFile, JSON.stringify({ cookies: [{ name: "a", value: "2" }] }), "utf8");
    const fp3 = computeTargetFingerprint("node app.mjs", dir, {
      headers: { Authorization: "Bearer tok1" },
      storageState: "auth.json",
      strict: false
    });
    assert.ok(fp3);
    assert.notEqual(fp1, fp3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safety rules: never caches failing results, holdout invariants, or live http/https URLs", () => {
  const dir = makeTempWorkspace();
  try {
    fs.writeFileSync(path.join(dir, "app.mjs"), "console.log('ok');\n", "utf8");
    const store = loadReplayCache(dir);
    const ctx: OracleContext = { target: "node app.mjs", cwd: dir, strict: false };
    const normalInv = makeCliInvariant();

    // Never caches failing/non-passing results.
    for (const status of ["fail", "error", "warn", "skipped"] as const) {
      const stored = storeCachedResult(store, normalInv, ctx, {
        ...makePassingResult(),
        status,
        score: 0
      });
      assert.equal(stored, false);
    }
    assert.equal(Object.keys(store.entries).length, 0);

    // Even if a non-passing entry is manually placed in store, lookup refuses to return it.
    const fp = computeTargetFingerprint("node app.mjs", dir, { strict: false })!;
    const key = computeInvariantCacheKey(normalInv, fp, false);
    store.entries[key] = {
      key,
      invariantId: normalInv.id,
      targetFingerprint: fp,
      result: { ...makePassingResult(), status: "fail", score: 0 },
      cachedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    };
    assert.equal(lookupCachedResult(store, normalInv, ctx), null);

    // Never caches or returns holdout invariants.
    const holdoutInv = makeCliInvariant({ id: "inv-holdout", holdout: true });
    assert.equal(storeCachedResult(store, holdoutInv, ctx, makePassingResult("inv-holdout")), false);
    const holdoutKey = computeInvariantCacheKey(holdoutInv, fp, false);
    store.entries[holdoutKey] = {
      key: holdoutKey,
      invariantId: holdoutInv.id,
      targetFingerprint: fp,
      result: makePassingResult("inv-holdout"),
      cachedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    };
    assert.equal(lookupCachedResult(store, holdoutInv, ctx), null);

    // Live HTTP / HTTPS URLs always return null fingerprint and are never cached.
    assert.equal(computeTargetFingerprint("http://localhost:3000", dir), null);
    assert.equal(computeTargetFingerprint("https://example.com/api", dir), null);
    assert.equal(computeTargetFingerprint("HTTPS://EXAMPLE.COM", dir), null);
    assert.equal(
      storeCachedResult(store, normalInv, { target: "https://example.com", cwd: dir }, makePassingResult()),
      false
    );
    assert.equal(
      lookupCachedResult(store, normalInv, { target: "http://127.0.0.1:8080", cwd: dir }),
      null
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt or malformed .vibecode/cache/replay.json recovers gracefully without throwing", () => {
  const dir = makeTempWorkspace();
  try {
    const cacheDir = path.join(dir, ".vibecode", "cache");
    const cacheFile = path.join(cacheDir, "replay.json");
    fs.mkdirSync(cacheDir, { recursive: true });

    // Truncated/invalid JSON.
    fs.writeFileSync(cacheFile, "{not valid json", "utf8");
    const s1 = loadReplayCache(dir);
    assert.equal(s1.schemaVersion, REPLAY_CACHE_SCHEMA_VERSION);
    assert.deepEqual(s1.entries, {});

    // Incompatible schema version.
    fs.writeFileSync(cacheFile, JSON.stringify({ schemaVersion: "999", entries: { a: {} } }), "utf8");
    const s2 = loadReplayCache(dir);
    assert.deepEqual(s2.entries, {});

    // Non-object root.
    fs.writeFileSync(cacheFile, "[]", "utf8");
    const s3 = loadReplayCache(dir);
    assert.deepEqual(s3.entries, {});

    // Partially malformed entries: valid ones kept, broken ones dropped.
    const validEntry: ReplayCacheEntry = {
      key: "k1",
      invariantId: "inv-1",
      targetFingerprint: "fp1",
      result: makePassingResult("inv-1"),
      cachedAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z"
    };
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        schemaVersion: REPLAY_CACHE_SCHEMA_VERSION,
        entries: {
          k1: validEntry,
          kBad: { broken: true }
        }
      }),
      "utf8"
    );
    const s4 = loadReplayCache(dir);
    assert.deepEqual(Object.keys(s4.entries), ["k1"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveReplayCache enforces maxEntries LRU eviction by oldest lastUsedAt", () => {
  const dir = makeTempWorkspace();
  try {
    const store: ReplayCacheStore = {
      schemaVersion: REPLAY_CACHE_SCHEMA_VERSION,
      entries: {
        "k-oldest": {
          key: "k-oldest",
          invariantId: "inv-1",
          targetFingerprint: "fp",
          result: makePassingResult("inv-1"),
          cachedAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: "2026-01-01T00:00:01.000Z"
        },
        "k-middle": {
          key: "k-middle",
          invariantId: "inv-2",
          targetFingerprint: "fp",
          result: makePassingResult("inv-2"),
          cachedAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: "2026-01-01T00:00:02.000Z"
        },
        "k-newest": {
          key: "k-newest",
          invariantId: "inv-3",
          targetFingerprint: "fp",
          result: makePassingResult("inv-3"),
          cachedAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: "2026-01-01T00:00:03.000Z"
        },
        "k-refreshed": {
          key: "k-refreshed",
          invariantId: "inv-4",
          targetFingerprint: "fp",
          result: makePassingResult("inv-4"),
          cachedAt: "2025-12-01T00:00:00.000Z",
          lastUsedAt: "2026-01-01T00:00:04.000Z"
        }
      }
    };

    saveReplayCache(dir, store, 2);
    const reloaded = loadReplayCache(dir);
    assert.deepEqual(Object.keys(reloaded.entries).sort(), ["k-newest", "k-refreshed"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
