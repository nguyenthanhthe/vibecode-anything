import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ingest } from "../dist/ingestors/index.js";
import { verifyContract } from "../dist/oracles/index.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { PACKAGE_VERSION } from "../dist/core/version.js";

/**
 * Minimal core benchmark harness for v0.6.0 agent-first domains.
 */
async function main(): Promise<void> {
  const started = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-"));
  try {
    const cliFile = path.join(tmp, "sample-cli.mjs");
    fs.writeFileSync(
      cliFile,
      `const a = process.argv.slice(2); if (a[0] === "--version") console.log("sample 1.0.0"); else console.log("Usage: sample [--version] " + a.join(" "));\n`,
      "utf8"
    );
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(cliFile)}`;
    const ing = await ingest({ domain: "cli", source: cmd, probes: [["hello"]], cwd: tmp });
    const contract = makeDefaultContract({ name: "bench-cli", domain: "cli", source: cmd });
    contract.invariants = ing.invariants;
    const report = await verifyContract(contract, { target: cmd, cwd: tmp, skipWorkspaceHoldouts: true });
    process.stdout.write(
      JSON.stringify({
        ok: report.gate.passed,
        version: PACKAGE_VERSION,
        tasks: [{ id: "01-cli", passed: report.passed, total: report.total, gate: report.gate.status }],
        durationMs: Date.now() - started
      }) + "\n"
    );
    process.exitCode = report.gate.exitCode;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
