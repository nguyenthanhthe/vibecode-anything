import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VibecodeError, errorMessage } from "../core/errors.js";
import type { SetupChange, SetupOptions, SetupReport, SetupScope, SetupWarning } from "../core/types.js";

const SERVER_ID = "vibecode-anything";
const VALID_SCOPES = new Set<string>(["project", "global"]);

const CLI_PATH = fileURLToPath(new URL("../cli.js", import.meta.url));
const SKILL_SOURCE = fileURLToPath(new URL("../../skills/vibecode-anything/SKILL.md", import.meta.url));

interface ServerEntry {
  command: string;
  args: string[];
}

type McpConfigFormat = "mcpServers" | "opencode";

interface ClientLayoutContext {
  scope: SetupScope;
  cwd: string;
  homeDir: string;
  antigravityDir?: string;
}

interface ClientLayoutPaths {
  mcpPath: string;
  skillPath: string;
}

interface ClientDefinition {
  layout: (ctx: ClientLayoutContext) => ClientLayoutPaths;
  format: McpConfigFormat;
  alwaysAuto?: boolean;
  detectPaths?: (ctx: ClientLayoutContext) => string[];
}

function serverEntry(local: boolean): ServerEntry {
  return local
    ? { command: process.execPath, args: [CLI_PATH, "mcp"] }
    : { command: SERVER_ID, args: ["mcp"] };
}

/**
 * Client layouts. `mcpPath` is the JSON config containing MCP server definitions;
 * `skillPath` is where SKILL.md must land for that client.
 */
const CLIENTS: Record<string, ClientDefinition> = {
  "claude-code": {
    format: "mcpServers",
    alwaysAuto: true,
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath: scope === "global" ? path.join(homeDir, ".claude.json") : path.join(cwd, ".mcp.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".claude", "skills", SERVER_ID, "SKILL.md")
    })
  },
  cursor: {
    format: "mcpServers",
    alwaysAuto: true,
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath: path.join(scope === "global" ? homeDir : cwd, ".cursor", "mcp.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".cursor", "skills", SERVER_ID, "SKILL.md")
    })
  },
  antigravity: {
    format: "mcpServers",
    alwaysAuto: true,
    layout: ({ scope, cwd, homeDir, antigravityDir }) => ({
      mcpPath: antigravityDir
        ? path.join(antigravityDir, "mcp_config.json")
        : path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      skillPath:
        scope === "global"
          ? path.join(homeDir, ".gemini", "antigravity", "skills", SERVER_ID, "SKILL.md")
          : path.join(cwd, ".agents", "skills", SERVER_ID, "SKILL.md")
    })
  },
  codex: {
    format: "mcpServers",
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath: path.join(scope === "global" ? homeDir : cwd, ".codex", "mcp.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".codex", "skills", SERVER_ID, "SKILL.md")
    }),
    detectPaths: ({ cwd, homeDir }) => [
      path.join(cwd, ".codex"),
      path.join(cwd, ".codex", "mcp.json"),
      path.join(homeDir, ".codex"),
      path.join(homeDir, ".codex", "mcp.json")
    ]
  },
  opencode: {
    format: "opencode",
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath:
        scope === "global"
          ? path.join(homeDir, ".config", "opencode", "opencode.json")
          : path.join(cwd, "opencode.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".opencode", "skills", SERVER_ID, "SKILL.md")
    }),
    detectPaths: ({ cwd, homeDir }) => [
      path.join(cwd, "opencode.json"),
      path.join(cwd, ".opencode"),
      path.join(homeDir, ".config", "opencode"),
      path.join(homeDir, ".config", "opencode", "opencode.json"),
      path.join(homeDir, ".opencode")
    ]
  },
  windsurf: {
    format: "mcpServers",
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath:
        scope === "global"
          ? path.join(homeDir, ".codeium", "windsurf", "mcp_config.json")
          : path.join(cwd, ".windsurf", "mcp.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".windsurf", "skills", SERVER_ID, "SKILL.md")
    }),
    detectPaths: ({ cwd, homeDir }) => [
      path.join(cwd, ".windsurf"),
      path.join(cwd, ".windsurf", "mcp.json"),
      path.join(homeDir, ".codeium", "windsurf"),
      path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
      path.join(homeDir, ".windsurf")
    ]
  },
  cline: {
    format: "mcpServers",
    layout: ({ scope, cwd, homeDir }) => ({
      mcpPath:
        scope === "global"
          ? path.join(homeDir, ".cline", "mcp_settings.json")
          : path.join(cwd, ".cline", "mcp.json"),
      skillPath: path.join(scope === "global" ? homeDir : cwd, ".cline", "skills", SERVER_ID, "SKILL.md")
    }),
    detectPaths: ({ cwd, homeDir }) => [
      path.join(cwd, ".cline"),
      path.join(cwd, ".cline", "mcp.json"),
      path.join(homeDir, ".cline"),
      path.join(homeDir, ".cline", "mcp_settings.json")
    ]
  }
};

export const SUPPORTED_CLIENTS = Object.keys(CLIENTS);

function detectAutoClients(ctx: ClientLayoutContext): string[] {
  const detected: string[] = [];
  for (const name of SUPPORTED_CLIENTS) {
    const def = CLIENTS[name];
    if (def.alwaysAuto) {
      detected.push(name);
      continue;
    }
    if (def.detectPaths && def.detectPaths(ctx).some((candidate) => fs.existsSync(candidate))) {
      detected.push(name);
    }
  }
  return detected;
}

function normalizeClients(input: string | string[] | undefined | null, ctx: ClientLayoutContext): string[] {
  const raw = input === undefined || input === null ? ["auto"] : Array.isArray(input) ? input : [input];
  const picked: string[] = [];
  for (const item of raw) {
    for (const piece of String(item).split(",")) {
      const client = piece.trim().toLowerCase();
      if (client) picked.push(client);
    }
  }
  if (picked.length === 0) picked.push("auto");
  const expanded: string[] = [];
  for (const token of picked) {
    if (token === "all") {
      expanded.push(...SUPPORTED_CLIENTS);
    } else if (token === "auto") {
      expanded.push(...detectAutoClients(ctx));
    } else {
      expanded.push(token);
    }
  }
  return [...new Set(expanded)];
}

function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function readJsonIfExists(file: string): { exists: boolean; value: Record<string, unknown> | null; raw: string | null } {
  if (!fs.existsSync(file)) return { exists: false, value: null, raw: null };
  if (fs.statSync(file).isDirectory()) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Refusing to overwrite ${file}: path is a directory, expected a JSON file. Move or remove the directory and re-run setup.`,
      { details: { path: file, reason: "is_directory" } }
    );
  }
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return { exists: true, value: {}, raw: text };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    const parseError = errorMessage(err);
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Refusing to overwrite ${file}: existing config is not valid JSON (${parseError}). Fix the JSON syntax or move the file aside, then re-run setup.`,
      { details: { path: file, reason: "invalid_json", parseError } }
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const actualType = describeJsonType(parsed);
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Refusing to overwrite ${file}: expected a top-level JSON object, found ${actualType}. Fix or back up the file before re-running setup.`,
      { details: { path: file, reason: "non_object_root", actualType } }
    );
  }
  return { exists: true, value: parsed as Record<string, unknown>, raw: text };
}

/** Deep-merge only our server entry; every other key/server is preserved verbatim. */
function mergeMcpConfig(
  existing: Record<string, unknown> | null,
  server: ServerEntry,
  file: string,
  format: McpConfigFormat
): Record<string, unknown> {
  const config = existing || {};
  if (format === "opencode") {
    if (Object.prototype.hasOwnProperty.call(config, "mcp") && config.mcp !== undefined) {
      if (!config.mcp || typeof config.mcp !== "object" || Array.isArray(config.mcp)) {
        const actualType = describeJsonType(config.mcp);
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Refusing to overwrite ${file}: expected "mcp" to be a JSON object, found ${actualType}. Fix or back up the file before re-running setup.`,
          { details: { path: file, reason: "invalid_mcp", actualType } }
        );
      }
    }
    const prevMcp = (config.mcp as Record<string, unknown> | undefined) || {};
    return {
      ...config,
      mcp: {
        ...prevMcp,
        [SERVER_ID]: {
          type: "local",
          command: [server.command, ...server.args],
          enabled: true
        }
      }
    };
  }
  if (Object.prototype.hasOwnProperty.call(config, "mcpServers") && config.mcpServers !== undefined) {
    if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
      const actualType = describeJsonType(config.mcpServers);
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Refusing to overwrite ${file}: expected "mcpServers" to be a JSON object, found ${actualType}. Fix or back up the file before re-running setup.`,
        { details: { path: file, reason: "invalid_mcp_servers", actualType } }
      );
    }
  }
  const prevServers = (config.mcpServers as Record<string, unknown> | undefined) || {};
  return { ...config, mcpServers: { ...prevServers, [SERVER_ID]: server } };
}

function serialize(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function hasRegisteredServer(
  existing: { exists: boolean; value: Record<string, unknown> | null },
  format: McpConfigFormat
): boolean {
  if (!existing.exists || !existing.value) return false;
  if (format === "opencode") {
    const mcp = existing.value.mcp;
    if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) return false;
    const entry = (mcp as Record<string, unknown>)[SERVER_ID];
    return Boolean(entry && typeof entry === "object" && !Array.isArray(entry));
  }
  const servers = existing.value.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return false;
  return Boolean((servers as Record<string, unknown>)[SERVER_ID]);
}

/**
 * Idempotently register the MCP server + install SKILL.md for coding agents.
 * Never touches anything outside `cwd` / `homeDir` (both injectable for tests).
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupReport> {
  const {
    clients = ["auto"],
    local = false,
    dryRun = false,
    update = false,
    cwd = process.cwd(),
    homeDir = os.homedir(),
    antigravityDir
  } = options;
  const explicitScope = options.scope !== undefined;
  const scope = options.scope ?? "project";

  if (!VALID_SCOPES.has(scope)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `scope must be one of ${[...VALID_SCOPES].join(", ")} (got "${scope}"). Pass --scope project or --scope global.`
    );
  }
  const resolvedScope = scope as SetupScope;
  if (!fs.existsSync(SKILL_SOURCE)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Bundled SKILL.md is missing at ${SKILL_SOURCE}`);
  }

  const rootDir = path.resolve(cwd);
  const home = path.resolve(homeDir);
  const context: ClientLayoutContext = { scope: resolvedScope, cwd: rootDir, homeDir: home, antigravityDir };
  const server = serverEntry(local);
  const skillText = fs.readFileSync(SKILL_SOURCE, "utf8");

  const warnings: SetupWarning[] = [];
  const changes: SetupChange[] = [];
  const pendingWrites: Array<{ path: string; content: string }> = [];
  const written: string[] = [];
  const activeClients: string[] = [];

  if (update) {
    const rawClients = Array.isArray(clients) ? clients : [clients];
    const hasExplicitClients =
      rawClients.length > 0 && !(rawClients.length === 1 && rawClients[0].trim().toLowerCase() === "auto");
    const candidateClients = hasExplicitClients
      ? normalizeClients(clients, context)
      : [...SUPPORTED_CLIENTS];
    const scopesToScan: SetupScope[] = explicitScope ? [resolvedScope] : ["project", "global"];
    const seenMcpPaths = new Set<string>();
    const seenSkillPaths = new Set<string>();
    const activeClientSet = new Set<string>();

    for (const client of candidateClients) {
      const def = CLIENTS[client];
      if (!def) {
        warnings.push({
          code: "UNKNOWN_CLIENT",
          message: `Unknown client "${client}". Supported clients: ${SUPPORTED_CLIENTS.join(", ")}, "auto", or "all".`,
          client,
          supported: SUPPORTED_CLIENTS
        });
        continue;
      }

      for (const scanScope of scopesToScan) {
        const scanCtx: ClientLayoutContext = { scope: scanScope, cwd: rootDir, homeDir: home, antigravityDir };
        const { mcpPath, skillPath } = def.layout(scanCtx);

        const existingMcp = readJsonIfExists(mcpPath);
        const mcpRegistered = hasRegisteredServer(existingMcp, def.format);
        if (fs.existsSync(skillPath) && fs.statSync(skillPath).isDirectory()) {
          throw new VibecodeError(
            "CONFIG_INVALID",
            `Refusing to overwrite ${skillPath}: path is a directory, expected a file. Move or remove the directory and re-run setup.`,
            { details: { path: skillPath, reason: "is_directory" } }
          );
        }
        const skillExists = fs.existsSync(skillPath);

        if (!mcpRegistered && !skillExists) continue;
        activeClientSet.add(client);

        if (mcpRegistered && !seenMcpPaths.has(mcpPath)) {
          seenMcpPaths.add(mcpPath);
          const merged = mergeMcpConfig(existingMcp.value, server, mcpPath, def.format);
          const desired = serialize(merged);
          const mcpAction: SetupChange["action"] = existingMcp.raw === desired ? "unchanged" : "update";
          changes.push({ client, kind: "mcp", path: mcpPath, action: mcpAction });
          if (!dryRun && mcpAction !== "unchanged") {
            pendingWrites.push({ path: mcpPath, content: desired });
          }
        }

        if ((skillExists || mcpRegistered) && !seenSkillPaths.has(skillPath)) {
          seenSkillPaths.add(skillPath);
          const skillCurrent = skillExists ? fs.readFileSync(skillPath, "utf8") : null;
          const skillAction: SetupChange["action"] =
            skillCurrent === null ? "create" : skillCurrent === skillText ? "unchanged" : "update";
          changes.push({ client, kind: "skill", path: skillPath, action: skillAction });
          if (!dryRun && skillAction !== "unchanged") {
            pendingWrites.push({ path: skillPath, content: skillText });
          }
        }
      }
    }
    activeClients.push(...activeClientSet);
  } else {
    const requested = normalizeClients(clients, context);
    for (const client of requested) {
      const def = CLIENTS[client];
      if (!def) {
        warnings.push({
          code: "UNKNOWN_CLIENT",
          message: `Unknown client "${client}". Supported clients: ${SUPPORTED_CLIENTS.join(", ")}, "auto", or "all".`,
          client,
          supported: SUPPORTED_CLIENTS
        });
        continue;
      }
      activeClients.push(client);
      const { mcpPath, skillPath } = def.layout(context);

      // 1) MCP config (merge, never clobber)
      const existing = readJsonIfExists(mcpPath);
      const merged = mergeMcpConfig(existing.value, server, mcpPath, def.format);
      const desired = serialize(merged);
      const mcpAction: SetupChange["action"] = !existing.exists ? "create" : existing.raw === desired ? "unchanged" : "update";
      changes.push({ client, kind: "mcp", path: mcpPath, action: mcpAction });
      if (!dryRun && mcpAction !== "unchanged") {
        pendingWrites.push({ path: mcpPath, content: desired });
      }

      // 2) SKILL.md
      if (fs.existsSync(skillPath) && fs.statSync(skillPath).isDirectory()) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Refusing to overwrite ${skillPath}: path is a directory, expected a file. Move or remove the directory and re-run setup.`,
          { details: { path: skillPath, reason: "is_directory" } }
        );
      }
      const skillCurrent = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : null;
      const skillAction: SetupChange["action"] = skillCurrent === null ? "create" : skillCurrent === skillText ? "unchanged" : "update";
      changes.push({ client, kind: "skill", path: skillPath, action: skillAction });
      if (!dryRun && skillAction !== "unchanged") {
        pendingWrites.push({ path: skillPath, content: skillText });
      }
    }
  }

  if (!dryRun) {
    for (const item of pendingWrites) {
      fs.mkdirSync(path.dirname(item.path), { recursive: true });
      fs.writeFileSync(item.path, item.content, "utf8");
      written.push(item.path);
    }
  }

  const summary = {
    created: changes.filter((c) => c.action === "create").length,
    updated: changes.filter((c) => c.action === "update").length,
    unchanged: changes.filter((c) => c.action === "unchanged").length,
    written: written.length,
    warnings: warnings.length
  };

  return {
    ok: warnings.length === 0 || activeClients.length > 0,
    dryRun: Boolean(dryRun),
    ...(update ? { update: true } : {}),
    scope: resolvedScope,
    local: Boolean(local),
    clients: activeClients,
    server,
    skillSource: SKILL_SOURCE,
    summary,
    changes,
    written,
    warnings
  };
}
