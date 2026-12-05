import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { spawnBoundedCommand } from "./exec.js";
import { redactSensitiveText } from "./security.js";
import type { TargetMap } from "./target-map.js";
import type { CommandExecResult } from "./types.js";

export type AgentKind = "auto" | "claude" | "codex" | "agy" | "opencode" | "mock";

export type CliAgentKind = Exclude<AgentKind, "auto" | "mock">;

export interface ParsedAgentSpec {
  kind: AgentKind;
  mockScript?: string;
}

export interface AgentFailingSummaryItem {
  id: string;
  severity: string;
  status: string;
  failures: string[];
  repro?: string;
  diffSummary?: string;
}

export interface AgentInvokeContext {
  workspaceDir: string;
  specPath: string;
  target: string;
  targets?: TargetMap;
  sliceId?: string;
  iteration: number;
  maxIterations: number;
  failingSummary: AgentFailingSummaryItem[];
  diagnosisBrief?: string;
}

export interface AgentInvokeResult {
  ok: boolean;
  agent: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  quotaExceeded: boolean;
}

export interface AgentCommandRunInput {
  command: string;
  args: string[];
  cwd: string;
  stdin?: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
}

export type AgentCommandRunner = (input: AgentCommandRunInput) => Promise<CommandExecResult>;

export interface DetectAgentOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeCommand?: (cmd: string) => boolean;
}

export interface InvokeAgentOptions {
  timeoutMs?: number;
  commandRunner?: AgentCommandRunner;
  detectAgent?: (preferred?: AgentKind) => AgentKind | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export const CLI_AGENT_ORDER: readonly CliAgentKind[] = ["claude", "codex", "agy", "opencode"];

export const QUOTA_EXCEEDED_RE = /quota\s*exceeded|rate\s*limit|free\s*usage\s*limit|429\b|too\s*many\s*requests/i;

const MAX_DIFF_SUMMARY_CHARS = 1500;
const MAX_DIAGNOSIS_BRIEF_CHARS = 1500;
const DEFAULT_TIMEOUT_MS = 120_000;

const INSTALL_HINTS: Record<CliAgentKind, string> = {
  claude: "Install Claude Code CLI: npm install -g @anthropic-ai/claude-code",
  codex: "Install OpenAI Codex CLI: npm install -g @openai/codex",
  agy: "Install Antigravity CLI (agy) and ensure it is on PATH",
  opencode: "Install OpenCode CLI: npm install -g opencode-ai"
};

const ALL_AGENTS_INSTALL_HINT =
  "Install a supported coding-agent CLI (claude, codex, agy, or opencode) or pass --agent mock:<script> for offline testing. " +
  "Examples: npm install -g @anthropic-ai/claude-code | npm install -g @openai/codex";

function isCliAgentKind(value: string): value is CliAgentKind {
  return value === "claude" || value === "codex" || value === "agy" || value === "opencode";
}

function getPathEnvValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    let resolved = "";
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && env[key]) {
        resolved = env[key]!;
      }
    }
    return resolved;
  }
  return env.PATH ?? "";
}

function getPathExtList(env: NodeJS.ProcessEnv): string[] {
  let raw = ".COM;.EXE;.BAT;.CMD";
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "pathext" && env[key]) {
      raw = env[key]!;
    }
  }
  const exts = raw
    .split(";")
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`));
  return exts.length > 0 ? exts : [".exe", ".cmd", ".bat", ".com"];
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findExecutableInPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const pathVal = getPathEnvValue(env, platform);
  if (!pathVal) return null;
  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathVal
    .split(sep)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0);

  if (platform === "win32") {
    const exts = getPathExtList(env);
    const hasKnownExt = exts.some((ext) => name.toLowerCase().endsWith(ext));
    for (const dir of dirs) {
      if (hasKnownExt) {
        const exact = path.win32.join(dir, name);
        if (isRegularFile(exact)) return exact;
      } else {
        for (const ext of exts) {
          const candidate = path.win32.join(dir, `${name}${ext}`);
          if (isRegularFile(candidate)) return candidate;
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.posix.join(dir, name);
    if (!isRegularFile(candidate)) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not executable; keep scanning PATH.
    }
  }
  return null;
}

export function parseAgentSpec(spec?: string): ParsedAgentSpec {
  if (spec === undefined || spec === null || !spec.trim()) {
    return { kind: "auto" };
  }
  const trimmed = spec.trim();
  if (/^mock:/i.test(trimmed)) {
    const mockScript = trimmed.slice(5).trim();
    if (!mockScript) {
      throw new VibecodeError("CONTRACT_INVALID", "Mock agent spec must include a script path: mock:<script>");
    }
    return { kind: "mock", mockScript };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "auto") return { kind: "auto" };
  if (isCliAgentKind(lower)) return { kind: lower };
  if (lower === "mock") {
    throw new VibecodeError("CONTRACT_INVALID", "Mock agent requires a script path: mock:<script>");
  }
  throw new VibecodeError(
    "CONTRACT_INVALID",
    `Unsupported agent "${trimmed}". Expected one of: auto, claude, codex, agy, opencode, mock:<script>.`
  );
}

export function detectAvailableAgent(
  preferred?: AgentKind,
  options: DetectAgentOptions = {}
): AgentKind | null {
  if (preferred === "mock") return "mock";
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const probe = options.probeCommand ?? ((cmd: string) => findExecutableInPath(cmd, env, platform) !== null);

  if (preferred && preferred !== "auto") {
    return probe(preferred) ? preferred : null;
  }
  for (const candidate of CLI_AGENT_ORDER) {
    if (probe(candidate)) return candidate;
  }
  return null;
}

function sanitizePromptText(text: string): string {
  return redactSensitiveText(text);
}

function escapeFences(text: string): string {
  return text.replace(/`{3,}/g, (match) => match.split("").join(" "));
}

function formatSpecDisplayPath(workspaceDir: string, specPath: string): string {
  const rel = path.relative(path.resolve(workspaceDir), path.resolve(specPath)).replace(/\\/g, "/");
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return sanitizePromptText(rel);
  }
  return ".vibecode/SPEC.md";
}

export function buildGoldfishPrompt(ctx: AgentInvokeContext): string {
  const displaySpecPath = formatSpecDisplayPath(ctx.workspaceDir, ctx.specPath);
  const safeTarget = sanitizePromptText(ctx.target);
  const lines: string[] = [
    `# Vibecode Closed-Loop Fix Task (Iteration ${ctx.iteration}/${ctx.maxIterations})`,
    "",
    `- Specification: \`${displaySpecPath}\``,
    `- Target: \`${safeTarget}\``
  ];

  if (ctx.targets && typeof ctx.targets === "object") {
    const entries = Object.entries(ctx.targets).filter(([, val]) => typeof val === "string" && val.trim().length > 0);
    if (entries.length > 0) {
      const formatted = entries.map(([dom, val]) => `${dom}=${sanitizePromptText(val!)}`).join(", ");
      lines.push(`- Targets: \`${formatted}\``);
    }
  }

  if (ctx.sliceId) {
    lines.push(`- Active Slice: \`${sanitizePromptText(ctx.sliceId)}\``);
  }

  lines.push(
    "",
    "## Rules",
    `- Read \`${displaySpecPath}\` as the single source of truth for required behavior.`,
    "- Fix ONLY the target implementation so all failing invariants below pass.",
    "- Do NOT modify `.vibecode/contract.json`, `.vibecode/SPEC.md`, or `.vibecode/history.json`.",
    "- Do NOT search for or attempt to access holdout tests outside this workspace.",
    "- Implement general specification-compliant behavior; do not hardcode specific test outputs."
  );

  if (typeof ctx.diagnosisBrief === "string" && ctx.diagnosisBrief.trim().length > 0) {
    const cleanBrief = sanitizePromptText(ctx.diagnosisBrief).replace(/\r\n?/g, "\n").trim();
    const boundedBrief =
      cleanBrief.length > MAX_DIAGNOSIS_BRIEF_CHARS
        ? `${cleanBrief.slice(0, MAX_DIAGNOSIS_BRIEF_CHARS)}\n... [truncated]`
        : cleanBrief;
    lines.push("", "## Root-Cause Triage Brief", "```text", escapeFences(boundedBrief), "```");
  }

  lines.push("", "## Failing Invariants");

  if (ctx.failingSummary.length === 0) {
    lines.push("No failing invariants reported.");
  } else {
    for (const item of ctx.failingSummary) {
      lines.push("", `### ${sanitizePromptText(item.id)} (${item.severity} | ${item.status})`);
      const failures = item.failures.length > 0 ? item.failures : ["Invariant failed"];
      for (const failure of failures) {
        lines.push(`- ${sanitizePromptText(failure)}`);
      }
      if (item.repro && !/\.vibecode-vault|holdouts\.json/i.test(item.repro)) {
        lines.push(`- Repro: \`${sanitizePromptText(item.repro)}\``);
      }
      if (item.diffSummary && item.diffSummary.trim().length > 0) {
        const sanitizedDiff = sanitizePromptText(item.diffSummary).replace(/\r\n?/g, "\n");
        const truncated =
          sanitizedDiff.length > MAX_DIFF_SUMMARY_CHARS
            ? `${sanitizedDiff.slice(0, MAX_DIFF_SUMMARY_CHARS)}\n... [truncated]`
            : sanitizedDiff;
        lines.push("- Diff:");
        lines.push("```text");
        lines.push(escapeFences(truncated));
        lines.push("```");
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function buildAgentCliArgs(agent: CliAgentKind, prompt: string): string[] {
  switch (agent) {
    case "claude":
      return ["-p", prompt];
    case "codex":
      return ["exec", prompt];
    case "agy":
      return ["-p", prompt];
    case "opencode":
      return ["run", prompt];
  }
}

export async function defaultAgentCommandRunner(input: AgentCommandRunInput): Promise<CommandExecResult> {
  return spawnBoundedCommand(input.command, input.args, {
    cwd: input.cwd,
    env: input.env,
    stdin: input.stdin,
    timeoutMs: input.timeoutMs,
    shell: false,
    flattenWindowsCmdNewlines: true
  });
}

function detectQuotaExceeded(result: CommandExecResult): boolean {
  if (QUOTA_EXCEEDED_RE.test(result.stderr)) return true;
  if (result.exitCode !== 0 && QUOTA_EXCEEDED_RE.test(result.stdout)) return true;
  return false;
}

export async function invokeAgent(
  spec: ParsedAgentSpec,
  ctx: AgentInvokeContext,
  options: InvokeAgentOptions = {}
): Promise<AgentInvokeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runner = options.commandRunner ?? defaultAgentCommandRunner;
  const prompt = buildGoldfishPrompt(ctx);

  if (spec.kind === "mock") {
    const rawScript = spec.mockScript?.trim();
    if (!rawScript) {
      throw new VibecodeError("CONTRACT_INVALID", "Mock agent spec must include a script path: mock:<script>");
    }
    const resolvedMockScript = path.isAbsolute(rawScript)
      ? rawScript
      : path.resolve(ctx.workspaceDir, rawScript);
    if (!fs.existsSync(resolvedMockScript)) {
      throw new VibecodeError("ADAPTER_MISSING", `Mock agent script not found: ${resolvedMockScript}`, {
        adapter: "mock",
        installHint: "Provide an existing Node.js script path via --agent mock:<script>"
      });
    }

    const promptFile = path.join(
      os.tmpdir(),
      `vibecode-prompt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.md`
    );
    fs.writeFileSync(promptFile, prompt, "utf8");
    const stdinPayload = JSON.stringify({ prompt, context: ctx });

    try {
      const run = await runner({
        command: process.execPath,
        args: [resolvedMockScript],
        cwd: ctx.workspaceDir,
        stdin: stdinPayload,
        env: { VIBECODE_PROMPT_FILE: promptFile },
        timeoutMs
      });
      const quotaExceeded = detectQuotaExceeded(run);
      return {
        ok: !run.timedOut && !run.error && run.exitCode === 0 && !quotaExceeded,
        agent: "mock",
        exitCode: run.exitCode,
        stdout: run.stdout,
        stderr: run.stderr,
        durationMs: run.durationMs,
        timedOut: run.timedOut,
        quotaExceeded
      };
    } finally {
      fs.rmSync(promptFile, { force: true });
    }
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const detect = options.detectAgent ?? ((pref?: AgentKind) => detectAvailableAgent(pref, { env, platform }));
  const resolved = detect(spec.kind);
  if (!resolved || resolved === "auto" || resolved === "mock") {
    const requested = spec.kind === "auto" ? "agent" : spec.kind;
    const installHint = isCliAgentKind(spec.kind) ? INSTALL_HINTS[spec.kind] : ALL_AGENTS_INSTALL_HINT;
    throw new VibecodeError(
      "ADAPTER_MISSING",
      spec.kind === "auto"
        ? `No supported coding-agent CLI found on PATH (checked: ${CLI_AGENT_ORDER.join(", ")}).`
        : `Requested coding-agent CLI "${spec.kind}" was not found on PATH.`,
      {
        adapter: requested,
        installHint
      }
    );
  }

  const executable = findExecutableInPath(resolved, env, platform) ?? resolved;
  const args = buildAgentCliArgs(resolved, prompt);
  const run = await runner({
    command: executable,
    args,
    cwd: ctx.workspaceDir,
    timeoutMs
  });
  const quotaExceeded = detectQuotaExceeded(run);

  return {
    ok: !run.timedOut && !run.error && run.exitCode === 0 && !quotaExceeded,
    agent: resolved,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    quotaExceeded
  };
}
