import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildWindowsCmdSpawn,
  isWindowsCmdShim,
  quoteWindowsCmdArg,
  runCommand
} from "../dist/core/exec.js";
import {
  DETERMINISTIC_CLI_ENV,
  MAX_SNAPSHOT_FILE_BYTES,
  MAX_SNAPSHOT_PREVIEW_CHARS,
  diffFsSnapshots,
  runSandboxedCommand,
  sha256Text,
  takeFsSnapshot,
  verifyFsEffects
} from "../dist/core/fs-snapshot.js";
import { ingest as ingestCli } from "../dist/ingestors/cli.js";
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

test("WS-2B: deterministic env (TZ=UTC, LC_ALL=C), options.env propagation, and candidateOutputHash", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2b-env-"));
  try {
    const cliScript = path.join(tmpDir, "env-cli.mjs");
    fs.writeFileSync(
      cliScript,
      `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: env-cli [options]\\n");
  process.exit(0);
}
if (args.includes("--version")) {
  console.log("env-cli 1.0.0");
  process.exit(0);
}
if (args[0] === "env") {
  console.log(JSON.stringify({
    tz: process.env.TZ ?? null,
    lcAll: process.env.LC_ALL ?? null,
    custom: process.env.MY_CUSTOM_ENV ?? null,
    override: process.env.MY_OVERRIDE ?? null,
    noColor: process.env.NO_COLOR ?? null
  }));
  process.exit(0);
}
process.exit(2);
`,
      "utf8"
    );

    const ing = await ingestCli({
      domain: "cli",
      source: "node ./env-cli.mjs",
      cwd: tmpDir,
      env: { MY_CUSTOM_ENV: "alpha", MY_OVERRIDE: "from-options" },
      probes: [
        { name: "env-default", args: ["env"] },
        { name: "env-override", args: ["env"], env: { MY_OVERRIDE: "from-probe" } }
      ]
    });

    const envDefaultInv = ing.invariants.find((i) => i.id === "inv-cli-env");
    const envOverrideInv = ing.invariants.find((i) => i.id === "inv-cli-env-env-override");
    assert.ok(envDefaultInv);
    assert.ok(envOverrideInv);

    assert.equal(envDefaultInv.input.env?.NO_COLOR, "1");
    assert.equal(envDefaultInv.input.env?.MY_CUSTOM_ENV, "alpha");
    assert.equal(envDefaultInv.input.env?.MY_OVERRIDE, "from-options");
    assert.equal(envOverrideInv.input.env?.MY_OVERRIDE, "from-probe");

    const parsedDefault = JSON.parse(envDefaultInv.expected.goldenStdout ?? "") as Record<string, string | null>;
    assert.equal(parsedDefault.tz, DETERMINISTIC_CLI_ENV.TZ);
    assert.equal(parsedDefault.lcAll, DETERMINISTIC_CLI_ENV.LC_ALL);
    assert.equal(parsedDefault.custom, "alpha");
    assert.equal(parsedDefault.override, "from-options");
    assert.equal(parsedDefault.noColor, "1");

    const parsedOverride = JSON.parse(envOverrideInv.expected.goldenStdout ?? "") as Record<string, string | null>;
    assert.equal(parsedOverride.override, "from-probe");

    // Verify still pins TZ=UTC and LC_ALL=C even if input.env does not explicitly contain them.
    const verifyRes = await verifyInvariant(envDefaultInv, {
      target: "node ./env-cli.mjs",
      cwd: tmpDir
    });
    assert.equal(verifyRes.status, "pass", JSON.stringify(verifyRes.failures));
    assert.equal(
      verifyRes.metrics?.candidateOutputHash,
      sha256Text(JSON.stringify({ exitCode: 0, stdout: (envDefaultInv.expected.goldenStdout ?? "").replace(/\r\n/g, "\n"), stderr: "" }))
    );

    // Explicit input.env override for a custom var propagates during verification.
    const verifyOverrideRes = await verifyInvariant(envOverrideInv, {
      target: "node ./env-cli.mjs",
      cwd: tmpDir
    });
    assert.equal(verifyOverrideRes.status, "pass", JSON.stringify(verifyOverrideRes.failures));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WS-2B: takeFsSnapshot ignores .git/node_modules, enforces 256KB/4096 caps, and diffFsSnapshots/verifyFsEffects detect diffs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2b-snap-"));
  try {
    fs.mkdirSync(path.join(tmpDir, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");

    fs.writeFileSync(path.join(tmpDir, "a.txt"), "hello\n", "utf8");
    fs.mkdirSync(path.join(tmpDir, "sub"), { recursive: true });
    const longText = "x".repeat(MAX_SNAPSHOT_PREVIEW_CHARS + 904);
    fs.writeFileSync(path.join(tmpDir, "sub", "b.txt"), longText, "utf8");
    fs.mkdirSync(path.join(tmpDir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "bin", "data.bin"), Buffer.from([1, 2, 0, 3, 4]));
    fs.mkdirSync(path.join(tmpDir, "big"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "big", "huge.bin"), Buffer.alloc(MAX_SNAPSHOT_FILE_BYTES + 1, 0x41));

    const before = takeFsSnapshot(tmpDir);
    assert.deepEqual([...before.keys()], ["a.txt", "big/huge.bin", "bin/data.bin", "sub/b.txt"]);

    const smallFile = before.get("a.txt")!;
    assert.equal(smallFile.size, 6);
    assert.equal(smallFile.sha256, sha256Text("hello\n"));
    assert.equal(smallFile.preview, "hello\n");

    const cappedPreviewFile = before.get("sub/b.txt")!;
    assert.equal(cappedPreviewFile.size, longText.length);
    assert.equal(cappedPreviewFile.sha256, sha256Text(longText));
    assert.equal(cappedPreviewFile.preview?.length, MAX_SNAPSHOT_PREVIEW_CHARS);

    const binaryFile = before.get("bin/data.bin")!;
    assert.equal(binaryFile.size, 5);
    assert.ok(binaryFile.sha256);
    assert.equal(binaryFile.preview, undefined);

    const oversizedFile = before.get("big/huge.bin")!;
    assert.equal(oversizedFile.size, MAX_SNAPSHOT_FILE_BYTES + 1);
    assert.equal(oversizedFile.sha256, undefined);
    assert.equal(oversizedFile.preview, undefined);

    // Mutate workspace: modify a.txt, delete sub/b.txt, create new/c.txt
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "world\n", "utf8");
    fs.rmSync(path.join(tmpDir, "sub", "b.txt"));
    fs.mkdirSync(path.join(tmpDir, "new"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "new", "c.txt"), "created\n", "utf8");

    const after = takeFsSnapshot(tmpDir);
    const effects = diffFsSnapshots(before, after);
    assert.deepEqual(
      effects.map((e) => ({ path: e.path, status: e.status })),
      [
        { path: "a.txt", status: "modified" },
        { path: "new/c.txt", status: "created" },
        { path: "sub/b.txt", status: "deleted" }
      ]
    );

    const okCheck = verifyFsEffects(effects, effects);
    assert.deepEqual(okCheck, { failures: [], diffs: [] });

    const mismatchCheck = verifyFsEffects(
      effects,
      [
        {
          path: "a.txt",
          status: "modified",
          sha256: sha256Text("different\n"),
          size: 10,
          preview: "different\n"
        },
        {
          path: "new/c.txt",
          status: "deleted"
        },
        {
          path: "extra.txt",
          status: "created",
          sha256: sha256Text("extra"),
          size: 5,
          preview: "extra"
        }
      ]
    );
    assert.ok(mismatchCheck.failures.some((f) => f.includes("a.txt: sha256 mismatch")));
    assert.ok(mismatchCheck.failures.some((f) => f.includes("a.txt: size mismatch")));
    assert.ok(mismatchCheck.failures.some((f) => f.includes("new/c.txt: expected status created, got deleted")));
    assert.ok(mismatchCheck.failures.some((f) => f.includes("sub/b.txt: expected deleted, got none")));
    assert.ok(mismatchCheck.failures.some((f) => f.includes("extra.txt: unexpected created")));

    const aDiff = mismatchCheck.diffs.find((d) => d.path === "a.txt") as Record<string, unknown> | undefined;
    assert.ok(aDiff);
    assert.match(String(aDiff.unified), /-world/);
    assert.match(String(aDiff.unified), /\+different/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WS-2B: fsDiff ingest + verify catches content/missing/extra file mutations and leaves zero temp dirs", async () => {
  const origTmpDir = os.tmpdir();
  const prevTmpEnv = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP
  };
  const isolatedTmpRoot = fs.mkdtempSync(path.join(origTmpDir, "vibecode-ws2b-tmproot-"));
  const tmpDir = fs.mkdtempSync(path.join(origTmpDir, "vibecode-ws2b-fsdiff-"));
  const listFsTempDirs = (): string[] =>
    fs
      .readdirSync(isolatedTmpRoot)
      .filter((d) => d.startsWith("vibecode-cli-fs-") || d.startsWith("vibecode-verify-fs-"));

  try {
    process.env.TMPDIR = isolatedTmpRoot;
    process.env.TEMP = isolatedTmpRoot;
    process.env.TMP = isolatedTmpRoot;
    assert.equal(path.resolve(os.tmpdir()), path.resolve(isolatedTmpRoot));
    const writeGenCli = (
      filePath: string,
      mode: "match" | "mutate" | "missing" | "extra"
    ): void => {
      const writeReport =
        mode === "missing"
          ? ""
          : mode === "mutate"
            ? `fs.mkdirSync("out", { recursive: true });
fs.writeFileSync("out/report.txt", "alpha\\nBETA_CHANGED\\ngamma\\n", "utf8");`
            : `fs.mkdirSync("out", { recursive: true });
fs.writeFileSync("out/report.txt", "alpha\\nbeta\\ngamma\\n", "utf8");`;
      const writeExtra =
        mode === "extra"
          ? `fs.writeFileSync("extra.tmp", "surprise", "utf8");`
          : "";
      fs.writeFileSync(
        filePath,
        `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: gen <command>\\n\\nCommands:\\n  build  Build outputs\\n");
  process.exit(0);
}
if (args.includes("--version")) {
  console.log("gen 1.0.0");
  process.exit(0);
}
if (args[0] === "build") {
  ${writeReport}
  fs.writeFileSync("summary.json", JSON.stringify({ status: "ok", count: 3 }), "utf8");
  ${writeExtra}
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
console.error("unknown command");
process.exit(2);
`,
        "utf8"
      );
    };

    const refPath = path.join(tmpDir, "gen-ref.mjs");
    const matchPath = path.join(tmpDir, "gen-match.mjs");
    const mutatePath = path.join(tmpDir, "gen-mutate.mjs");
    const missingPath = path.join(tmpDir, "gen-missing.mjs");
    const extraPath = path.join(tmpDir, "gen-extra.mjs");

    writeGenCli(refPath, "match");
    writeGenCli(matchPath, "match");
    writeGenCli(mutatePath, "mutate");
    writeGenCli(missingPath, "missing");
    writeGenCli(extraPath, "extra");

    const ing = await ingestCli({
      domain: "cli",
      source: "node ./gen-ref.mjs",
      cwd: tmpDir,
      fsDiff: true,
      probes: [{ name: "build", args: ["build"] }]
    });

    // Reference probe must not pollute tmpDir or leak vibecode-cli-fs-* dirs.
    assert.equal(fs.existsSync(path.join(tmpDir, "out")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "summary.json")), false);
    assert.deepEqual(listFsTempDirs(), []);

    const buildInv = ing.invariants.find((i) => i.id === "inv-cli-build");
    assert.ok(buildInv);
    assert.equal(buildInv.input.fsDiff, true);
    assert.deepEqual(
      buildInv.expected.fsEffects?.map((e) => ({ path: e.path, status: e.status })),
      [
        { path: "out/report.txt", status: "created" },
        { path: "summary.json", status: "created" }
      ]
    );

    const passRes = await verifyInvariant(buildInv, { target: "node ./gen-match.mjs", cwd: tmpDir });
    assert.equal(passRes.status, "pass", JSON.stringify(passRes.failures));
    assert.equal(passRes.score, 1);

    const mutateRes = await verifyInvariant(buildInv, { target: "node ./gen-mutate.mjs", cwd: tmpDir });
    assert.equal(mutateRes.status, "fail");
    assert.ok(mutateRes.failures?.some((f) => f.includes("out/report.txt") && f.includes("sha256 mismatch")));
    const fsDiffs = mutateRes.diff?.fsEffects as Array<Record<string, unknown>> | undefined;
    assert.ok(Array.isArray(fsDiffs) && fsDiffs.length > 0);
    const reportDiff = fsDiffs.find((d) => d.path === "out/report.txt");
    assert.ok(reportDiff);
    assert.match(String(reportDiff.unified), /-beta/);
    assert.match(String(reportDiff.unified), /\+BETA_CHANGED/);

    const missingRes = await verifyInvariant(buildInv, { target: "node ./gen-missing.mjs", cwd: tmpDir });
    assert.equal(missingRes.status, "fail");
    assert.ok(missingRes.failures?.some((f) => f.includes("out/report.txt: expected created, got none")));

    const extraRes = await verifyInvariant(buildInv, { target: "node ./gen-extra.mjs", cwd: tmpDir });
    assert.equal(extraRes.status, "fail");
    assert.ok(extraRes.failures?.some((f) => f.includes("extra.tmp: unexpected created")));

    assert.deepEqual(listFsTempDirs(), []);
  } finally {
    for (const [key, value] of Object.entries(prevTmpEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(isolatedTmpRoot, { recursive: true, force: true });
  }
});

test("WS-2B: runSandboxedCommand terminates entire child process tree cleanly on timeout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2b-tree-"));
  let grandchildPid: number | null = null;
  try {
    const spawnerPath = path.join(tmpDir, "spawner.mjs");
    const pidFile = path.join(tmpDir, "grandchild.pid");
    fs.writeFileSync(
      spawnerPath,
      `import fs from "node:fs";
import { spawn } from "node:child_process";
const pidFile = process.argv[2];
const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
fs.writeFileSync(pidFile, String(grand.pid), "utf8");
setTimeout(() => {}, 30000);
`,
      "utf8"
    );

    const wallStart = Date.now();
    const res = await runSandboxedCommand(process.execPath, [spawnerPath, pidFile], {
      cwd: tmpDir,
      timeoutMs: 1500
    });
    const elapsed = Date.now() - wallStart;

    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, null);
    assert.ok(elapsed < 8000, `expected prompt tree kill on timeout, took ${elapsed}ms`);

    assert.equal(fs.existsSync(pidFile), true, "spawner should have recorded grandchild PID before timeout");
    grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    let alive = true;
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `grandchild process ${grandchildPid} remained alive after timeout`);
  } finally {
    if (grandchildPid !== null) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Windows .cmd/.bat shim execution quotes paths/empty args cleanly without DEP0190", () => {
  assert.equal(isWindowsCmdShim("tool.cmd", "win32"), true);
  assert.equal(isWindowsCmdShim("TOOL.BAT", "win32"), true);
  assert.equal(isWindowsCmdShim("tool.exe", "win32"), false);
  assert.equal(isWindowsCmdShim("tool.cmd", "linux"), false);

  assert.equal(quoteWindowsCmdArg(""), '""');
  assert.equal(quoteWindowsCmdArg("plain"), "plain");
  assert.equal(quoteWindowsCmdArg("hello world"), '"hello world"');
  assert.equal(quoteWindowsCmdArg("--flag=1"), '"--flag=1"');

  const spec = buildWindowsCmdSpawn("C:\\my tools\\echo shim.cmd", ["hello world", "", "--flag=1"], "cmd.exe");
  assert.equal(spec.command, "cmd.exe");
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args, [
    "/d",
    "/s",
    "/c",
    '""C:\\my tools\\echo shim.cmd" "hello world" "" "--flag=1""'
  ]);

  if (process.platform !== "win32") return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cmd-shim-"));
  try {
    const spacedDir = path.join(tmpDir, "dir with spaces");
    fs.mkdirSync(spacedDir, { recursive: true });
    const helperJs = path.join(spacedDir, "echo-args.mjs");
    fs.writeFileSync(helperJs, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");

    const shimPath = path.join(spacedDir, "echo shim.cmd");
    fs.writeFileSync(
      shimPath,
      `@echo off\r\n"${process.execPath.replace(/"/g, "")}" "${helperJs.replace(/"/g, "")}" %*\r\n`,
      "utf8"
    );

    const expectedArgs = ["hello world", "", "--flag=1"];
    const directRes = runCommand(shimPath, expectedArgs, { cwd: spacedDir });
    assert.equal(directRes.exitCode, 0, directRes.stderr);
    assert.deepEqual(JSON.parse(directRes.stdout.trim()), expectedArgs);

    // Run under --throw-deprecation in a subprocess so any [DEP0190] fails immediately.
    const execModuleUrl = new URL("../dist/core/exec.js", import.meta.url).href;
    const probe = spawnSync(
      process.execPath,
      [
        "--throw-deprecation",
        "--input-type=module",
        "-e",
        `import { runCommand } from ${JSON.stringify(execModuleUrl)};
         const r = runCommand(${JSON.stringify(shimPath)}, ${JSON.stringify(expectedArgs)});
         if (r.exitCode !== 0) { console.error(r.stderr); process.exit(1); }
         process.stdout.write(r.stdout);`
      ],
      { cwd: spacedDir, encoding: "utf8", windowsHide: true }
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stderr.includes("DEP0190"), false, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout.trim()), expectedArgs);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
