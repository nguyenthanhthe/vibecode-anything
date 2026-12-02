#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ingest } from "../src/ingestors/index.mjs";
import { verifyContract } from "../src/oracles/index.mjs";
import { makeDefaultContract } from "../src/core/schema.mjs";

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
];
const ARMS = ["raw", "vibecode"];

const HELP = `vibecode-anything benchmark runner

Usage:
  node benchmarks/runner.mjs --list
  node benchmarks/runner.mjs --prepare [--task <id>]
  node benchmarks/runner.mjs --results <dir> [--out <summary.json>]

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

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    let key = token.slice(2);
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

async function loadTasks() {
  if (!fs.existsSync(TASKS_DIR)) return [];
  const dirs = fs
    .readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const tasks = [];
  for (const name of dirs) {
    const file = path.join(TASKS_DIR, name, "task.mjs");
    if (!fs.existsSync(file)) continue;
    const mod = await import(pathToFileURL(file).href);
    if (!mod.id) continue;
    tasks.push({ ...mod, dirName: name, dir: path.join(TASKS_DIR, name) });
  }
  return tasks;
}

async function prepareTask(task) {
  const workDir = path.join(GOLDEN_DIR, ".work", task.id);
  fs.mkdirSync(workDir, { recursive: true });

  const run = async (extra = {}) => {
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

    let report = null;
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
        task.deps || {}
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
      warnings: (result.warnings || []).map((w) => w.code),
      gate: report?.gate ?? null,
      contractPath
    };
  };

  return typeof task.withReference === "function" ? task.withReference({ dir: task.dir }, run) : run();
}

/* ------------------------------------------------------------------ *
 * Results aggregation
 * ------------------------------------------------------------------ */

function toNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeRun(run) {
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

function aggregate(runs) {
  if (runs.length === 0) return null;
  const normalized = runs.map(normalizeRun);
  const out = { n: runs.length };
  for (const key of METRIC_KEYS) {
    const values = normalized.map((m) => m[key]).filter((v) => v !== null);
    out[key] = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  }
  return out;
}

function deltaOf(treatment, control) {
  if (!treatment || !control) return null;
  const out = { n: treatment.n };
  for (const key of METRIC_KEYS) {
    out[key] = treatment[key] !== null && control[key] !== null ? treatment[key] - control[key] : null;
  }
  return out;
}

function collectRuns(resultsDir) {
  const runs = [];
  const warnings = [];

  const absorb = (value, file) => {
    const list = Array.isArray(value)
      ? value
      : Array.isArray(value?.runs)
        ? value.runs
        : value && typeof value === "object" && value.task && value.arm
          ? [value]
          : null;
    if (!list) {
      warnings.push({ file, message: "unrecognized result shape (expected a run, an array, or { runs: [] })" });
      return;
    }
    for (const run of list) {
      const arm = String(run?.arm || "").toLowerCase();
      const task = run?.task || run?.taskId;
      if (!ARMS.includes(arm)) {
        warnings.push({ file, message: `skipped run with unknown arm "${run?.arm}"` });
        continue;
      }
      if (!task) {
        warnings.push({ file, message: "skipped run without task id" });
        continue;
      }
      runs.push({ ...run, arm, task: String(task) });
    }
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".json") || entry.name === "summary.json") continue;
      let value;
      try {
        value = JSON.parse(fs.readFileSync(full, "utf8"));
      } catch (err) {
        warnings.push({ file: full, message: `invalid JSON: ${err.message}` });
        continue;
      }
      absorb(value, full);
    }
  };

  walk(resultsDir);
  return { runs, warnings };
}

function fmt(value, digits = 3) {
  if (value === null || value === undefined) return "—";
  return Number(value).toFixed(digits);
}

function deltaCell(value, digits = 3) {
  if (value === null || value === undefined) return "—";
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(digits)}`;
}

function countsCell(raw, vibecode) {
  return `${raw?.n ?? 0} / ${vibecode?.n ?? 0}`;
}

function buildSummary(tasks, runs, resultsDir) {
  const knownTaskIds = tasks.map((t) => t.id);
  const extraTaskIds = [...new Set(runs.map((r) => r.task))].filter((id) => !knownTaskIds.includes(id));
  const taskIds = [...knownTaskIds, ...extraTaskIds];

  const taskSummaries = taskIds.map((task) => {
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

function printTables(summary) {
  const lines = [];
  lines.push("### Parity");
  lines.push("");
  lines.push("| Task | n raw / vibecode | raw hard | vibecode hard | Δ | raw soft | vibecode soft | Δ | raw false-done | vibecode false-done | Δ |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const row = (label, raw, vibecode, delta) =>
    `| ${label} | ${countsCell(raw, vibecode)} | ${fmt(raw?.finalHardParity)} | ${fmt(vibecode?.finalHardParity)} | ${deltaCell(delta?.finalHardParity)} | ${fmt(raw?.finalSoftScore)} | ${fmt(vibecode?.finalSoftScore)} | ${deltaCell(delta?.finalSoftScore)} | ${fmt(raw?.falseDone)} | ${fmt(vibecode?.falseDone)} | ${deltaCell(delta?.falseDone)} |`;
  for (const entry of summary.tasks) lines.push(row(entry.task, entry.raw, entry.vibecode, entry.delta));
  lines.push(row("**overall**", summary.overall.raw, summary.overall.vibecode, summary.overall.delta));

  lines.push("");
  lines.push("### Cost");
  lines.push("");
  lines.push("| Task | n raw / vibecode | raw iters | vibecode iters | Δ | raw wall s | vibecode wall s | Δ | raw tokens | vibecode tokens | Δ |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const costRow = (label, raw, vibecode, delta) =>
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

async function main() {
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

main().catch((err) => {
  process.stderr.write(`benchmark runner failed: ${err?.stack || err?.message || String(err)}\n`);
  process.exitCode = 1;
});
