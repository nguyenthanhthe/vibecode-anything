import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { probeAdapters } from "../dist/core/adapters.js";
import { formatPrettyDoctor, runDoctor } from "../dist/core/doctor.js";
import type { BinaryProbeResult, DoctorCheck, DoctorDeps } from "../dist/core/doctor.js";
import type { AdapterProbeResults } from "../dist/core/types.js";
import { runSetup } from "../dist/setup/index.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

function adapter(available: boolean, installHint: string): { available: boolean; installHint: string; version?: string } {
  return available ? { available: true, installHint, version: "1.2.3" } : { available: false, installHint };
}

function probeResults(playwright: boolean, ffmpeg = playwright, ffprobe = playwright): AdapterProbeResults {
  return {
    playwright: adapter(playwright, "install playwright"),
    ffmpeg: adapter(ffmpeg, "install ffmpeg"),
    ffprobe: adapter(ffprobe, "install ffprobe"),
    sharp: adapter(playwright, "install sharp")
  };
}

function healthyDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    nodeVersion: "24.14.1",
    tsStrippingSupported: true,
    probeAdapters: async () => probeResults(true),
    probeBinary: async (bin: string, _args: readonly string[]): Promise<BinaryProbeResult> => ({
      available: true,
      version: "4.5.6",
      path: bin
    }),
    ...overrides
  };
}

function checkById(report: { checks: DoctorCheck[] }, id: DoctorCheck["id"]): DoctorCheck | undefined {
  return report.checks.find((check) => check.id === id);
}

test("all-healthy mocked environment yields 7 ok checks and exit 0", async () => {
  const cwd = tempDir("vibecode-doctor-ok-cwd-");
  const homeDir = tempDir("vibecode-doctor-ok-home-");
  try {
    await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });
    const report = await runDoctor({ cwd, homeDir }, healthyDeps());

    assert.equal(report.command, "doctor");
    assert.equal(report.scope, "project");
    assert.equal(report.strict, false);
    assert.equal(report.ok, true);
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.summary, { total: 7, ok: 7, warn: 0, fail: 0, requiredFailed: 0 });
    assert.equal(report.checks.length, 7);
    for (const check of report.checks) assert.equal(check.status, "ok", `${check.id} should be ok`);
    assert.equal(checkById(report, "node")?.details?.nativeTypeScript, true);
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("outdated Node fails the required node check", async () => {
  const cwd = tempDir("vibecode-doctor-node-cwd-");
  const homeDir = tempDir("vibecode-doctor-node-home-");
  try {
    const report = await runDoctor({ cwd, homeDir }, healthyDeps({ nodeVersion: "18.19.0" }));
    const node = checkById(report, "node");
    assert.equal(node?.status, "fail");
    assert.equal(node?.required, true);
    assert.equal(
      node?.installHint,
      "Install Node.js >= 20.0.0 (Node 24+ recommended for native TypeScript execution)."
    );
    assert.equal(report.summary.requiredFailed, 1);
    assert.equal(report.exitCode, 1);
    assert.equal(report.ok, false);
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("missing optional adapters and unregistered MCP warn; strict promotes warnings to exit 1", async () => {
  const cwd = tempDir("vibecode-doctor-warn-cwd-");
  const homeDir = tempDir("vibecode-doctor-warn-home-");
  try {
    const deps = healthyDeps({
      probeAdapters: async () => probeResults(false),
      probeBinary: async (): Promise<BinaryProbeResult> => ({ available: false, error: "spawn ENOENT" })
    });

    const loose = await runDoctor({ cwd, homeDir }, deps);
    assert.equal(loose.exitCode, 0);
    assert.equal(loose.ok, true);
    assert.equal(loose.summary.warn, 6);
    assert.equal(loose.summary.fail, 0);
    const warnings = loose.checks.filter((check) => check.status === "warn");
    assert.equal(warnings.length, 6);
    for (const warning of warnings) {
      assert.ok(warning.installHint, `${warning.id} must have an installHint`);
      assert.ok(warning.fallbackHint, `${warning.id} must have a fallbackHint`);
    }
    assert.match(checkById(loose, "mcp")?.installHint ?? "", /vibecode-anything setup --clients auto --scope project/);

    const strict = await runDoctor({ cwd, homeDir, strict: true }, deps);
    assert.equal(strict.strict, true);
    assert.equal(strict.exitCode, 1);
    assert.equal(strict.ok, false);
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("rea and cli-anything are detected; partial ffmpeg degrades with an ffprobe warning", async () => {
  const cwd = tempDir("vibecode-doctor-bins-cwd-");
  const homeDir = tempDir("vibecode-doctor-bins-home-");
  try {
    await runSetup({ cwd, homeDir, clients: ["auto"] });
    const deps = healthyDeps({
      probeAdapters: async () => probeResults(true, true, false),
      probeBinary: async (bin: string, _args: readonly string[]): Promise<BinaryProbeResult> => ({
        available: true,
        version: "7.8.9",
        path: bin
      })
    });
    const report = await runDoctor({ cwd, homeDir }, deps);

    assert.equal(checkById(report, "rea")?.status, "ok");
    assert.equal(checkById(report, "rea")?.version, "7.8.9");
    assert.equal(checkById(report, "cli-anything")?.status, "ok");
    assert.equal(checkById(report, "cli-anything")?.version, "7.8.9");

    const ffmpeg = checkById(report, "ffmpeg");
    assert.equal(ffmpeg?.status, "warn");
    assert.match(ffmpeg?.message ?? "", /ffprobe/i);
    assert.match(ffmpeg?.installHint ?? "", /ffprobe/i);
    assert.deepEqual(Object.keys(ffmpeg?.details ?? {}), ["ffmpeg", "ffprobe"]);
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("MCP registration is detected for project and global scopes with a custom antigravity dir", async () => {
  const expectedClients = ["claude-code", "cursor", "antigravity", "codex", "opencode", "windsurf", "cline"];

  for (const scope of ["project", "global"] as const) {
    const cwd = tempDir(`vibecode-doctor-mcp-${scope}-cwd-`);
    const homeDir = tempDir(`vibecode-doctor-mcp-${scope}-home-`);
    const antigravityDir = tempDir(`vibecode-doctor-mcp-${scope}-ag-`);
    try {
      // 1. Default auto setup registers the 3 core clients on a clean dir
      await runSetup({ cwd, homeDir, antigravityDir, scope, clients: ["auto"] });
      const autoReport = await runDoctor({ cwd, homeDir, scope, antigravityDir }, healthyDeps());
      const autoMcp = checkById(autoReport, "mcp");

      assert.equal(autoReport.scope, scope);
      assert.equal(autoReport.summary.total, 7);
      assert.equal(autoMcp?.status, "ok", `${scope}: mcp should be ok`);
      assert.match(autoMcp?.message ?? "", /MCP registered for 3\/7 client\(s\)/);

      type DoctorClientEntry = {
        client: string;
        mcpPath: string;
        skillPath: string;
        registered: boolean;
        skillInstalled: boolean;
      };
      const autoClients = autoMcp?.details?.clients as DoctorClientEntry[] | undefined;
      assert.equal(autoClients?.length, 7);
      assert.deepEqual(
        autoClients?.map((client) => client.client),
        expectedClients
      );
      for (const name of ["claude-code", "cursor", "antigravity"]) {
        const found: DoctorClientEntry | undefined = autoClients?.find((c) => c.client === name);
        assert.equal(found?.registered, true, `${scope}: ${name} should be registered`);
        assert.equal(found?.skillInstalled, true, `${scope}: ${name} skill should be installed`);
      }
      for (const name of ["codex", "opencode", "windsurf", "cline"]) {
        const found: DoctorClientEntry | undefined = autoClients?.find((c) => c.client === name);
        assert.equal(found?.registered, false, `${scope}: ${name} should not be registered on clean auto`);
      }

      // 2. --clients all registers all 7 clients (including OpenCode mcp schema)
      await runSetup({ cwd, homeDir, antigravityDir, scope, clients: ["all"] });
      const allReport = await runDoctor({ cwd, homeDir, scope, antigravityDir }, healthyDeps());
      const allMcp = checkById(allReport, "mcp");

      assert.equal(allReport.summary.total, 7);
      assert.equal(allMcp?.status, "ok", `${scope}: all mcp should be ok`);
      assert.match(allMcp?.message ?? "", /MCP registered for 7\/7 client\(s\)/);

      const allClients = allMcp?.details?.clients as DoctorClientEntry[] | undefined;
      assert.equal(allClients?.length, 7);
      for (const client of allClients ?? []) {
        assert.equal(client.registered, true, `${scope}: ${client.client} should be registered`);
        assert.equal(client.skillInstalled, true, `${scope}: ${client.client} skill should be installed`);
      }
      assert.equal(allClients?.find((c) => c.client === "antigravity")?.mcpPath, path.join(antigravityDir, "mcp_config.json"));
      assert.equal(
        allClients?.find((c) => c.client === "claude-code")?.mcpPath,
        scope === "global" ? path.join(homeDir, ".claude.json") : path.join(cwd, ".mcp.json")
      );
      assert.equal(
        allClients?.find((c) => c.client === "codex")?.mcpPath,
        scope === "global" ? path.join(homeDir, ".codex", "mcp.json") : path.join(cwd, ".codex", "mcp.json")
      );
      assert.equal(
        allClients?.find((c) => c.client === "opencode")?.mcpPath,
        scope === "global" ? path.join(homeDir, ".config", "opencode", "opencode.json") : path.join(cwd, "opencode.json")
      );
      assert.equal(
        allClients?.find((c) => c.client === "windsurf")?.mcpPath,
        scope === "global"
          ? path.join(homeDir, ".codeium", "windsurf", "mcp_config.json")
          : path.join(cwd, ".windsurf", "mcp.json")
      );
      assert.equal(
        allClients?.find((c) => c.client === "cline")?.mcpPath,
        scope === "global" ? path.join(homeDir, ".cline", "mcp_settings.json") : path.join(cwd, ".cline", "mcp.json")
      );
    } finally {
      cleanup(cwd, homeDir, antigravityDir);
    }
  }
});

test("doctor handles disabled and corrupt OpenCode mcp configs cleanly", async () => {
  // Disabled OpenCode server is treated as not registered without error
  const cwd = tempDir("vibecode-doctor-opencode-disabled-cwd-");
  const homeDir = tempDir("vibecode-doctor-opencode-disabled-home-");
  try {
    fs.writeFileSync(
      path.join(cwd, "opencode.json"),
      JSON.stringify({ mcp: { "vibecode-anything": { type: "local", command: ["vibecode-anything", "mcp"], enabled: false } } }),
      "utf8"
    );
    const report = await runDoctor({ cwd, homeDir }, healthyDeps());
    const mcp = checkById(report, "mcp");
    assert.equal(mcp?.status, "warn");
    const clients = mcp?.details?.clients as Array<{ client: string; registered: boolean; error?: string }> | undefined;
    const oc = clients?.find((c) => c.client === "opencode");
    assert.equal(oc?.registered, false);
    assert.equal(oc?.error, undefined);
  } finally {
    cleanup(cwd, homeDir);
  }

  // Non-object mcp in opencode.json fails mcp check cleanly
  for (const badPayload of [JSON.stringify({ mcp: ["not-an-object"] }), JSON.stringify({ mcp: null })]) {
    const badCwd = tempDir("vibecode-doctor-opencode-bad-cwd-");
    const badHome = tempDir("vibecode-doctor-opencode-bad-home-");
    try {
      fs.writeFileSync(path.join(badCwd, "opencode.json"), badPayload, "utf8");
      const report = await runDoctor({ cwd: badCwd, homeDir: badHome }, healthyDeps());
      const mcp = checkById(report, "mcp");
      assert.equal(mcp?.status, "fail");
      assert.equal(report.exitCode, 1);
      const clients = mcp?.details?.clients as Array<{ client: string; error?: string }> | undefined;
      assert.match(clients?.find((c) => c.client === "opencode")?.error ?? "", /"mcp"/);
    } finally {
      cleanup(badCwd, badHome);
    }
  }
});

test("defaultProbeBinary probes Windows .cmd shims without DEP0190 deprecation warnings", async () => {
  const cwd = tempDir("vibecode-doctor-shim-cwd-");
  const homeDir = tempDir("vibecode-doctor-shim-home-");
  const prevRea = process.env.VIBECODE_REA_PATH;
  const prevCli = process.env.VIBECODE_CLI_ANYTHING_PATH;
  try {
    const isWin = process.platform === "win32";
    const shimPath = path.join(cwd, isWin ? "fake-rea.cmd" : "fake-rea.sh");
    if (isWin) {
      fs.writeFileSync(shimPath, "@echo off\r\necho rea 2.3.4\r\n", "utf8");
    } else {
      fs.writeFileSync(shimPath, "#!/bin/sh\necho 'rea 2.3.4'\n", "utf8");
      fs.chmodSync(shimPath, 0o755);
    }
    process.env.VIBECODE_REA_PATH = shimPath;
    process.env.VIBECODE_CLI_ANYTHING_PATH = path.join(cwd, "definitely-missing-cli-anything");

    const report = await runDoctor(
      { cwd, homeDir },
      {
        nodeVersion: "24.14.1",
        tsStrippingSupported: true,
        probeAdapters: async () => probeResults(true)
      }
    );
    const rea = checkById(report, "rea");
    assert.equal(rea?.status, "ok");
    assert.equal(rea?.version, "rea 2.3.4");
    assert.equal(rea?.path, shimPath);
  } finally {
    if (prevRea === undefined) delete process.env.VIBECODE_REA_PATH;
    else process.env.VIBECODE_REA_PATH = prevRea;
    if (prevCli === undefined) delete process.env.VIBECODE_CLI_ANYTHING_PATH;
    else process.env.VIBECODE_CLI_ANYTHING_PATH = prevCli;
    cleanup(cwd, homeDir);
  }
});

test("corrupt MCP configs fail the mcp check safely without throwing", async () => {
  const payloads = ["{ broken json", "[]", JSON.stringify({ mcpServers: ["not-an-object"] })];
  for (const payload of payloads) {
    const cwd = tempDir("vibecode-doctor-corrupt-cwd-");
    const homeDir = tempDir("vibecode-doctor-corrupt-home-");
    try {
      fs.mkdirSync(path.join(cwd, ".cursor"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".cursor", "mcp.json"), payload, "utf8");

      const report = await runDoctor({ cwd, homeDir }, healthyDeps());
      const mcp = checkById(report, "mcp");
      assert.equal(mcp?.status, "fail");
      assert.ok(mcp?.installHint, "mcp failure must include an installHint");
      assert.equal(report.exitCode, 1);
      assert.equal(report.ok, false);

      const clients = mcp?.details?.clients as Array<{ client: string; error?: string }> | undefined;
      assert.ok(clients?.find((client) => client.client === "cursor")?.error, "cursor error must be recorded");
    } finally {
      cleanup(cwd, homeDir);
    }
  }
});

test("an invalid scope throws a CONTRACT_INVALID diagnostic", async () => {
  await assert.rejects(
    () => runDoctor({ scope: "sideways" }),
    (err: unknown) => (err as { code?: string }).code === "CONTRACT_INVALID"
  );
});

test("runDoctor passes cwd to probeAdapters and reports playwright-core source and browser details", async () => {
  const cwd = tempDir("vibecode-doctor-pwcore-ok-cwd-");
  const homeDir = tempDir("vibecode-doctor-pwcore-ok-home-");
  try {
    await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });
    let seenCwd: string | undefined;
    const browserPath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const packagePath = path.join(cwd, "node_modules", "playwright-core", "index.mjs");
    const deps = healthyDeps({
      probeAdapters: async (opts) => {
        seenCwd = opts?.cwd;
        const base = probeResults(true);
        return {
          ...base,
          playwright: {
            available: true,
            source: "playwright-core",
            version: "1.49.0",
            packagePath,
            browserPath,
            browserName: "Google Chrome",
            installHint: "install playwright"
          }
        };
      }
    });

    const report = await runDoctor({ cwd, homeDir }, deps);
    const pwCheck = checkById(report, "playwright");
    assert.equal(seenCwd, cwd);
    assert.equal(pwCheck?.status, "ok");
    assert.equal(pwCheck?.version, "1.49.0");
    assert.equal(pwCheck?.path, browserPath);
    assert.match(pwCheck?.message ?? "", /playwright-core/);
    assert.match(pwCheck?.message ?? "", /Google Chrome/);
    assert.ok((pwCheck?.message ?? "").includes(browserPath));
    assert.deepEqual(pwCheck?.details, {
      source: "playwright-core",
      packagePath,
      browserPath,
      browserName: "Google Chrome"
    });
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("runDoctor warns with VIBECODE_CHROME_PATH and install hint when playwright-core lacks a browser", async () => {
  const cwd = tempDir("vibecode-doctor-pwcore-nobrowser-cwd-");
  const homeDir = tempDir("vibecode-doctor-pwcore-nobrowser-home-");
  try {
    const packagePath = path.join(cwd, "node_modules", "playwright-core", "index.mjs");
    const deps = healthyDeps({
      probeAdapters: async () => {
        const base = probeResults(false);
        return {
          ...base,
          playwright: {
            available: false,
            source: "playwright-core",
            version: "1.49.0",
            packagePath,
            installHint: "old hint"
          }
        };
      }
    });

    const report = await runDoctor({ cwd, homeDir }, deps);
    const pwCheck = checkById(report, "playwright");
    assert.equal(pwCheck?.status, "warn");
    assert.match(pwCheck?.message ?? "", /playwright-core/);
    assert.match(pwCheck?.message ?? "", /no system/i);
    assert.match(pwCheck?.installHint ?? "", /VIBECODE_CHROME_PATH/);
    assert.match(pwCheck?.installHint ?? "", /npm install -D playwright/);
    assert.deepEqual(pwCheck?.details, {
      source: "playwright-core",
      packagePath
    });
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("runDoctor resolves workspace playwright-core and VIBECODE_CHROME_PATH offline via probeAdapters", async () => {
  const cwd = tempDir("vibecode-doctor-pwcore-real-cwd-");
  const homeDir = tempDir("vibecode-doctor-pwcore-real-home-");
  try {
    const fakeBrowser = path.join(cwd, "chrome-stub.exe");
    fs.writeFileSync(fakeBrowser, "stub", "utf8");

    const pkgDir = path.join(cwd, "node_modules", "playwright-core");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "playwright-core", version: "1.55.0", type: "module", main: "./index.mjs" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgDir, "index.mjs"),
      'export const chromium = { async launch() { throw new Error("stub"); } };\n',
      "utf8"
    );

    const deps = healthyDeps({
      probeAdapters: (opts) =>
        probeAdapters({
          cwd: opts?.cwd,
          env: { VIBECODE_CHROME_PATH: fakeBrowser },
          globalRoot: null
        })
    });

    const report = await runDoctor({ cwd, homeDir }, deps);
    const pwCheck = checkById(report, "playwright");
    assert.equal(pwCheck?.status, "ok");
    assert.equal(pwCheck?.version, "1.55.0");
    assert.equal(pwCheck?.path, fakeBrowser);
    assert.equal(pwCheck?.details?.source, "playwright-core");
    assert.equal(pwCheck?.details?.browserPath, fakeBrowser);
    assert.equal(pwCheck?.details?.browserName, "VIBECODE_CHROME_PATH");
    assert.ok(String(pwCheck?.details?.packagePath ?? "").includes("playwright-core"));
    assert.match(pwCheck?.message ?? "", /playwright-core/);
    assert.ok((pwCheck?.message ?? "").includes(fakeBrowser));
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("runDoctor reports coding agent CLIs (0, subset, all 4) without altering summary or exitCode", async () => {
  const cwd = tempDir("vibecode-doctor-agents-cwd-");
  const homeDir = tempDir("vibecode-doctor-agents-home-");
  try {
    await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });

    // Case 1: 0 agents detected (even in strict mode, exitCode stays 0 and summary.total === 7)
    const noneReport = await runDoctor(
      { cwd, homeDir, strict: true },
      healthyDeps({ findExecutable: () => null })
    );
    assert.equal(noneReport.exitCode, 0);
    assert.equal(noneReport.ok, true);
    assert.deepEqual(noneReport.summary, { total: 7, ok: 7, warn: 0, fail: 0, requiredFailed: 0 });
    assert.deepEqual(noneReport.agents.detected, []);
    assert.deepEqual(
      noneReport.agents.entries.map((entry) => entry.agent),
      ["claude", "codex", "agy", "opencode"]
    );
    for (const entry of noneReport.agents.entries) {
      assert.equal(entry.available, false);
      assert.equal(entry.path, undefined);
      assert.ok(entry.installHint && entry.installHint.length > 0, `${entry.agent} should include installHint`);
    }
    assert.equal(
      noneReport.agents.entries.find((e) => e.agent === "claude")?.installHint,
      "npm install -g @anthropic-ai/claude-code"
    );
    assert.equal(
      noneReport.agents.entries.find((e) => e.agent === "codex")?.installHint,
      "npm install -g @openai/codex"
    );
    assert.equal(
      noneReport.agents.entries.find((e) => e.agent === "agy")?.installHint,
      "Install Antigravity CLI (agy)"
    );
    assert.equal(
      noneReport.agents.entries.find((e) => e.agent === "opencode")?.installHint,
      "npm install -g opencode-ai"
    );

    // Case 2: subset (claude, agy) detected
    const subsetPaths: Record<string, string> = {
      claude: "/usr/local/bin/claude",
      agy: "C:\\Tools\\agy.cmd"
    };
    const subsetReport = await runDoctor(
      { cwd, homeDir },
      healthyDeps({ findExecutable: (name) => subsetPaths[name] ?? null })
    );
    assert.equal(subsetReport.exitCode, 0);
    assert.deepEqual(subsetReport.summary, { total: 7, ok: 7, warn: 0, fail: 0, requiredFailed: 0 });
    assert.deepEqual(subsetReport.agents.detected, ["claude", "agy"]);
    assert.deepEqual(subsetReport.agents.entries.find((e) => e.agent === "claude"), {
      agent: "claude",
      available: true,
      path: "/usr/local/bin/claude"
    });
    assert.deepEqual(subsetReport.agents.entries.find((e) => e.agent === "agy"), {
      agent: "agy",
      available: true,
      path: "C:\\Tools\\agy.cmd"
    });
    assert.equal(subsetReport.agents.entries.find((e) => e.agent === "codex")?.available, false);
    assert.equal(subsetReport.agents.entries.find((e) => e.agent === "opencode")?.available, false);

    // Case 3: all 4 agents detected
    const allReport = await runDoctor(
      { cwd, homeDir },
      healthyDeps({ findExecutable: (name) => `/opt/bin/${name}` })
    );
    assert.equal(allReport.exitCode, 0);
    assert.deepEqual(allReport.summary, { total: 7, ok: 7, warn: 0, fail: 0, requiredFailed: 0 });
    assert.deepEqual(allReport.agents.detected, ["claude", "codex", "agy", "opencode"]);
    for (const entry of allReport.agents.entries) {
      assert.equal(entry.available, true);
      assert.equal(entry.path, `/opt/bin/${entry.agent}`);
      assert.equal(entry.installHint, undefined);
    }
  } finally {
    cleanup(cwd, homeDir);
  }
});

test("formatPrettyDoctor renders healthy, warning, and failing dashboards cleanly with and without ANSI color", async () => {
  const cwd = tempDir("vibecode-doctor-pretty-cwd-");
  const homeDir = tempDir("vibecode-doctor-pretty-home-");
  const warnCwd = tempDir("vibecode-doctor-pretty-warn-cwd-");
  const warnHome = tempDir("vibecode-doctor-pretty-warn-home-");
  try {
    await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });

    // Healthy report (subset of coding agents detected)
    const healthy = await runDoctor(
      { cwd, homeDir, scope: "project" },
      healthyDeps({
        findExecutable: (name) => (name === "claude" || name === "agy" ? `/bin/${name}` : null)
      })
    );
    const healthyPlainDefault = formatPrettyDoctor(healthy);
    const healthyPlain = formatPrettyDoctor(healthy, { color: false });
    assert.equal(healthyPlainDefault, healthyPlain);
    assert.equal(healthyPlain.includes("\x1b["), false, "color: false must emit zero ANSI escapes");
    assert.match(healthyPlain, /vibecode-anything doctor \[HEALTHY\]/);
    assert.match(healthyPlain, /Scope: project \| Strict: off/);
    assert.match(healthyPlain, /\[OK\]\s+Node\.js/);
    assert.match(healthyPlain, /\[OK\]\s+MCP registration/);
    assert.match(healthyPlain, /3\/7 registered \(claude-code, cursor, antigravity\)/);
    assert.match(healthyPlain, /Autonomous Coding Agents \(vibecode-anything run\): 2\/4 detected/);
    assert.match(healthyPlain, /\[OK\]\s+claude\s+\/bin\/claude/);
    assert.match(healthyPlain, /\[OK\]\s+agy\s+\/bin\/agy/);
    assert.match(healthyPlain, /codex\s+not found \(npm install -g @openai\/codex\)/);
    assert.match(healthyPlain, /opencode\s+not found \(npm install -g opencode-ai\)/);
    assert.match(healthyPlain, /Summary: 7 ok, 0 warn, 0 fail/);

    const healthyColored = formatPrettyDoctor(healthy, { color: true });
    assert.equal(healthyColored.includes("\x1b["), true, "color: true must emit ANSI escapes");
    assert.match(healthyColored, /vibecode-anything doctor/);
    assert.match(healthyColored, /HEALTHY/);
    assert.match(healthyColored, /Autonomous Coding Agents \(vibecode-anything run\)/);
    for (const agent of ["claude", "codex", "agy", "opencode"]) {
      assert.ok(healthyColored.includes(agent), `colored output should include ${agent}`);
    }

    // Warning report (optional adapters missing, MCP unregistered)
    const warning = await runDoctor(
      { cwd: warnCwd, homeDir: warnHome, scope: "project" },
      healthyDeps({
        probeAdapters: async () => probeResults(false),
        probeBinary: async () => ({ available: false, error: "spawn ENOENT" }),
        findExecutable: () => null
      })
    );
    const warnPlain = formatPrettyDoctor(warning, { color: false });
    assert.equal(warnPlain.includes("\x1b["), false);
    assert.match(warnPlain, /vibecode-anything doctor \[WARNINGS\]/);
    assert.match(warnPlain, /\[WARN\]\s+Playwright/);
    assert.match(warnPlain, /\[WARN\]\s+MCP registration/);
    assert.match(warnPlain, /0\/7 registered/);
    assert.match(warnPlain, /hint: vibecode-anything setup --clients auto --scope project/);
    assert.match(warnPlain, /Autonomous Coding Agents \(vibecode-anything run\): 0\/4 detected/);
    assert.match(warnPlain, /Summary: 1 ok, 6 warn, 0 fail/);

    // Failing report (outdated Node.js)
    const failing = await runDoctor(
      { cwd, homeDir, scope: "project", strict: true },
      healthyDeps({
        nodeVersion: "18.19.0",
        findExecutable: (name) => `/bin/${name}`
      })
    );
    const failPlain = formatPrettyDoctor(failing, { color: false });
    assert.equal(failPlain.includes("\x1b["), false);
    assert.match(failPlain, /vibecode-anything doctor \[FAIL\]/);
    assert.match(failPlain, /Scope: project \| Strict: on/);
    assert.match(failPlain, /\[FAIL\]\s+Node\.js/);
    assert.match(failPlain, /hint: Install Node\.js >= 20\.0\.0/);
    assert.match(failPlain, /Autonomous Coding Agents \(vibecode-anything run\): 4\/4 detected/);
    assert.match(failPlain, /Summary: 6 ok, 0 warn, 1 fail/);

    const failColored = formatPrettyDoctor(failing, { color: true });
    assert.equal(failColored.includes("\x1b["), true);
    assert.match(failColored, /FAIL/);
  } finally {
    cleanup(cwd, homeDir, warnCwd, warnHome);
  }
});
