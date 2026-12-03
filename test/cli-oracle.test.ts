import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { verifyInvariant } from "../dist/oracles/cli.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

const CLI = path.resolve("dist/cli.js");

interface ProbeReport {
  parity: number;
  gate: { status: string; exitCode: number };
  hard: { parity: number };
  passed: number;
  total: number;
  results: Array<{
    id: string;
    status: string;
    diff: { goldenStdout?: { identical: boolean; unified: string } };
    failures: string[];
  }>;
}

function writeFixture(file: string, { broken = false }: { broken?: boolean } = {}) {
  const jsonPayload = broken
    ? `{ ok: false, items: [{ id: 2, name: "b" }] }`
    : `{ ok: true, items: [{ id: 1, name: "a" }] }`;
  const unknownExit = broken ? 7 : 2;
  const body = `import fs from "node:fs";
const a = process.argv.slice(2);
if (a.includes("--help") || a.includes("-h")) {
  fs.writeFileSync("probe-marker.txt", "probe");
  console.log("Usage: fixture <command> [options]\\n\\nCommands:\\n  add      Add two numbers\\n  json     Print JSON\\n  help     Show help\\n");
} else if (a[0] === "json") {
  console.log(JSON.stringify(${jsonPayload}));
} else if (a[0] === "add") {
  console.log(JSON.stringify({ sum: 3 }));
} else if (a.includes("--version")) {
  console.log("fixture 1.2.3");
} else if (a[0] === "--__vibecode_unknown_flag__") {
  console.error("Unknown flag");
  process.exit(${unknownExit});
} else {
  console.log("fixture ready");
}
`;
  fs.writeFileSync(file, body, "utf8");
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
}

test("M1: auto-probing discovers help/subcommands/negative flag in a temp sandbox", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m1-ingest-"));
  try {
    const ref = path.join(tmpDir, "ref-cli.mjs");
    writeFixture(ref);
    const source = `"${process.execPath}" "${ref}"`;
    const res = runCli(["ingest", "--domain", "cli", "--source", source, "--name", "fixture", "--probe", "json"], tmpDir);
    assert.equal(res.status, 0, res.stderr + res.stdout);

    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.domain, "cli");
    assert.ok(summary.invariants >= 6, `expected several probes, got ${summary.invariants}`);

    const contractPath = path.join(tmpDir, ".vibecode", "contract.json");
    assert.ok(fs.existsSync(contractPath));
    const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
    assert.equal(contract.schemaVersion, "0.2.0");
    const ids = contract.invariants.map((i) => i.id);
    assert.ok(ids.includes("inv-cli-help"));
    assert.ok(ids.includes("inv-cli-add-help"));
    assert.ok(ids.includes("inv-cli-json-help"));
    assert.ok(ids.includes("inv-cli-json"));
    assert.ok(ids.includes("inv-cli-vibecode-unknown-flag"));

    const negative = contract.invariants.find((i) => i.id === "inv-cli-vibecode-unknown-flag")!;
    assert.equal(negative.expected.exitCode, 2);

    const jsonInv = contract.invariants.find((i) => i.id === "inv-cli-json")!;
    assert.equal(jsonInv.expected.jsonSchema!.type, "object");
    assert.deepEqual(jsonInv.expected.jsonSchema!.required, ["ok", "items"]);

    // Probes must not write into the real workspace.
    assert.equal(fs.existsSync(path.join(tmpDir, "probe-marker.txt")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1: matching clone passes differential oracle across args/stdin/stderr/JSON schema", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m1-clone-"));
  try {
    const ref = path.join(tmpDir, "ref-cli.mjs");
    const clone = path.join(tmpDir, "clone-cli.mjs");
    writeFixture(ref);
    writeFixture(clone);
    const source = `"${process.execPath}" "${ref}"`;
    const ingestRes = runCli(["ingest", "--domain", "cli", "--source", source, "--name", "fixture", "--probe", "json"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr);

    const verifyRes = runCli(["verify", "--target", `"${process.execPath}" "${clone}"`], tmpDir);
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout) as ProbeReport;
    assert.equal(report.parity, 1);
    assert.equal(report.gate.status, "pass");
    assert.equal(report.gate.exitCode, 0);
    assert.equal(report.hard.parity, 1);
    assert.equal(report.passed, report.total);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1: broken clone fails with exit-code mismatch, JSON diff, and unified line diff", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m1-broken-"));
  try {
    const ref = path.join(tmpDir, "ref-cli.mjs");
    const broken = path.join(tmpDir, "broken-cli.mjs");
    writeFixture(ref);
    writeFixture(broken, { broken: true });
    const source = `"${process.execPath}" "${ref}"`;
    const ingestRes = runCli(["ingest", "--domain", "cli", "--source", source, "--name", "fixture", "--probe", "json"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr);

    const verifyRes = runCli(["verify", "--target", `"${process.execPath}" "${broken}"`], tmpDir);
    assert.equal(verifyRes.status, 1, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout) as ProbeReport;
    assert.equal(report.gate.status, "fail");
    assert.equal(report.gate.exitCode, 1);
    assert.ok(report.hard.parity < 1);

    const jsonResult = report.results.find((r) => r.id === "inv-cli-json")!;
    assert.equal(jsonResult.status, "fail");
    assert.ok(jsonResult.diff.goldenStdout);
    assert.equal(jsonResult.diff.goldenStdout.identical, false);
    assert.match(jsonResult.diff.goldenStdout.unified, /-[^\n]*"ok":true/);
    assert.match(jsonResult.diff.goldenStdout.unified, /\+[^\n]*"ok":false/);

    const negResult = report.results.find((r) => r.id === "inv-cli-vibecode-unknown-flag")!;
    assert.equal(negResult.status, "fail");
    assert.ok(negResult.failures.some((f) => f.includes("exitCode expected [2], got 7")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1: output normalizers prevent CRLF/ANSI/timestamp false failures", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m1-norm-"));
  try {
    const script = path.join(tmpDir, "noisy.mjs");
    fs.writeFileSync(
      script,
      `process.stdout.write("\\u001b[32mline 1\\u001b[0m\\r\\nline 2 at 2026-12-03T10:11:12.000Z\\r\\n");\n`,
      "utf8"
    );
    const invariant = {
      id: "inv-normalized",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "normalized output",
      input: { args: [] },
      expected: {
        exitCode: 0,
        goldenStdout: "line 1\nline 2 at <TS>",
        normalize: ["crlf", "ansi", "timestamps"]
      },
      tolerance: {}
    } as unknown as Invariant;
    const result = await verifyInvariant(invariant, {
      target: `"${process.execPath}" "${script}"`,
      cwd: tmpDir
    });
    assert.equal(result.status, "pass", JSON.stringify(result.failures));
    assert.equal(result.score, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1 regression: relative --source path, --name, --probe \"--version\", duplicate args w/ different stdin, and non-JSON goldenStdout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m1-reg-"));
  try {
    const ref = path.join(tmpDir, "ref-cli.mjs");
    writeFixture(ref);
    const csvRef = path.join(tmpDir, "csv.mjs");
    fs.writeFileSync(
      csvRef,
      `import fs from "node:fs";
const a = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
if (a.includes("--help") || a.includes("-h")) { console.log("Usage: csv\\nCommands:\\n  filter  Filter rows\\n"); process.exit(0); }
if (a[0] === "filter") { console.log(stdin.split("\\n").filter(l => l.includes("done")).join("\\n")); process.exit(0); }
if (a[0] === "json") {
  if (!stdin.trim()) { console.error("json: expected stdin"); process.exit(2); }
  console.log(JSON.stringify({ rows: stdin.trim().split("\\n").length }));
  process.exit(0);
}
process.exit(1);
`,
      "utf8"
    );

    // 1) Relative script path + --name + --probe "--version"
    const r1 = runCli(["ingest", "--domain", "cli", "--source", "node ./ref-cli.mjs", "--name", "custom-app", "--probe", "--version", "--force"], tmpDir);
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    const sum1 = JSON.parse(r1.stdout);
    assert.equal(sum1.ok, true);
    const c1 = JSON.parse(fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8")) as ContractV02;
    assert.equal(c1.target.name, "custom-app");
    assert.equal(c1.invariants.find((i) => i.id === "inv-cli-help")?.expected?.exitCode, 0);
    assert.ok(c1.invariants.some((i) => i.id === "inv-cli-add-help"));
    assert.equal(fs.existsSync(path.join(tmpDir, "probe-marker.txt")), false);

    // 2) Duplicate args with different stdin + non-JSON explicit goldenStdout + explicit stderrContains
    const { ingest } = await import("../dist/ingestors/index.js");
    const ing = await ingest({
      domain: "cli",
      source: `"${process.execPath}" "./csv.mjs"`,
      cwd: tmpDir,
      probes: [
        { name: "filter-done", args: ["filter"], stdin: "1,done\n2,todo\n" },
        { name: "json-stdin", args: ["json"], stdin: "a\nb\n" },
        { name: "json-empty", args: ["json"] }
      ]
    });
    const jsonProbes = ing.invariants.filter((i) => i.input.args![0] === "json" && i.input.args!.length === 1);
    assert.equal(jsonProbes.length, 2);
    assert.notEqual(jsonProbes[0].id, jsonProbes[1].id);
    assert.equal(jsonProbes[1].expected.exitCode, 2);
    assert.ok(jsonProbes[1].expected.stderrContains?.includes("json: expected stdin"));

    const filterInv = ing.invariants.find((i) => i.input.args![0] === "filter" && i.input.args!.length === 1)!;
    assert.equal(filterInv.expected.goldenStdout, "1,done\n");

    const alteredCsv = path.join(tmpDir, "csv-broken.mjs");
    fs.writeFileSync(
      alteredCsv,
      `const a = process.argv.slice(2);
if (a[0] === "filter") { console.log("WRONG_ROW"); process.exit(0); }
process.exit(0);`,
      "utf8"
    );
    const failRes = await verifyInvariant(filterInv!, { target: `"${process.execPath}" "${alteredCsv}"`, cwd: tmpDir });
    assert.equal(failRes.status, "fail");
    assert.ok(failRes.diff?.goldenStdout);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
