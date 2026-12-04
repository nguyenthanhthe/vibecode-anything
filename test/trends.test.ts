import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { GateStatus, InvariantResult, ParityReport } from "../dist/core/types.js";
import {
  DEFAULT_MAX_TREND_BRIEF_CHARS,
  DEFAULT_TREND_WINDOW,
  MAX_TRENDS_FILE_BYTES,
  MAX_TREND_ENTRIES,
  TRENDS_FILE,
  analyzeTrends,
  appendTrendEntry,
  buildTrendEntry,
  formatPrettyTrends,
  readTrendEntries,
  renderSparkline,
  type TrendEntry,
  type TrendInvariantSample,
  type TrendReport
} from "../dist/diagnostics/trends.js";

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

function withVaultEnv<T>(vaultDir: string, fn: () => T): T {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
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

function makeSyntheticSecrets() {
  const stripe = ["sk", "live", "TrendLedgerSecretToken012345"].join("_");
  const github = ["ghp", "TrendLedgerGithubToken012345"].join("_");
  const aws = ["AK", "IA", "IOSFODNN7TREND99"].join("");
  const bearer = `Bearer ${["eyJ", "hbGciOiJIUzI1NiJ9"].join("")}.${["eyJ", "zdWIiOiJ0cmVuZCJ9"].join("")}.TrendJwtSig987654`;
  const urlPass = ["Trend", "Db", "Pass", "778899"].join("");
  const urlCred = `https://svc:${urlPass}@db.example.test/api?api_key=${stripe}`;
  return { stripe, github, aws, bearer, urlPass, urlCred };
}

function makeParityReport(
  results: InvariantResult[],
  overrides: { timestamp?: string; strict?: boolean } = {}
): ParityReport {
  const contract = makeDefaultContract({ name: "trends-test", domain: "cli", source: "node ref.mjs" });
  const scored = scoreReport(contract, results, { strict: overrides.strict });
  if (overrides.timestamp) scored.timestamp = overrides.timestamp;
  return scored;
}

function makeEntry(overrides: Partial<TrendEntry> = {}): TrendEntry {
  return {
    timestamp: overrides.timestamp ?? "2026-01-01T00:00:00.000Z",
    ...(overrides.gitSha ? { gitSha: overrides.gitSha } : {}),
    gateStatus: overrides.gateStatus ?? "pass",
    compositeScore: overrides.compositeScore ?? 1,
    hardPassed: overrides.hardPassed ?? 2,
    hardTotal: overrides.hardTotal ?? 2,
    hardParity: overrides.hardParity ?? 1,
    softPassed: overrides.softPassed ?? 0,
    softTotal: overrides.softTotal ?? 0,
    totalDurationMs: overrides.totalDurationMs ?? 40,
    holdoutCount: overrides.holdoutCount ?? 0,
    ...(overrides.mode ? { mode: overrides.mode } : {}),
    ...(typeof overrides.affected === "boolean" ? { affected: overrides.affected } : {}),
    visibleInvariants: overrides.visibleInvariants ?? [
      { id: "inv-a", status: "pass", durationMs: 20 },
      { id: "inv-b", status: "pass", durationMs: 20 }
    ]
  };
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

// ---------------------------------------------------------------------------
// 1. Constants & Sparklines
// ---------------------------------------------------------------------------

test("exported constants match contract values", () => {
  assert.equal(TRENDS_FILE, ".vibecode/trends.ndjson");
  assert.equal(MAX_TREND_ENTRIES, 200);
  assert.equal(MAX_TRENDS_FILE_BYTES, 4 * 1024 * 1024);
  assert.equal(DEFAULT_TREND_WINDOW, 20);
  assert.equal(DEFAULT_MAX_TREND_BRIEF_CHARS, 1500);
});

test("renderSparkline maps ranges, flat series, bounds, and edge inputs cleanly", () => {
  assert.equal(renderSparkline([]), "");
  assert.equal(renderSparkline([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]), "");
  assert.equal(renderSparkline([0, 1, 2, 3, 4, 5, 6, 7]), "▁▂▃▄▅▆▇█");

  // Explicit 0..1 scale (used for composite scores)
  assert.equal(renderSparkline([0, 0.5, 1], { min: 0, max: 1 }), "▁▅█");
  assert.equal(renderSparkline([0, 0, 0], { min: 0, max: 1 }), "▁▁▁");
  assert.equal(renderSparkline([1, 1, 1], { min: 0, max: 1 }), "███");
  assert.equal(renderSparkline([-5, 0.5, 99], { min: 0, max: 1 }), "▁▅█");

  // Flat constant series without min/max must not produce NaN
  const flatNonZero = renderSparkline([42, 42, 42]);
  assert.equal(flatNonZero.length, 3);
  assert.equal(flatNonZero, "▅▅▅");
  assert.equal(renderSparkline([0, 0, 0]), "▁▁▁");
  assert.equal(renderSparkline([12.5]), "▅");

  // Equal or inverted bounds degrade cleanly without NaN
  assert.equal(renderSparkline([10, 10], { min: 10, max: 10 }), "▅▅");
  assert.equal(renderSparkline([10, 20], { min: 50, max: 10 }), "▅▅");

  // Mixed finite + non-finite values
  assert.equal(renderSparkline([0, Number.NaN, 10, Number.POSITIVE_INFINITY]), "▁█");

  // Large series does not blow stack
  const large = Array.from({ length: 5000 }, (_, i) => i % 8);
  const spark = renderSparkline(large);
  assert.equal(spark.length, 5000);
  assert.equal(spark.slice(0, 8), "▁▂▃▄▅▆▇█");
});

// ---------------------------------------------------------------------------
// 2. Holdout Opacity & Secret/Escape Sanitization
// ---------------------------------------------------------------------------

test("buildTrendEntry enforces strict holdout opacity and excludes redacted results", () => {
  const holdoutCanary = "holdout-canary-top-secret-9991";
  const holdoutPassCanary = "holdout-pass-canary-8882";
  const report = makeParityReport(
    [
      { id: "cli-help", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 12 },
      {
        id: holdoutCanary,
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["Holdout invariant failed"],
        metrics: { redacted: true },
        durationMs: 45
      },
      {
        id: holdoutPassCanary,
        type: "command",
        severity: "hard",
        status: "pass",
        score: 1,
        metrics: { redacted: true },
        durationMs: 30
      },
      { id: "web-visual", type: "image_perceptual", severity: "soft", status: "pass", score: 0.95, durationMs: 18 }
    ],
    { timestamp: "2026-06-01T12:00:00.000Z" }
  );

  const entry = buildTrendEntry(report, { gitSha: "abc1234", mode: "verify", affected: true });
  assert.equal(entry.timestamp, "2026-06-01T12:00:00.000Z");
  assert.equal(entry.gitSha, "abc1234");
  assert.equal(entry.mode, "verify");
  assert.equal(entry.affected, true);
  assert.equal(entry.gateStatus, "fail");
  assert.equal(entry.hardPassed, 2);
  assert.equal(entry.hardTotal, 3);
  assert.equal(entry.softPassed, 1);
  assert.equal(entry.softTotal, 1);
  assert.equal(entry.holdoutCount, 2);
  assert.equal(entry.totalDurationMs, 105);
  assert.deepEqual(entry.visibleInvariants, [
    { id: "cli-help", status: "pass", durationMs: 12 },
    { id: "web-visual", status: "pass", durationMs: 18 }
  ]);

  const serialized = JSON.stringify(entry);
  assert.ok(!serialized.includes(holdoutCanary), "failing holdout ID must never appear in TrendEntry");
  assert.ok(!serialized.includes(holdoutPassCanary), "passing holdout ID must never appear in TrendEntry");

  // Also verify holdouts stay completely invisible across disk ledger, analysis, and pretty formatting
  withTempDir("vibecode-trends-holdout-", (dir) => {
    for (let i = 0; i < 4; i++) {
      appendTrendEntry(dir, report, { gitSha: `sha-${i}` });
    }
    const rawFile = fs.readFileSync(path.join(dir, ".vibecode", "trends.ndjson"), "utf8");
    assert.ok(!rawFile.includes(holdoutCanary));
    assert.ok(!rawFile.includes(holdoutPassCanary));

    const analyzed = analyzeTrends(readTrendEntries(dir));
    assert.equal(analyzed.latest?.holdoutCount, 2);
    assert.equal(analyzed.hotspots.length, 0);
    assert.ok(!analyzed.summaryBrief.includes(holdoutCanary));
    assert.ok(!analyzed.summaryBrief.includes(holdoutPassCanary));

    const pretty = formatPrettyTrends(analyzed);
    assert.ok(!pretty.includes(holdoutCanary));
    assert.ok(!pretty.includes(holdoutPassCanary));
  });
});

test("buildTrendEntry sanitizes secrets, vault paths, ANSI/C1/bidi escapes, newlines, and clamps numbers", () => {
  const sec = makeSyntheticSecrets();
  withTempDir("vibecode-trends-vault-", (vaultDir) => {
    withVaultEnv(vaultDir, () => {
      const report: ParityReport = {
        ...makeParityReport([
          {
            id: `\x1b[31minv\x1b]8;;https://evil.test\x07\x9b31m\u202e\n${sec.stripe} ${sec.urlCred} ${vaultDir}/abc/holdouts.json`,
            type: "command",
            severity: "hard",
            status: "pass",
            score: 1,
            durationMs: -25
          }
        ]),
        compositeScore: 1.85,
        hard: { passed: 1, failed: 0, skipped: 0, evaluated: 1, total: 1, parity: 2.5 }
      };

      const entry = buildTrendEntry(report, {
        gitSha: `deadbeef\n\x1b[32m ${sec.github}`,
        mode: `strict\r\n\u202e ${sec.aws} ${sec.bearer}`,
        totalDurationMs: 77.5
      });

      assert.equal(entry.compositeScore, 1);
      assert.equal(entry.hardParity, 1);
      assert.equal(entry.totalDurationMs, 77.5);
      assert.equal(entry.visibleInvariants.length, 1);
      assert.equal(entry.visibleInvariants[0].durationMs, 0);

      const combined = JSON.stringify(entry);
      for (const secret of [sec.stripe, sec.github, sec.aws, sec.urlPass, "TrendJwtSig987654", vaultDir, "holdouts.json"]) {
        assert.ok(!combined.includes(secret), `secret/vault value leaked: ${secret}`);
      }
      assert.ok(!/[\x1b\x9b\u202e\r\n]/.test(entry.visibleInvariants[0].id));
      assert.ok(!/[\x1b\x9b\u202e\r\n]/.test(entry.gitSha ?? ""));
      assert.ok(!/[\x1b\x9b\u202e\r\n]/.test(entry.mode ?? ""));
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Persistence, Atomic Bounded Rotation (>200), Corrupted Lines & Prototypes
// ---------------------------------------------------------------------------

test("appendTrendEntry rotates atomically beyond MAX_TREND_ENTRIES without lingering .tmp files", () => {
  withTempDir("vibecode-trends-rot-", (dir) => {
    assert.deepEqual(readTrendEntries(dir), []);

    const totalAppends = MAX_TREND_ENTRIES + 15;
    for (let i = 1; i <= totalAppends; i++) {
      const report = makeParityReport(
        [{ id: "inv-rot", type: "command", severity: "hard", status: "pass", score: 1, durationMs: i }],
        { timestamp: `2026-01-01T00:00:${String(i).padStart(3, "0")}Z` }
      );
      const res = appendTrendEntry(dir, report, { gitSha: `sha-${i}` });
      assert.equal(res.path, path.join(dir, ".vibecode", "trends.ndjson"));
      assert.equal(res.totalEntries, Math.min(i, MAX_TREND_ENTRIES));
    }

    const vibecodeFiles = fs.readdirSync(path.join(dir, ".vibecode"));
    assert.deepEqual(vibecodeFiles, ["trends.ndjson"], "no lingering .tmp sibling files");

    const all = readTrendEntries(dir);
    assert.equal(all.length, MAX_TREND_ENTRIES);
    assert.equal(all[0].gitSha, "sha-16");
    assert.equal(all[all.length - 1].gitSha, `sha-${totalAppends}`);

    // readTrendEntries limit option
    const last5 = readTrendEntries(dir, { limit: 5 });
    assert.equal(last5.length, 5);
    assert.equal(last5[0].gitSha, `sha-${totalAppends - 4}`);
    assert.equal(last5[4].gitSha, `sha-${totalAppends}`);
    assert.deepEqual(readTrendEntries(dir, { limit: 0 }), []);

    // Custom maxEntries clamping (low -> 1, high -> MAX_TREND_ENTRIES, custom -> 3)
    const r3 = appendTrendEntry(
      dir,
      makeParityReport([{ id: "inv-rot", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 5 }]),
      { gitSha: "sha-trim", maxEntries: 3 }
    );
    assert.equal(r3.totalEntries, 3);
    assert.equal(readTrendEntries(dir).length, 3);

    const r1 = appendTrendEntry(
      dir,
      makeParityReport([{ id: "inv-rot", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 5 }]),
      { gitSha: "sha-one", maxEntries: 0 }
    );
    assert.equal(r1.totalEntries, 1);
    assert.equal(readTrendEntries(dir)[0].gitSha, "sha-one");

    // Pre-populate 205 valid lines directly and confirm maxEntries > MAX_TREND_ENTRIES still clamps to 200
    const bulkLines = Array.from({ length: 205 }, (_, i) =>
      JSON.stringify(makeEntry({ timestamp: `2026-02-01T00:00:${String(i).padStart(3, "0")}Z`, gitSha: `bulk-${i}` }))
    ).join("\n");
    fs.writeFileSync(path.join(dir, ".vibecode", "trends.ndjson"), `${bulkLines}\n`, "utf8");
    const rClamp = appendTrendEntry(
      dir,
      makeParityReport([{ id: "inv-rot", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 5 }]),
      { gitSha: "bulk-last", maxEntries: 999 }
    );
    assert.equal(rClamp.totalEntries, MAX_TREND_ENTRIES);
    assert.equal(readTrendEntries(dir).length, MAX_TREND_ENTRIES);
    assert.equal(readTrendEntries(dir)[MAX_TREND_ENTRIES - 1].gitSha, "bulk-last");
  });
});

test("readTrendEntries skips corrupted lines and neutralizes forbidden prototype keys", () => {
  withTempDir("vibecode-trends-corrupt-", (dir) => {
    const vibecodeDir = path.join(dir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });
    const trendsPath = path.join(vibecodeDir, "trends.ndjson");

    const valid1 = JSON.stringify(makeEntry({ timestamp: "2026-01-01T00:00:01Z", gitSha: "good-1", compositeScore: 0.7 }));
    const protoPayload =
      '{"__proto__":{"trendProtoPolluted":true},"constructor":{"prototype":{"trendProtoPolluted2":true}},"timestamp":"2026-01-01T00:00:02Z","gitSha":"good-2","gateStatus":"pass","compositeScore":0.9,"hardPassed":1,"hardTotal":1,"hardParity":1,"softPassed":0,"softTotal":0,"totalDurationMs":20,"holdoutCount":0,"visibleInvariants":[{"id":"inv-a","status":"pass","durationMs":20}]}';

    const rawContent = [
      valid1,
      '{"timestamp":"truncated-json',
      "",
      "   ",
      "12345",
      '"just a string"',
      "[1,2,3]",
      "null",
      '{"missing":"required fields"}',
      '{"timestamp":"2026-01-01T00:00:09Z","gateStatus":"bogus","compositeScore":0.5}',
      protoPayload
    ].join("\r\n");

    fs.writeFileSync(trendsPath, rawContent, "utf8");

    const entries = readTrendEntries(dir);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].gitSha, "good-1");
    assert.equal(entries[1].gitSha, "good-2");
    assert.equal(({} as Record<string, unknown>).trendProtoPolluted, undefined);
    assert.equal(({} as Record<string, unknown>).trendProtoPolluted2, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(entries[1], "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(entries[1], "constructor"), false);

    // Subsequent append self-heals the NDJSON file cleanly
    const appended = appendTrendEntry(
      dir,
      makeParityReport([{ id: "inv-a", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 15 }]),
      { gitSha: "good-3" }
    );
    assert.equal(appended.totalEntries, 3);
    const healedLines = fs.readFileSync(trendsPath, "utf8").trim().split("\n");
    assert.equal(healedLines.length, 3);
  });
});

// ---------------------------------------------------------------------------
// 4. Symlink Escape, Vault Path, and Oversized File Refusal
// ---------------------------------------------------------------------------

test("readTrendEntries and appendTrendEntry refuse vault paths, symlink escapes, and oversized files", () => {
  const sampleReport = makeParityReport([
    { id: "inv-1", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 10 }
  ]);

  // 4a. Vault directory refusal
  withTempDir("vibecode-trends-vault-refuse-", (vaultDir) => {
    withVaultEnv(vaultDir, () => {
      const insideVault = path.join(vaultDir, "sub-workspace");
      fs.mkdirSync(insideVault, { recursive: true });
      assert.throws(
        () => readTrendEntries(insideVault),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      assert.throws(
        () => appendTrendEntry(insideVault, sampleReport),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    });
  });

  // 4b. `.vibecode` directory symlink/junction escaping workspace
  withTempDir("vibecode-trends-escape-ws-", (wsDir) => {
    withTempDir("vibecode-trends-escape-out-", (outsideDir) => {
      const linkPath = path.join(wsDir, ".vibecode");
      const linked = tryDirSymlink(outsideDir, linkPath);
      if (linked) {
        assert.throws(
          () => readTrendEntries(wsDir),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
        assert.equal(fs.existsSync(path.join(outsideDir, "trends.ndjson")), false);
      }
    });
  });

  // 4c. `.vibecode/trends.ndjson` file symlink escaping workspace (when OS permits file symlinks)
  withTempDir("vibecode-trends-file-ws-", (wsDir) => {
    withTempDir("vibecode-trends-file-out-", (outsideDir) => {
      fs.mkdirSync(path.join(wsDir, ".vibecode"), { recursive: true });
      const outsideTarget = path.join(outsideDir, "escaped.ndjson");
      const fileLink = path.join(wsDir, ".vibecode", "trends.ndjson");
      const linked = tryFileSymlink(outsideTarget, fileLink);
      if (linked) {
        assert.throws(
          () => readTrendEntries(wsDir),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
        assert.equal(fs.existsSync(outsideTarget), false);
      }
    });
  });

  // 4d. Oversized file (> MAX_TRENDS_FILE_BYTES) refusal
  withTempDir("vibecode-trends-oversize-", (wsDir) => {
    const vibecodeDir = path.join(wsDir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });
    const trendsPath = path.join(vibecodeDir, "trends.ndjson");
    const fd = fs.openSync(trendsPath, "w");
    try {
      fs.ftruncateSync(fd, MAX_TRENDS_FILE_BYTES + 1);
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(
      () => readTrendEntries(wsDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.throws(
      () => appendTrendEntry(wsDir, sampleReport),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });

  // 4e. Non-file target at trends.ndjson, regular file at .vibecode, vault junction, and invalid cwd
  withTempDir("vibecode-trends-dirfile-", (wsDir) => {
    fs.mkdirSync(path.join(wsDir, ".vibecode", "trends.ndjson"), { recursive: true });
    assert.throws(
      () => readTrendEntries(wsDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
  withTempDir("vibecode-trends-badroot-", (wsDir) => {
    fs.writeFileSync(path.join(wsDir, ".vibecode"), "not a dir", "utf8");
    assert.throws(
      () => readTrendEntries(wsDir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.throws(
      () => appendTrendEntry(wsDir, sampleReport),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
  withTempDir("vibecode-trends-vaultlink-ws-", (wsDir) => {
    withTempDir("vibecode-trends-vaultlink-v-", (vaultDir) => {
      withVaultEnv(vaultDir, () => {
        const linked = tryDirSymlink(vaultDir, path.join(wsDir, ".vibecode"));
        if (linked) {
          assert.throws(
            () => readTrendEntries(wsDir),
            (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
          );
          assert.throws(
            () => appendTrendEntry(wsDir, sampleReport),
            (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
          );
        }
      });
    });
  });
  assert.throws(
    () => readTrendEntries(""),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
  assert.throws(
    () => readTrendEntries("bad\0path"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
});

// ---------------------------------------------------------------------------
// 5. Direction, Streak, PassRate, Deltas, Window Clamping
// ---------------------------------------------------------------------------

test("analyzeTrends computes direction, passRate, streak, deltas, and window clamping accurately", () => {
  // Empty input
  const empty = analyzeTrends([]);
  assert.equal(empty.runCount, 0);
  assert.equal(empty.windowSize, 0);
  assert.equal(empty.direction, "insufficient_data");
  assert.equal(empty.passRate, 0);
  assert.deepEqual(empty.streak, { status: "none", count: 0 });
  assert.equal(empty.latest, undefined);
  assert.equal(empty.scoreDeltaLast, 0);
  assert.equal(empty.scoreDeltaWindow, 0);
  assert.equal(empty.scoreSparkline, "");
  assert.equal(empty.durationSparkline, "");
  assert.equal(empty.latencyDrift.regressed, false);
  assert.deepEqual(empty.hotspots, []);

  // Single run -> insufficient_data
  const one = analyzeTrends([makeEntry({ gateStatus: "pass_with_warnings", compositeScore: 0.9 })]);
  assert.equal(one.runCount, 1);
  assert.equal(one.windowSize, 1);
  assert.equal(one.direction, "insufficient_data");
  assert.equal(one.passRate, 1);
  assert.deepEqual(one.streak, { status: "pass", count: 1 });

  // Improving (including exact +0.02 float boundary 0.10 -> 0.12)
  const improving = analyzeTrends([
    makeEntry({ gateStatus: "fail", compositeScore: 0.1 }),
    makeEntry({ gateStatus: "pass_with_warnings", compositeScore: 0.11 }),
    makeEntry({ gateStatus: "pass", compositeScore: 0.12 })
  ]);
  assert.equal(improving.direction, "improving");
  assert.equal(improving.scoreDeltaWindow, 0.02);
  assert.equal(improving.scoreDeltaLast, 0.01);
  assert.equal(improving.passRate, 0.666667);
  assert.deepEqual(improving.streak, { status: "pass", count: 2 });

  // Regressing (exact -0.02 boundary 0.82 -> 0.80)
  const regressing = analyzeTrends([
    makeEntry({ gateStatus: "pass", compositeScore: 0.82 }),
    makeEntry({ gateStatus: "fail", compositeScore: 0.81 }),
    makeEntry({ gateStatus: "fail", compositeScore: 0.8 })
  ]);
  assert.equal(regressing.direction, "regressing");
  assert.equal(regressing.scoreDeltaWindow, -0.02);
  assert.equal(regressing.scoreDeltaLast, -0.01);
  assert.deepEqual(regressing.streak, { status: "fail", count: 2 });

  // Stable (|delta| < 0.02)
  const stable = analyzeTrends([
    makeEntry({ gateStatus: "pass", compositeScore: 0.8 }),
    makeEntry({ gateStatus: "pass", compositeScore: 0.815 })
  ]);
  assert.equal(stable.direction, "stable");
  assert.equal(stable.scoreDeltaWindow, 0.015);

  // Incomplete latest resets streak to none
  const incomplete = analyzeTrends([
    makeEntry({ gateStatus: "pass", compositeScore: 0.8 }),
    makeEntry({ gateStatus: "incomplete", compositeScore: 0.8 })
  ]);
  assert.equal(incomplete.passRate, 0.5);
  assert.deepEqual(incomplete.streak, { status: "none", count: 0 });

  // Window slicing & clamping (30 entries, window 5 vs window 0 -> 1)
  const thirty = Array.from({ length: 30 }, (_, i) =>
    makeEntry({
      timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      compositeScore: i < 25 ? 0.2 : 0.5 + (i - 25) * 0.1,
      totalDurationMs: 20 + i
    })
  );
  const w5 = analyzeTrends(thirty, { window: 5 });
  assert.equal(w5.runCount, 30);
  assert.equal(w5.windowSize, 5);
  assert.equal(w5.scoreSparkline.length, 5);
  assert.equal(w5.durationSparkline.length, 5);
  assert.equal(w5.scoreDeltaWindow, 0.4);
  assert.equal(w5.direction, "improving");

  const wZero = analyzeTrends(thirty, { window: 0 });
  assert.equal(wZero.windowSize, 1);
  assert.equal(wZero.direction, "insufficient_data");
});

// ---------------------------------------------------------------------------
// 6. Latency Drift Detection (Total & Per-Invariant)
// ---------------------------------------------------------------------------

test("analyzeTrends detects total and per-invariant latency drift with noise-floor discipline", () => {
  // < 4 runs never triggers regression
  const tooFew = analyzeTrends([
    makeEntry({ totalDurationMs: 20 }),
    makeEntry({ totalDurationMs: 200 }),
    makeEntry({ totalDurationMs: 300 })
  ]);
  assert.equal(tooFew.latencyDrift.regressed, false);
  assert.deepEqual(tooFew.latencyDrift.slowestInvariants, []);

  // >= 4 runs with clear total + per-invariant regression and deterministic tie-break
  const makeRun = (total: number, samples: TrendInvariantSample[]) =>
    makeEntry({ totalDurationMs: total, visibleInvariants: samples });

  const drifted = analyzeTrends([
    makeRun(100, [
      { id: "inv-beta", status: "pass", durationMs: 20 },
      { id: "inv-alpha", status: "pass", durationMs: 20 },
      { id: "inv-worst", status: "pass", durationMs: 10 },
      { id: "inv-steady", status: "pass", durationMs: 50 },
      { id: "inv-faster", status: "pass", durationMs: 40 }
    ]),
    makeRun(120, [
      { id: "inv-beta", status: "pass", durationMs: 30 },
      { id: "inv-alpha", status: "pass", durationMs: 30 },
      { id: "inv-worst", status: "pass", durationMs: 20 },
      { id: "inv-steady", status: "pass", durationMs: 50 },
      { id: "inv-faster", status: "pass", durationMs: 40 }
    ]),
    makeRun(220, [
      { id: "inv-beta", status: "pass", durationMs: 50 },
      { id: "inv-alpha", status: "pass", durationMs: 50 },
      { id: "inv-worst", status: "pass", durationMs: 60 },
      { id: "inv-steady", status: "pass", durationMs: 50 },
      { id: "inv-faster", status: "pass", durationMs: 20 }
    ]),
    makeRun(260, [
      { id: "inv-beta", status: "pass", durationMs: 50 },
      { id: "inv-alpha", status: "pass", durationMs: 50 },
      { id: "inv-worst", status: "pass", durationMs: 90 },
      { id: "inv-steady", status: "pass", durationMs: 50 },
      { id: "inv-faster", status: "pass", durationMs: 20 }
    ])
  ]);

  // Baseline total median = (100+120)/2 = 110; recent total median = (220+260)/2 = 240
  assert.equal(drifted.latencyDrift.regressed, true);
  assert.equal(drifted.latencyDrift.baselineMedianMs, 110);
  assert.equal(drifted.latencyDrift.recentMedianMs, 240);
  assert.equal(drifted.latencyDrift.deltaMs, 130);
  assert.equal(drifted.latencyDrift.ratio, Number((240 / 110).toFixed(4)));

  // Per-invariant drift sorted by ratio desc, then id asc:
  // inv-worst: 15 -> 75 (5x), inv-alpha: 25 -> 50 (2x), inv-beta: 25 -> 50 (2x)
  assert.deepEqual(drifted.latencyDrift.slowestInvariants, [
    { id: "inv-worst", baselineMedianMs: 15, recentMedianMs: 75, ratio: 5 },
    { id: "inv-alpha", baselineMedianMs: 25, recentMedianMs: 50, ratio: 2 },
    { id: "inv-beta", baselineMedianMs: 25, recentMedianMs: 50, ratio: 2 }
  ]);

  // Noise floor: ratio >= 1.5 but delta < 25ms does NOT regress
  const noisy = analyzeTrends([
    makeEntry({ totalDurationMs: 10 }),
    makeEntry({ totalDurationMs: 10 }),
    makeEntry({ totalDurationMs: 20 }),
    makeEntry({ totalDurationMs: 20 })
  ]);
  assert.equal(noisy.latencyDrift.ratio, 2);
  assert.equal(noisy.latencyDrift.deltaMs, 10);
  assert.equal(noisy.latencyDrift.regressed, false);

  // Delta >= 25ms but ratio < 1.5 does NOT regress
  const mild = analyzeTrends([
    makeEntry({ totalDurationMs: 100 }),
    makeEntry({ totalDurationMs: 100 }),
    makeEntry({ totalDurationMs: 140 }),
    makeEntry({ totalDurationMs: 140 })
  ]);
  assert.equal(mild.latencyDrift.ratio, 1.4);
  assert.equal(mild.latencyDrift.deltaMs, 40);
  assert.equal(mild.latencyDrift.regressed, false);

  // Zero baseline with >= 25ms recent stays finite (no Infinity/NaN) and flags regression
  const fromZero = analyzeTrends([
    makeEntry({ totalDurationMs: 0 }),
    makeEntry({ totalDurationMs: 0 }),
    makeEntry({ totalDurationMs: 30 }),
    makeEntry({ totalDurationMs: 30 })
  ]);
  assert.equal(fromZero.latencyDrift.regressed, true);
  assert.equal(Number.isFinite(fromZero.latencyDrift.ratio), true);
  assert.equal(fromZero.latencyDrift.deltaMs, 30);

  // Odd window size (5 runs): baseline first 2 [10, 20] (median 15), recent last 3 [100, 120, 110] (median 110)
  const oddWindow = analyzeTrends([
    makeEntry({ totalDurationMs: 10 }),
    makeEntry({ totalDurationMs: 20 }),
    makeEntry({ totalDurationMs: 100 }),
    makeEntry({ totalDurationMs: 120 }),
    makeEntry({ totalDurationMs: 110 })
  ]);
  assert.equal(oddWindow.latencyDrift.baselineMedianMs, 15);
  assert.equal(oddWindow.latencyDrift.recentMedianMs, 110);
  assert.equal(oddWindow.latencyDrift.deltaMs, 95);
  assert.equal(oddWindow.latencyDrift.regressed, true);
});

// ---------------------------------------------------------------------------
// 7. Chronic Hotspot Ranking & Summary Brief Cap
// ---------------------------------------------------------------------------

test("analyzeTrends ranks chronic failure and flaky hotspots deterministically and enforces caps", () => {
  const mk = (samples: TrendInvariantSample[], gateStatus: GateStatus = "fail") =>
    makeEntry({ gateStatus, visibleInvariants: samples });

  const entries: TrendEntry[] = [
    mk([
      { id: "stable-ok", status: "pass", durationMs: 10 },
      { id: "flaky-top", status: "pass", durationMs: 10 },
      { id: "warn-flipper", status: "pass", durationMs: 10 },
      { id: "chronic-z", status: "fail", durationMs: 20 },
      { id: "chronic-a", status: "fail", durationMs: 30 },
      { id: "error-once", status: "pass", durationMs: 15 }
    ]),
    mk([
      { id: "stable-ok", status: "pass", durationMs: 10 },
      { id: "flaky-top", status: "fail", durationMs: 30 },
      { id: "warn-flipper", status: "warn", durationMs: 20 },
      { id: "chronic-z", status: "fail", durationMs: 20 },
      { id: "chronic-a", status: "fail", durationMs: 30 },
      { id: "error-once", status: "error", durationMs: 25 }
    ]),
    mk([
      { id: "stable-ok", status: "pass", durationMs: 10 },
      { id: "flaky-top", status: "pass", durationMs: 20 },
      { id: "warn-flipper", status: "pass", durationMs: 15 },
      { id: "chronic-z", status: "fail", durationMs: 20 },
      { id: "chronic-a", status: "fail", durationMs: 30 },
      { id: "error-once", status: "error", durationMs: 20 }
    ]),
    mk([
      { id: "stable-ok", status: "pass", durationMs: 10 },
      { id: "flaky-top", status: "fail", durationMs: 20 },
      { id: "warn-flipper", status: "pass", durationMs: 15 },
      { id: "chronic-z", status: "fail", durationMs: 20 },
      { id: "chronic-a", status: "fail", durationMs: 30 },
      { id: "error-once", status: "error", durationMs: 20 }
    ])
  ];

  const report = analyzeTrends(entries);
  assert.deepEqual(
    report.hotspots.map((h) => h.id),
    [
      "flaky-top", // flips: 3, failures: 2
      "warn-flipper", // flips: 2, failures: 0 (pass->warn->pass)
      "error-once", // flips: 1, failures: 3
      "chronic-a", // flips: 0, failures: 4, failRate: 1, id asc tiebreak
      "chronic-z" // flips: 0, failures: 4, failRate: 1
    ]
  );

  assert.deepEqual(report.hotspots[0], {
    id: "flaky-top",
    runs: 4,
    failures: 2,
    failRate: 0.5,
    flips: 3,
    lastStatus: "fail",
    avgDurationMs: 20
  });
  assert.equal(report.hotspots[1].failures, 0);
  assert.equal(report.hotspots[1].flips, 2);
  assert.equal(report.hotspots[1].lastStatus, "pass");

  // maxHotspots cap
  assert.equal(analyzeTrends(entries, { maxHotspots: 2 }).hotspots.length, 2);
  assert.deepEqual(analyzeTrends(entries, { maxHotspots: 0 }).hotspots, []);

  // Tie-break on failRate desc when flips and failures are equal (1 fail in 2 runs = 0.5 > 1 fail in 4 runs = 0.25)
  const rateTie = analyzeTrends([
    mk([{ id: "low-rate", status: "fail", durationMs: 10 }]),
    mk([{ id: "low-rate", status: "skipped", durationMs: 10 }]),
    mk([
      { id: "low-rate", status: "skipped", durationMs: 10 },
      { id: "high-rate", status: "fail", durationMs: 10 }
    ]),
    mk([
      { id: "low-rate", status: "skipped", durationMs: 10 },
      { id: "high-rate", status: "skipped", durationMs: 10 }
    ])
  ]);
  assert.deepEqual(
    rateTie.hotspots.map((h) => ({ id: h.id, flips: h.flips, failures: h.failures, failRate: h.failRate })),
    [
      { id: "high-rate", flips: 0, failures: 1, failRate: 0.5 },
      { id: "low-rate", flips: 0, failures: 1, failRate: 0.25 }
    ]
  );
});

test("buildTrendEntry handles malformed reports and hostile proxies without throwing", () => {
  const malformed = buildTrendEntry({
    timestamp: "",
    compositeScore: Number.NaN,
    results: [
      null as unknown as InvariantResult,
      { id: "fallback-hard", type: "command", severity: "hard", status: "pass", score: 1, durationMs: Number.POSITIVE_INFINITY },
      { id: "fallback-soft", type: "image_perceptual", severity: "soft", status: "fail", score: 0, durationMs: 12 }
    ]
  } as unknown as ParityReport);
  assert.ok(malformed.timestamp.length > 0);
  assert.equal(malformed.compositeScore, 0);
  assert.equal(malformed.hardPassed, 1);
  assert.equal(malformed.hardTotal, 1);
  assert.equal(malformed.hardParity, 1);
  assert.equal(malformed.softPassed, 0);
  assert.equal(malformed.softTotal, 1);
  assert.equal(malformed.totalDurationMs, 12);

  const proxyEntry = buildTrendEntry(makeAllTrapProxy({} as ParityReport));
  assert.equal(proxyEntry.gateStatus, "fail");
  assert.equal(proxyEntry.compositeScore, 0);
  assert.deepEqual(proxyEntry.visibleInvariants, []);
});

test("analyzeTrends strictly caps summaryBrief length and scrubs sensitive content", () => {
  const sec = makeSyntheticSecrets();
  const manySamples: TrendInvariantSample[] = Array.from({ length: 25 }, (_, i) => ({
    id: `very-long-hotspot-invariant-identifier-number-${String(i).padStart(2, "0")}-${sec.stripe}`,
    status: i % 2 === 0 ? "fail" : "pass",
    durationMs: 20 + i
  }));
  const entries = [
    makeEntry({ compositeScore: 0.4, totalDurationMs: 50, visibleInvariants: manySamples }),
    makeEntry({
      compositeScore: 0.5,
      totalDurationMs: 120,
      visibleInvariants: manySamples.map((s) => ({ ...s, status: "fail" }))
    })
  ];

  const defReport = analyzeTrends(entries, { maxHotspots: 25 });
  assert.ok(defReport.summaryBrief.length <= DEFAULT_MAX_TREND_BRIEF_CHARS);
  assert.ok(!defReport.summaryBrief.includes(sec.stripe));

  for (const cap of [250, 80, 10, 3, 1]) {
    const capped = analyzeTrends(entries, { maxHotspots: 25, maxBriefChars: cap });
    assert.ok(
      capped.summaryBrief.length <= cap,
      `summaryBrief (${capped.summaryBrief.length}) exceeded cap ${cap}`
    );
    assert.ok(!capped.summaryBrief.includes(sec.stripe));
  }
});

// ---------------------------------------------------------------------------
// 8. Pretty Formatting (Color vs No-Color, Sanitization, Hostile Inputs)
// ---------------------------------------------------------------------------

test("formatPrettyTrends renders crisp dashboard with zero ANSI by default, optional color, and full sanitization", () => {
  const emptyPretty = formatPrettyTrends(analyzeTrends([]));
  assert.ok(!emptyPretty.includes("\x1b"));
  assert.match(emptyPretty, /\[TRENDS\]/);
  assert.match(emptyPretty, /No verification runs recorded yet/);

  const report = analyzeTrends([
    makeEntry({
      gateStatus: "fail",
      compositeScore: 0.5,
      totalDurationMs: 40,
      gitSha: "1111111",
      mode: "verify",
      visibleInvariants: [{ id: "api-users", status: "fail", durationMs: 20 }]
    }),
    makeEntry({
      gateStatus: "pass",
      compositeScore: 0.7,
      totalDurationMs: 40,
      gitSha: "2222222",
      mode: "verify",
      visibleInvariants: [{ id: "api-users", status: "pass", durationMs: 20 }]
    }),
    makeEntry({
      gateStatus: "pass",
      compositeScore: 0.85,
      totalDurationMs: 120,
      gitSha: "3333333",
      mode: "verify",
      visibleInvariants: [{ id: "api-users", status: "fail", durationMs: 80 }]
    }),
    makeEntry({
      gateStatus: "pass",
      compositeScore: 0.95,
      totalDurationMs: 140,
      gitSha: "4444444",
      mode: "verify",
      visibleInvariants: [{ id: "api-users", status: "pass", durationMs: 100 }]
    })
  ]);

  const plain = formatPrettyTrends(report);
  assert.ok(!plain.includes("\x1b"), "default pretty output must contain zero ANSI escape codes");
  assert.match(plain, /\[TRENDS\] 4 runs \| direction: IMPROVING/);
  assert.match(plain, /Pass rate: 75\.0% \| Streak: 3 pass/);
  assert.match(plain, /Score sparkline:/);
  assert.match(plain, /Latency sparkline:/);
  assert.match(plain, /Latency drift: REGRESSED/);
  assert.match(plain, /Slowest drifting invariants:/);
  assert.match(plain, /api-users/);
  assert.match(plain, /\[FLAKY\] api-users/);

  const colored = formatPrettyTrends(report, { color: true });
  assert.ok(colored.includes("\x1b["), "color: true must include ANSI styling");
  assert.ok(colored.includes("\x1b[0m"), "color: true must reset ANSI codes");

  // Direct hostile handcrafted TrendReport is sanitized and hostile Proxy never throws
  const sec = makeSyntheticSecrets();
  const hostileReport: TrendReport = {
    ...report,
    latest: {
      ...report.latest!,
      gitSha: `\x1b[31msha\u202e ${sec.github}`,
      mode: `${sec.urlCred}`
    },
    hotspots: [
      {
        id: `\x1b]8;;https://evil.test\x07\x9b31mhot-${sec.stripe}`,
        runs: 2,
        failures: 1,
        failRate: 0.5,
        flips: 1,
        lastStatus: "fail",
        avgDurationMs: 15
      }
    ]
  };
  const sanitizedPlain = formatPrettyTrends(hostileReport, { color: false });
  assert.ok(!sanitizedPlain.includes("\x1b"));
  assert.ok(!sanitizedPlain.includes("\x9b"));
  assert.ok(!sanitizedPlain.includes("\u202e"));
  assert.ok(!sanitizedPlain.includes(sec.stripe));
  assert.ok(!sanitizedPlain.includes(sec.github));
  assert.ok(!sanitizedPlain.includes(sec.urlPass));

  const proxyOut = formatPrettyTrends(makeAllTrapProxy({} as TrendReport));
  assert.match(proxyOut, /\[TRENDS\]/);

  // Chronic hotspot + OK drift + window < runCount + holdoutCount summary
  const chronicEntries = Array.from({ length: 6 }, () =>
    makeEntry({
      gateStatus: "fail",
      compositeScore: 0.5,
      totalDurationMs: 50,
      holdoutCount: 2,
      visibleInvariants: [{ id: "always-broken", status: "fail", durationMs: 50 }]
    })
  );
  const chronicPretty = formatPrettyTrends(analyzeTrends(chronicEntries, { window: 4 }));
  assert.ok(!chronicPretty.includes("\x1b"));
  assert.match(chronicPretty, /4 window \/ 6 total/);
  assert.match(chronicPretty, /holdouts 2/);
  assert.match(chronicPretty, /Latency drift: OK/);
  assert.match(chronicPretty, /\[CHRONIC\] always-broken/);
});
