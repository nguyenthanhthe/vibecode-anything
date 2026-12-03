import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLI = path.resolve("dist/cli.js");

test("init creates .vibecode/contract.json and verify passes against self", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-test-"));
  try {
    const initRes = spawnSync(process.execPath, [CLI, "init", "--domain", "cli", "--source", "self"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ".vibecode", "contract.json")));

    const verifyRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout);
    assert.equal(report.passed, 1);
    assert.equal(report.parity, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("doctor, watch --help/missing-target, and verify --slice update status cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-v03-"));
  try {
    const docRes = spawnSync(process.execPath, [CLI, "doctor"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
    const docReport = JSON.parse(docRes.stdout) as {
      ok: boolean;
      command: string;
      summary: { total: number; requiredFailed: number };
      checks: Array<{ id: string }>;
    };
    assert.equal(docReport.ok, true);
    assert.equal(docReport.command, "doctor");
    assert.equal(docReport.summary.total, 7);
    assert.equal(docReport.summary.requiredFailed, 0);
    assert.equal(docReport.checks.length, 7);

    const watchHelp = spawnSync(process.execPath, [CLI, "watch", "--help"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(watchHelp.status, 0, watchHelp.stderr);
    assert.match(watchHelp.stdout, /vibecode-anything v0\.3\.0/);
    assert.match(watchHelp.stdout, /watch --target/);

    const watchNoTarget = spawnSync(process.execPath, [CLI, "watch"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(watchNoTarget.status, 2);
    assert.match(watchNoTarget.stderr, /TARGET_MISSING/);

    const initRes = spawnSync(process.execPath, [CLI, "init", "--domain", "cli", "--source", "self"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(initRes.status, 0, initRes.stderr);

    const sliceVerify = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`, "--slice", "cli-core"],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.equal(sliceVerify.status, 0, sliceVerify.stdout + sliceVerify.stderr);
    const sliceReport = JSON.parse(sliceVerify.stdout) as {
      passed: number;
      slices?: { total: number; passed: number; nextSlice: string | null };
    };
    assert.equal(sliceReport.passed, 1);
    assert.ok(sliceReport.slices && sliceReport.slices.passed === 1 && sliceReport.slices.nextSlice === null);

    const statusRes = spawnSync(process.execPath, [CLI, "status"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const status = JSON.parse(statusRes.stdout) as {
      contract: { slices?: { total: number; passed: number } };
    };
    assert.ok(status.contract.slices && status.contract.slices.total === 1 && status.contract.slices.passed === 1);

    const badSlice = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`, "--slice", "nonexistent"],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.equal(badSlice.status, 2);
    assert.match(badSlice.stderr, /NOT_FOUND/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
