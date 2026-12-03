#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { readContract, writeContract, writeLastReport, readLastReport, resolveWorkspace } from "./core/store.js";
import { detectDomain, ingest } from "./ingestors/index.js";
import { verifyContract } from "./oracles/index.js";
import { probeAdapters } from "./core/adapters.js";
import { resolveSliceInvariants, summarizeSlices, updateSliceProgress } from "./core/slices.js";
import { startWatch, formatWatchEvent } from "./core/watch.js";
import { runDoctor } from "./core/doctor.js";
import { writeSpecFile } from "./core/spec-writer.js";
import { writeHtmlReport } from "./core/html-report.js";
import { VibecodeError, errorCode, toDiagnostic } from "./core/errors.js";
import { makeDefaultContract, VALID_DOMAINS } from "./core/schema.js";
import type {
  ApiEndpointOption,
  CliProbeSpec,
  ContractV02,
  Domain,
  OracleContext,
  WebFlowOption,
  WebRouteOption
} from "./core/types.js";

const VERSION = "0.4.0";
const CONTRACT_DIR = ".vibecode";
const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");

type FlagValue = string | boolean;
type FlagsMap = Record<string, FlagValue | FlagValue[]>;

const VALUE_FLAGS = new Set([
  "domain",
  "source",
  "name",
  "target",
  "probe",
  "probes",
  "route",
  "crawl-depth",
  "holdout-route",
  "out",
  "flow",
  "endpoints",
  "base-url",
  "scene-threshold",
  "max-frames",
  "invariant",
  "slice",
  "debounce",
  "watch-path",
  "id",
  "clients",
  "scope",
  "antigravity-dir"
]);
const BOOL_FLAGS = new Set(["force", "strict", "dry-run", "local", "no-spec", "no-report", "reveal-holdouts", "help", "h"]);

function parseArgs(argv: string[]): { command: string; flags: FlagsMap; positionals: string[] } {
  const [command = "help", ...rest] = argv;
  const flags: FlagsMap = {};
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      let key = token.slice(2);
      let value: FlagValue;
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
        const existing = flags[key];
        if (Array.isArray(existing)) existing.push(value);
        else flags[key] = [existing, value];
      } else {
        flags[key] = value;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, flags, positionals };
}

function flagList(flags: FlagsMap, key: string): FlagValue[] {
  const v = flags[key];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function splitCsvFlags(values: FlagValue[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const piece of value.split(",")) {
      const trimmed = piece.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function fail(err: unknown, fallbackCode = 1): void {
  const diag = toDiagnostic(err);
  const code =
    diag.code === "TARGET_MISSING" ||
    diag.code === "CONTRACT_INVALID" ||
    diag.code === "CONTRACT_NOT_FOUND" ||
    diag.code === "CONFIG_INVALID" ||
    diag.code === "ADAPTER_MISSING" ||
    diag.code === "NOT_FOUND"
      ? 2
      : fallbackCode;
  process.stderr.write(JSON.stringify({ error: diag }, null, 2) + "\n");
  process.exitCode = code;
}

function cmdInit(flags: FlagsMap): void {
  const domain = typeof flags.domain === "string" ? flags.domain : "cli";
  const source = typeof flags.source === "string" ? flags.source : "unknown";
  const name = typeof flags.name === "string" ? flags.name : path.basename(process.cwd());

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

async function cmdIngest(flags: FlagsMap): Promise<void> {
  const source = flags.source;
  if (typeof source !== "string" || !source) {
    throw new VibecodeError("TARGET_MISSING", "ingest requires --source <reference>");
  }
  const domain = typeof flags.domain === "string" ? flags.domain : detectDomain(source);

  const probes: Array<string | CliProbeSpec> = flagList(flags, "probe").filter((p): p is string => typeof p === "string");
  if (typeof flags.probes === "string") {
    const file = path.resolve(process.cwd(), flags.probes);
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) throw new VibecodeError("CONTRACT_INVALID", "--probes file must contain a JSON array");
    for (const p of parsed) probes.push(p as string | CliProbeSpec);
  }

  const routes: Array<string | WebRouteOption> = flagList(flags, "route").filter((r): r is string => typeof r === "string");
  const holdoutRoutes = flagList(flags, "holdout-route").filter((r): r is string => typeof r === "string");
  let crawlDepth: number | undefined;
  if (flags["crawl-depth"] !== undefined) {
    const parsedDepth = Number(flags["crawl-depth"]);
    if (!Number.isInteger(parsedDepth) || parsedDepth < 1 || parsedDepth > 3) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid --crawl-depth: ${String(flags["crawl-depth"])}. Expected integer 1..3.`);
    }
    crawlDepth = parsedDepth;
  }
  let flow: WebFlowOption | null = null;
  if (typeof flags.flow === "string") {
    flow = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), flags.flow), "utf8")) as WebFlowOption;
  }

  let endpoints: Array<string | ApiEndpointOption> | null = null;
  if (typeof flags.endpoints === "string") {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), flags.endpoints), "utf8"));
    const parsedObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    endpoints = Array.isArray(parsed)
      ? (parsed as Array<string | ApiEndpointOption>)
      : (parsedObj && Array.isArray(parsedObj.endpoints) ? (parsedObj.endpoints as Array<string | ApiEndpointOption>) : []);
  }

  const contractName = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : path.basename(process.cwd());
  const noSpec = flags["no-spec"] === true;
  const result = await ingest(
    {
      domain,
      source,
      name: contractName,
      probes,
      routes,
      ...(crawlDepth !== undefined ? { crawlDepth } : {}),
      ...(holdoutRoutes.length > 0 ? { holdoutRoutes } : {}),
      noSpec,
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
  contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))] as Domain[];
  contract.target.sources = result.sources;
  contract.artifacts = result.artifacts;
  contract.invariants = result.invariants;

  const contractPath = writeContract(contract, process.cwd(), { force: Boolean(flags.force) });
  const specPath = noSpec ? undefined : writeSpecFile(process.cwd(), { contract });
  emit({
    ok: true,
    command: "ingest",
    domain: result.domain,
    contractPath,
    ...(specPath ? { specPath } : {}),
    invariants: result.invariants.length,
    warnings: result.warnings
  });
}

async function cmdVerify(flags: FlagsMap): Promise<void> {
  const contract = readContract(process.cwd());
  const target = flags.target;
  if (typeof target !== "string" || !target) {
    throw new VibecodeError("TARGET_MISSING", "Missing --target \"<command-or-url>\" for verification.");
  }

  const { artifactsDir, cacheDir } = resolveWorkspace(process.cwd());
  const sliceArgs = splitCsvFlags(flagList(flags, "slice"));
  const explicitIds = flagList(flags, "invariant").filter((x): x is string => typeof x === "string");
  let resolvedSliceIds: string[] = [];
  const invariantIds: string[] = [];
  const seenIds = new Set<string>();
  if (sliceArgs.length > 0) {
    const resolved = resolveSliceInvariants(contract, sliceArgs);
    resolvedSliceIds = resolved.slices.map((s) => s.id);
    for (const id of resolved.invariantIds) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        invariantIds.push(id);
      }
    }
  }
  for (const id of explicitIds) {
    if (!seenIds.has(id)) {
      seenIds.add(id);
      invariantIds.push(id);
    }
  }

  const ctx: OracleContext = {
    target,
    cwd: process.cwd(),
    contract,
    artifactsDir,
    cacheDir,
    strict: flags.strict === true,
    revealHoldouts: flags["reveal-holdouts"] === true,
    invariantIds,
    runtimeCache: {}
  };

  const report = await verifyContract(contract, ctx, {});
  writeLastReport(report, process.cwd());
  const htmlReportPath =
    flags["no-report"] === true
      ? undefined
      : writeHtmlReport({ contract, report, workspaceDir: process.cwd() });
  if (resolvedSliceIds.length > 0 || (Array.isArray(contract.slices) && contract.slices.length > 0)) {
    const updated = updateSliceProgress(
      contract,
      report,
      resolvedSliceIds.length > 0 ? { sliceIds: resolvedSliceIds } : {}
    );
    writeContract(updated, process.cwd(), { force: true });
    emit({ ...report, ...(htmlReportPath ? { htmlReportPath } : {}), slices: summarizeSlices(updated) });
  } else {
    emit({ ...report, ...(htmlReportPath ? { htmlReportPath } : {}) });
  }
  process.exitCode = report.gate.exitCode;
}

function cmdReport(flags: FlagsMap): void {
  const contract = readContract(process.cwd());
  const last = readLastReport(process.cwd());
  if (!last) {
    throw new VibecodeError("NOT_FOUND", "No .vibecode/last-report.json yet. Run 'vibecode-anything verify' first.");
  }
  const outPath = typeof flags.out === "string" && flags.out.trim() ? path.resolve(process.cwd(), flags.out) : undefined;
  const htmlReportPath = writeHtmlReport({ contract, report: last, workspaceDir: process.cwd() }, outPath);
  emit({ ok: true, command: "report", htmlReportPath });
}

async function cmdWatch(flags: FlagsMap): Promise<void> {
  const target = flags.target;
  if (typeof target !== "string" || !target.trim()) {
    throw new VibecodeError("TARGET_MISSING", "Missing --target \"<command-or-url>\" for watch.");
  }

  let debounceMs: number | undefined;
  if (flags.debounce !== undefined) {
    if (typeof flags.debounce !== "string" || !flags.debounce.trim()) {
      throw new VibecodeError("CONTRACT_INVALID", "--debounce requires a non-negative number in milliseconds.");
    }
    debounceMs = Number(flags.debounce);
    if (!Number.isFinite(debounceMs) || debounceMs < 0) {
      throw new VibecodeError("CONTRACT_INVALID", `--debounce must be a non-negative number (got "${flags.debounce}").`);
    }
  }

  const sliceIds = splitCsvFlags(flagList(flags, "slice"));
  const invariantIds = flagList(flags, "invariant").filter((x): x is string => typeof x === "string");
  const watchPaths = flagList(flags, "watch-path").filter((x): x is string => typeof x === "string");

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  try {
    const handle = await startWatch({
      target,
      cwd: process.cwd(),
      ...(watchPaths.length > 0 ? { watchPaths } : {}),
      ...(debounceMs !== undefined ? { debounceMs } : {}),
      strict: flags.strict === true,
      ...(sliceIds.length > 0 ? { sliceIds } : {}),
      ...(invariantIds.length > 0 ? { invariantIds } : {}),
      signal: controller.signal,
      onRun: (event) => {
        process.stdout.write(formatWatchEvent(event) + "\n");
        process.exitCode = event.report.gate.exitCode;
      },
      onError: (err) => {
        fail(err);
      }
    });
    await handle.done;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function cmdDoctor(flags: FlagsMap): Promise<void> {
  const scope = typeof flags.scope === "string" ? flags.scope : "project";
  const antigravityDir = typeof flags["antigravity-dir"] === "string" ? flags["antigravity-dir"] : undefined;
  const strict = flags.strict === true;
  const report = await runDoctor({
    cwd: process.cwd(),
    scope,
    ...(antigravityDir ? { antigravityDir } : {}),
    strict
  });
  emit(report);
  process.exitCode = report.exitCode;
}

async function cmdStatus(): Promise<void> {
  let contract: ContractV02 | null = null;
  try {
    contract = readContract(process.cwd());
  } catch (err: unknown) {
    if (errorCode(err) !== "CONTRACT_NOT_FOUND") throw err;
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
          thresholds: contract.thresholds,
          slices: summarizeSlices(contract)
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

function cmdDiff(flags: FlagsMap): void {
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
    process.stderr.write(JSON.stringify({ error: { code: "NOT_FOUND", message: `No result for invariant ${String(id)}` } }, null, 2) + "\n");
    process.exitCode = 2;
    return;
  }
  emit(result);
}

function cmdHelp(): void {
  process.stdout.write(`vibecode-anything v${VERSION}

Commands:
  init --domain <cli|web|api> --source <ref>   Create .vibecode/contract.json (v0.1 compatible)
  ingest --domain <cli|web|image|video|api|repo|rea|cli-anything> --source <ref>
                                               Probe a reference and write a v0.2 contract
  verify --target "<command-or-url>" [--strict] [--invariant <id>] [--slice <id>]
                                               Run the differential oracle & parity gate
  watch --target "<command-or-url>" [--slice <id>] [--watch-path <dir>] [--debounce <ms>] [--strict]
                                               Re-run verification automatically on file changes
  status                                       Show contract metadata, adapters, slices, and last report
  report [--out <file.html>]                   Generate standalone HTML parity report from last verify
  diff --invariant <id>                        Show the last result/diff for one invariant
  doctor [--scope project|global] [--strict] [--antigravity-dir <dir>]
                                               Check Node, adapters, optional CLIs, and MCP registration
  mcp                                          Start the stdio MCP server
  setup [--clients ...] [--scope project|global] [--dry-run]
                                               Register MCP + SKILL.md for coding agents
  help                                         Show this help
`);
}

async function main(): Promise<void> {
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
    else if (command === "watch") await cmdWatch(flags);
    else if (command === "status") await cmdStatus();
    else if (command === "report") cmdReport(flags);
    else if (command === "diff") cmdDiff(flags);
    else if (command === "doctor") await cmdDoctor(flags);
    else if (command === "mcp") {
      const { createMcpServer } = await import("./mcp/server.js");
      const server = createMcpServer({ cwd: process.cwd() });
      server.start();
      return;
    } else if (command === "setup") {
      const { runSetup } = await import("./setup/index.js");
      const report = await runSetup({
        clients: flagList(flags, "clients").filter((c): c is string => typeof c === "string"),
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
  } catch (err: unknown) {
    fail(err);
  }
}

main();
