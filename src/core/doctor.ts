/**
 * Environment diagnostics for vibecode-anything v0.3.
 *
 * Reports required and optional capabilities with install/fallback hints so
 * CLI and MCP callers can decide whether to degrade or stop. Zero runtime
 * dependencies: Node.js built-ins only.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeAdapters } from "./adapters.js";
import { CLI_AGENT_ORDER, findExecutableInPath, type CliAgentKind } from "./agent-adapter.js";
import { VibecodeError, errorMessage } from "./errors.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "./exec.js";
import { PACKAGE_VERSION } from "./version.js";
import type { AdapterProbeEntry, AdapterProbeResults, SetupScope } from "./types.js";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: "node" | "playwright" | "ffmpeg" | "sharp" | "rea" | "cli-anything" | "mcp";
  name: string;
  required: boolean;
  status: DoctorCheckStatus;
  version?: string;
  path?: string;
  message: string;
  installHint?: string;
  fallbackHint?: string;
  details?: Record<string, unknown>;
}

export interface DoctorOptions {
  cwd?: string;
  homeDir?: string;
  scope?: SetupScope | string;
  antigravityDir?: string;
  strict?: boolean;
}

export interface BinaryProbeResult {
  available: boolean;
  path?: string;
  version?: string;
  error?: string;
}

export interface DoctorAgentEntry {
  agent: CliAgentKind;
  available: boolean;
  path?: string;
  installHint?: string;
}

export interface DoctorAgentsSummary {
  detected: CliAgentKind[];
  entries: DoctorAgentEntry[];
}

export interface FormatPrettyDoctorOptions {
  color?: boolean;
}

export interface DoctorDeps {
  nodeVersion?: string;
  tsStrippingSupported?: boolean;
  probeAdapters?: (options?: { cwd?: string }) => Promise<AdapterProbeResults>;
  probeBinary?: (bin: string, args: readonly string[]) => BinaryProbeResult | Promise<BinaryProbeResult>;
  findExecutable?: (name: string) => string | null;
}

export interface DoctorReport {
  ok: boolean;
  command: "doctor";
  scope: SetupScope;
  strict: boolean;
  exitCode: number;
  summary: {
    total: number;
    ok: number;
    warn: number;
    fail: number;
    requiredFailed: number;
  };
  checks: DoctorCheck[];
  agents: DoctorAgentsSummary;
}

interface ClientLayout {
  mcpPath: string;
  skillPath: string;
}

interface ClientCheckDetail extends ClientLayout {
  client: string;
  mcpExists: boolean;
  registered: boolean;
  skillInstalled: boolean;
  skillVersion?: string | null;
  skillStale?: boolean;
  error?: string;
}

const SERVER_ID = "vibecode-anything";
const VALID_SCOPES = new Set<string>(["project", "global"]);

const NODE_INSTALL_HINT = "Install Node.js >= 20.0.0 (Node 24+ recommended for native TypeScript execution).";
const PLAYWRIGHT_FALLBACK = "Native HTTP fetch fallback still verifies web_route landmarks without Playwright.";
const PLAYWRIGHT_CORE_NO_BROWSER_HINT =
  "Install Google Chrome or Microsoft Edge, set VIBECODE_CHROME_PATH to a browser executable, or run: npm install -D playwright && npx playwright install chromium";
const FFMPEG_FALLBACK = "Ordered PNG keyframe directory input (with optional .srt/.vtt) still works without ffmpeg/ffprobe.";
const SHARP_FALLBACK = "Pure-Node built-in PNG decoder/encoder still verifies PNG images without sharp.";
const REA_INSTALL_HINT = "Install rea CLI on PATH or set VIBECODE_REA_PATH.";
const REA_FALLBACK =
  "Offline 'vibecode-anything ingest --domain rea --source <manifest.json>' still works without the rea binary.";
const CLI_ANYTHING_INSTALL_HINT = "Install cli-anything CLI on PATH or set VIBECODE_CLI_ANYTHING_PATH.";
const CLI_ANYTHING_FALLBACK =
  "Offline 'vibecode-anything ingest --domain cli-anything --source <spec.json>' still works without the cli-anything binary.";
const MCP_FALLBACK = "CLI commands (ingest/verify/watch/status/diff) work directly without MCP registration.";

const AGENT_INSTALL_HINTS: Record<CliAgentKind, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  agy: "Install Antigravity CLI (agy)",
  opencode: "npm install -g opencode-ai"
};

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function firstNonEmptyLine(stdout: string, stderr: string): string | undefined {
  for (const source of [stdout, stderr]) {
    for (const line of String(source ?? "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

/** Probe a binary with --version, falling back to --help when it exits non-zero. */
function defaultProbeBinary(bin: string, args: readonly string[]): BinaryProbeResult {
  const attempts = args.length > 0 ? [...args] : ["--version"];
  if (!attempts.includes("--help")) attempts.push("--help");
  let lastError = "binary probe failed";
  for (const arg of attempts) {
    let res: ReturnType<typeof spawnSync>;
    try {
      if (isWindowsCmdShim(bin)) {
        const spec = buildWindowsCmdSpawn(bin, [arg]);
        res = spawnSync(spec.command, spec.args, {
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments
        });
      } else {
        res = spawnSync(bin, [arg], { encoding: "utf8", timeout: 5000, windowsHide: true });
      }
    } catch (err: unknown) {
      return { available: false, error: errorMessage(err) };
    }
    if (res.error) return { available: false, error: errorMessage(res.error) };
    if (res.status !== 0) {
      lastError = `${bin} ${arg} exited with code ${String(res.status)}`;
      continue;
    }
    const version = firstNonEmptyLine(String(res.stdout ?? ""), String(res.stderr ?? ""));
    return { available: true, path: bin, ...(version ? { version } : {}) };
  }
  return { available: false, error: lastError };
}

function parseMajor(version: string): number | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? Number(match[1]) : null;
}

function nodeCheck(nodeVersion: string, tsStrippingSupported: boolean | undefined): DoctorCheck {
  const major = parseMajor(nodeVersion);
  const nativeTypeScript =
    tsStrippingSupported ?? Boolean((process.features as unknown as Record<string, unknown> | undefined)?.typescript);
  const details = { version: nodeVersion, major, nativeTypeScript };
  if (major === null || major < 20) {
    return {
      id: "node",
      name: "Node.js",
      required: true,
      status: "fail",
      message: `Node.js ${nodeVersion || "unknown"} does not meet the minimum required version 20.0.0.`,
      installHint: NODE_INSTALL_HINT,
      details
    };
  }
  return {
    id: "node",
    name: "Node.js",
    required: true,
    status: "ok",
    message: `Node.js ${nodeVersion} meets the minimum required version 20.0.0 (native TypeScript: ${
      nativeTypeScript ? "available" : "unavailable"
    }).`,
    details
  };
}

async function binaryCheck(
  id: "rea" | "cli-anything",
  name: string,
  envVar: string,
  defaultBin: string,
  installHint: string,
  fallbackHint: string,
  probe: (bin: string, args: readonly string[]) => BinaryProbeResult | Promise<BinaryProbeResult>
): Promise<DoctorCheck> {
  const bin = process.env[envVar] || defaultBin;
  let result: BinaryProbeResult;
  try {
    result = await probe(bin, ["--version"]);
  } catch (err: unknown) {
    result = { available: false, error: errorMessage(err) };
  }
  const details: Record<string, unknown> = { binary: bin };
  if (result.error) details.error = result.error;
  return {
    id,
    name,
    required: false,
    status: result.available ? "ok" : "warn",
    message: result.available
      ? `${name} CLI available at ${result.path || bin}${result.version ? ` (${result.version})` : ""}.`
      : `${name} CLI was not found${result.error ? ` (${result.error})` : ""}.`,
    ...(result.path ? { path: result.path } : result.available ? { path: bin } : {}),
    ...(result.version ? { version: result.version } : {}),
    ...(result.available ? {} : { installHint }),
    fallbackHint,
    details
  };
}

interface ClientSpec {
  client: string;
  configKey: "mcpServers" | "mcp";
  layout: ClientLayout;
}

/** Mirrors the exact client path layouts used by `vibecode-anything setup`. */
function clientLayouts(
  scope: SetupScope,
  cwd: string,
  homeDir: string,
  antigravityDir?: string
): ClientSpec[] {
  const base = scope === "global" ? homeDir : cwd;
  return [
    {
      client: "claude-code",
      configKey: "mcpServers",
      layout: {
        mcpPath: scope === "global" ? path.join(homeDir, ".claude.json") : path.join(cwd, ".mcp.json"),
        skillPath: path.join(base, ".claude", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "cursor",
      configKey: "mcpServers",
      layout: {
        mcpPath: path.join(base, ".cursor", "mcp.json"),
        skillPath: path.join(base, ".cursor", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "antigravity",
      configKey: "mcpServers",
      layout: {
        mcpPath: antigravityDir
          ? path.join(antigravityDir, "mcp_config.json")
          : path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
        skillPath:
          scope === "global"
            ? path.join(homeDir, ".gemini", "antigravity", "skills", SERVER_ID, "SKILL.md")
            : path.join(cwd, ".agents", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "codex",
      configKey: "mcpServers",
      layout: {
        mcpPath: path.join(base, ".codex", "mcp.json"),
        skillPath: path.join(base, ".codex", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "opencode",
      configKey: "mcp",
      layout: {
        mcpPath:
          scope === "global"
            ? path.join(homeDir, ".config", "opencode", "opencode.json")
            : path.join(cwd, "opencode.json"),
        skillPath: path.join(base, ".opencode", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "windsurf",
      configKey: "mcpServers",
      layout: {
        mcpPath:
          scope === "global"
            ? path.join(homeDir, ".codeium", "windsurf", "mcp_config.json")
            : path.join(cwd, ".windsurf", "mcp.json"),
        skillPath: path.join(base, ".windsurf", "skills", SERVER_ID, "SKILL.md")
      }
    },
    {
      client: "cline",
      configKey: "mcpServers",
      layout: {
        mcpPath:
          scope === "global"
            ? path.join(homeDir, ".cline", "mcp_settings.json")
            : path.join(cwd, ".cline", "mcp.json"),
        skillPath: path.join(base, ".cline", "skills", SERVER_ID, "SKILL.md")
      }
    }
  ];
}

/** Extract `version: X.Y.Z` from SKILL.md YAML frontmatter or version comment. */
export function extractSkillVersion(content: string): string | null {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (fmMatch) {
    const verMatch = /^\s*version\s*:\s*['"]?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)['"]?\s*$/m.exec(fmMatch[1]);
    if (verMatch) return verMatch[1];
  }
  const commentMatch = /vibecode-anything-version:\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i.exec(content);
  return commentMatch ? commentMatch[1] : null;
}

function parseSemverTuple(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Return true when installed SKILL.md version is missing or lags behind the CLI version. */
export function isSkillVersionStale(installedVersion: string | null, cliVersion = PACKAGE_VERSION): boolean {
  if (!installedVersion) return true;
  const inst = parseSemverTuple(installedVersion);
  const cli = parseSemverTuple(cliVersion);
  if (!inst || !cli) return installedVersion !== cliVersion;
  if (inst[0] !== cli[0]) return inst[0] < cli[0];
  if (inst[1] !== cli[1]) return inst[1] < cli[1];
  return inst[2] < cli[2];
}

function inspectMcp(scope: SetupScope, cwd: string, homeDir: string, antigravityDir?: string): DoctorCheck {
  const clients: ClientCheckDetail[] = [];
  const errors: string[] = [];
  const staleSkills: Array<{ client: string; path: string; installedVersion: string; cliVersion: string }> = [];
  let registeredCount = 0;

  for (const { client, configKey, layout } of clientLayouts(scope, cwd, homeDir, antigravityDir)) {
    const detail: ClientCheckDetail = {
      client,
      mcpPath: layout.mcpPath,
      skillPath: layout.skillPath,
      mcpExists: false,
      registered: false,
      skillInstalled: false
    };
    try {
      if (fs.existsSync(layout.mcpPath)) {
        detail.mcpExists = true;
        if (fs.statSync(layout.mcpPath).isDirectory()) {
          detail.error = `${client}: ${layout.mcpPath} is a directory, expected a JSON file.`;
        } else {
          const text = fs.readFileSync(layout.mcpPath, "utf8");
          if (text.trim()) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch (err: unknown) {
              detail.error = `${client}: invalid JSON in ${layout.mcpPath} (${errorMessage(err)}).`;
            }
            if (!detail.error) {
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                detail.error = `${client}: ${layout.mcpPath} must contain a top-level JSON object, found ${describeType(parsed)}.`;
              } else {
                const servers = (parsed as Record<string, unknown>)[configKey];
                if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) {
                  detail.error = `${client}: "${configKey}" in ${layout.mcpPath} must be a JSON object, found ${describeType(
                    servers
                  )}.`;
                } else if (servers && typeof servers === "object") {
                  const entry = (servers as Record<string, unknown>)[SERVER_ID];
                  if (configKey === "mcp") {
                    detail.registered = Boolean(
                      entry &&
                        typeof entry === "object" &&
                        !Array.isArray(entry) &&
                        (entry as Record<string, unknown>).enabled !== false
                    );
                  } else {
                    detail.registered = Boolean(entry);
                  }
                }
              }
            }
          }
        }
      }
    } catch (err: unknown) {
      detail.error = `${client}: could not inspect ${layout.mcpPath} (${errorMessage(err)}).`;
    }

    try {
      detail.skillInstalled = fs.existsSync(layout.skillPath) && fs.statSync(layout.skillPath).isFile();
      if (detail.skillInstalled) {
        const skillText = fs.readFileSync(layout.skillPath, "utf8");
        const skillVersion = extractSkillVersion(skillText);
        const stale = isSkillVersionStale(skillVersion, PACKAGE_VERSION);
        detail.skillVersion = skillVersion ?? "unknown";
        detail.skillStale = stale;
        if (stale) {
          staleSkills.push({
            client,
            path: layout.skillPath,
            installedVersion: skillVersion ?? "legacy",
            cliVersion: PACKAGE_VERSION
          });
        }
      }
    } catch {
      detail.skillInstalled = false;
    }

    if (detail.registered) registeredCount++;
    if (detail.error) errors.push(detail.error);
    clients.push(detail);
  }

  const baseDetails: Record<string, unknown> = {
    clients,
    ...(staleSkills.length > 0 ? { staleSkills, cliVersion: PACKAGE_VERSION } : {})
  };
  const base = { id: "mcp" as const, name: "MCP registration", required: false, details: baseDetails };
  if (errors.length > 0) {
    return {
      ...base,
      status: "fail",
      message: `MCP configuration errors: ${errors.join(" ")}`,
      installHint: `Fix the MCP configuration errors or re-run vibecode-anything setup --clients auto --scope ${scope}.`,
      fallbackHint: MCP_FALLBACK
    };
  }
  if (staleSkills.length > 0) {
    const driftSummary = staleSkills.map((s) => `${s.client} (${s.installedVersion})`).join(", ");
    const prefix =
      registeredCount > 0
        ? `MCP registered for ${registeredCount}/${clients.length} client(s)`
        : "MCP is not registered for any supported client";
    return {
      ...base,
      status: "warn",
      message: `${prefix}; stale SKILL.md lags behind CLI v${PACKAGE_VERSION} for ${driftSummary}.`,
      installHint: `Run: vibecode-anything setup --update`,
      fallbackHint: MCP_FALLBACK
    };
  }
  if (registeredCount > 0) {
    return { ...base, status: "ok", message: `MCP registered for ${registeredCount}/${clients.length} client(s)` };
  }
  return {
    ...base,
    status: "warn",
    message: "MCP is not registered for any supported client.",
    installHint: `vibecode-anything setup --clients auto --scope ${scope}`,
    fallbackHint: MCP_FALLBACK
  };
}

function playwrightCheck(pw: AdapterProbeEntry): DoctorCheck {
  const details: Record<string, unknown> = {};
  if (pw.source) details.source = pw.source;
  if (pw.packagePath) details.packagePath = pw.packagePath;
  if (pw.browserPath) details.browserPath = pw.browserPath;
  if (pw.browserName) details.browserName = pw.browserName;

  let message: string;
  if (pw.available) {
    const via = pw.source ? ` via ${pw.source}` : "";
    const ver = pw.version ? ` (${pw.version})` : "";
    const browserSuffix = pw.browserPath
      ? ` using ${pw.browserName ? `${pw.browserName} at ` : ""}${pw.browserPath}`
      : "";
    message = `Playwright available${via}${ver}${browserSuffix}.`;
  } else if (pw.source === "playwright-core" && !pw.browserPath) {
    const ver = pw.version ? ` (${pw.version})` : "";
    message = `Playwright package playwright-core${ver} was found, but no system Chrome/Edge/Chromium browser was detected; web_route landmarks fall back to native HTTP fetch.`;
  } else {
    message = "Playwright is not available; web_route landmarks fall back to native HTTP fetch.";
  }

  let installHint: string | undefined;
  if (!pw.available) {
    if (pw.source === "playwright-core" && !pw.browserPath) {
      installHint =
        pw.installHint && pw.installHint.includes("VIBECODE_CHROME_PATH")
          ? pw.installHint
          : PLAYWRIGHT_CORE_NO_BROWSER_HINT;
    } else {
      installHint = pw.installHint;
    }
  }

  const resolvedPath = pw.path ?? pw.browserPath;
  return {
    id: "playwright",
    name: "Playwright",
    required: false,
    status: pw.available ? "ok" : "warn",
    message,
    ...(pw.version ? { version: pw.version } : {}),
    ...(resolvedPath ? { path: resolvedPath } : {}),
    ...(installHint ? { installHint } : {}),
    fallbackHint: PLAYWRIGHT_FALLBACK,
    ...(Object.keys(details).length > 0 ? { details } : {})
  };
}

function inspectCodingAgents(findExecutable: (name: string) => string | null): DoctorAgentsSummary {
  const detected: CliAgentKind[] = [];
  const entries: DoctorAgentEntry[] = [];
  for (const agent of CLI_AGENT_ORDER) {
    let resolved: string | null = null;
    try {
      resolved = findExecutable(agent);
    } catch {
      resolved = null;
    }
    const resolvedPath = typeof resolved === "string" && resolved.trim().length > 0 ? resolved : undefined;
    if (resolvedPath) {
      detected.push(agent);
      entries.push({ agent, available: true, path: resolvedPath });
    } else {
      entries.push({ agent, available: false, installHint: AGENT_INSTALL_HINTS[agent] });
    }
  }
  return { detected, entries };
}

/** Run all seven environment checks and produce a single doctor report. */
export async function runDoctor(options: DoctorOptions = {}, deps: DoctorDeps = {}): Promise<DoctorReport> {
  const scopeInput = options.scope ?? "project";
  if (!VALID_SCOPES.has(scopeInput)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `scope must be one of ${[...VALID_SCOPES].join(", ")} (got "${scopeInput}"). Pass --scope project or --scope global.`
    );
  }
  const scope = scopeInput as SetupScope;
  const strict = Boolean(options.strict);
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const adapters = deps.probeAdapters ? await deps.probeAdapters({ cwd }) : await probeAdapters({ cwd });
  const probe = deps.probeBinary ?? defaultProbeBinary;
  const findExecutable = deps.findExecutable ?? ((name: string) => findExecutableInPath(name));

  const pw = adapters.playwright;
  const ffmpegMissing: string[] = [];
  if (!adapters.ffmpeg.available) ffmpegMissing.push("ffmpeg");
  if (!adapters.ffprobe.available) ffmpegMissing.push("ffprobe");
  const ffmpegHints = [
    !adapters.ffmpeg.available ? adapters.ffmpeg.installHint : "",
    !adapters.ffprobe.available ? adapters.ffprobe.installHint : ""
  ].filter(Boolean);

  const checks: DoctorCheck[] = [
    nodeCheck(deps.nodeVersion ?? process.versions.node, deps.tsStrippingSupported),
    playwrightCheck(pw),
    {
      id: "ffmpeg",
      name: "ffmpeg / ffprobe",
      required: false,
      status: ffmpegMissing.length === 0 ? "ok" : "warn",
      message:
        ffmpegMissing.length === 0
          ? "ffmpeg and ffprobe are available."
          : `Missing video adapter binaries: ${ffmpegMissing.join(", ")}.`,
      ...(ffmpegMissing.length === 0 ? {} : { installHint: ffmpegHints.join(" ") }),
      fallbackHint: FFMPEG_FALLBACK,
      details: { ffmpeg: adapters.ffmpeg, ffprobe: adapters.ffprobe }
    },
    {
      id: "sharp",
      name: "sharp",
      required: false,
      status: adapters.sharp.available ? "ok" : "warn",
      message: adapters.sharp.available
        ? `sharp available${adapters.sharp.version ? ` (${adapters.sharp.version})` : ""}.`
        : "sharp is not available; PNG parsing falls back to the pure-Node decoder.",
      ...(adapters.sharp.version ? { version: adapters.sharp.version } : {}),
      ...(adapters.sharp.path ? { path: adapters.sharp.path } : {}),
      ...(adapters.sharp.available ? {} : { installHint: adapters.sharp.installHint }),
      fallbackHint: SHARP_FALLBACK
    },
    await binaryCheck("rea", "rea", "VIBECODE_REA_PATH", "rea", REA_INSTALL_HINT, REA_FALLBACK, probe),
    await binaryCheck(
      "cli-anything",
      "cli-anything",
      "VIBECODE_CLI_ANYTHING_PATH",
      "cli-anything",
      CLI_ANYTHING_INSTALL_HINT,
      CLI_ANYTHING_FALLBACK,
      probe
    ),
    inspectMcp(scope, cwd, homeDir, options.antigravityDir)
  ];

  const summary = {
    total: checks.length,
    ok: checks.filter((check) => check.status === "ok").length,
    warn: checks.filter((check) => check.status === "warn").length,
    fail: checks.filter((check) => check.status === "fail").length,
    requiredFailed: checks.filter((check) => check.required && check.status === "fail").length
  };
  const exitCode = summary.fail > 0 || summary.requiredFailed > 0 || (strict && summary.warn > 0) ? 1 : 0;
  const agents = inspectCodingAgents(findExecutable);
  return { ok: exitCode === 0, command: "doctor", scope, strict, exitCode, summary, checks, agents };
}

function checkStatusBadge(status: DoctorCheckStatus, useColor: boolean): string {
  switch (status) {
    case "ok":
      return `${style("[OK]", `${ANSI.bold}${ANSI.green}`, useColor)}  `;
    case "warn":
      return style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "fail":
      return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
  }
}

/** Render a clean terminal dashboard for `vibecode-anything doctor --pretty`. */
export function formatPrettyDoctor(report: DoctorReport, options: FormatPrettyDoctorOptions = {}): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const overallStatus =
    report.summary.fail > 0 || report.summary.requiredFailed > 0 || !report.ok
      ? { label: "FAIL", color: `${ANSI.bold}${ANSI.red}` }
      : report.summary.warn > 0
        ? { label: "WARNINGS", color: `${ANSI.bold}${ANSI.yellow}` }
        : { label: "HEALTHY", color: `${ANSI.bold}${ANSI.green}` };

  lines.push(
    `${style("vibecode-anything doctor", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${style(`[${overallStatus.label}]`, overallStatus.color, useColor)}`
  );
  lines.push(`Scope: ${report.scope} | Strict: ${report.strict ? "on" : "off"}`);
  lines.push("");

  lines.push(style("Environment Checks:", ANSI.bold, useColor));
  for (const check of report.checks) {
    const badge = checkStatusBadge(check.status, useColor);
    let detail = check.message.trim();
    if (check.version && !detail.includes(check.version)) {
      detail = `${detail} (${check.version})`;
    }
    if (check.path && !detail.includes(check.path)) {
      detail = `${detail} [${check.path}]`;
    }
    lines.push(`  ${badge} ${check.name.padEnd(17)} ${detail}`);

    if (check.id === "mcp" && Array.isArray(check.details?.clients) && check.details.clients.length > 0) {
      const clients = check.details.clients as Array<{ client?: unknown; registered?: unknown }>;
      const registeredNames = clients
        .filter((c) => c && c.registered === true && typeof c.client === "string")
        .map((c) => c.client as string);
      const registeredSuffix = registeredNames.length > 0 ? ` (${registeredNames.join(", ")})` : "";
      lines.push(
        `         ${style("clients:", ANSI.dim, useColor)} ${registeredNames.length}/${clients.length} registered${registeredSuffix}`
      );
    }

    if (check.status === "warn" || check.status === "fail") {
      const hint = check.installHint || check.fallbackHint;
      if (hint) {
        lines.push(`         ${style("hint:", ANSI.dim, useColor)} ${hint}`);
      }
    }
  }
  lines.push("");

  const agentEntries = report.agents?.entries ?? [];
  const detectedAgents = report.agents?.detected ?? [];
  lines.push(
    `${style("Autonomous Coding Agents (vibecode-anything run):", ANSI.bold, useColor)} ${detectedAgents.length}/${agentEntries.length} detected`
  );
  for (const entry of agentEntries) {
    if (entry.available) {
      lines.push(
        `  ${style("[OK]", `${ANSI.bold}${ANSI.green}`, useColor)}   ${entry.agent.padEnd(10)} ${entry.path ?? "available"}`
      );
    } else {
      const hintSuffix = entry.installHint ? ` (${entry.installHint})` : "";
      lines.push(
        `  ${style("[--]", ANSI.dim, useColor)}   ${entry.agent.padEnd(10)} ${style("not found", ANSI.dim, useColor)}${hintSuffix}`
      );
    }
  }
  lines.push("");

  const okPart = style(`${report.summary.ok} ok`, ANSI.green, useColor);
  const warnPart = style(`${report.summary.warn} warn`, report.summary.warn > 0 ? ANSI.yellow : ANSI.dim, useColor);
  const failPart = style(`${report.summary.fail} fail`, report.summary.fail > 0 ? ANSI.red : ANSI.dim, useColor);
  lines.push(`Summary: ${okPart}, ${warnPart}, ${failPart} (${report.summary.total} checks, exit ${report.exitCode})`);

  return lines.join("\n");
}
