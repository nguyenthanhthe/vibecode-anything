import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "./exec.js";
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
  sliceId?: string;
  iteration: number;
  maxIterations: number;
  failingSummary: AgentFailingSummaryItem[];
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

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_DIFF_SUMMARY_CHARS = 1500;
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

const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`]*\.vibecode-vault[^\s"'`]*/gi;
const LEGACY_HOLDOUT_RE = /(?:[A-Za-z]:)?[^\s"'`]*[\\/]\.vibecode[\\/]holdouts\.json/gi;
const SECRET_HEADER_RE =
  /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;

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
  return text
    .replace(VAULT_PATH_RE, "[redacted-vault]")
    .replace(LEGACY_HOLDOUT_RE, "[redacted-holdouts]")
    .replace(SECRET_HEADER_RE, "$1: [REDACTED]")
    .replace(BEARER_TOKEN_RE, "Bearer [REDACTED]");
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
    "- Implement general specification-compliant behavior; do not hardcode specific test outputs.",
    "",
    "## Failing Invariants"
  );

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

function appendBoundedChunk(chunks: Buffer[], currentBytes: number, chunk: Buffer | string): number {
  if (currentBytes >= MAX_BUFFER_BYTES) return currentBytes;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const remaining = MAX_BUFFER_BYTES - currentBytes;
  if (buf.length <= remaining) {
    chunks.push(buf);
    return currentBytes + buf.length;
  }
  chunks.push(buf.subarray(0, remaining));
  return MAX_BUFFER_BYTES;
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid) {
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 5000,
          stdio: "ignore"
        });
      } catch {
        // Fallback to direct kill below.
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
      return;
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
}

export async function defaultAgentCommandRunner(input: AgentCommandRunInput): Promise<CommandExecResult> {
  const started = Date.now();
  const env = input.env ? { ...process.env, ...input.env } : process.env;
  const winCmd = isWindowsCmdShim(input.command);

  let child: ChildProcess;
  try {
    if (winCmd) {
      // Flatten CR/LF in Windows .cmd/.bat args so cmd.exe /c never truncates or splits lines.
      const safeWinArgs = input.args.map((arg) => arg.replace(/[\r\n]+/g, " "));
      const spec = buildWindowsCmdSpawn(input.command, safeWinArgs);
      child = spawn(spec.command, spec.args, {
        cwd: input.cwd,
        env,
        shell: false,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"]
      });
    }
  } catch (err: unknown) {
    const errObj = err instanceof Error ? err : new Error(String(err));
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: errObj.message,
      timedOut: false,
      durationMs: Date.now() - started,
      error: errObj
    };
  }

  return new Promise<CommandExecResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let spawnErr: Error | null = null;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let postKillTimer: NodeJS.Timeout | null = null;

    const finish = (code: number | null, signal: NodeJS.Signals | null, err: Error | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      if (timedOut) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({
        exitCode: timedOut ? null : code,
        signal: signal || (timedOut ? "SIGKILL" : null),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - started,
        error: err
      });
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBytes = appendBoundedChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes = appendBoundedChunk(stderrChunks, stderrBytes, chunk);
    });

    child.stdin?.on("error", () => {});
    if (input.stdin !== undefined) {
      child.stdin?.end(input.stdin);
    } else {
      child.stdin?.end();
    }

    if (input.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child);
        postKillTimer = setTimeout(() => {
          finish(null, "SIGKILL", spawnErr);
        }, 500);
        postKillTimer.unref?.();
      }, input.timeoutMs);
      timeoutTimer.unref?.();
    }

    child.on("error", (err: Error) => {
      spawnErr = err;
      finish(null, null, err);
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      exitCode = code;
      exitSignal = signal;
      if (timedOut && !settled) {
        if (postKillTimer) clearTimeout(postKillTimer);
        postKillTimer = setTimeout(() => {
          finish(null, signal ?? "SIGKILL", spawnErr);
        }, 150);
        postKillTimer.unref?.();
      }
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish(code ?? exitCode, signal ?? exitSignal, spawnErr);
    });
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
