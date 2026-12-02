import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLI = path.resolve("src/cli.mjs");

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
