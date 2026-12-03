#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ingest } from "../dist/ingestors/index.js";
import { verifyContract } from "../dist/oracles/index.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { IngestDeps, IngestOptions, ParityReport, VerifyDeps } from "../dist/core/types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(HERE, "tasks");
const GOLDEN_DIR = path.join(HERE, "golden");
const DEFAULT_OUT = path.join(HERE, "summary.json");

const METRIC_KEYS = [
  "firstPassHardParity",
  "finalHardParity",
  "finalSoftScore",
  "falseDone",
  "iterationsToGate",
  "humanInterventions",
  "wallClockSec",
  "totalTokens"
] as const;
const ARMS = ["raw", "vibecode"] as const;

type MetricKey = (typeof METRIC_KEYS)[number];
type Flags = Record<string, string | boolean>;
type Metrics = Record<MetricKey, number | null>;
type Aggregate = { n: number } & Metrics;
type TaskExtra = Record<string, unknown>;

interface BenchmarkTask {
  id: string;
  title?: string;
  domain?: string;
  dirName: string;
  dir: string;
  deps?: IngestDeps;
  prepare?: (options: { dir: string }) => void | Promise<void>;
  ingestOptions: (options: { dir: string }) => IngestOptions;
  target?: (options: { dir: string }) => string | null;
  withReference?: (
    options: { dir: string },
    fn: (ctx: { url: string }) => Promise<TaskPreparationSummary>
  ) => Promise<TaskPreparationSummary>;
}

interface TaskPreparationSummary {
  task: string;
  domain: string;
  invariants: number;
  hard: number;
  soft: number;
  warnings: Array<string | undefined>;
  gate: ParityReport["gate"] | null;
  contractPath: string;
}

interface RunRecord {
  arm: string;
  task: string;
  [key: string]: unknown;
}

interface Warning {
  file: string;
  message: string;
}

interface TaskSummary {
  task: string;
  raw: Aggregate | null;
  vibecode: Aggregate | null;
  delta: Aggregate | null;
}

interface Summary {
  generatedAt: string;
  resultsDir: string;
  metrics: readonly MetricKey[];
  tasks: TaskSummary[];
  overall: { raw: Aggregate | null; vibecode: Aggregate | null; delta: Aggregate | null };
  warnings: Warning[];
}

const HELP = `vibecode-anything benchmark runner

Usage:
  node benchmarks/runner.ts --list
  node benchmarks/runner.ts --prepare [--task <id>]
  node benchmarks/runner.ts --results <dir> [--out <summary.json>]

Modes:
  --list                 Show the 4 reference tasks and their domains.
  --prepare              Ingest each reference and write a held-out golden contract
                         to benchmarks/golden/<task>.contract.json (+ golden report).
  --results <dir>        Aggregate run JSON files, write benchmarks/summary.json,
                         and print raw-vs-vibecode comparison tables.

Run JSON shape (one object per file, an array, or { "runs": [...] }):
  {
    "task": "01-cli-csv-tool",
    "arm": "raw" | "vibecode",
    "firstPassHardParity": 0.5,
    "finalHardParity": 1.0,
    "finalSoftScore": 0.93,
    "falseDone": false,
    "iterationsToGate": 4,
    "humanInterventions": 0,
    "wallClockSec": 312.4,
    "totalTokens": 41000
  }
`;

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const eq = key.indexOf("=");
    if (eq >= 0) {
      flags[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

async function loadTasks(): Promise<BenchmarkTask[]> {
  if (!fs.existsSync(TASKS_DIR)) return [];
  const dirs = fs
    .readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const tasks: BenchmarkTask[] = [];
  for (const name of dirs) {
    const file = path.join(TASKS_DIR, name, "task.ts");
    if (!fs.existsSync(file)) continue;
    const mod = (await import(pathToFileURL(file).href)) as Partial<BenchmarkTask> & { id?: string };
    if (!mod.id || typeof mod.ingestOptions !== "function") continue;
    tasks.push({ ...(mod as BenchmarkTask), id: mod.id, dirName: name, dir: path.join(TASKS_DIR, name) });
  }
  return tasks;
}

async function prepareTask(task: BenchmarkTask): Promise<TaskPreparationSummary> {
  const workDir = path.join(GOLDEN_DIR, ".work", task.id);
  fs.mkdirSync(workDir, { recursive: true });

  const run = async (extra: TaskExtra = {}): Promise<TaskPreparationSummary> => {
    if (typeof task.prepare === "function") await task.prepare({ dir: task.dir, ...extra });
    const options = task.ingestOptions({ dir: task.dir, ...extra });
    const result = await ingest({ ...options, cwd: workDir }, task.deps || {});

    const contract = makeDefaultContract({ name: options.name || task.id, domain: result.domain, source: options.source });
    contract.target.domains = [...new Set([result.domain])];
    contract.target.sources = result.sources;
    contract.artifacts = result.artifacts;
    contract.invariants = result.invariants;

    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    const contractPath = path.join(GOLDEN_DIR, `${task.id}.contract.json`);
    fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + "\n", "utf8");

    let report: ParityReport | null = null;
    const target = typeof task.target === "function" ? task.target({ dir: task.dir, ...extra }) : null;
    if (target) {
      report = await verifyContract(
        contract,
        {
          target,
          cwd: workDir,
          contract,
          artifactsDir: path.join(workDir, ".vibecode", "artifacts"),
          cacheDir: path.join(workDir, ".vibecode", "cache"),
          strict: false,
          invariantIds: [],
          runtimeCache: {}
        },
        (task.deps || {}) as VerifyDeps
      );
      fs.writeFileSync(path.join(GOLDEN_DIR, `${task.id}.report.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
    }

    const hard = result.invariants.filter((inv) => inv.severity === "hard").length;
    const soft = result.invariants.filter((inv) => inv.severity === "soft").length;
    return {
      task: task.id,
      domain: result.domain,
      invariants: result.invariants.length,
      hard,
      soft,
      warnings: result.warnings.map((w) => w.code),
      gate: report?.gate ?? null,
      contractPath
    };
  };

  if (typeof task.withReference === "function") {
    return await task.withReference({ dir: task.dir }, run);
  }
  return await run();
}

/* ------------------------------------------------------------------ *
 * Results aggregation
 * ------------------------------------------------------------------ */

function toNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeRun(run: Record<string, unknown>): Metrics {
  const falseDone =
    toNumber(run.falseDoneRate) ??
    (typeof run.falseDone === "boolean" ? (run.falseDone ? 1 : 0) : run.falseDone === 1 ? 1 : run.falseDone === 0 ? 0 : null);
  return {
    firstPassHardParity: toNumber(run.firstPassHardParity),
    finalHardParity: toNumber(run.finalHardParity),
    finalSoftScore: toNumber(run.finalSoftScore),
    falseDone,
    iterationsToGate: toNumber(run.iterationsToGate),
    humanInterventions: toNumber(run.humanInterventions),
    wallClockSec: toNumber(run.wallClockSec),
    totalTokens: toNumber(run.totalTokens)
  };
}

function aggregate(runs: Array<Record<string, unknown>>): Aggregate | null {
  if (runs.length === 0) return null;
  const normalized = runs.map(normalizeRun);
  const out = { n: runs.length } as Aggregate;
  for (const key of METRIC_KEYS) {
    const values = normalized.map((m) => m[key]).filter((v): v is number => v !== null);
    out[key] = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  }
  return out;
}

function deltaOf(treatment: Aggregate | null, control: Aggregate | null): Aggregate | null {
  if (!treatment || !control) return null;
  const out = { n: treatment.n } as Aggregate;
  for (const key of METRIC_KEYS) {
    const tv = treatment[key];
    const cv = control[key];
    out[key] = tv !== null && cv !== null ? tv - cv : null;
  }
  return out;
}

function collectRuns(resultsDir: string): { runs: RunRecord[]; warnings: Warning[] } {
  const runs: RunRecord[] = [];
  const warnings: Warning[] = [];

  const absorb = (value: unknown, file: string): void => {
    const obj = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
    const list: unknown[] | null = Array.isArray(value)
      ? value
      : obj && Array.isArray(obj.runs)
        ? obj.runs
        : obj && obj.task && obj.arm
          ? [value]
          : null;
    if (!list) {
      warnings.push({ file, message: "unrecognized result shape (expected a run, an array, or { runs: [] })" });
      return;
    }
    for (const run of list) {
      const item = run && typeof run === "object" ? (run as Record<string, unknown>) : null;
      const arm = String(item?.arm || "").toLowerCase();
      const task = item?.task || item?.taskId;
      if (!(ARMS as readonly string[]).includes(arm)) {
        warnings.push({ file, message: `skipped run with unknown arm "${String(item?.arm)}"` });
        continue;
      }
      if (!task) {
        warnings.push({ file, message: "skipped run without task id" });
        continue;
      }
      runs.push({ ...(item ?? {}), arm, task: String(task) });
    }
  };

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".json") || entry.name === "summary.json") continue;
      let value: unknown;
      try {
        value = JSON.parse(fs.readFileSync(full, "utf8"));
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push({ file: full, message: `invalid JSON: ${message}` });
        continue;
      }
      absorb(value, full);
    }
  };

  walk(resultsDir);
  return { runs, warnings };
}

function fmt(value: unknown, digits = 3): string {
  if (value === null || value === undefined) return "—";
  return Number(value).toFixed(digits);
}

function deltaCell(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined) return "—";
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(digits)}`;
}

function countsCell(raw: Aggregate | null, vibecode: Aggregate | null): string {
  return `${raw?.n ?? 0} / ${vibecode?.n ?? 0}`;
}

function buildSummary(tasks: BenchmarkTask[], runs: RunRecord[], resultsDir: string): Summary {
  const knownTaskIds = tasks.map((t) => t.id);
  const extraTaskIds = [...new Set(runs.map((r) => r.task))].filter((id) => !knownTaskIds.includes(id));
  const taskIds = [...knownTaskIds, ...extraTaskIds];

  const taskSummaries: TaskSummary[] = taskIds.map((task) => {
    const raw = aggregate(runs.filter((r) => r.task === task && r.arm === "raw"));
    const vibecode = aggregate(runs.filter((r) => r.task === task && r.arm === "vibecode"));
    return { task, raw, vibecode, delta: deltaOf(vibecode, raw) };
  });

  const rawAll = aggregate(runs.filter((r) => r.arm === "raw"));
  const vibecodeAll = aggregate(runs.filter((r) => r.arm === "vibecode"));

  return {
    generatedAt: new Date().toISOString(),
    resultsDir: path.resolve(resultsDir),
    metrics: METRIC_KEYS,
    tasks: taskSummaries,
    overall: { raw: rawAll, vibecode: vibecodeAll, delta: deltaOf(vibecodeAll, rawAll) },
    warnings: []
  };
}

function printTables(summary: Summary): string {
  const lines: string[] = [];
  lines.push("### Parity");
  lines.push("");
  lines.push("| Task | n raw / vibecode | raw hard | vibecode hard | Δ | raw soft | vibecode soft | Δ | raw false-done | vibecode false-done | Δ |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const row = (label: string, raw: Aggregate | null, vibecode: Aggregate | null, delta: Aggregate | null): string =>
    `| ${label} | ${countsCell(raw, vibecode)} | ${fmt(raw?.finalHardParity)} | ${fmt(vibecode?.finalHardParity)} | ${deltaCell(delta?.finalHardParity)} | ${fmt(raw?.finalSoftScore)} | ${fmt(vibecode?.finalSoftScore)} | ${deltaCell(delta?.finalSoftScore)} | ${fmt(raw?.falseDone)} | ${fmt(vibecode?.falseDone)} | ${deltaCell(delta?.falseDone)} |`;
  for (const entry of summary.tasks) lines.push(row(entry.task, entry.raw, entry.vibecode, entry.delta));
  lines.push(row("**overall**", summary.overall.raw, summary.overall.vibecode, summary.overall.delta));

  lines.push("");
  lines.push("### Cost");
  lines.push("");
  lines.push("| Task | n raw / vibecode | raw iters | vibecode iters | Δ | raw wall s | vibecode wall s | Δ | raw tokens | vibecode tokens | Δ |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const costRow = (label: string, raw: Aggregate | null, vibecode: Aggregate | null, delta: Aggregate | null): string =>
    `| ${label} | ${countsCell(raw, vibecode)} | ${fmt(raw?.iterationsToGate, 1)} | ${fmt(vibecode?.iterationsToGate, 1)} | ${deltaCell(delta?.iterationsToGate, 1)} | ${fmt(raw?.wallClockSec, 1)} | ${fmt(vibecode?.wallClockSec, 1)} | ${deltaCell(delta?.wallClockSec, 1)} | ${fmt(raw?.totalTokens, 0)} | ${fmt(vibecode?.totalTokens, 0)} | ${deltaCell(delta?.totalTokens, 0)} |`;
  for (const entry of summary.tasks) lines.push(costRow(entry.task, entry.raw, entry.vibecode, entry.delta));
  lines.push(costRow("**overall**", summary.overall.raw, summary.overall.vibecode, summary.overall.delta));
  lines.push("");
  lines.push("Δ = vibecode − raw. Negative iterations/wall-clock/tokens favours vibecode; positive parity favours vibecode.");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help || process.argv.length <= 2) {
    process.stdout.write(HELP);
    return;
  }

  const tasks = await loadTasks();

  if (flags.list) {
    for (const task of tasks) {
      const domain = task.domain ?? task.ingestOptions({ dir: task.dir }).domain;
      process.stdout.write(`${task.id}  [${domain}]  ${task.title}\n`);
    }
    process.stdout.write(`\n${tasks.length} reference task(s) in ${path.relative(process.cwd(), TASKS_DIR) || "."}\n`);
    return;
  }

  if (flags.prepare) {
    const only = typeof flags.task === "string" ? flags.task : null;
    const selected = only ? tasks.filter((t) => t.id === only) : tasks;
    if (selected.length === 0) throw new Error(`No benchmark task matched ${only ?? "(all)"}`);
    for (const task of selected) {
      const summary = await prepareTask(task);
      const gate = summary.gate ? ` gate=${summary.gate.status}` : "";
      process.stdout.write(
        `prepared ${summary.task}: ${summary.invariants} invariants (${summary.hard} hard / ${summary.soft} soft)${gate}` +
          (summary.warnings.length ? ` warnings=${summary.warnings.join(",")}` : "") +
          "\n"
      );
    }
    process.stdout.write(`golden contracts: ${path.relative(process.cwd(), GOLDEN_DIR) || GOLDEN_DIR}\n`);
    return;
  }

  if (typeof flags.results === "string") {
    const resultsDir = path.resolve(flags.results);
    if (!fs.existsSync(resultsDir) || !fs.statSync(resultsDir).isDirectory()) {
      throw new Error(`--results path is not a directory: ${resultsDir}`);
    }
    const { runs, warnings } = collectRuns(resultsDir);
    const summary = buildSummary(tasks, runs, resultsDir);
    summary.warnings = warnings;

    const out = typeof flags.out === "string" ? path.resolve(flags.out) : DEFAULT_OUT;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(summary, null, 2) + "\n", "utf8");

    process.stdout.write(printTables(summary) + "\n");
    process.stdout.write(`\n${runs.length} run(s) from ${resultsDir}\nsummary: ${out}\n`);
    if (warnings.length) process.stderr.write(`warnings: ${warnings.length} (see summary.json)\n`);
    return;
  }

  process.stderr.write(`No mode selected.\n\n${HELP}`);
  process.exitCode = 2;
}

main().catch((err: unknown) => {
  const detail = err as { stack?: string; message?: string };
  process.stderr.write(`benchmark runner failed: ${detail?.stack || detail?.message || String(err)}\n`);
  process.exitCode = 1;
});
