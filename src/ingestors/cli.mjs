import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitCommand, runCommand } from "../core/exec.mjs";
import { VibecodeError } from "../core/errors.mjs";

const DEFAULT_TIMEOUT = 5000;
const MAX_SUBCOMMANDS = 12;

function parseHelpSubcommands(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const cmds = new Set();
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

function synthesizeSchema(value) {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", items: value.length ? synthesizeSchema(value[0]) : {} };
  if (typeof value === "object") {
    const properties = {};
    for (const [k, v] of Object.entries(value)) properties[k] = synthesizeSchema(v);
    return { type: "object", required: Object.keys(value), properties };
  }
  return { type: typeof value };
}

function slug(args) {
  if (!args || args.length === 0) return "noargs";
  return args
    .join("-")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "probe";
}

function probeKey(args, stdin, env) {
  return JSON.stringify({ args, stdin: stdin ?? null, env: env ?? null });
}

function resolveCommandTokens(tokens, workspaceCwd) {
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
function buildExpected({ args, run, subcommands, explicit = false }) {
  const expected = { exitCode: run.exitCode };
  const stdout = run.stdout || "";
  const stderr = run.stderr || "";
  const trimmed = stdout.trim();

  let parsed = null;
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
export async function ingest(options = {}, deps = {}) {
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
  const warnings = [];
  const seen = new Set();
  const probes = [];

  const addProbe = (args, meta = {}) => {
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

  let subcommands = [];
  let helpStderr = "";
  try {
    const helpRun = runCommand(target, [...baseArgs, "--help"], {
      stdin: "",
      cwd: sandbox,
      timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT,
      env: { NO_COLOR: "1" }
    });
    helpStderr = helpRun.stderr || "";
    subcommands = parseHelpSubcommands(helpRun.stdout);
    if (subcommands.length === 0) subcommands = parseHelpSubcommands(helpRun.stderr);
    for (const cmd of subcommands) addProbe([cmd, "--help"], { name: `cmd-${cmd}`, subcommand: true });
  } catch (err) {
    warnings.push({ code: "EXEC_ERROR", message: `Help probe failed: ${err.message}` });
  }

  const invariants = [];
  const usedIds = new Set();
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
      const expected = probe.expected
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
