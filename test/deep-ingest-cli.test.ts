import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ingest, extractValueFlags } from "../dist/ingestors/cli.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { readContract, readHoldouts, resolveWorkspace, writeContract } from "../dist/core/store.js";
import { verifyContract } from "../dist/oracles/index.js";
import type { ContractV02 } from "../dist/core/types.js";

function nodeCmd(scriptPath: string): string {
  return `"${process.execPath}" "${scriptPath}"`;
}

function writeLedgerCli(filePath: string, { brokenHoldouts = false }: { brokenHoldouts?: boolean } = {}): void {
  const code = `import fs from "node:fs";

fs.writeFileSync("sandbox-marker.txt", "touched", "utf8");

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const cmd = args[0] && !args[0].startsWith("-") ? args[0] : undefined;

if (cmd === "parse" && (has("--help") || has("-h"))) {
  process.stdout.write(
    "Usage: ledger parse [options]\\n" +
      "Reads JSON input from stdin and summarizes records.\\n\\n" +
      "Options:\\n" +
      "  --root <name>      Root section name\\n" +
      "  --format <fmt>     Output format (json|table)\\n"
  );
  process.exit(0);
}

if (cmd === "format" && (has("--help") || has("-h"))) {
  process.stdout.write(
    "Usage: ledger format [options]\\n" +
      "Reads records from pipe and formats output.\\n\\n" +
      "Options:\\n" +
      "  --format <fmt>     Output format (json|table)\\n" +
      "  --tax <rate>       Tax rate\\n" +
      "  --indent <n>       Indentation width\\n"
  );
  process.exit(0);
}

if (has("--help") || has("-h")) {
  process.stdout.write(
    "Usage: ledger <command> [options]\\n\\n" +
      "Commands:\\n" +
      "  parse    Parse records\\n" +
      "  format   Format records\\n\\n" +
      "Options:\\n" +
      "  --verbose          Enable verbose logging\\n" +
      "  --root <name>      Root section name\\n" +
      "  --format <fmt>     Output format\\n" +
      "  --tax <rate>       Tax rate\\n" +
      "  --indent <n>       Indentation width\\n" +
      "  --out <file>       Output file\\n" +
      "  --version          Show version\\n" +
      "  -h, --help         Show help\\n"
  );
  process.exit(0);
}

if (has("--version")) {
  process.stdout.write("ledger-cli 2.0.0\\n");
  process.exit(0);
}

if (has("--__vibecode_unknown_flag__")) {
  process.stderr.write("Unknown flag\\n");
  process.exit(2);
}

const valueFlags = ["--root", "--format", "--tax", "--indent", "--out"];
for (const flag of valueFlags) {
  const idx = args.indexOf(flag);
  if (idx >= 0) {
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      if (${brokenHoldouts}) {
        process.stdout.write(JSON.stringify({ ok: true, missing: flag }) + "\\n");
        process.exit(0);
      }
      process.stderr.write("SECRET_ERR_MISSING_" + flag.slice(2).toUpperCase() + ": missing value for " + flag + "\\n");
      process.exit(2);
    }
  }
}

if (!cmd) {
  process.stderr.write("Usage: ledger <command> [options]\\n");
  process.exit(1);
}

if (cmd !== "parse" && cmd !== "format") {
  if (${brokenHoldouts}) {
    process.stdout.write("ok\\n");
    process.exit(0);
  }
  process.stderr.write("SECRET_ERR_UNKNOWN_CMD: unknown subcommand " + cmd + "\\n");
  process.exit(2);
}

let stdin = "";
try {
  stdin = fs.readFileSync(0, "utf8");
} catch {
  stdin = "";
}

if (cmd === "parse") {
  if (!stdin.trim()) {
    if (${brokenHoldouts}) {
      process.stdout.write(JSON.stringify({ ok: true, count: 0 }) + "\\n");
      process.exit(0);
    }
    process.stderr.write("SECRET_ERR_PARSE_EMPTY_STDIN: empty stdin\\n");
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(stdin);
  } catch {
    if (${brokenHoldouts}) {
      process.stdout.write(JSON.stringify({ ok: true, count: 0 }) + "\\n");
      process.exit(0);
    }
    process.stderr.write("SECRET_ERR_PARSE_BAD_JSON: invalid json\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ ok: true, count: Array.isArray(parsed) ? parsed.length : 1 }) + "\\n");
  process.exit(0);
}

if (cmd === "format") {
  if (!stdin.trim()) {
    process.exit(0);
  }
  try {
    JSON.parse(stdin);
  } catch {
    if (${brokenHoldouts}) {
      process.stdout.write("formatted\\n");
      process.exit(0);
    }
    process.stderr.write("SECRET_ERR_FORMAT_BAD_JSON: invalid json\\n");
    process.exit(2);
  }
  process.stdout.write("formatted\\n");
  process.exit(0);
}
`;
  fs.writeFileSync(filePath, code, "utf8");
}

test("WS-2A: CLI holdout fuzzer emits bounded negative probes, dedupes flags, skips exitCode 0, and stays sandboxed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2a-basic-"));
  try {
    const refScript = path.join(tmpDir, "ref-cli.mjs");
    writeLedgerCli(refScript);

    const res = await ingest({
      domain: "cli",
      source: nodeCmd(refScript),
      cwd: tmpDir,
      probes: [{ name: "parse-valid", args: ["parse"], stdin: "[1,2]" }]
    });

    // Zero files written to options.cwd
    assert.equal(fs.existsSync(path.join(tmpDir, "sandbox-marker.txt")), false);

    const visible = res.invariants.filter((inv) => inv.holdout !== true);
    const holdouts = res.invariants.filter((inv) => inv.holdout === true);

    // Existing visible probes remain intact without holdout property
    for (const expectedVisibleId of [
      "inv-cli-help",
      "inv-cli-h",
      "inv-cli-version",
      "inv-cli-vibecode-unknown-flag",
      "inv-cli-noargs",
      "inv-cli-parse",
      "inv-cli-parse-help",
      "inv-cli-format-help"
    ]) {
      const inv = visible.find((item) => item.id === expectedVisibleId);
      assert.ok(inv, `missing visible invariant ${expectedVisibleId}`);
      assert.equal("holdout" in inv, false);
    }

    // Bounded at <= 8 (exact 8 here: 4 value flags + 3 stdin probes + 1 unknown subcommand)
    assert.ok(holdouts.length <= 8);
    assert.equal(holdouts.length, 8);
    for (const inv of holdouts) {
      assert.equal(inv.domain, "cli");
      assert.equal(inv.type, "command");
      assert.equal(inv.severity, "hard");
      assert.equal(inv.holdout, true);
      assert.ok(typeof inv.holdoutHint === "string" && inv.holdoutHint.length > 0);
    }

    // 1. Value-flag missing-value probes (max 4, deduped across subcommands, boolean --verbose ignored, --out capped)
    const flagHoldouts = holdouts.filter((inv) => inv.tags.includes("flag"));
    assert.deepEqual(
      flagHoldouts.map((inv) => inv.id),
      [
        "inv-cli-holdout-missing-parse-root",
        "inv-cli-holdout-missing-parse-format",
        "inv-cli-holdout-missing-format-tax",
        "inv-cli-holdout-missing-format-indent"
      ]
    );
    assert.deepEqual(
      flagHoldouts.map((inv) => inv.holdoutHint),
      [
        "Missing value handling for --root",
        "Missing value handling for --format",
        "Missing value handling for --tax",
        "Missing value handling for --indent"
      ]
    );
    for (const inv of flagHoldouts) {
      assert.deepEqual(inv.tags, ["cli", "holdout", "negative", "flag"]);
      assert.equal(inv.input.stdin, "");
      assert.equal(inv.expected.exitCode, 2);
      assert.equal(inv.expected.stderrContains?.length, 1);
    }
    assert.equal(holdouts.some((inv) => inv.input.args?.includes("--out")), false);
    assert.equal(holdouts.some((inv) => inv.input.args?.includes("--verbose")), false);

    // 2. Stdin probes: parse empty + parse bad-json + format bad-json; format empty exited 0 so skipped
    const stdinHoldouts = holdouts.filter((inv) => inv.tags.includes("stdin"));
    assert.deepEqual(
      stdinHoldouts.map((inv) => inv.id),
      [
        "inv-cli-holdout-stdin-parse-empty",
        "inv-cli-holdout-stdin-parse-bad-json",
        "inv-cli-holdout-stdin-format-bad-json"
      ]
    );
    assert.equal(holdouts.some((inv) => inv.id === "inv-cli-holdout-stdin-format-empty"), false);
    assert.equal(stdinHoldouts[0].holdoutHint, "Invalid or empty stdin handling for parse");
    assert.equal(stdinHoldouts[0].input.stdin, "");
    assert.equal(stdinHoldouts[1].holdoutHint, "Invalid or empty stdin handling for parse");
    assert.equal(stdinHoldouts[1].input.stdin, "{bad-json");
    assert.equal(stdinHoldouts[2].holdoutHint, "Invalid or empty stdin handling for format");
    assert.equal(stdinHoldouts[2].input.stdin, "{bad-json");
    for (const inv of stdinHoldouts) {
      assert.deepEqual(inv.tags, ["cli", "holdout", "negative", "stdin"]);
      assert.equal(inv.expected.exitCode, 2);
    }

    // 3. Unknown subcommand probe
    const unknownCmdInv = holdouts.find((inv) => inv.id === "inv-cli-holdout-unknown-cmd");
    assert.ok(unknownCmdInv);
    assert.deepEqual(unknownCmdInv.input.args, ["__vibecode_unknown_cmd__"]);
    assert.equal(unknownCmdInv.input.stdin, "");
    assert.equal(unknownCmdInv.holdoutHint, "Unknown subcommand rejection");
    assert.deepEqual(unknownCmdInv.tags, ["cli", "holdout", "negative", "subcommand"]);
    assert.equal(unknownCmdInv.expected.exitCode, 2);
    assert.deepEqual(unknownCmdInv.expected.stderrContains, [
      "SECRET_ERR_UNKNOWN_CMD: unknown subcommand __vibecode_unknown_cmd__".slice(0, 64)
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WS-2A: enforces 8-probe hard cap, dedupes no-args/explicit empty stdin, truncates stderr to 64 chars, and parses value flag variants", async () => {
  // Unit checks for extractValueFlags
  assert.deepEqual(
    extractValueFlags(
      "  --verbose  Enable verbose logging\n  --root <name>\n  --mode [fast|slow]\n  --config=PATH\n  --out = <file>\n  --dir OUT_DIR\n  --dry-run  Preview\n"
    ),
    ["--root", "--mode", "--config", "--out", "--dir"]
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2a-caps-"));
  try {
    // Part A: >12 failing holdout candidates capped at 8, explicit empty-stdin probe deduped, 90-char stderr sliced to 64
    const multiScript = path.join(tmpDir, "multi-cli.mjs");
    const longErr = "ERR_" + "X".repeat(86);
    fs.writeFileSync(
      multiScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith("-") ? args[0] : "";
if (cmd && args.includes("--help")) {
  if (cmd === "s1") console.log("Usage: multi s1\\nReads stdin.\\n  --a <v>  first\\n  --b <v>  second\\n");
  else if (cmd === "s2") console.log("Usage: multi s2\\nReads stdin.\\n  --c <v>  third\\n  --d <v>  fourth\\n");
  else if (cmd === "s3") console.log("Usage: multi s3\\nReads stdin.\\n  --e <v>  fifth\\n");
  else console.log("Usage: multi s4\\nReads stdin.\\n");
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: multi <cmd>\\n\\nCommands:\\n  s1  First\\n  s2  Second\\n  s3  Third\\n  s4  Fourth\\n");
  process.exit(0);
}
if (args.includes("--version")) { console.log("multi 1.0.0"); process.exit(0); }
if (args.some((f) => ["--a", "--b", "--c", "--d", "--e"].includes(f)) && args.length === 2) {
  console.error("missing value for " + args[1]);
  process.exit(2);
}
const stdin = fs.readFileSync(0, "utf8");
if (["s1", "s2", "s3", "s4"].includes(cmd)) {
  if (!stdin) { console.error("\\n   \\n   ${longErr}"); process.exit(3); }
  if (stdin === "{bad-json") { console.error("\\n   ${longErr}"); process.exit(4); }
  console.log("ok");
  process.exit(0);
}
console.error("bad cmd");
process.exit(2);
`,
      "utf8"
    );

    const multiRes = await ingest({
      domain: "cli",
      source: nodeCmd(multiScript),
      cwd: tmpDir,
      probes: [{ name: "s1-empty", args: ["s1"] }]
    });
    const multiHoldouts = multiRes.invariants.filter((inv) => inv.holdout === true);
    assert.equal(multiHoldouts.length, 8);
    assert.equal(multiHoldouts.some((inv) => inv.id === "inv-cli-holdout-stdin-s1-empty"), false);
    const s1BadJson = multiHoldouts.find((inv) => inv.id === "inv-cli-holdout-stdin-s1-bad-json");
    assert.ok(s1BadJson);
    assert.equal(s1BadJson.expected.exitCode, 4);
    assert.deepEqual(s1BadJson.expected.stderrContains, [longErr.slice(0, 64)]);
    assert.equal(s1BadJson.expected.stderrContains?.[0].length, 64);
    assert.equal(multiHoldouts.some((inv) => inv.input.args?.[0] === "s4"), false);

    // Part B: Root-only CLI (no subcommands) mentions standard input; no-args dedupes empty stdin holdout
    const rootScript = path.join(tmpDir, "root-cli.mjs");
    fs.writeFileSync(
      rootScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: root-cli [options]\\nReads standard input.\\n\\nOptions:\\n  --config=PATH  Config path\\n  --mode MODE    Run mode\\n  --help         Show help\\n"
  );
  process.exit(0);
}
if (args.includes("--version")) { console.log("root-cli 1.0.0"); process.exit(0); }
if (args[0] === "--config" || args[0] === "--mode") {
  console.error("flag requires value: " + args[0]);
  process.exit(2);
}
if (args[0] === "--__vibecode_unknown_flag__") { console.error("unknown flag"); process.exit(2); }
const stdin = fs.readFileSync(0, "utf8");
if (!stdin) { console.error("empty stdin"); process.exit(2); }
if (stdin === "{bad-json") { console.error("bad json stdin"); process.exit(2); }
console.error("unknown cmd");
process.exit(2);
`,
      "utf8"
    );

    const rootRes = await ingest({
      domain: "cli",
      source: nodeCmd(rootScript),
      cwd: tmpDir
    });
    const rootHoldouts = rootRes.invariants.filter((inv) => inv.holdout === true);
    assert.deepEqual(
      rootHoldouts.map((inv) => inv.id),
      [
        "inv-cli-holdout-missing-config",
        "inv-cli-holdout-missing-mode",
        "inv-cli-holdout-stdin-bad-json",
        "inv-cli-holdout-unknown-cmd"
      ]
    );
    assert.equal(rootHoldouts.some((inv) => inv.id === "inv-cli-holdout-stdin-empty"), false);
    const badJsonRoot = rootHoldouts.find((inv) => inv.id === "inv-cli-holdout-stdin-bad-json");
    assert.equal(badJsonRoot?.holdoutHint, "Invalid or empty stdin handling");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WS-2A: writeContract + verifyContract partitions holdouts, redacts secret stderr, supports revealHoldouts, and passes fixed clone", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ws2a-e2e-"));
  try {
    const refScript = path.join(tmpDir, "ref-cli.mjs");
    const brokenScript = path.join(tmpDir, "broken-cli.mjs");
    const fixedScript = path.join(tmpDir, "fixed-cli.mjs");
    writeLedgerCli(refScript);
    writeLedgerCli(brokenScript, { brokenHoldouts: true });
    writeLedgerCli(fixedScript);

    const ingested = await ingest({
      domain: "cli",
      source: nodeCmd(refScript),
      cwd: tmpDir,
      probes: [{ name: "parse-valid", args: ["parse"], stdin: "[1,2]" }]
    });

    const contract: ContractV02 = makeDefaultContract({
      name: "ledger-cli",
      domain: ingested.domain,
      source: nodeCmd(refScript)
    });
    contract.target.sources = ingested.sources;
    contract.artifacts = ingested.artifacts;
    contract.invariants = ingested.invariants;

    writeContract(contract, tmpDir, { replaceHoldouts: true });

    const paths = resolveWorkspace(tmpDir);
    const rawContractText = fs.readFileSync(paths.contractPath, "utf8");
    assert.equal(rawContractText.includes("inv-cli-holdout-"), false);
    assert.equal(rawContractText.includes("SECRET_ERR_"), false);

    const visibleContract = readContract(tmpDir);
    assert.equal(visibleContract.invariants.every((inv) => inv.holdout !== true), true);

    const holdouts = readHoldouts(tmpDir);
    assert.equal(holdouts.length, 8);

    // Broken clone passes all visible probes yet fails every holdout, with redacted report
    const redactedReport = await verifyContract(visibleContract, {
      target: nodeCmd(brokenScript),
      cwd: tmpDir
    });
    assert.equal(redactedReport.gate.status, "fail");
    assert.equal(redactedReport.gate.exitCode, 1);
    assert.ok(redactedReport.hard.parity < 1);
    assert.equal(redactedReport.total, visibleContract.invariants.length + holdouts.length);
    assert.equal(redactedReport.hard.failed, holdouts.length);

    const serializedReport = JSON.stringify(redactedReport);
    assert.equal(serializedReport.includes("SECRET_ERR_"), false);

    for (const inv of visibleContract.invariants) {
      const res = redactedReport.results.find((r) => r.id === inv.id);
      assert.equal(res?.status, "pass", `expected visible ${inv.id} to pass`);
    }
    for (const inv of holdouts) {
      const res = redactedReport.results.find((r) => r.id === inv.id);
      assert.ok(res, `missing result for ${inv.id}`);
      assert.equal(res.status, "fail");
      assert.equal(res.score, 0);
      assert.deepEqual(res.failures, [inv.holdoutHint]);
      assert.equal(res.metrics?.redacted, true);
      assert.equal(res.diff, undefined);
      assert.equal(res.reason, undefined);
      assert.equal(res.diagnostic, undefined);
    }

    // revealHoldouts: true surfaces full error expectations and removes redaction marker
    const revealedReport = await verifyContract(visibleContract, {
      target: nodeCmd(brokenScript),
      cwd: tmpDir,
      revealHoldouts: true
    });
    assert.equal(JSON.stringify(revealedReport).includes("SECRET_ERR_"), true);
    for (const inv of holdouts) {
      const res = revealedReport.results.find((r) => r.id === inv.id);
      assert.ok(res);
      assert.equal(res.status, "fail");
      assert.equal("redacted" in (res.metrics ?? {}), false);
      assert.ok(res.failures?.some((f) => f.includes("exitCode expected") || f.includes("SECRET_ERR_")));
    }

    // Fixed clone passes 100% including all 8 holdouts
    const fixedReport = await verifyContract(visibleContract, {
      target: nodeCmd(fixedScript),
      cwd: tmpDir
    });
    assert.equal(fixedReport.gate.status, "pass");
    assert.equal(fixedReport.gate.exitCode, 0);
    assert.equal(fixedReport.hard.parity, 1);
    assert.equal(fixedReport.passed, fixedReport.total);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
