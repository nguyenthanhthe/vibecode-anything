import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitCommand, runCommand } from "../core/exec.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import type {
  CommandExecResult,
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  JsonSchema
} from "../core/types.js";

const DEFAULT_TIMEOUT = 5000;
const MAX_SUBCOMMANDS = 12;
const MAX_HOLDOUT_PROBES = 12;
const VALUE_FLAG_RE = /(--[a-z][a-z0-9_-]*)(?:\s+|\s*=\s*)(?:<[a-z0-9_|-]+>|\[[a-z0-9_|-]+\]|[A-Z_]{2,})/gi;
const STDIN_HELP_RE = /\bstdin\b|\bstandard input\b|\bpipe\b/i;

function firstLineOrToken(text: string, maxLen: number): string {
  const line = String(text || "").trim().split(/\r?\n/).find((l) => l.trim())?.trim() || "";
  return line.slice(0, maxLen);
}

interface CliProbeEntry {
  args: string[];
  name?: string;
  stdin?: string;
  env?: Record<string, string | undefined>;
  expected?: InvariantExpected;
  explicit?: boolean;
  subcommand?: boolean;
}

function parseHelpSubcommands(stdout: unknown): string[] {
  const lines = String(stdout || "").split(/\r?\n/);
  const cmds = new Set<string>();
  let inCommands = false;
  for (const line of lines) {
    if (/^\s*(commands?|available commands?)\s*:?\s*$/i.test(line)) { inCommands = true; continue; }
    if (inCommands && /^\S/.test(line)) break;
    const m = line.match(/^\s{1,12}([a-z][a-z0-9_-]*)(?:\s{2,}|\t|\s+[-–—]|\s+<).*$/i);
    if (m && !m[1].startsWith("-") && !["usage", "options", "commands", "flags", "examples"].includes(m[1].toLowerCase())) {
      cmds.add(m[1]);
    }
  }
  // Fallback: generic "  cmd  description" lines
  if (cmds.size === 0) {
    for (const line of lines) {
      const m = line.match(/^\s{2,}([a-z][a-z0-9_-]*)\s{2,}[^\s]/i);
      if (m) cmds.add(m[1]);
    }
  }
  return [...cmds].slice(0, MAX_SUBCOMMANDS);
}

function synthesizeSchema(value: unknown): JsonSchema {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", items: value.length ? synthesizeSchema(value[0]) : {} };
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const properties: Record<string, JsonSchema> = {};
    for (const [k, v] of Object.entries(obj)) properties[k] = synthesizeSchema(v);
    return { type: "object", required: Object.keys(obj), properties };
  }
  return { type: typeof value };
}

function slug(args: readonly string[]): string {
  if (!args || args.length === 0) return "noargs";
  return args
    .join("-")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "probe";
}

function probeKey(args: readonly string[], stdin: string | undefined, env: Record<string, string | undefined> | undefined): string {
  return JSON.stringify({ args, stdin: stdin ?? null, env: env ?? null });
}

function resolveCommandTokens(tokens: readonly string[], workspaceCwd?: string): string[] {
  const baseCwd = workspaceCwd || process.cwd();
  return tokens.map((tok, idx) => {
    if (!tok) return tok;
    if (idx === 0) {
      if ((tok.startsWith(".") || tok.includes("/") || tok.includes("\\")) && fs.existsSync(path.resolve(baseCwd, tok))) {
        return path.resolve(baseCwd, tok);
      }
      return tok;
    }
    if (!tok.startsWith("-") && fs.existsSync(path.resolve(baseCwd, tok))) {
      return path.resolve(baseCwd, tok);
    }
    return tok;
  });
}

/** Build expected assertions from observed probe output. */
function buildExpected({
  args,
  run,
  subcommands,
  explicit = false
}: {
  args: string[];
  run: CommandExecResult;
  subcommands: string[];
  explicit?: boolean;
}): InvariantExpected {
  const expected: InvariantExpected = {
    ...(run.exitCode !== null ? { exitCode: run.exitCode } : {})
  };
  const stdout = run.stdout || "";
  const stderr = run.stderr || "";
  const trimmed = stdout.trim();

  let parsed: unknown = null;
  if (trimmed && (/^[{[]/.test(trimmed))) {
    try { parsed = JSON.parse(trimmed); } catch { /* ignore */ }
  }

  if (parsed !== null) {
    expected.jsonSchema = synthesizeSchema(parsed);
    expected.goldenStdout = stdout;
    expected.normalize = ["crlf", "ansi"];
  } else if (explicit) {
    if (stdout.length > 0) {
      expected.goldenStdout = stdout;
      expected.normalize = ["crlf", "ansi"];
    }
    if (run.exitCode !== 0 && stderr.trim().length > 0) {
      const firstLine = stderr.trim().split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 80);
      if (firstLine) expected.stderrContains = [firstLine];
    }
  } else {
    // Pick stable landmark text tokens
    const common = ["Usage", "Commands", "Options", "Available", "help"];
    const tokens = common.filter((t) => stdout.includes(t));
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      const extra = subcommands.filter((s) => stdout.includes(s)).slice(0, 4);
      const all = [...new Set([...tokens, ...extra])];
      if (all.length) expected.stdoutContains = all;
    } else if (subcommands.length > 0 && args.length >= 1) {
      const all = [...new Set(tokens)];
      if (all.length) expected.stdoutContains = all;
    } else if (tokens.length > 0) {
      expected.stdoutContains = tokens;
    }
    const version = stdout.match(/\b\d+\.\d+(?:\.\d+)?\b/);
    if (version) expected.stdoutRegex = [String(version[0]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")];
  }

  return expected;
}

/**
 * Safe sandboxed CLI auto-prober.
 * Runs every probe inside a temporary directory — never the user's workspace.
 */
export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "CLI ingestor requires --source <command>");
  }

  const tokens = splitCommand(source);
  if (tokens.length === 0) throw new VibecodeError("TARGET_MISSING", "CLI source command is empty");
  const resolvedTokens = resolveCommandTokens(tokens, options.cwd);
  const [target, ...baseArgs] = resolvedTokens;

  const sandbox = deps.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-probe-"));
  const ownsSandbox = !deps.tmpDir;
  const warnings: Diagnostic[] = [];
  const seen = new Set<string>();
  const probes: CliProbeEntry[] = [];

  const addProbe = (args: string[], meta: Omit<CliProbeEntry, "args"> = {}): void => {
    const key = probeKey(args, meta.stdin, meta.env);
    if (seen.has(key)) return;
    seen.add(key);
    probes.push({ args, ...meta });
  };

  addProbe(["--help"], { name: "help" });
  addProbe(["-h"], { name: "help-short" });
  addProbe(["--version"], { name: "version" });
  addProbe(["--__vibecode_unknown_flag__"], { name: "unknown-flag" });
  addProbe([], { name: "no-args" });

  // Explicit probes
  const explicit = options.probes || [];
  const probeList = Array.isArray(explicit) ? explicit : [explicit];
  for (const p of probeList) {
    if (typeof p === "string") addProbe(splitCommand(p), { name: "custom", explicit: true });
    else if (p && Array.isArray(p.args)) {
      addProbe(p.args, { name: p.name || "custom", stdin: p.stdin, env: p.env, expected: p.expected, explicit: true });
    }
  }

  let subcommands: string[] = [];
  let helpStdout = "";
  let helpStderr = "";
  try {
    const helpRun = runCommand(target, [...baseArgs, "--help"], {
      stdin: "",
      cwd: sandbox,
      timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT,
      env: { NO_COLOR: "1" }
    });
    helpStdout = helpRun.stdout || "";
    helpStderr = helpRun.stderr || "";
    subcommands = parseHelpSubcommands(helpStdout);
    if (subcommands.length === 0) subcommands = parseHelpSubcommands(helpStderr);
    for (const cmd of subcommands) addProbe([cmd, "--help"], { name: `cmd-${cmd}`, subcommand: true });
  } catch (err: unknown) {
    warnings.push({ code: "EXEC_ERROR", message: `Help probe failed: ${errorMessage(err)}` });
  }

  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  const subcommandHelpOutputs: Array<{ subcommand: string; stdout: string }> = [];
  try {
    for (const probe of probes) {
      const run = runCommand(target, [...baseArgs, ...probe.args], {
        stdin: probe.stdin !== undefined ? probe.stdin : "",
        cwd: sandbox,
        timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT,
        env: { NO_COLOR: "1", ...(probe.env || {}) }
      });
      if (run.timedOut) {
        warnings.push({ code: "EXEC_TIMEOUT", message: `Probe ${probe.args.join(" ")} timed out; skipped` });
        continue;
      }
      if (run.error && run.exitCode === null) {
        warnings.push({ code: "EXEC_ERROR", message: `Probe ${probe.args.join(" ")} failed: ${run.error.message}` });
        continue;
      }
      if (probe.subcommand && probe.args.length === 2 && probe.args[1] === "--help") {
        subcommandHelpOutputs.push({ subcommand: probe.args[0], stdout: run.stdout || "" });
      }
      const expected: InvariantExpected = probe.expected
        ? { ...probe.expected }
        : buildExpected({ args: probe.args, run, subcommands, explicit: Boolean(probe.explicit) });
      let id = `inv-cli-${slug(probe.args)}`;
      if (usedIds.has(id)) {
        const named = probe.name ? `inv-cli-${slug([slug(probe.args), probe.name])}` : "";
        if (named && !usedIds.has(named)) id = named;
        else {
          let n = 2;
          while (usedIds.has(`${id}-${n}`)) n++;
          id = `${id}-${n}`;
        }
      }
      usedIds.add(id);
      invariants.push({
        id,
        domain: "cli",
        type: "command",
        severity: "hard",
        description: `CLI probe: ${probe.args.join(" ") || "(no args)"}${probe.name && probe.explicit ? ` (${probe.name})` : ""}`,
        tags: ["cli", "auto-probe", ...(probe.explicit ? ["explicit"] : [])],
        sourceId: "src-1",
        input: {
          args: probe.args,
          stdin: probe.stdin !== undefined ? probe.stdin : null,
          env: { NO_COLOR: "1", ...(probe.env || {}) },
          cwd: ".",
          timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT
        },
        expected,
        tolerance: {}
      });
    }

    // Synthesize up to MAX_HOLDOUT_PROBES negative/boundary holdout probes.
    let holdoutCount = 0;
    const emitHoldoutProbe = (opts: {
      baseId: string;
      args: string[];
      stdin: string;
      description: string;
      holdoutHint: string;
      tags: string[];
    }): void => {
      if (holdoutCount >= MAX_HOLDOUT_PROBES) return;
      const run = runCommand(target, [...baseArgs, ...opts.args], {
        stdin: opts.stdin,
        cwd: sandbox,
        timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT,
        env: { NO_COLOR: "1" }
      });
      if (run.timedOut || run.exitCode === null || run.exitCode === 0) return;
      let id = opts.baseId;
      if (usedIds.has(id)) {
        let n = 2;
        while (usedIds.has(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      usedIds.add(id);
      holdoutCount++;
      const stderrSnippet = firstLineOrToken(run.stderr || "", 64);
      const expected: InvariantExpected = {
        exitCode: run.exitCode,
        ...(stderrSnippet ? { stderrContains: [stderrSnippet] } : {})
      };
      invariants.push({
        id,
        domain: "cli",
        type: "command",
        severity: "hard",
        holdout: true,
        holdoutHint: opts.holdoutHint,
        description: opts.description,
        tags: opts.tags,
        sourceId: "src-1",
        input: {
          args: opts.args,
          stdin: opts.stdin,
          env: { NO_COLOR: "1" },
          cwd: ".",
          timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT
        },
        expected,
        tolerance: {}
      });
    };

    const valueFlags: Array<{ subcommand: string | null; flag: string }> = [];
    const seenFlags = new Set<string>();
    const helpSources: Array<{ subcommand: string | null; stdout: string }> = [
      { subcommand: null, stdout: helpStdout },
      ...subcommandHelpOutputs
    ];
    for (const hs of helpSources) {
      VALUE_FLAG_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VALUE_FLAG_RE.exec(hs.stdout)) !== null) {
        const flag = m[1];
        if (seenFlags.has(flag)) continue;
        seenFlags.add(flag);
        valueFlags.push({ subcommand: hs.subcommand, flag });
        if (valueFlags.length >= 6) break;
      }
      if (valueFlags.length >= 6) break;
    }

    for (const { subcommand, flag } of valueFlags) {
      if (holdoutCount >= MAX_HOLDOUT_PROBES) break;
      const args = subcommand ? [subcommand, flag] : [flag];
      emitHoldoutProbe({
        baseId: `inv-cli-holdout-missing-${slug(args)}`,
        args,
        stdin: "",
        description: `CLI holdout probe: missing value for ${args.join(" ")}`,
        holdoutHint: `Missing value handling for ${flag}`,
        tags: ["holdout", "negative", "flag"]
      });
    }

    const stdinSubcommands = subcommandHelpOutputs
      .filter((s) => STDIN_HELP_RE.test(s.stdout))
      .map((s) => s.subcommand)
      .slice(0, 4);
    for (const subcommand of stdinSubcommands) {
      for (const [kind, stdinVal] of [["empty", ""], ["bad-json", "{bad-json"]] as const) {
        if (holdoutCount >= MAX_HOLDOUT_PROBES) break;
        emitHoldoutProbe({
          baseId: `inv-cli-holdout-stdin-${slug([subcommand, kind])}`,
          args: [subcommand],
          stdin: stdinVal,
          description: `CLI holdout probe: ${kind} stdin for ${subcommand}`,
          holdoutHint: `Invalid or empty stdin handling for ${subcommand}`,
          tags: ["holdout", "negative", "stdin"]
        });
      }
    }

    if (holdoutCount < MAX_HOLDOUT_PROBES) {
      emitHoldoutProbe({
        baseId: "inv-cli-holdout-unknown-cmd",
        args: ["__vibecode_unknown_cmd__"],
        stdin: "",
        description: "CLI holdout probe: unknown subcommand rejection",
        holdoutHint: "Unknown subcommand rejection",
        tags: ["holdout", "negative", "subcommand"]
      });
    }
  } finally {
    if (ownsSandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  }

  if (invariants.length > 0 && invariants.every((i) => i.expected.exitCode !== 0) && /Cannot find module|MODULE_NOT_FOUND|No such file/i.test(helpStderr)) {
    warnings.push({ code: "EXEC_ERROR", message: `Every probe exited non-zero (${helpStderr.trim().split(/\r?\n/)[0]}). Check --source path.` });
  }

  if (invariants.length === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "No CLI probes succeeded; contract has no invariants." });
  }

  return {
    domain: "cli",
    sources: [
      { id: "src-1", kind: "cli", ref: source, meta: { command: source } }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}

export { parseHelpSubcommands, synthesizeSchema };
