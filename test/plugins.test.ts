import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import type { ContractV02, Invariant, InvariantResult, OracleContext } from "../dist/core/types.js";
import {
  createDefaultPluginRegistry,
  ndjsonSummaryReporterPlugin,
  stateFileDiffOraclePlugin,
  svgA11yOraclePlugin
} from "../dist/plugins/builtins.js";
import {
  DEFAULT_PLUGIN_TIMEOUT_MS,
  MAX_PLUGIN_TIMEOUT_MS,
  MIN_PLUGIN_TIMEOUT_MS,
  PluginRegistry,
  RESERVED_CORE_DOMAINS,
  RESERVED_CORE_INVARIANT_TYPES,
  loadLocalPlugins,
  runWithPluginTimeout,
  type IngestorPlugin,
  type OraclePlugin,
  type ReporterPlugin
} from "../dist/plugins/registry.js";

function makeFakeSecret(kind: "stripe" | "github" | "aws"): string {
  if (kind === "stripe") return ["sk", "live", "pluginRedactionTest987654"].join("_");
  if (kind === "github") return ["ghp", "pluginRedactionTest1234567890"].join("_");
  return ["AK", "IA", "PLUGIN", "TEST123456"].join("");
}

function makePluginInvariant(
  type: string,
  overrides: Partial<Omit<Invariant, "type">> = {}
): Invariant {
  return {
    id: overrides.id ?? "inv-plugin-1",
    domain: overrides.domain ?? "repo",
    type: type as Invariant["type"],
    severity: overrides.severity ?? "hard",
    description: overrides.description ?? "plugin invariant",
    tags: overrides.tags ?? [],
    input: overrides.input ?? {},
    expected: overrides.expected ?? {},
    tolerance: overrides.tolerance ?? {}
  };
}

async function withTempWorkspace<T>(
  prefix: string,
  fn: (ctx: { cwd: string; vaultDir: string; outsideDir: string }) => T | Promise<T>
): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cwd = path.join(root, "ws");
  const vaultDir = path.join(root, "vault");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn({ cwd, vaultDir, outsideDir });
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

function createDirLink(targetDir: string, linkPath: string): void {
  const type = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(targetDir, linkPath, type);
}

test("PluginRegistry CRUD, reserved core guards, allowOverride, and prototype-key rejection", () => {
  assert.equal(DEFAULT_PLUGIN_TIMEOUT_MS, 10_000);
  assert.equal(MIN_PLUGIN_TIMEOUT_MS, 50);
  assert.equal(MAX_PLUGIN_TIMEOUT_MS, 60_000);
  assert.ok(RESERVED_CORE_INVARIANT_TYPES.has("command"));
  assert.ok(RESERVED_CORE_INVARIANT_TYPES.has("http"));
  assert.ok(RESERVED_CORE_INVARIANT_TYPES.has("web_route"));
  assert.ok(RESERVED_CORE_DOMAINS.has("cli"));
  assert.ok(RESERVED_CORE_DOMAINS.has("api"));

  const reg = new PluginRegistry();

  const ingestor: IngestorPlugin = {
    kind: "ingestor",
    name: "custom-figma-ingestor",
    version: "0.1.0",
    domains: ["figma_spec"],
    ingest: () => ({} as ContractV02)
  };
  const oracle: OraclePlugin = {
    kind: "oracle",
    name: "custom-csv-oracle",
    version: "0.2.0",
    invariantTypes: ["plugin_csv_check"],
    verify: () => ({ status: "pass", score: 1 })
  };
  const reporter: ReporterPlugin = {
    kind: "reporter",
    name: "custom-tsv-reporter",
    format: "tsv-summary",
    render: () => "ok"
  };

  reg.register(ingestor);
  reg.register(oracle);
  reg.register(reporter);

  assert.equal(reg.getIngestor("figma_spec"), ingestor);
  assert.equal(reg.getOracle("plugin_csv_check"), oracle);
  assert.equal(reg.getReporter("tsv-summary"), reporter);
  assert.equal(reg.getOracle("nonexistent"), null);
  assert.equal(reg.list().length, 3);

  // Reserved core types/domains blocked unless allowOverride: true
  assert.throws(
    () =>
      reg.register({
        kind: "oracle",
        name: "hijack-command",
        invariantTypes: ["command"],
        verify: () => ({ status: "pass", score: 1 })
      }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
  assert.throws(
    () =>
      reg.register({
        kind: "ingestor",
        name: "hijack-cli",
        domains: ["cli"],
        ingest: () => ({} as ContractV02)
      }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  // Explicit allowOverride succeeds
  reg.register(
    {
      kind: "oracle",
      name: "override-command",
      invariantTypes: ["command"],
      verify: () => ({ status: "pass", score: 1 })
    },
    { allowOverride: true }
  );
  assert.equal(reg.getOracle("command")?.name, "override-command");

  // Prototype pollution keys and invalid identifiers rejected
  for (const badKey of ["__proto__", "constructor", "prototype", "UPPER_CASE", "../escape", ""]) {
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: badKey,
          invariantTypes: ["plugin_ok"],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: "valid-name",
          invariantTypes: [badKey],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }

  // Unregister cleans up name and target mappings
  assert.equal(reg.unregister("custom-csv-oracle"), true);
  assert.equal(reg.getOracle("plugin_csv_check"), null);
  assert.equal(reg.unregister("custom-csv-oracle"), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("PluginRegistry isolates throwing/malformed plugins and redacts secrets + vault paths", async () => {
  await withTempWorkspace("vibecode-plugin-iso-", async ({ cwd, vaultDir }) => {
    const reg = new PluginRegistry();
    const stripeKey = makeFakeSecret("stripe");
    const ghToken = makeFakeSecret("github");
    const vaultLeak = path.join(vaultDir, "holdouts.json");

    reg.register({
      kind: "oracle",
      name: "throwing-oracle",
      invariantTypes: ["plugin_throws"],
      verify() {
        throw new Error(`boom with ${stripeKey} at ${vaultLeak}`);
      }
    });

    reg.register({
      kind: "oracle",
      name: "malformed-oracle",
      invariantTypes: ["plugin_malformed"],
      verify: () => ("not-an-outcome" as unknown as { status: "pass"; score: number })
    });

    reg.register({
      kind: "oracle",
      name: "leaky-oracle",
      invariantTypes: ["plugin_leaky"],
      verify() {
        const circular: Record<string, unknown> = { leaked: stripeKey, path: vaultLeak };
        circular.self = circular;
        return {
          status: "fail",
          score: 0,
          failures: [`Authorization: Bearer ${ghToken}`, `read ${vaultLeak}`, Object.create(null) as unknown as string],
          reason: `token=${stripeKey}`,
          diff: circular
        };
      }
    });

    reg.register({
      kind: "reporter",
      name: "leaky-reporter",
      format: "leaky-text",
      render: () => `secret=${stripeKey} path=${vaultLeak}`
    });

    const ctx: OracleContext = { target: ".", cwd };

    assert.equal(await reg.runOracle(makePluginInvariant("plugin_unregistered"), ctx), null);

    const thrown = await reg.runOracle(makePluginInvariant("plugin_throws"), ctx);
    assert.ok(thrown);
    assert.equal(thrown.status, "fail");
    assert.equal(thrown.score, 0);
    assert.ok(!JSON.stringify(thrown).includes(stripeKey));
    assert.ok(!JSON.stringify(thrown).includes(vaultDir));

    const malformed = await reg.runOracle(makePluginInvariant("plugin_malformed"), ctx);
    assert.ok(malformed);
    assert.equal(malformed.status, "fail");
    assert.equal(malformed.diagnostic?.code, "EXEC_ERROR");

    const leaky = await reg.runOracle(makePluginInvariant("plugin_leaky"), ctx);
    assert.ok(leaky);
    assert.equal(leaky.status, "fail");
    const serialized = JSON.stringify(leaky);
    assert.ok(!serialized.includes(stripeKey));
    assert.ok(!serialized.includes(ghToken));
    assert.ok(!serialized.includes(vaultDir));
    assert.ok(serialized.includes("[REDACTED]"));
    assert.ok(serialized.includes("[REDACTED_VAULT]"));

    const report = scoreReport(null, []);
    const rendered = await reg.runReporter("leaky-text", report);
    assert.ok(!rendered.includes(stripeKey));
    assert.ok(!rendered.includes(vaultDir));
    assert.ok(rendered.includes("[REDACTED]"));

    await assert.rejects(
      () => reg.runReporter("does-not-exist", report),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
  });
});

test("Timeout guard terminates hanging plugins with EXEC_TIMEOUT in <400ms and leaves zero timers", async () => {
  const t0 = performance.now();
  await assert.rejects(
    () => runWithPluginTimeout("hang-direct", 80, () => new Promise<string>(() => {})),
    (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
  );
  const directElapsed = performance.now() - t0;
  assert.ok(directElapsed < 400, `Expected direct timeout <400ms, got ${directElapsed.toFixed(1)}ms`);

  const reg = new PluginRegistry();
  reg.register({
    kind: "oracle",
    name: "hanging-oracle",
    invariantTypes: ["plugin_hang"],
    timeoutMs: 80,
    verify: () => new Promise(() => {})
  });
  reg.register({
    kind: "reporter",
    name: "hanging-reporter",
    format: "hang-fmt",
    timeoutMs: 80,
    render: () => new Promise(() => {})
  });

  const t1 = performance.now();
  const outcome = await reg.runOracle(makePluginInvariant("plugin_hang"), { target: "." });
  const oracleElapsed = performance.now() - t1;
  assert.ok(outcome);
  assert.equal(outcome.status, "fail");
  assert.equal(outcome.score, 0);
  assert.equal(outcome.diagnostic?.code, "EXEC_TIMEOUT");
  assert.ok(oracleElapsed < 400, `Expected oracle timeout <400ms, got ${oracleElapsed.toFixed(1)}ms`);

  const t2 = performance.now();
  await assert.rejects(
    () => reg.runReporter("hang-fmt", scoreReport(null, [])),
    (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
  );
  const reporterElapsed = performance.now() - t2;
  assert.ok(reporterElapsed < 400, `Expected reporter timeout <400ms, got ${reporterElapsed.toFixed(1)}ms`);

  // Bare Node process regression (Node 22 exits early if the timeout handle is unref'd):
  // an unresolved promise with zero active I/O handles MUST still reject with EXEC_TIMEOUT.
  const registryUrl = pathToFileURL(path.resolve("dist/plugins/registry.js")).href;
  const bareScript = [
    `import { runWithPluginTimeout } from ${JSON.stringify(registryUrl)};`,
    "let code = null;",
    "try {",
    '  await runWithPluginTimeout("bare-hang", 60, () => new Promise(() => {}));',
    "} catch (err) {",
    "  code = err && typeof err === 'object' ? err.code : null;",
    "}",
    'if (code !== "EXEC_TIMEOUT") { console.error("UNEXPECTED:", code); process.exit(2); }',
    'console.log("BARE_TIMEOUT_OK");'
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", bareScript], {
    encoding: "utf8",
    timeout: 5_000
  });
  assert.equal(child.status, 0, `Bare Node timeout process failed (stderr=${child.stderr}, stdout=${child.stdout})`);
  assert.match(child.stdout, /BARE_TIMEOUT_OK/);
});

test("loadLocalPlugins loads workspace .mjs plugins and blocks escapes, vault links, and non-JS files", async () => {
  await withTempWorkspace("vibecode-plugin-load-", async ({ cwd, vaultDir, outsideDir }) => {
    const pluginsDir = path.join(cwd, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });

    const goodPluginPath = path.join(pluginsDir, "echo-oracle.mjs");
    fs.writeFileSync(
      goodPluginPath,
      [
        "export default {",
        '  kind: "oracle",',
        '  name: "local-echo",',
        '  version: "1.0.0",',
        '  invariantTypes: ["plugin_local_echo"],',
        "  verify(invariant) {",
        '    return { status: "pass", score: 1, metrics: { echoedId: invariant.id } };',
        "  }",
        "};"
      ].join("\n"),
      "utf8"
    );

    const multiPluginPath = path.join(pluginsDir, "multi.js");
    fs.writeFileSync(
      multiPluginPath,
      [
        "export const plugins = [",
        "  {",
        '    kind: "reporter",',
        '    name: "local-mini-rep",',
        '    format: "mini-line",',
        "    render(report) {",
        '      return `passed=${report.passed}/${report.total}`;',
        "    }",
        "  }",
        "];"
      ].join("\n"),
      "utf8"
    );

    const nonJsPath = path.join(pluginsDir, "not-js.json");
    fs.writeFileSync(nonJsPath, '{"kind":"oracle"}', "utf8");

    const outsidePluginPath = path.join(outsideDir, "outside.mjs");
    fs.writeFileSync(outsidePluginPath, 'export default { kind: "oracle", name: "evil", invariantTypes: ["plugin_evil"], verify: () => ({ status: "pass", score: 1 }) };', "utf8");

    const vaultPluginPath = path.join(vaultDir, "vault-plugin.mjs");
    fs.writeFileSync(vaultPluginPath, 'export default { kind: "oracle", name: "vault-evil", invariantTypes: ["plugin_vault"], verify: () => ({ status: "pass", score: 1 }) };', "utf8");

    // Directory junctions/symlinks into vault and outside workspace
    const vaultLink = path.join(pluginsDir, "link-to-vault");
    const outsideLink = path.join(pluginsDir, "link-outside");
    createDirLink(vaultDir, vaultLink);
    createDirLink(outsideDir, outsideLink);

    // Valid local plugins load and execute cleanly
    const { registry, loaded } = await loadLocalPlugins(cwd, [
      "plugins/echo-oracle.mjs",
      "plugins/multi.js"
    ]);
    assert.deepEqual(loaded, ["local-echo", "local-mini-rep"]);
    const outcome = await registry.runOracle(makePluginInvariant("plugin_local_echo", { id: "echo-42" }), {
      target: ".",
      cwd
    });
    assert.ok(outcome);
    assert.equal(outcome.status, "pass");
    assert.equal(outcome.metrics?.echoedId, "echo-42");

    const line = await registry.runReporter("mini-line", scoreReport(null, []));
    assert.equal(line, "passed=0/0");

    // Traversal, non-JS, external symlink, and vault symlink must ALL be rejected
    const forbiddenPaths = [
      "../../outside/outside.mjs",
      "..\\..\\evil.mjs",
      outsidePluginPath,
      "plugins/not-js.json",
      "plugins/link-to-vault/vault-plugin.mjs",
      "plugins/link-outside/outside.mjs",
      ".vibecode-vault/hook.mjs"
    ];
    for (const badPath of forbiddenPaths) {
      await assert.rejects(
        () => loadLocalPlugins(cwd, [badPath]),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for ${badPath}`
      );
    }

    await assert.rejects(
      () => loadLocalPlugins(cwd, ["plugins/missing.mjs"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "NOT_FOUND"
    );
  });
});

test("svgA11yOraclePlugin audits accessibility, elements/ids, XSS/XXE guards, and workspace confinement", async () => {
  await withTempWorkspace("vibecode-svg-oracle-", async ({ cwd, outsideDir }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    const writeSvg = (name: string, body: string): string => {
      const p = path.join(cwd, name);
      fs.writeFileSync(p, body, "utf8");
      return name;
    };

    const goodSvg = writeSvg(
      "good.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>Status Badge</title><g id="badge-root"><rect id="bg" width="100" height="100"/><path d="M10 10L90 90"/></g></svg>'
    );
    const ariaHiddenSvg = writeSvg(
      "decorative.svg",
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/></svg>'
    );
    const missingA11ySvg = writeSvg(
      "no-a11y.svg",
      '<svg><title>   </title><rect width="10" height="10"/></svg>'
    );
    const xssScriptSvg = writeSvg(
      "xss-script.svg",
      '<svg viewBox="0 0 10 10" aria-label="Bad"><script>alert(1)</script><rect width="10" height="10"/></svg>'
    );
    const xssOnclickSvg = writeSvg(
      "xss-onclick.svg",
      '<svg viewBox="0 0 10 10" aria-label="Bad"><rect onclick="alert(1)" width="10" height="10"/></svg>'
    );
    const xssHrefSvg = writeSvg(
      "xss-href.svg",
      '<svg viewBox="0 0 10 10" aria-label="Bad"><a xlink:href="&#x6a;avascript:alert(1)"><rect width="10" height="10"/></a></svg>'
    );
    const xssDataHtmlSvg = writeSvg(
      "xss-data.svg",
      '<svg viewBox="0 0 10 10" aria-label="Bad"><a href="data:text/html,<script>1</script>"><rect width="10" height="10"/></a></svg>'
    );
    const xxeEntitySvg = writeSvg(
      "xxe.svg",
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 10 10" aria-label="Bad"><text>&xxe;</text></svg>'
    );
    const smilXssSvg = writeSvg(
      "xss-smil.svg",
      '<svg viewBox="0 0 10 10" aria-label="Bad"><set attributeName="onmouseover" to="alert(1)"/><animate attributeName="href" to="javascript:alert(1)"/></svg>'
    );
    fs.writeFileSync(path.join(outsideDir, "outside.svg"), '<svg viewBox="0 0 10 10" aria-label="Ext"><rect/></svg>', "utf8");

    // Passing accessible SVG with minElements & requiredIds
    const passRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", {
        input: { path: goodSvg },
        expected: { minElements: 3, requiredIds: ["badge-root", "bg"] }
      }),
      ctx
    );
    assert.ok(passRes);
    assert.equal(passRes.status, "pass");
    assert.equal(passRes.score, 1);
    assert.equal(passRes.metrics?.graphicalElements, 3);
    assert.match(String(passRes.metrics?.candidateOutputHash), /^[a-f0-9]{64}$/);

    // Missing requiredId / minElements fails
    const missingIdRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", {
        input: { path: goodSvg },
        expected: { minElements: 5, requiredIds: ["missing-id"] }
      }),
      ctx
    );
    assert.ok(missingIdRes);
    assert.equal(missingIdRes.status, "fail");
    assert.ok(missingIdRes.failures?.some((f) => f.includes("at least 5")));
    assert.ok(missingIdRes.failures?.some((f) => f.includes("missing-id")));

    // Decorative aria-hidden SVG passes without <title>
    const hiddenRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", { input: { path: ariaHiddenSvg } }),
      ctx
    );
    assert.equal(hiddenRes?.status, "pass");

    // Missing viewBox + whitespace-only <title> fails both checks
    const badA11yRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", { input: { path: missingA11ySvg } }),
      ctx
    );
    assert.equal(badA11yRes?.status, "fail");
    assert.ok(badA11yRes?.failures?.some((f) => f.includes("viewBox")));
    assert.ok(badA11yRes?.failures?.some((f) => f.includes("accessible name")));

    // XSS & XXE guards
    for (const [svgFile, expectedNeedle] of [
      [xssScriptSvg, "<script>"],
      [xssOnclickSvg, "onclick"],
      [xssHrefSvg, "URL scheme"],
      [xssDataHtmlSvg, "URL scheme"],
      [xxeEntitySvg, "XXE"],
      [smilXssSvg, "animated event handler"]
    ] as const) {
      const res = await reg.runOracle(
        makePluginInvariant("plugin_svg_a11y", { input: { path: svgFile } }),
        ctx
      );
      assert.equal(res?.status, "fail", `Expected fail for ${svgFile}`);
      assert.ok(
        res?.failures?.some((f) => f.includes(expectedNeedle)),
        `Expected "${expectedNeedle}" in failures for ${svgFile}: ${JSON.stringify(res?.failures)}`
      );
    }

    // Path traversal blocked
    const travRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", { input: { path: "../outside/outside.svg" } }),
      ctx
    );
    assert.equal(travRes?.status, "fail");
    assert.ok(travRes?.failures?.some((f) => f.includes("escape")));

    // Fallback to ctx.target when input.path is omitted
    const targetFallbackRes = await reg.runOracle(
      makePluginInvariant("plugin_svg_a11y", { input: {} }),
      { target: goodSvg, cwd }
    );
    assert.equal(targetFallbackRes?.status, "pass");
  });
});

test("stateFileDiffOraclePlugin ignores volatile paths, detects semantic drift, validates schema/paths, and blocks secrets", async () => {
  await withTempWorkspace("vibecode-state-oracle-", async ({ cwd, outsideDir }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    const statePath = path.join(cwd, "state.json");
    const writeState = (obj: unknown): void => {
      fs.writeFileSync(statePath, JSON.stringify(obj, null, 2), "utf8");
    };

    writeState({
      version: 2,
      status: "ready",
      updatedAt: "2026-12-04T15:00:00Z",
      meta: { requestId: "req-aaa", region: "us-east" },
      items: [
        { id: "a", count: 3, ts: 111 },
        { id: "b", count: 5, ts: 222 }
      ]
    });

    const baseExpected = {
      jsonSchema: {
        type: "object",
        required: ["version", "status", "meta", "items"],
        additionalProperties: false,
        properties: {
          version: { type: "integer", minimum: 1 },
          status: { type: "string", enum: ["ready", "degraded"] },
          meta: {
            type: "object",
            additionalProperties: false,
            properties: { region: { type: "string" } }
          },
          items: { type: "array", minItems: 2 }
        }
      },
      jsonSubset: {
        version: 2,
        status: "ready",
        updatedAt: "2020-01-01T00:00:00Z",
        meta: { requestId: "old-id", region: "us-east" }
      },
      jsonPaths: [
        { path: "$.items[0].count", equals: 3 },
        { path: "$.status", matches: "^read" }
      ]
    };

    const inv = makePluginInvariant("plugin_state_file", {
      input: {
        path: "state.json",
        ignorePaths: ["$.updatedAt", "$.meta.requestId", "$.items[*].ts"]
      },
      expected: baseExpected
    });

    const first = await reg.runOracle(inv, ctx);
    assert.ok(first);
    assert.equal(first.status, "pass");
    assert.equal(first.score, 1);
    const hash1 = String(first.metrics?.candidateOutputHash);
    assert.match(hash1, /^[a-f0-9]{64}$/);

    // Mutate ONLY volatile fields -> still passes with IDENTICAL candidateOutputHash
    writeState({
      version: 2,
      status: "ready",
      updatedAt: "2099-01-01T00:00:00Z",
      meta: { requestId: "req-zzz", region: "us-east" },
      items: [
        { id: "a", count: 3, ts: 999 },
        { id: "b", count: 5, ts: 888 }
      ]
    });
    const second = await reg.runOracle(inv, ctx);
    assert.equal(second?.status, "pass");
    assert.equal(second?.metrics?.candidateOutputHash, hash1);

    // Semantic drift fails and redacts secrets even on direct verify() call
    const awsKey = makeFakeSecret("aws");
    writeState({
      version: 2,
      status: "broken",
      updatedAt: "2099-01-01T00:00:00Z",
      meta: { requestId: "req-zzz", region: awsKey },
      items: [{ id: "a", count: 99, ts: 999 }]
    });
    const driftDirect = await stateFileDiffOraclePlugin.verify(inv, ctx);
    assert.equal(driftDirect.status, "fail");
    assert.ok(driftDirect.failures && driftDirect.failures.length >= 3);
    const serializedDrift = JSON.stringify(driftDirect);
    assert.ok(!serializedDrift.includes(awsKey));
    assert.ok(serializedDrift.includes("[REDACTED]"));

    // Prototype pollution payload in JSON is neutralized
    fs.writeFileSync(path.join(cwd, "proto.json"), '{"__proto__":{"polluted":true},"ok":true}', "utf8");
    const protoRes = await reg.runOracle(
      makePluginInvariant("plugin_state_file", {
        input: { path: "proto.json" },
        expected: { jsonSubset: { ok: true } }
      }),
      ctx
    );
    assert.equal(protoRes?.status, "pass");
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // .env and path traversal are blocked
    fs.writeFileSync(path.join(cwd, ".env"), '{"secret":"nope"}', "utf8");
    fs.writeFileSync(path.join(outsideDir, "outside.json"), '{"ok":true}', "utf8");

    for (const blockedPath of [".env", "../outside/outside.json", "..\\..\\secret.json"]) {
      const res = await reg.runOracle(
        makePluginInvariant("plugin_state_file", { input: { path: blockedPath } }),
        ctx
      );
      assert.equal(res?.status, "fail", `Expected blocked path to fail: ${blockedPath}`);
    }
  });
});

test("ndjsonSummaryReporterPlugin & createDefaultPluginRegistry render deterministic holdout-safe NDJSON", async () => {
  await withTempWorkspace("vibecode-ndjson-rep-", async ({ vaultDir }) => {
    const reg = createDefaultPluginRegistry();
    const names = reg.list().map((p) => p.name).sort();
    assert.deepEqual(names, ["builtin-ndjson-summary", "builtin-state-file", "builtin-svg-a11y"]);
    assert.equal(reg.getOracle("plugin_svg_a11y"), svgA11yOraclePlugin);
    assert.equal(reg.getOracle("plugin_state_file"), stateFileDiffOraclePlugin);
    assert.equal(reg.getReporter("ndjson-summary"), ndjsonSummaryReporterPlugin);

    const stripeKey = makeFakeSecret("stripe");
    const vaultFile = path.join(vaultDir, "holdouts.json");

    const results: InvariantResult[] = [
      {
        id: "inv-visible-pass",
        type: "plugin_svg_a11y",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 12
      },
      {
        id: "inv-visible-fail",
        type: "plugin_state_file",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [`token mismatch ${stripeKey} from ${vaultFile}`],
        diagnostic: { code: "EXEC_ERROR", message: `failed ${stripeKey}` },
        durationMs: 8
      },
      {
        id: "inv-holdout-fail",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: [`RAW HOLDOUT EXPECTED SECRET ${stripeKey} AT ${vaultFile}`],
        diff: { secretExpected: "DO_NOT_LEAK" },
        metrics: { holdout: true },
        durationMs: 5
      }
    ];

    const report = scoreReport(null, results);
    const ndjsonA = await reg.runReporter("ndjson-summary", report);
    const ndjsonB = await reg.runReporter("ndjson-summary", report);
    assert.equal(ndjsonA, ndjsonB, "NDJSON output must be deterministic");

    const lines = ndjsonA.split("\n");
    assert.equal(lines.length, 4, "Expected 1 summary line + 3 invariant lines");

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(parsed[0].kind, "summary");
    assert.equal(parsed[0].total, 3);
    assert.equal(parsed[0].passed, 1);

    assert.equal(parsed[1].kind, "invariant");
    assert.equal(parsed[1].id, "inv-visible-pass");
    assert.equal(parsed[1].redacted, false);

    assert.equal(parsed[2].id, "inv-visible-fail");
    assert.equal(parsed[2].diagnosticCode, "EXEC_ERROR");

    assert.equal(parsed[3].id, "inv-holdout-fail");
    assert.equal(parsed[3].redacted, true);
    assert.deepEqual(parsed[3].failures, ["Holdout invariant failed (expected details redacted)"]);

    assert.ok(!ndjsonA.includes(stripeKey));
    assert.ok(!ndjsonA.includes(vaultDir));
    assert.ok(!ndjsonA.includes("DO_NOT_LEAK"));
    assert.ok(!ndjsonA.includes("RAW HOLDOUT EXPECTED SECRET"));
  });
});
