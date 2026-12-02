#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { readContract, writeContract, writeLastReport, readLastReport, resolveWorkspace } from "./core/store.mjs";
import { detectDomain, ingest } from "./ingestors/index.mjs";
import { verifyContract } from "./oracles/index.mjs";
import { probeAdapters } from "./core/adapters.mjs";
import { VibecodeError, toDiagnostic } from "./core/errors.mjs";
import { makeDefaultContract, VALID_DOMAINS } from "./core/schema.mjs";

const VERSION = "0.2.0";
const CONTRACT_DIR = ".vibecode";
const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");

const VALUE_FLAGS = new Set([
  "domain",
  "source",
  "name",
  "target",
  "probe",
  "probes",
  "route",
  "flow",
  "endpoints",
  "base-url",
  "scene-threshold",
  "max-frames",
  "invariant",
  "id",
  "clients",
  "scope",
  "antigravity-dir"
]);
const BOOL_FLAGS = new Set(["force", "strict", "dry-run", "local", "help", "h"]);

function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      let key = token.slice(2);
      let value;
      const eq = key.indexOf("=");
      if (eq >= 0) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (BOOL_FLAGS.has(key)) {
        value = true;
      } else if (VALUE_FLAGS.has(key)) {
        if (i + 1 < rest.length) { value = rest[++i]; }
        else value = true;
      } else {
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) { value = next; i++; }
        else value = true;
      }
      if (Object.prototype.hasOwnProperty.call(flags, key)) {
        if (Array.isArray(flags[key])) flags[key].push(value);
        else flags[key] = [flags[key], value];
      } else {
        flags[key] = value;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, flags, positionals };
}

function flagList(flags, key) {
  const v = flags[key];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function fail(err, fallbackCode = 1) {
  const diag = toDiagnostic(err);
  const code =
    diag.code === "TARGET_MISSING" ||
    diag.code === "CONTRACT_INVALID" ||
    diag.code === "CONTRACT_NOT_FOUND" ||
    diag.code === "ADAPTER_MISSING"
      ? 2
      : fallbackCode;
  process.stderr.write(JSON.stringify({ error: diag }, null, 2) + "\n");
  process.exitCode = code;
}

function cmdInit(flags) {
  const domain = flags.domain || "cli";
  const source = flags.source || "unknown";
  const name = flags.name || path.basename(process.cwd());

  const contractPath = path.join(process.cwd(), CONTRACT_FILE);
  if (fs.existsSync(contractPath) && !flags.force) {
    process.stderr.write(`Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.\n`);
    process.exitCode = 1;
    return;
  }

  fs.mkdirSync(path.join(process.cwd(), CONTRACT_DIR), { recursive: true });
  const contract = {
    version: "0.1.0",
    target: { name, domain, source },
    invariants: [
      {
        id: "inv-help",
        type: "command",
        description: "Target responds cleanly to --help",
        args: ["--help"],
        expected: { exitCode: 0, stdoutContains: [] }
      }
    ],
    thresholds: { behavioralParity: 1.0 }
  };

  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + "\n", "utf8");
  process.stdout.write(`Initialized ${CONTRACT_FILE} (domain=${domain}, source=${source})\n`);
}

async function cmdIngest(flags) {
  const source = flags.source;
  if (!source || source === true) {
    throw new VibecodeError("TARGET_MISSING", "ingest requires --source <reference>");
  }
  const domain = typeof flags.domain === "string" ? flags.domain : detectDomain(source);

  const probes = flagList(flags, "probe").filter((p) => typeof p === "string");
  if (typeof flags.probes === "string") {
    const file = path.resolve(process.cwd(), flags.probes);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--probes file must contain a JSON array");
    for (const p of parsed) probes.push(p);
  }

  const routes = flagList(flags, "route").filter((r) => typeof r === "string");
  let flow = null;
  if (typeof flags.flow === "string") {
    flow = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), flags.flow), "utf8"));
  }

  let endpoints = null;
  if (typeof flags.endpoints === "string") {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), flags.endpoints), "utf8"));
    endpoints = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.endpoints) ? parsed.endpoints : []);
  }

  const contractName = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : path.basename(process.cwd());
  const result = await ingest(
    {
      domain,
      source,
      name: contractName,
      probes,
      routes,
      flow,
      endpoints,
      baseUrl: typeof flags["base-url"] === "string" ? flags["base-url"] : undefined,
      sceneThreshold: flags["scene-threshold"] !== undefined ? Number(flags["scene-threshold"]) : undefined,
      maxFrames: flags["max-frames"] !== undefined ? Number(flags["max-frames"]) : undefined,
      cwd: process.cwd()
    },
    {}
  );

  const contract = makeDefaultContract({ name: contractName, domain: result.domain, source });
  const invDomains = (result.invariants || []).map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
  contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))];
  contract.target.sources = result.sources;
  contract.artifacts = result.artifacts;
  contract.invariants = result.invariants;

  const contractPath = writeContract(contract, process.cwd(), { force: Boolean(flags.force) });
  emit({
    ok: true,
    command: "ingest",
    domain: result.domain,
    contractPath,
    invariants: result.invariants.length,
    warnings: result.warnings
  });
}

async function cmdVerify(flags) {
  const contract = readContract(process.cwd());
  const target = flags.target;
  if (!target || target === true) {
    throw new VibecodeError("TARGET_MISSING", "Missing --target \"<command-or-url>\" for verification.");
  }

  const { artifactsDir, cacheDir } = resolveWorkspace(process.cwd());
  const invariantIds = flagList(flags, "invariant").filter((x) => typeof x === "string");
  const ctx = {
    target,
    cwd: process.cwd(),
    contract,
    artifactsDir,
    cacheDir,
    strict: flags.strict === true,
    invariantIds,
    runtimeCache: {}
  };

  const report = await verifyContract(contract, ctx, {});
  writeLastReport(report, process.cwd());
  emit(report);
  process.exitCode = report.gate.exitCode;
}

async function cmdStatus() {
  let contract = null;
  try {
    contract = readContract(process.cwd());
  } catch (err) {
    if (err.code !== "CONTRACT_NOT_FOUND") throw err;
  }

  const adapters = await probeAdapters();
  const last = readLastReport(process.cwd());

  const hard = contract ? contract.invariants.filter((i) => i.severity === "hard").length : 0;
  const soft = contract ? contract.invariants.filter((i) => i.severity === "soft").length : 0;

  emit({
    ok: true,
    command: "status",
    contract: contract
      ? {
          exists: true,
          schemaVersion: contract.schemaVersion,
          name: contract.target.name,
          domains: contract.target.domains,
          sources: contract.target.sources,
          invariants: contract.invariants.length,
          hard,
          soft,
          thresholds: contract.thresholds
        }
      : { exists: false },
    adapters,
    lastReport: last
      ? {
          timestamp: last.timestamp,
          gate: last.gate,
          hard: last.hard,
          soft: last.soft,
          compositeScore: last.compositeScore,
          parity: last.parity,
          nextAction: last.nextAction
        }
      : null
  });
}

function cmdDiff(flags) {
  const last = readLastReport(process.cwd());
  if (!last) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", "No .vibecode/last-report.json yet. Run 'vibecode-anything verify' first.");
  }
  const id = flags.invariant || flags.id;
  if (!id || id === true) {
    emit(last);
    return;
  }
  const result = (last.results || []).find((r) => r.id === id);
  if (!result) {
    process.stderr.write(JSON.stringify({ error: { code: "NOT_FOUND", message: `No result for invariant ${id}` } }, null, 2) + "\n");
    process.exitCode = 2;
    return;
  }
  emit(result);
}

function cmdHelp() {
  process.stdout.write(`vibecode-anything v${VERSION}

Commands:
  init --domain <cli|web|api> --source <ref>   Create .vibecode/contract.json (v0.1 compatible)
  ingest --domain <cli|web|image|video|api|repo|rea|cli-anything> --source <ref>
                                               Probe a reference and write a v0.2 contract
  verify --target "<command-or-url>" [--strict] [--invariant <id>]
                                               Run the differential oracle & parity gate
  status                                       Show contract metadata, adapters, and last report
  diff --invariant <id>                        Show the last result/diff for one invariant
  mcp                                          Start the stdio MCP server
  setup [--clients ...] [--scope project|global] [--dry-run]
                                               Register MCP + SKILL.md for coding agents
  help                                         Show this help
`);
}

async function main() {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));
  try {
    // `--help` after any subcommand must print help, never execute (e.g. `setup --help`).
    if (flags.help === true || flags.h === true || command === "help" || command === "--help" || command === "-h" || positionals.includes("-h")) {
      cmdHelp();
      return;
    }
    if (command === "init") cmdInit(flags);
    else if (command === "ingest") await cmdIngest(flags);
    else if (command === "verify") await cmdVerify(flags);
    else if (command === "status") await cmdStatus();
    else if (command === "diff") cmdDiff(flags);
    else if (command === "mcp") {
      const { createMcpServer } = await import("./mcp/server.mjs");
      const server = createMcpServer({ cwd: process.cwd() });
      server.start();
      return;
    } else if (command === "setup") {
      const { runSetup } = await import("./setup/index.mjs");
      const report = await runSetup({
        clients: flagList(flags, "clients"),
        scope: typeof flags.scope === "string" ? flags.scope : "project",
        local: flags.local === true,
        dryRun: flags["dry-run"] === true,
        antigravityDir: typeof flags["antigravity-dir"] === "string" ? flags["antigravity-dir"] : undefined,
        cwd: process.cwd()
      });
      emit(report);
    } else {
      process.stderr.write(`Unknown command: ${command}\n\n`);
      cmdHelp();
      process.exitCode = 2;
    }
  } catch (err) {
    fail(err);
  }
}

main();
