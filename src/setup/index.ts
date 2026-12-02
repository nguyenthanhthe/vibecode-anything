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

function serverEntry(local: boolean): ServerEntry {
  return local
    ? { command: process.execPath, args: [CLI_PATH, "mcp"] }
    : { command: SERVER_ID, args: ["mcp"] };
}

/**
 * Client layouts. `mcpPath` is the JSON config containing `mcpServers`;
 * `skillPath` is where SKILL.md must land for that client.
 */
const CLIENTS: Record<string, (ctx: ClientLayoutContext) => ClientLayoutPaths> = {
  "claude-code": ({ scope, cwd, homeDir }) => ({
    mcpPath: scope === "global" ? path.join(homeDir, ".claude.json") : path.join(cwd, ".mcp.json"),
    skillPath:
      scope === "global"
        ? path.join(homeDir, ".claude", "skills", SERVER_ID, "SKILL.md")
        : path.join(cwd, ".claude", "skills", SERVER_ID, "SKILL.md")
  }),
  cursor: ({ scope, cwd, homeDir }) => ({
    mcpPath: scope === "global" ? path.join(homeDir, ".cursor", "mcp.json") : path.join(cwd, ".cursor", "mcp.json"),
    skillPath:
      scope === "global"
        ? path.join(homeDir, ".cursor", "skills", SERVER_ID, "SKILL.md")
        : path.join(cwd, ".cursor", "skills", SERVER_ID, "SKILL.md")
  }),
  antigravity: ({ scope, cwd, homeDir, antigravityDir }) => ({
    mcpPath: antigravityDir
      ? path.join(antigravityDir, "mcp_config.json")
      : path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    skillPath:
      scope === "global"
        ? path.join(homeDir, ".gemini", "antigravity", "skills", SERVER_ID, "SKILL.md")
        : path.join(cwd, ".agents", "skills", SERVER_ID, "SKILL.md")
  })
};

export const SUPPORTED_CLIENTS = Object.keys(CLIENTS);

function normalizeClients(input: string | string[] | undefined | null): string[] {
  const raw = input === undefined || input === null ? ["auto"] : Array.isArray(input) ? input : [input];
  const picked: string[] = [];
  for (const item of raw) {
    for (const piece of String(item).split(",")) {
      const client = piece.trim().toLowerCase();
      if (client) picked.push(client);
    }
  }
  if (picked.length === 0) picked.push("auto");
  if (picked.includes("auto")) return [...SUPPORTED_CLIENTS];
  return [...new Set(picked)];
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
function mergeMcpConfig(existing: Record<string, unknown> | null, server: ServerEntry, file: string): Record<string, unknown> {
  const config = existing || {};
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

/**
 * Idempotently register the MCP server + install SKILL.md for coding agents.
 * Never touches anything outside `cwd` / `homeDir` (both injectable for tests).
 */
export async function runSetup({
  clients = ["auto"],
  scope = "project",
  local = false,
  dryRun = false,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  antigravityDir
}: SetupOptions = {}): Promise<SetupReport> {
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
  const requested = normalizeClients(clients);
  const server = serverEntry(local);
  const skillText = fs.readFileSync(SKILL_SOURCE, "utf8");
  const context: ClientLayoutContext = { scope: resolvedScope, cwd: rootDir, homeDir: home, antigravityDir };

  const warnings: SetupWarning[] = [];
  const changes: SetupChange[] = [];
  const pendingWrites: Array<{ path: string; content: string }> = [];
  const written: string[] = [];
  const activeClients: string[] = [];

  for (const client of requested) {
    const layout = CLIENTS[client];
    if (!layout) {
      warnings.push({
        code: "UNKNOWN_CLIENT",
        message: `Unknown client "${client}". Supported clients: ${SUPPORTED_CLIENTS.join(", ")}, or "auto".`,
        client,
        supported: SUPPORTED_CLIENTS
      });
      continue;
    }
    activeClients.push(client);
    const { mcpPath, skillPath } = layout(context);

    // 1) MCP config (merge, never clobber)
    const existing = readJsonIfExists(mcpPath);
    const merged = mergeMcpConfig(existing.value, server, mcpPath);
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
