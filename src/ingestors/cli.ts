import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatCommandSpecForDisplay, resolveCommandTokens } from "../core/config.js";
import { normalizeText } from "../core/diff.js";
import { splitCommand } from "../core/exec.js";
import {
  DETERMINISTIC_CLI_ENV,
  diffFsSnapshots,
  resolveCommandForSandbox,
  runSandboxedCommand,
  sha256Text,
  takeFsSnapshot
} from "../core/fs-snapshot.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import type {
  CommandExecResult,
  Diagnostic,
  FsEffectEntry,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  JsonSchema
} from "../core/types.js";

const DEFAULT_TIMEOUT = 15_000;
const MAX_SUBCOMMANDS = 12;
const MAX_HOLDOUT_PROBES = 8;
const MAX_VALUE_FLAG_PROBES = 4;
const MAX_STDIN_TARGETS = 3;
const VALUE_FLAG_RE =
  /(?<![a-zA-Z0-9_-])(--[a-zA-Z][a-zA-Z0-9_-]*)(?:[ \t]+(?:<[a-zA-Z0-9_|-]+>|\[[a-zA-Z0-9_|-]+\]|[A-Z][A-Z0-9_]+(?=\s|$|[,;.)\]]))|[ \t]*=[ \t]*(?:<[a-zA-Z0-9_|-]+>|\[[a-zA-Z0-9_|-]+\]|[a-zA-Z0-9_|-]+))/g;
const STDIN_HELP_RE = /\bstdin\b|\bstandard input\b|\bpipe\b/i;

interface CliProbeEntry {
  args: string[];
  name?: string;
  stdin?: string;
  env?: Record<string, string | undefined>;
  expected?: InvariantExpected;
  explicit?: boolean;
  subcommand?: boolean;
  holdout?: boolean;
  holdoutHint?: string;
}

const BRITTLE_STDERR_RE =
  /^\s*Traceback \(most recent call last\):|\bnode:internal\/|^\s*at\s+.*:\d+:\d+|\bthread\s+'[^']+'\s+panicked\b|^\s*panic:\s|The system cannot find the file specified|No such file or directory|\(os error \d+\)|\bENOENT\b|[A-Za-z]:\\(?:Users|Windows|Program Files)[^\s]*|\/(?:Users|home|tmp|var\/folders)\/[^\s]+/i;

function isBrittleRuntimeStderrLine(line: string): boolean {
  return BRITTLE_STDERR_RE.test(line);
}

function computeCliReferenceHash(run: CommandExecResult): string | undefined {
  const normStdout = normalizeText(run.stdout || "", ["crlf", "ansi"]);
  const normStderr = normalizeText(run.stderr || "", ["crlf", "ansi"]);
  if (normStdout.length === 0 && normStderr.length === 0) return undefined;
  return sha256Text(JSON.stringify({ exitCode: run.exitCode, stdout: normStdout, stderr: normStderr }));
}

const NON_COMMAND_SECTION_RE =
  /^\s*(examples?|options?|flags?|arguments?|positional arguments?|optional arguments?|usage|environment|env|notes?|author|copyright|see also|version|exit codes?)\s*:?\s*$/i;

function parseHelpSubcommands(stdout: unknown): string[] {
  const lines = String(stdout || "").split(/\r?\n/);
  const cmds = new Set<string>();
  let inCommands = false;
  for (const line of lines) {
    if (/^\s*(commands?|available commands?|subcommands?)\s*:?\s*$/i.test(line)) { inCommands = true; continue; }
    if (inCommands && /^\S/.test(line)) { inCommands = false; continue; }
    if (!inCommands) continue;
    const m = line.match(/^\s{1,12}([a-z][a-z0-9_-]*)(?:\s{2,}|\t|\s+[-–—]|\s+<).*$/i);
    if (m && !m[1].startsWith("-") && !["usage", "options", "commands", "flags", "examples"].includes(m[1].toLowerCase())) {
      cmds.add(m[1]);
    }
  }
  // Fallback: generic "  cmd  description" lines outside Options/Examples/Arguments sections
  if (cmds.size === 0) {
    let skipSection = false;
    for (const line of lines) {
      if (NON_COMMAND_SECTION_RE.test(line)) { skipSection = true; continue; }
      if (/^\S/.test(line) && !/^\s*$/.test(line)) { skipSection = false; }
      if (skipSection) continue;
      const m = line.match(/^\s{2,}([a-z][a-z0-9_-]*)\s{2,}[^\s]/i);
      if (m && !["usage", "options", "commands", "flags", "examples", "arguments"].includes(m[1].toLowerCase())) {
        cmds.add(m[1]);
      }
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

function extractValueFlags(helpText: string): string[] {
  const flags: string[] = [];
  for (const match of helpText.matchAll(VALUE_FLAG_RE)) {
    if (match[1]) flags.push(match[1]);
  }
  return flags;
}

function firstNonEmptyLine(text: string, maxLen = 64): string {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ? line.slice(0, maxLen) : "";
}

function allocateId(baseId: string, usedIds: Set<string>): string {
  let id = baseId;
  if (usedIds.has(id)) {
    let n = 2;
    while (usedIds.has(`${baseId}-${n}`)) n++;
    id = `${baseId}-${n}`;
  }
  usedIds.add(id);
  return id;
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
    ...(run.exitCode !== null ? { exitCode: run.exitCode } : {}),
    normalize: ["crlf", "ansi"]
  };
  const refHash = computeCliReferenceHash(run);
  if (refHash) expected.referenceOutputHash = refHash;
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
  } else if (explicit) {
    if (stdout.length > 0) {
      expected.goldenStdout = stdout;
    }
    if (run.exitCode !== 0 && stderr.trim().length > 0) {
      const firstLine = stderr.trim().split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 80);
      if (firstLine && !isBrittleRuntimeStderrLine(firstLine)) {
        expected.stderrContains = [firstLine];
      } else {
        expected.stderrNonEmpty = true;
      }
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
  const hasArgv = Array.isArray(options.sourceArgv) && options.sourceArgv.length > 0;
  const source =
    typeof options.source === "string" && options.source.trim().length > 0
      ? options.source
      : hasArgv
        ? formatCommandSpecForDisplay(options.sourceArgv!)
        : "";
  if (!hasArgv && !source) {
    throw new VibecodeError("TARGET_MISSING", "CLI ingestor requires --source <command>");
  }

  const tokens = hasArgv ? resolveCommandTokens(options.sourceArgv!) : splitCommand(source);
  if (tokens.length === 0) throw new VibecodeError("TARGET_MISSING", "CLI source command is empty");
  const resolvedTokens = resolveCommandForSandbox(tokens, options.cwd);
  const [target, ...baseArgs] = resolvedTokens;

  const fsDiffEnabled = options.fsDiff === true;
  const noDefaultProbes = options.noDefaultProbes === true;
  const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT;
  const buildPersistedEnv = (probeEnv?: Record<string, string | undefined>): Record<string, string | undefined> => ({
    NO_COLOR: "1",
    ...(options.env || {}),
    ...(probeEnv || {})
  });
  const buildExecEnv = (probeEnv?: Record<string, string | undefined>): Record<string, string | undefined> => ({
    ...DETERMINISTIC_CLI_ENV,
    NO_COLOR: "1",
    ...(options.env || {}),
    ...(probeEnv || {})
  });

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

  if (!noDefaultProbes) {
    addProbe(["--help"], { name: "help" });
    addProbe(["-h"], { name: "help-short" });
    addProbe(["--version"], { name: "version" });
    addProbe(["--__vibecode_unknown_flag__"], { name: "unknown-flag" });
    addProbe([], { name: "no-args" });
  }

  // Explicit probes (supports holdout: true / holdoutHint on objects, plus --holdout-probes)
  const addExplicitList = (raw: unknown, forceHoldout: boolean): void => {
    if (!raw) return;
    const list = Array.isArray(raw) ? raw : [raw];
    for (const p of list) {
      if (typeof p === "string") {
        addProbe(splitCommand(p), { name: "custom", explicit: true, ...(forceHoldout ? { holdout: true } : {}) });
      } else if (Array.isArray(p)) {
        addProbe([...p], { name: "custom", explicit: true, ...(forceHoldout ? { holdout: true } : {}) });
      } else if (p && typeof p === "object" && "args" in p && Array.isArray((p as { args: unknown }).args)) {
        const obj = p as {
          args: string[];
          name?: string;
          stdin?: string;
          env?: Record<string, string | undefined>;
          expected?: InvariantExpected;
          holdout?: boolean;
          holdoutHint?: string;
        };
        const isHoldout = forceHoldout || obj.holdout === true;
        addProbe(obj.args, {
          name: obj.name || "custom",
          stdin: obj.stdin,
          env: obj.env,
          expected: obj.expected,
          explicit: true,
          ...(isHoldout ? { holdout: true } : {}),
          ...(typeof obj.holdoutHint === "string" && obj.holdoutHint.trim() ? { holdoutHint: obj.holdoutHint.trim() } : {})
        });
      }
    }
  };
  addExplicitList(options.probes, false);
  addExplicitList(options.holdoutProbes, true);

  const runProbe = async (
    probeArgs: string[],
    stdin: string,
    probeEnv?: Record<string, string | undefined>
  ): Promise<{ run: CommandExecResult; fsEffects?: FsEffectEntry[] }> => {
    if (!fsDiffEnabled) {
      const run = await runSandboxedCommand(target, [...baseArgs, ...probeArgs], {
        stdin,
        cwd: sandbox,
        timeoutMs,
        env: buildExecEnv(probeEnv)
      });
      return { run };
    }
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-fs-"));
    try {
      const before = takeFsSnapshot(probeDir);
      const run = await runSandboxedCommand(target, [...baseArgs, ...probeArgs], {
        stdin,
        cwd: probeDir,
        timeoutMs,
        env: buildExecEnv(probeEnv)
      });
      const after = takeFsSnapshot(probeDir);
      return { run, fsEffects: diffFsSnapshots(before, after) };
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  };

  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  const subcommandHelp = new Map<string, string>();
  let helpStderr = "";
  let rootHelpText = "";
  let subcommands: string[] = [];
  let holdoutCount = 0;

  const emitHoldoutProbe = async ({
    args,
    stdin,
    baseId,
    description,
    holdoutHint,
    tags
  }: {
    args: string[];
    stdin: string;
    baseId: string;
    description: string;
    holdoutHint: string;
    tags: string[];
  }): Promise<void> => {
    if (holdoutCount >= MAX_HOLDOUT_PROBES) return;
    const { run, fsEffects } = await runProbe(args, stdin);
    if (run.timedOut || (run.error && run.exitCode === null) || run.exitCode === null || run.exitCode === 0) {
      return;
    }
    const firstErrLine = firstNonEmptyLine(run.stderr, 64);
    const refHash = computeCliReferenceHash(run);
    const keepSafeErr = firstErrLine && !isBrittleRuntimeStderrLine(firstErrLine) && !tags.includes("subcommand");
    const expected: InvariantExpected = {
      exitCode: run.exitCode,
      normalize: ["crlf", "ansi"],
      ...(refHash ? { referenceOutputHash: refHash } : {}),
      ...(keepSafeErr ? { stderrContains: [firstErrLine] } : firstErrLine ? { stderrNonEmpty: true } : {}),
      ...(fsDiffEnabled && fsEffects !== undefined ? { fsEffects } : {})
    };
    const id = allocateId(baseId, usedIds);
    invariants.push({
      id,
      domain: "cli",
      type: "command",
      severity: "hard",
      description,
      tags,
      sourceId: "src-1",
      holdout: true,
      holdoutHint,
      input: {
        args,
        stdin,
        env: buildPersistedEnv(),
        cwd: ".",
        timeoutMs,
        ...(fsDiffEnabled ? { fsDiff: true } : {})
      },
      expected,
      tolerance: {}
    });
    holdoutCount++;
  };

  try {
    if (!noDefaultProbes) {
      try {
        const helpRun = await runSandboxedCommand(target, [...baseArgs, "--help"], {
          stdin: "",
          cwd: sandbox,
          timeoutMs,
          env: buildExecEnv()
        });
        helpStderr = helpRun.stderr || "";
        if (!helpRun.timedOut && !(helpRun.error && helpRun.exitCode === null)) {
          rootHelpText = `${helpRun.stdout || ""}\n${helpRun.stderr || ""}`;
        }
        subcommands = parseHelpSubcommands(helpRun.stdout);
        if (subcommands.length === 0) subcommands = parseHelpSubcommands(helpRun.stderr);
        for (const cmd of subcommands) addProbe([cmd, "--help"], { name: `cmd-${cmd}`, subcommand: true });
      } catch (err: unknown) {
        warnings.push({ code: "EXEC_ERROR", message: `Help probe failed: ${errorMessage(err)}` });
      }
    }

    for (const probe of probes) {
      const { run, fsEffects } = await runProbe(
        probe.args,
        probe.stdin !== undefined ? probe.stdin : "",
        probe.env
      );
      if (run.timedOut) {
        warnings.push({ code: "EXEC_TIMEOUT", message: `Probe ${probe.args.join(" ")} timed out; skipped` });
        continue;
      }
      if (run.error && run.exitCode === null) {
        warnings.push({ code: "EXEC_ERROR", message: `Probe ${probe.args.join(" ")} failed: ${run.error.message}` });
        continue;
      }
      if (
        probe.args.length === 2 &&
        probe.args[1] === "--help" &&
        subcommands.includes(probe.args[0]) &&
        !subcommandHelp.has(probe.args[0])
      ) {
        subcommandHelp.set(probe.args[0], `${run.stdout || ""}\n${run.stderr || ""}`);
      }
      const expected: InvariantExpected = probe.expected
        ? { ...probe.expected }
        : buildExpected({ args: probe.args, run, subcommands, explicit: Boolean(probe.explicit) });
      if (fsDiffEnabled && fsEffects !== undefined && expected.fsEffects === undefined) {
        expected.fsEffects = fsEffects;
      }
      const isHoldoutProbe = probe.holdout === true;
      let id = isHoldoutProbe ? "inv-cli-holdout-probe" : `inv-cli-${slug(probe.args)}`;
      if (usedIds.has(id)) {
        const named = !isHoldoutProbe && probe.name ? `inv-cli-${slug([slug(probe.args), probe.name])}` : "";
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
        description: `${isHoldoutProbe ? "Holdout " : ""}CLI probe: ${probe.args.join(" ") || "(no args)"}${probe.name && probe.explicit ? ` (${probe.name})` : ""}`,
        tags: ["cli", ...(isHoldoutProbe ? ["holdout"] : ["auto-probe"]), ...(probe.explicit ? ["explicit"] : [])],
        sourceId: "src-1",
        ...(isHoldoutProbe ? { holdout: true, holdoutHint: probe.holdoutHint || "CLI holdout probe failed" } : {}),
        input: {
          args: probe.args,
          stdin: probe.stdin !== undefined ? probe.stdin : null,
          env: buildPersistedEnv(probe.env),
          cwd: ".",
          timeoutMs,
          ...(fsDiffEnabled ? { fsDiff: true } : {})
        },
        expected,
        tolerance: {}
      });
    }

    if (!noDefaultProbes) {
      // 1. Value-flag missing-value holdout probes (max 4 flags, deduped by flag name)
      const seenFlags = new Set<string>();
      const flagCandidates: Array<{ args: string[]; flag: string }> = [];
      const collectFlagsFrom = (helpText: string, prefixArgs: string[]): void => {
        for (const flag of extractValueFlags(helpText)) {
          const norm = flag.toLowerCase();
          if (norm === "--help" || norm === "--version" || seenFlags.has(norm)) continue;
          seenFlags.add(norm);
          flagCandidates.push({ args: [...prefixArgs, flag], flag });
          if (flagCandidates.length >= MAX_VALUE_FLAG_PROBES) break;
        }
      };
      for (const cmd of subcommands) {
        if (flagCandidates.length >= MAX_VALUE_FLAG_PROBES) break;
        collectFlagsFrom(subcommandHelp.get(cmd) || "", [cmd]);
      }
      if (flagCandidates.length < MAX_VALUE_FLAG_PROBES) {
        collectFlagsFrom(rootHelpText, []);
      }
      for (const candidate of flagCandidates) {
        if (holdoutCount >= MAX_HOLDOUT_PROBES) break;
        await emitHoldoutProbe({
          args: candidate.args,
          stdin: "",
          baseId: `inv-cli-holdout-missing-${slug(candidate.args)}`,
          description: `Holdout CLI probe: ${candidate.args.join(" ")} (missing flag value)`,
          holdoutHint: `Missing value handling for ${candidate.flag}`,
          tags: ["cli", "holdout", "negative", "flag"]
        });
      }

      // 2. Stdin-accepting command holdout probes (max 3 command targets)
      const stdinTargets: Array<{ args: string[]; label: string }> = [];
      for (const cmd of subcommands) {
        if (stdinTargets.length >= MAX_STDIN_TARGETS) break;
        if (STDIN_HELP_RE.test(subcommandHelp.get(cmd) || "")) {
          stdinTargets.push({ args: [cmd], label: cmd });
        }
      }
      if (stdinTargets.length < MAX_STDIN_TARGETS && STDIN_HELP_RE.test(rootHelpText)) {
        stdinTargets.push({ args: [], label: "" });
      }
      for (const targetCmd of stdinTargets) {
        if (holdoutCount >= MAX_HOLDOUT_PROBES) break;
        const hint = `Invalid or empty stdin handling${targetCmd.label ? ` for ${targetCmd.label}` : ""}`;
        const emptyAlreadyProbed =
          seen.has(probeKey(targetCmd.args, "", undefined)) ||
          seen.has(probeKey(targetCmd.args, undefined, undefined));
        if (!emptyAlreadyProbed) {
          await emitHoldoutProbe({
            args: targetCmd.args,
            stdin: "",
            baseId: `inv-cli-holdout-stdin-${slug([...targetCmd.args, "empty"])}`,
            description: `Holdout CLI probe: ${targetCmd.args.join(" ") || "(no args)"} (empty stdin)`,
            holdoutHint: hint,
            tags: ["cli", "holdout", "negative", "stdin"]
          });
        }
        if (holdoutCount >= MAX_HOLDOUT_PROBES) break;
        if (!seen.has(probeKey(targetCmd.args, "{bad-json", undefined))) {
          await emitHoldoutProbe({
            args: targetCmd.args,
            stdin: "{bad-json",
            baseId: `inv-cli-holdout-stdin-${slug([...targetCmd.args, "bad-json"])}`,
            description: `Holdout CLI probe: ${targetCmd.args.join(" ") || "(no args)"} (bad-json stdin)`,
            holdoutHint: hint,
            tags: ["cli", "holdout", "negative", "stdin"]
          });
        }
      }

      // 3. Unknown subcommand holdout probe (skip when CLI defines no subcommands and expects a positional [FILE])
      const takesPositionalFileOnly =
        subcommands.length === 0 && /(?:\[FILE[^\]]*\]|<FILE[^>]*>|\bFILE\.\.\.)/i.test(rootHelpText);
      if (holdoutCount < MAX_HOLDOUT_PROBES && !takesPositionalFileOnly) {
        await emitHoldoutProbe({
          args: ["__vibecode_unknown_cmd__"],
          stdin: "",
          baseId: "inv-cli-holdout-unknown-cmd",
          description: "Holdout CLI probe: __vibecode_unknown_cmd__ (unknown subcommand)",
          holdoutHint: "Unknown subcommand rejection",
          tags: ["cli", "holdout", "negative", "subcommand"]
        });
      }
    }
  } finally {
    if (ownsSandbox) fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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

export { parseHelpSubcommands, synthesizeSchema, extractValueFlags };
