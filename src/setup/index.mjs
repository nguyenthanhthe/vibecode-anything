import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VibecodeError } from "../core/errors.mjs";

const SERVER_ID = "vibecode-anything";
const VALID_SCOPES = new Set(["project", "global"]);

const CLI_PATH = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const SKILL_SOURCE = fileURLToPath(new URL("../../skills/vibecode-anything/SKILL.md", import.meta.url));

function serverEntry(local) {
  return local
    ? { command: process.execPath, args: [CLI_PATH, "mcp"] }
    : { command: SERVER_ID, args: ["mcp"] };
}

/**
 * Client layouts. `mcpPath` is the JSON config containing `mcpServers`;
 * `skillPath` is where SKILL.md must land for that client.
 */
const CLIENTS = {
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

function normalizeClients(input) {
  const raw = input === undefined || input === null ? ["auto"] : Array.isArray(input) ? input : [input];
  const picked = [];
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

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return { exists: false, value: null };
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return { exists: true, value: null };
  try {
    return { exists: true, value: JSON.parse(text) };
  } catch (err) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to overwrite ${file}: existing config is not valid JSON (${err.message})`);
  }
}

/** Deep-merge only our server entry; every other key/server is preserved verbatim. */
function mergeMcpConfig(existing, server) {
  const config = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const servers =
    config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers) ? config.mcpServers : {};
  return { ...config, mcpServers: { ...servers, [SERVER_ID]: server } };
}

function serialize(value) {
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
} = {}) {
  if (!VALID_SCOPES.has(scope)) {
    throw new VibecodeError("CONTRACT_INVALID", `scope must be one of ${[...VALID_SCOPES].join(", ")} (got "${scope}")`);
  }
  if (!fs.existsSync(SKILL_SOURCE)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Bundled SKILL.md is missing at ${SKILL_SOURCE}`);
  }

  const rootDir = path.resolve(cwd);
  const home = path.resolve(homeDir);
  const requested = normalizeClients(clients);
  const server = serverEntry(local);
  const skillText = fs.readFileSync(SKILL_SOURCE, "utf8");
  const context = { scope, cwd: rootDir, homeDir: home, antigravityDir };

  const warnings = [];
  const changes = [];
  const written = [];
  const activeClients = [];

  for (const client of requested) {
    const layout = CLIENTS[client];
    if (!layout) {
      warnings.push({ code: "UNKNOWN_CLIENT", message: `Unknown client "${client}"`, client, supported: SUPPORTED_CLIENTS });
      continue;
    }
    activeClients.push(client);
    const { mcpPath, skillPath } = layout(context);

    // 1) MCP config (merge, never clobber)
    const existing = readJsonIfExists(mcpPath);
    const merged = mergeMcpConfig(existing.value, server);
    const desired = serialize(merged);
    const current = existing.exists ? fs.readFileSync(mcpPath, "utf8") : null;
    const mcpAction = !existing.exists ? "create" : current === desired ? "unchanged" : "update";
    changes.push({ client, kind: "mcp", path: mcpPath, action: mcpAction });
    if (!dryRun && mcpAction !== "unchanged") {
      fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
      fs.writeFileSync(mcpPath, desired, "utf8");
      written.push(mcpPath);
    }

    // 2) SKILL.md
    const skillCurrent = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : null;
    const skillAction = skillCurrent === null ? "create" : skillCurrent === skillText ? "unchanged" : "update";
    changes.push({ client, kind: "skill", path: skillPath, action: skillAction });
    if (!dryRun && skillAction !== "unchanged") {
      fs.mkdirSync(path.dirname(skillPath), { recursive: true });
      fs.writeFileSync(skillPath, skillText, "utf8");
      written.push(skillPath);
    }
  }

  return {
    ok: warnings.length === 0 || activeClients.length > 0,
    dryRun: Boolean(dryRun),
    scope,
    local: Boolean(local),
    clients: activeClients,
    server,
    skillSource: SKILL_SOURCE,
    changes,
    written,
    warnings
  };
}
