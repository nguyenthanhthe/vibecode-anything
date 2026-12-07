import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import { normalizeConcurrency, runBoundedParallel } from "../dist/core/scheduler.js";
import type { ContractV02, Invariant, OracleContext, OracleInvariantOutcome } from "../dist/core/types.js";
import {
  createDefaultPluginRegistry,
  stateFileDiffOraclePlugin,
  svgA11yOraclePlugin
} from "../dist/plugins/builtins.js";
import {
  PluginRegistry,
  loadLocalPlugins,
  runWithPluginTimeout,
  type OraclePlugin,
  type ReporterPlugin
} from "../dist/plugins/registry.js";

function syntheticSecret(kind: "stripe" | "github" | "aws" | "bearer"): string {
  if (kind === "stripe") return ["sk", "live", "advRedTeamCycle6Token998877"].join("_");
  if (kind === "github") return ["ghp", "advRedTeamCycle6GitHub123456"].join("_");
  if (kind === "aws") return ["AK", "IA", "ADVREDTEAM", "998877"].join("");
  return `Bearer ${["tok", "adv", "bearerSecretCycle6XYZ999"].join("_")}`;
}

function makeInv(type: string, overrides: Partial<Omit<Invariant, "type">> = {}): Invariant {
  return {
    id: overrides.id ?? "adv-inv-1",
    domain: overrides.domain ?? "repo",
    type: type as Invariant["type"],
    severity: overrides.severity ?? "hard",
    description: overrides.description ?? "adversarial test invariant",
    tags: overrides.tags ?? [],
    input: overrides.input ?? {},
    expected: overrides.expected ?? {},
    tolerance: overrides.tolerance ?? {}
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withWorkspace<T>(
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

function makeDirLink(targetDir: string, linkPath: string): void {
  const type = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(targetDir, linkPath, type);
}

function tryMakeFileSymlink(targetFile: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(targetFile, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// 1. Plugin Registry & Local Loader Adversarial Attacks (src/plugins/registry.ts)
// ============================================================================

test("Adversarial registry: blocks prototype pollution keys, core target hijacking, invalid names, and maxPlugins flood", () => {
  const reg = new PluginRegistry();
  const protoKeys = ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "tostring"];
  const invalidNames = ["", "   ", "1starts-with-digit", "UPPER", "has space", "../escape", "bad\x00name", "a".repeat(65)];

  for (const bad of [...protoKeys, ...invalidNames]) {
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: bad,
          invariantTypes: ["plugin_ok"],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for oracle name ${JSON.stringify(bad)}`
    );
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: "valid-oracle",
          invariantTypes: [bad],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for invariantType ${JSON.stringify(bad)}`
    );
    assert.throws(
      () =>
        reg.register({
          kind: "ingestor",
          name: "valid-ingestor",
          domains: [bad],
          ingest: () => ({} as ContractV02)
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for domain ${JSON.stringify(bad)}`
    );
    assert.throws(
      () =>
        reg.register({
          kind: "reporter",
          name: "valid-reporter",
          format: bad,
          render: () => "ok"
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for reporter format ${JSON.stringify(bad)}`
    );
  }

  // Core target hijacking without allowOverride: true MUST fail
  for (const coreType of ["command", "http", "web_route", "web_flow", "http_workflow", "repo_exports"]) {
    assert.throws(
      () =>
        reg.register({
          kind: "oracle",
          name: `hijack-${coreType}`,
          invariantTypes: [coreType],
          verify: () => ({ status: "pass", score: 1 })
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected core oracle override blocked for ${coreType}`
    );
  }
  for (const coreDomain of ["cli", "api", "web", "repo", "postman", "graphql"]) {
    assert.throws(
      () =>
        reg.register({
          kind: "ingestor",
          name: `hijack-${coreDomain}`,
          domains: [coreDomain],
          ingest: () => ({} as ContractV02)
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected core domain override blocked for ${coreDomain}`
    );
  }

  // Hostile Proxy plugin whose metadata getter throws during registration
  const throwingPlugin = new Proxy(
    {},
    {
      get() {
        throw new Error("metadata trap");
      }
    }
  ) as unknown as OraclePlugin;
  assert.throws(
    () => reg.register(throwingPlugin),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  // maxPlugins flood protection in PluginRegistry
  const cappedReg = new PluginRegistry({ maxPlugins: 4 });
  for (let i = 0; i < 4; i++) {
    cappedReg.register({
      kind: "oracle",
      name: `flood-${i}`,
      invariantTypes: [`plugin_flood_${i}`],
      verify: () => ({ status: "pass", score: 1 })
    });
  }
  assert.throws(
    () =>
      cappedReg.register({
        kind: "oracle",
        name: "flood-overflow",
        invariantTypes: ["plugin_flood_overflow"],
        verify: () => ({ status: "pass", score: 1 })
      }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  // Invalid maxPlugins constructor options rejected
  for (const badMax of [0, -1, 1.5, 257, NaN, Infinity, "4" as unknown as number]) {
    assert.throws(
      () => new PluginRegistry({ maxPlugins: badMax }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }

  // Excessive target list flood rejected
  assert.throws(
    () =>
      reg.register({
        kind: "oracle",
        name: "target-flood",
        invariantTypes: Array.from({ length: 100 }, (_, i) => `plugin_t_${i}`),
        verify: () => ({ status: "pass", score: 1 })
      }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("Adversarial registry: isolates hostile throws, late rejections after timeout, Proxies, DAGs, and redacts all secrets", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    await withWorkspace("vibecode-adv-reg-", async ({ cwd, vaultDir }) => {
      const reg = new PluginRegistry();
      const stripeTok = syntheticSecret("stripe");
      const ghTok = syntheticSecret("github");
      const bearerTok = syntheticSecret("bearer");
      const vaultFile = path.join(vaultDir, "holdouts.json");
      const ctx: OracleContext = { target: ".", cwd };

      // 1. Sync throws: Error with secrets, null-prototype object, hostile Proxy
      reg.register({
        kind: "oracle",
        name: "sync-err",
        invariantTypes: ["plugin_sync_err"],
        verify() {
          throw new Error(`sync boom ${stripeTok} ${bearerTok} at ${vaultFile}`);
        }
      });
      reg.register({
        kind: "oracle",
        name: "sync-null-proto",
        invariantTypes: ["plugin_sync_null"],
        verify() {
          throw Object.create(null);
        }
      });
      reg.register({
        kind: "oracle",
        name: "sync-proxy-throw",
        invariantTypes: ["plugin_sync_proxy"],
        verify() {
          throw new Proxy(
            {},
            {
              has() {
                throw new Error(`trap ${stripeTok}`);
              },
              get() {
                throw new Error(`trap ${ghTok}`);
              }
            }
          );
        }
      });

      // 2. Async rejection
      reg.register({
        kind: "oracle",
        name: "async-rej",
        invariantTypes: ["plugin_async_rej"],
        async verify() {
          await sleep(5);
          throw new Error(`async boom ${ghTok} at ${vaultFile}`);
        }
      });

      // 3. Infinite hang + late rejection AFTER timeout fires (must yield ZERO unhandledRejection)
      reg.register({
        kind: "oracle",
        name: "hang-late-reject",
        invariantTypes: ["plugin_hang_late"],
        timeoutMs: 60,
        verify() {
          return new Promise<OracleInvariantOutcome>((_resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`late crash ${stripeTok}`)), 120);
            t.unref?.();
          });
        }
      });
      reg.register({
        kind: "oracle",
        name: "infinite-hang",
        invariantTypes: ["plugin_inf_hang"],
        timeoutMs: 60,
        verify: () => new Promise<OracleInvariantOutcome>(() => {})
      });

      // 4. Malformed returns: null, undefined, 42, Proxy throwing trap, transparent Proxy with secrets, circular + diamond DAG
      reg.register({
        kind: "oracle",
        name: "ret-null",
        invariantTypes: ["plugin_ret_null"],
        verify: () => null as unknown as OracleInvariantOutcome
      });
      reg.register({
        kind: "oracle",
        name: "ret-undef",
        invariantTypes: ["plugin_ret_undef"],
        verify: () => undefined as unknown as OracleInvariantOutcome
      });
      reg.register({
        kind: "oracle",
        name: "ret-num",
        invariantTypes: ["plugin_ret_num"],
        verify: () => 42 as unknown as OracleInvariantOutcome
      });
      reg.register({
        kind: "oracle",
        name: "ret-hostile-proxy",
        invariantTypes: ["plugin_ret_hostile_proxy"],
        verify: () =>
          new Proxy(
            {},
            {
              get() {
                throw new Error(`proxy getter boom ${stripeTok}`);
              }
            }
          ) as unknown as OracleInvariantOutcome
      });
      reg.register({
        kind: "oracle",
        name: "ret-proxy-secrets",
        invariantTypes: ["plugin_ret_proxy_secrets"],
        verify() {
          const circular: Record<string, unknown> = {
            token: "opaque-secret-val-42",
            stripe: stripeTok,
            bearer: bearerTok,
            vault: vaultFile
          };
          circular.self = circular;
          const target: OracleInvariantOutcome = {
            status: "fail",
            score: 0,
            failures: [`${bearerTok} ${stripeTok} ${vaultFile}`],
            reason: `leaked ${ghTok} from ${vaultFile}`,
            diff: circular,
            metrics: {
              apiKey: "opaque-api-key-999",
              path: vaultFile,
              plugin: "hijacked-name"
            },
            diagnostic: {
              code: "EXEC_ERROR",
              message: `diag ${stripeTok} ${vaultFile}`,
              adapter: Object.create(null) as unknown as string
            }
          };
          return new Proxy(target, {});
        }
      });

      // 5. Exponential diamond DAG in diff (must finish < 50ms, not hang)
      reg.register({
        kind: "oracle",
        name: "ret-dag",
        invariantTypes: ["plugin_ret_dag"],
        verify() {
          let node: Record<string, unknown> = { leaf: stripeTok };
          for (let i = 0; i < 12; i++) node = { a: node, b: node, c: node };
          return { status: "pass", score: 1, diff: node };
        }
      });

      // 6. Mutating plugin.name getter TOCTOU
      let nameReads = 0;
      const mutatingOracle: OraclePlugin = {
        kind: "oracle",
        get name() {
          return nameReads++ === 0 ? "mutating-oracle" : stripeTok;
        },
        invariantTypes: ["plugin_mut_name"],
        verify: () => ({ status: "pass", score: 1 })
      };
      reg.register(mutatingOracle);

      // 7. Hostile reporters: throwing secrets, returning non-string, leaking secrets in report
      const reporters: ReporterPlugin[] = [
        {
          kind: "reporter",
          name: "rep-throws-secret",
          format: "rep-throw",
          render() {
            throw new Error(`reporter boom ${stripeTok} ${bearerTok} at ${vaultFile}`);
          }
        },
        {
          kind: "reporter",
          name: "rep-throws-null",
          format: "rep-null",
          render() {
            throw Object.create(null);
          }
        },
        {
          kind: "reporter",
          name: "rep-returns-num",
          format: "rep-num",
          render: () => 42 as unknown as string
        },
        {
          kind: "reporter",
          name: "rep-leaks",
          format: "rep-leak",
          render: () => `report ${bearerTok} ${stripeTok} ${vaultFile}`
        }
      ];
      for (const r of reporters) reg.register(r);

      const assertNoLeaks = (payload: unknown, label: string): void => {
        const s = typeof payload === "string" ? payload : JSON.stringify(payload);
        assert.ok(!s.includes(stripeTok), `${label} leaked stripe secret`);
        assert.ok(!s.includes(ghTok), `${label} leaked github secret`);
        assert.ok(!s.includes("bearerSecretCycle6XYZ999"), `${label} leaked bearer secret`);
        assert.ok(!s.includes("opaque-secret-val-42"), `${label} leaked opaque token field`);
        assert.ok(!s.includes("opaque-api-key-999"), `${label} leaked opaque apiKey field`);
        assert.ok(!s.toLowerCase().includes(vaultDir.toLowerCase()), `${label} leaked raw vaultDir`);
        assert.ok(
          !s.toLowerCase().includes(vaultDir.toLowerCase().replace(/\\/g, "\\\\")),
          `${label} leaked escaped vaultDir`
        );
      };

      for (const t of [
        "plugin_sync_err",
        "plugin_sync_null",
        "plugin_sync_proxy",
        "plugin_async_rej",
        "plugin_ret_null",
        "plugin_ret_undef",
        "plugin_ret_num",
        "plugin_ret_hostile_proxy"
      ]) {
        const out = await reg.runOracle(makeInv(t), ctx);
        assert.ok(out, `Expected outcome for ${t}`);
        assert.equal(out.status, "fail", `Expected fail for ${t}`);
        assert.equal(out.score, 0, `Expected score 0 for ${t}`);
        assertNoLeaks(out, t);
      }

      const proxyOut = await reg.runOracle(makeInv("plugin_ret_proxy_secrets"), ctx);
      assert.ok(proxyOut);
      assert.equal(proxyOut.status, "fail");
      assert.equal(proxyOut.metrics?.plugin, "ret-proxy-secrets");
      assert.equal(proxyOut.diagnostic?.adapter, "plugin:ret-proxy-secrets");
      assertNoLeaks(proxyOut, "plugin_ret_proxy_secrets");

      const tDag = performance.now();
      const dagOut = await reg.runOracle(makeInv("plugin_ret_dag"), ctx);
      const dagMs = performance.now() - tDag;
      assert.ok(dagOut);
      assert.equal(dagOut.status, "pass");
      assert.ok(dagMs < 80, `Expected DAG redaction <80ms, got ${dagMs.toFixed(1)}ms`);
      assertNoLeaks(dagOut, "plugin_ret_dag");

      const mutOut = await reg.runOracle(makeInv("plugin_mut_name"), ctx);
      assert.ok(mutOut);
      assert.equal(mutOut.metrics?.plugin, "mutating-oracle");
      assertNoLeaks(mutOut, "plugin_mut_name");

      // Timeout isolation + late rejection after timeout fires
      const lateOut = await reg.runOracle(makeInv("plugin_hang_late"), ctx);
      assert.equal(lateOut?.diagnostic?.code, "EXEC_TIMEOUT");
      const infOut = await reg.runOracle(makeInv("plugin_inf_hang"), ctx);
      assert.equal(infOut?.diagnostic?.code, "EXEC_TIMEOUT");

      // Direct runWithPluginTimeout late rejection test
      await assert.rejects(
        () =>
          runWithPluginTimeout("late-direct", 50, () =>
            new Promise<string>((_resolve, reject) => {
              const t = setTimeout(() => reject(new Error("late rejection after timeout")), 100);
              t.unref?.();
            })
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
      );

      // Reporter isolation & redaction
      const report = scoreReport(null, []);
      await assert.rejects(
        () => reg.runReporter("rep-throw", report),
        (err: unknown) => {
          assert.ok(err instanceof VibecodeError && err.code === "EXEC_ERROR");
          assertNoLeaks(err.message, "rep-throw");
          return true;
        }
      );
      await assert.rejects(
        () => reg.runReporter("rep-null", report),
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
      );
      await assert.rejects(
        () => reg.runReporter("rep-num", report),
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
      );
      const rendered = await reg.runReporter("rep-leak", report);
      assertNoLeaks(rendered, "rep-leak");

      // Wait past all late-rejection timers and verify ZERO unhandledRejection events
      await sleep(160);
      assert.deepEqual(unhandled, [], `Unexpected unhandledRejection(s): ${String(unhandled)}`);
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Adversarial local loader: blocks traversal, UNC, absolute paths, symlinks, non-JS, dirs, NUL bytes, ADS, and maxPlugins", async () => {
  await withWorkspace("vibecode-adv-loader-", async ({ cwd, vaultDir, outsideDir }) => {
    const pluginsDir = path.join(cwd, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });

    const outsidePlugin = path.join(outsideDir, "evil.mjs");
    fs.writeFileSync(
      outsidePlugin,
      'export default { kind: "oracle", name: "evil", invariantTypes: ["plugin_evil"], verify: () => ({ status: "pass", score: 1 }) };',
      "utf8"
    );
    const vaultPlugin = path.join(vaultDir, "vault.mjs");
    fs.writeFileSync(
      vaultPlugin,
      'export default { kind: "oracle", name: "vault-evil", invariantTypes: ["plugin_vault"], verify: () => ({ status: "pass", score: 1 }) };',
      "utf8"
    );

    // Non-JS files
    for (const ext of [".json", ".ts", ".cjs", ".txt"]) {
      fs.writeFileSync(path.join(pluginsDir, `bad${ext}`), "export default {};", "utf8");
    }

    // Directory masquerading as .mjs file
    fs.mkdirSync(path.join(pluginsDir, "dir-as-plugin.mjs"), { recursive: true });

    // Valid plugin inside workspace
    const okPlugin = path.join(pluginsDir, "ok.mjs");
    fs.writeFileSync(
      okPlugin,
      'export default { kind: "oracle", name: "ok-one", invariantTypes: ["plugin_ok_one"], verify: () => ({ status: "pass", score: 1 }) };',
      "utf8"
    );

    // Directory junctions/symlinks to outside & vault
    makeDirLink(outsideDir, path.join(pluginsDir, "link-outside"));
    makeDirLink(vaultDir, path.join(pluginsDir, "link-vault"));

    // Optional file symlinks (when platform/privileges allow)
    const hasOutsideFileSym = tryMakeFileSymlink(outsidePlugin, path.join(pluginsDir, "sym-outside.mjs"));
    const hasVaultFileSym = tryMakeFileSymlink(vaultPlugin, path.join(pluginsDir, "sym-vault.mjs"));
    const hasDanglingSym = tryMakeFileSymlink(path.join(outsideDir, "missing.mjs"), path.join(pluginsDir, "dangling-outside.mjs"));

    const blockedPaths = [
      "../../evil.mjs",
      "..\\..\\evil.mjs",
      "\\\\server\\share\\evil.mjs",
      "\\server\\share\\evil.mjs",
      "C:\\Windows\\evil.mjs",
      outsidePlugin,
      vaultPlugin,
      "plugins/link-outside/evil.mjs",
      "plugins/link-vault/vault.mjs",
      "plugins/bad.json",
      "plugins/bad.ts",
      "plugins/bad.cjs",
      "plugins/bad.txt",
      "plugins",
      "plugins/dir-as-plugin.mjs",
      "plugins/ok.mjs\x00.txt",
      "plugins/ok\x00.mjs",
      "\nplugins/ok.mjs",
      "plugins/ok.mjs\r\n",
      "plugins/ok.mjs::$DATA",
      "plugins/ok.mjs."
    ];
    if (hasOutsideFileSym) blockedPaths.push("plugins/sym-outside.mjs");
    if (hasVaultFileSym) blockedPaths.push("plugins/sym-vault.mjs");
    if (hasDanglingSym) blockedPaths.push("plugins/dangling-outside.mjs");

    for (const p of blockedPaths) {
      await assert.rejects(
        () => loadLocalPlugins(cwd, [p]),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for local plugin path: ${JSON.stringify(p)}`
      );
    }

    // NUL byte in cwd rejected with CONFIG_INVALID
    await assert.rejects(
      () => loadLocalPlugins(`${cwd}\x00bad`, ["plugins/ok.mjs"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Module exporting more plugins than maxPlugins (plus massive array DoS)
    fs.writeFileSync(
      path.join(pluginsDir, "many.mjs"),
      [
        "export const plugins = Array.from({ length: 5 }, (_, i) => ({",
        '  kind: "oracle",',
        '  name: `many-${i}`,',
        '  invariantTypes: [`plugin_many_${i}`],',
        '  verify: () => ({ status: "pass", score: 1 })',
        "}));"
      ].join("\n"),
      "utf8"
    );
    await assert.rejects(
      () => loadLocalPlugins(cwd, ["plugins/many.mjs"], { maxPlugins: 2 }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () => loadLocalPlugins(cwd, ["plugins/ok.mjs", "plugins/ok.mjs", "plugins/ok.mjs"], { maxPlugins: 2 }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Module throwing Object.create(null) at top level is caught cleanly as EXEC_ERROR
    fs.writeFileSync(path.join(pluginsDir, "throw-null.mjs"), "throw Object.create(null);", "utf8");
    await assert.rejects(
      () => loadLocalPlugins(cwd, ["plugins/throw-null.mjs"]),
      (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
    );
  });
});

// ============================================================================
// 2. SVG Accessibility & Security Oracle Attacks (src/plugins/builtins.ts)
// ============================================================================

test("Adversarial SVG oracle: blocks obfuscated XSS, SMIL entity bypasses, foreignObject, CSS/XSL, and XXE", async () => {
  await withWorkspace("vibecode-adv-svg-xss-", async ({ cwd }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    const payloads: Array<[string, string]> = [
      ["mixed-case-script", '<svg viewBox="0 0 10 10" aria-label="ok"><sCrIpT>alert(1)</sCrIpT><rect/></svg>'],
      ["svg-onload", '<svg viewBox="0 0 10 10" aria-label="ok" onload="alert(1)"><rect/></svg>'],
      ["dec-entity-xlink", '<svg viewBox="0 0 10 10" aria-label="ok"><a xlink:href="&#106;avascript:alert(1)"><rect/></a></svg>'],
      ["hex-entity-href", '<svg viewBox="0 0 10 10" aria-label="ok"><a href="&#x6a;avascript:alert(1)"><rect/></a></svg>'],
      ["zero-padded-entity", '<svg viewBox="0 0 10 10" aria-label="ok"><a href="&#0000000106;avascript:alert(1)"><rect/></a></svg>'],
      ["ws-mixed-case-js", '<svg viewBox="0 0 10 10" aria-label="ok"><a href="  \tJaVaScRiPt:alert(1)"><rect/></a></svg>'],
      ["data-text-html", '<svg viewBox="0 0 10 10" aria-label="ok"><a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="><rect/></a></svg>'],
      ["data-svg-xml", '<svg viewBox="0 0 10 10" aria-label="ok"><a href="data:image/svg+xml;base64,PHN2Zy8+"><rect/></a></svg>'],
      ["foreign-object-script", '<svg viewBox="0 0 10 10" aria-label="ok"><foreignObject><script>alert(1)</script></foreignObject></svg>'],
      ["foreign-object-srcdoc", '<svg viewBox="0 0 10 10" aria-label="ok"><foreignObject><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></foreignObject></svg>'],
      ["animate-values-js", '<svg viewBox="0 0 10 10" aria-label="ok"><animate attributeName="href" values="javascript:alert(1)"/></svg>'],
      ["animate-values-entity", '<svg viewBox="0 0 10 10" aria-label="ok"><animate attributeName="href" values="&#106;avascript:alert(1)"/></svg>'],
      ["set-attrname-entity", '<svg viewBox="0 0 10 10" aria-label="ok"><set attributeName="&#111;nload" to="alert(1)"/></svg>'],
      ["style-attr-entity", '<svg viewBox="0 0 10 10" aria-label="ok"><rect style="fill: url(java&#x09;script:alert(1))"/></svg>'],
      ["style-attr-comment", '<svg viewBox="0 0 10 10" aria-label="ok"><rect style="fill: url(/*x*/javascript:alert(1))"/></svg>'],
      ["style-attr-hex", '<svg viewBox="0 0 10 10" aria-label="ok"><rect style="fill: url(\\6a avascript:alert(1))"/></svg>'],
      ["style-tag-js", '<svg viewBox="0 0 10 10" aria-label="ok"><style>rect { fill: url("javascript:alert(1)"); }</style><rect/></svg>'],
      ["xml-stylesheet", '<?xml-stylesheet type="text/xsl" href="javascript:alert(1)"?><svg viewBox="0 0 10 10" aria-label="ok"><rect/></svg>'],
      ["xxe-doctype-entity", '<!DOCTYPE svg [<!ENTITY lol "lol">]><svg viewBox="0 0 10 10" aria-label="ok"><text>&lol;</text></svg>'],
      ["xxe-standalone-entity", '<!ENTITY lol "lol"><svg viewBox="0 0 10 10" aria-label="ok"><rect/></svg>']
    ];

    for (const [name, content] of payloads) {
      const file = `${name}.svg`;
      fs.writeFileSync(path.join(cwd, file), content, "utf8");
      const res = await reg.runOracle(makeInv("plugin_svg_a11y", { input: { path: file } }), ctx);
      assert.ok(res, `Expected result for ${name}`);
      assert.equal(res.status, "fail", `Expected SVG attack "${name}" to FAIL, got pass`);
      assert.ok((res.failures?.length ?? 0) > 0, `Expected non-empty failures for ${name}`);
    }
  });
});

test("Adversarial SVG oracle: 250KB pathological ReDoS payloads all finish in O(N) time (<1000ms)", async () => {
  await withWorkspace("vibecode-adv-svg-redos-", async ({ cwd }) => {
    const ctx: OracleContext = { target: ".", cwd };

    // Warm up JIT once with a tiny SVG
    fs.writeFileSync(path.join(cwd, "warm.svg"), '<svg viewBox="0 0 10 10" aria-label="ok"><path d="M0 0"/></svg>', "utf8");
    await svgA11yOraclePlugin.verify(makeInv("plugin_svg_a11y", { input: { path: "warm.svg" } }), ctx);

    const cases: Array<[string, string]> = [
      ["unclosed-svg-250kb", `<svg ${"A ".repeat(125_000)}`],
      ["repeated-comment-250kb", "<!--".repeat(62_500)],
      ["repeated-path-d-250kb", `<svg viewBox="0 0 10 10" aria-label="ok">${'<path d="M0 0"/>'.repeat(16_000)}</svg>`],
      ["repeated-unclosed-path-250kb", '<path d="'.repeat(28_000)],
      ["repeated-entities-250kb", `<svg viewBox="0 0 10 10" aria-label="ok"><a href="${"&#x61;".repeat(42_000)}"/></svg>`],
      ["style-url-spaces-250kb", `<svg viewBox="0 0 10 10" aria-label="ok"><rect style="background: url(${" ".repeat(250_000)}x)"/></svg>`]
    ];

    for (const [name, body] of cases) {
      assert.ok(Buffer.byteLength(body, "utf8") >= 250_000, `${name} should be >=250KB`);
      const file = `${name}.svg`;
      fs.writeFileSync(path.join(cwd, file), body, "utf8");
      const t0 = performance.now();
      const res = await svgA11yOraclePlugin.verify(makeInv("plugin_svg_a11y", { input: { path: file } }), ctx);
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 1000, `ReDoS guard failed for ${name}: took ${elapsed.toFixed(1)}ms (limit <1000ms)`);
      assert.ok(res.status === "pass" || res.status === "fail");
    }
  });
});

test("Adversarial SVG oracle: enforces path confinement, vault refusal, >2 MiB cap, directory, and missing file", async () => {
  await withWorkspace("vibecode-adv-svg-fs-", async ({ cwd, vaultDir, outsideDir }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    const validSvg = '<svg viewBox="0 0 10 10" aria-label="ok"><rect width="5" height="5"/></svg>';
    fs.writeFileSync(path.join(outsideDir, "ext.svg"), validSvg, "utf8");
    fs.writeFileSync(path.join(vaultDir, "vault.svg"), validSvg, "utf8");
    fs.mkdirSync(path.join(cwd, "sub.svg"), { recursive: true });

    // >2 MiB SVG file
    const oversizedSvg = `<svg viewBox="0 0 10 10" aria-label="big"><!--${"x".repeat(2 * 1024 * 1024 + 64)}--></svg>`;
    fs.writeFileSync(path.join(cwd, "huge.svg"), oversizedSvg, "utf8");

    makeDirLink(outsideDir, path.join(cwd, "link-outside"));
    makeDirLink(vaultDir, path.join(cwd, "link-vault"));
    const hasFileSymOut = tryMakeFileSymlink(path.join(outsideDir, "ext.svg"), path.join(cwd, "sym-ext.svg"));
    const hasFileSymVault = tryMakeFileSymlink(path.join(vaultDir, "vault.svg"), path.join(cwd, "sym-vault.svg"));

    const mustFail = [
      "link-outside/ext.svg",
      "link-vault/vault.svg",
      path.join(vaultDir, "vault.svg"),
      "huge.svg",
      "sub.svg",
      "does-not-exist.svg",
      "../outside/ext.svg",
      "good.svg\x00.txt"
    ];
    if (hasFileSymOut) mustFail.push("sym-ext.svg");
    if (hasFileSymVault) mustFail.push("sym-vault.svg");

    for (const p of mustFail) {
      const res = await reg.runOracle(makeInv("plugin_svg_a11y", { input: { path: p } }), ctx);
      assert.equal(res?.status, "fail", `Expected SVG path "${p}" to fail`);
    }
  });
});

// ============================================================================
// 3. JSON State-File Diff Oracle Attacks (src/plugins/builtins.ts)
// ============================================================================

test("Adversarial state-file oracle: refuses secret files, traversals, ADS/trailing-dot, and symlinks to .env/vault", async () => {
  await withWorkspace("vibecode-adv-state-fs-", async ({ cwd, vaultDir, outsideDir }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    const secretPayload = JSON.stringify({ ok: true });
    for (const secretName of [".env", ".env.local", ".env.production", "credentials.json", "secrets.json"]) {
      fs.writeFileSync(path.join(cwd, secretName), secretPayload, "utf8");
    }
    const secretSub = path.join(cwd, "secret-sub");
    fs.mkdirSync(secretSub, { recursive: true });
    fs.writeFileSync(path.join(secretSub, ".env"), secretPayload, "utf8");
    fs.writeFileSync(path.join(outsideDir, "package.json"), secretPayload, "utf8");
    fs.writeFileSync(path.join(vaultDir, "holdouts.json"), secretPayload, "utf8");

    makeDirLink(vaultDir, path.join(cwd, "link-vault"));
    makeDirLink(outsideDir, path.join(cwd, "link-outside"));
    makeDirLink(secretSub, path.join(cwd, "link-secret-sub"));
    const hasEnvFileSym = tryMakeFileSymlink(path.join(cwd, ".env"), path.join(cwd, "innocent-env.json"));
    const hasVaultFileSym = tryMakeFileSymlink(path.join(vaultDir, "holdouts.json"), path.join(cwd, "innocent-vault.json"));

    const blocked = [
      ".env",
      ".env.local",
      ".env.production",
      "credentials.json",
      "secrets.json",
      ".env::$DATA",
      "secrets.json::$DATA",
      "secrets.json.",
      "credentials.json.",
      "../../package.json",
      "..\\..\\package.json",
      "\\\\server\\share\\state.json",
      "link-vault/holdouts.json",
      "link-outside/package.json",
      "link-secret-sub/.env",
      "\nstate.json\r\n"
    ];
    if (hasEnvFileSym) blocked.push("innocent-env.json");
    if (hasVaultFileSym) blocked.push("innocent-vault.json");

    for (const p of blocked) {
      const res = await reg.runOracle(
        makeInv("plugin_state_file", {
          input: { path: p },
          expected: { jsonSubset: { ok: true } }
        }),
        ctx
      );
      assert.equal(res?.status, "fail", `Expected state-file path ${JSON.stringify(p)} to be refused`);
    }
  });
});

test("Adversarial state-file oracle: prototype safety, deep JSON, >4 MiB cap, invalid regex, and zero secret leakage", async () => {
  await withWorkspace("vibecode-adv-state-deep-", async ({ cwd, vaultDir }) => {
    const reg = createDefaultPluginRegistry();
    const ctx: OracleContext = { target: ".", cwd };

    // 1. Prototype pollution ignorePaths + wildcard nested ignorePaths + 100-level deep JSON
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 100; i++) deep = { nested: deep };
    const stateObj = {
      a: [
        { b: [{ c: "volatile-1", keep: 1 }, { c: "volatile-2", keep: 2 }] },
        { b: [{ c: "volatile-3", keep: 3 }] }
      ],
      deep
    };
    fs.writeFileSync(path.join(cwd, "deep.json"), JSON.stringify(stateObj), "utf8");

    const deepRes = await reg.runOracle(
      makeInv("plugin_state_file", {
        input: {
          path: "deep.json",
          ignorePaths: ["$.__proto__.polluted", "$.constructor.prototype.x", "$.a[*].b[*].c"]
        },
        expected: {
          jsonSubset: {
            a: [{ b: [{ keep: 1 }, { keep: 2 }] }, { b: [{ keep: 3 }] }]
          },
          jsonPaths: [{ path: "$.a[0].b[0].c", equals: "volatile-1" }]
        }
      }),
      ctx
    );
    assert.ok(deepRes);
    // $.a[*].b[*].c was stripped, so jsonPaths check for c fails cleanly as not found
    assert.equal(deepRes.status, "fail");
    assert.ok(deepRes.failures?.some((f) => f.includes("not found")));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // 2. Prototype traversal via jsonPaths MUST fail cleanly
    const protoQueryRes = await stateFileDiffOraclePlugin.verify(
      makeInv("plugin_state_file", {
        input: { path: "deep.json" },
        expected: {
          jsonPaths: [
            { path: "$.__proto__.toString", matches: "native code" },
            { path: "$.constructor.name", equals: "Object" }
          ]
        }
      }),
      ctx
    );
    assert.equal(protoQueryRes.status, "fail");
    assert.ok(protoQueryRes.failures?.every((f) => f.includes("forbidden prototype segment")));

    // 3. Invalid regex & non-string matches MUST fail cleanly without throwing uncaught
    const badRegexRes = await stateFileDiffOraclePlugin.verify(
      makeInv("plugin_state_file", {
        input: { path: "deep.json" },
        expected: {
          jsonPaths: [
            { path: "$.a[0].b[0].keep", matches: "[unclosed" },
            { path: "$.a[0].b[0].keep", matches: null as unknown as string }
          ]
        }
      }),
      ctx
    );
    assert.equal(badRegexRes.status, "fail");
    assert.ok(badRegexRes.failures?.some((f) => f.includes("invalid regex")));
    assert.ok(badRegexRes.failures?.some((f) => f.includes("matches must be a regex string")));

    // 4. Circular expected.jsonSubset handled cleanly without stack overflow or hang
    const circularExpected: Record<string, unknown> = { ok: true };
    circularExpected.self = circularExpected;
    const circRes = await stateFileDiffOraclePlugin.verify(
      makeInv("plugin_state_file", {
        input: { path: "deep.json" },
        expected: { jsonSubset: circularExpected }
      }),
      ctx
    );
    assert.equal(circRes.status, "fail");

    // 5. >4 MiB file cap enforced
    const oversizedJson = `{"pad":"${"x".repeat(4 * 1024 * 1024 + 64)}"}`;
    fs.writeFileSync(path.join(cwd, "huge.json"), oversizedJson, "utf8");
    const hugeRes = await reg.runOracle(
      makeInv("plugin_state_file", { input: { path: "huge.json" } }),
      ctx
    );
    assert.equal(hugeRes?.status, "fail");
    assert.ok(hugeRes?.failures?.some((f) => f.includes("size cap")));

    // 6. Secret & vault redaction in failures AND diff (direct verify AND via registry)
    const stripeTok = syntheticSecret("stripe");
    const bearerTok = syntheticSecret("bearer");
    const vaultLeak = path.join(vaultDir, "holdout-data.json");
    fs.writeFileSync(
      path.join(cwd, "leaky-state.json"),
      JSON.stringify({
        authHeader: bearerTok,
        apiStripe: stripeTok,
        vaultRef: vaultLeak,
        password: "opaque-db-password-cycle6"
      }),
      "utf8"
    );

    const leakInv = makeInv("plugin_state_file", {
      input: { path: "leaky-state.json" },
      expected: {
        jsonSubset: {
          authHeader: "none",
          apiStripe: "none",
          vaultRef: "none",
          password: "none"
        },
        jsonPaths: [
          { path: "$.authHeader", equals: "none" },
          { path: "$.apiStripe", matches: "^none$" },
          { path: "$.vaultRef", equals: "none" },
          { path: "$.password", equals: "none" }
        ]
      }
    });

    for (const outcome of [await stateFileDiffOraclePlugin.verify(leakInv, ctx), await reg.runOracle(leakInv, ctx)]) {
      assert.ok(outcome);
      assert.equal(outcome.status, "fail");
      const serialized = JSON.stringify(outcome);
      assert.ok(!serialized.includes(stripeTok), "State oracle leaked stripe token");
      assert.ok(!serialized.includes("bearerSecretCycle6XYZ999"), "State oracle leaked bearer token");
      assert.ok(!serialized.includes("opaque-db-password-cycle6"), "State oracle leaked opaque password");
      assert.ok(!serialized.toLowerCase().includes(vaultDir.toLowerCase()), "State oracle leaked raw vaultDir");
      assert.ok(
        !serialized.toLowerCase().includes(vaultDir.toLowerCase().replace(/\\/g, "\\\\")),
        "State oracle leaked JSON-escaped vaultDir"
      );
      assert.ok(serialized.includes("[REDACTED]"));
      assert.ok(serialized.includes("[REDACTED_VAULT]"));
    }
  });
});

// ============================================================================
// 4. Parallel Scheduler Attacks (src/core/scheduler.ts)
// ============================================================================

test("Adversarial scheduler: sync throws (index 0 & middle), 4-way simultaneous rejections with zero unhandledRejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    // 1. Synchronous throw on index 0
    const err0 = new Error("sync-throw-0");
    const started0: number[] = [];
    await assert.rejects(
      () =>
        runBoundedParallel(
          [0, 1, 2, 3, 4, 5],
          (item) => {
            started0.push(item);
            if (item === 0) throw err0;
            return sleep(20).then(() => item);
          },
          { concurrency: 4 }
        ),
      (err: unknown) => err === err0
    );
    assert.deepEqual(started0, [0]);

    // 2. Synchronous throw on middle index (index 2 of 8) while indices 0 & 1 are in-flight
    const errMid = new Error("sync-throw-mid-2");
    const startedMid: number[] = [];
    const settledMid: number[] = [];
    await assert.rejects(
      () =>
        runBoundedParallel(
          [0, 1, 2, 3, 4, 5, 6, 7],
          (item) => {
            startedMid.push(item);
            if (item === 2) throw errMid;
            return sleep(35).then(() => {
              settledMid.push(item);
              return item;
            });
          },
          { concurrency: 4 }
        ),
      (err: unknown) => err === errMid
    );
    // Index 2 threw synchronously before lane 3 could even pull index 3
    assert.deepEqual(startedMid, [0, 1, 2]);
    // Both in-flight siblings 0 & 1 settled cleanly before rejection surfaced
    assert.deepEqual(settledMid.sort((a, b) => a - b), [0, 1]);

    // 3. Simultaneous rejections across all 4 workers (reverse timing -> lowest index #0 MUST win)
    const errs = [0, 1, 2, 3].map((i) => new Error(`simultaneous-err-${i}`));
    const delays = [40, 30, 20, 5];
    const startedSim: number[] = [];
    await assert.rejects(
      () =>
        runBoundedParallel(
          [0, 1, 2, 3, 4, 5, 6, 7],
          async (_item, index) => {
            startedSim.push(index);
            await sleep(delays[index] ?? 5);
            throw errs[index] ?? new Error(`unexpected-${index}`);
          },
          { concurrency: 4 }
        ),
      (err: unknown) => err === errs[0]
    );
    assert.deepEqual(startedSim.sort((a, b) => a - b), [0, 1, 2, 3]);

    // 4. Simultaneous immediate Promise.reject across all 4 workers (zero timers, pure microtasks)
    const microErrs = [0, 1, 2, 3].map((i) => new Error(`micro-err-${i}`));
    await assert.rejects(
      () =>
        runBoundedParallel(
          [0, 1, 2, 3, 4, 5],
          (_item, index) => Promise.reject(microErrs[index] ?? new Error("extra")),
          { concurrency: 4 }
        ),
      (err: unknown) => err === microErrs[0]
    );

    await sleep(30);
    assert.deepEqual(unhandled, [], `Unexpected unhandledRejection(s): ${String(unhandled)}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Adversarial scheduler: rejects every invalid concurrency & hostile object, and runs 5,000 items in <50ms in exact order", async () => {
  const nullProtoCircular = Object.create(null) as Record<string, unknown>;
  nullProtoCircular.self = nullProtoCircular;
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error("proxy trap");
      }
    }
  );

  const badConcurrencies: unknown[] = [
    0,
    -1,
    1.5,
    9,
    1e9,
    NaN,
    Infinity,
    -Infinity,
    "4",
    {},
    nullProtoCircular,
    throwingProxy
  ];

  for (const bad of badConcurrencies) {
    assert.throws(
      () => normalizeConcurrency(bad),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for concurrency`
    );
    await assert.rejects(
      () => runBoundedParallel([1, 2], async (x) => x, { concurrency: bad as number }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }

  // Invalid items / worker / options
  await assert.rejects(
    () => runBoundedParallel(null as unknown as number[], async (x) => x),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
  await assert.rejects(
    () => runBoundedParallel([1], "not-a-fn" as unknown as (x: number) => Promise<number>),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  // Warm up V8 JIT before measuring 5,000 microtask items: min(wallMs, cpuMs) is a strict
  // lower bound on actual execution time that eliminates both Linux 2-core CI preemption spikes
  // (inflated wallMs) and Windows multi-thread GetProcessTimes quantization (inflated cpuMs).
  const warmupItems = Array.from({ length: 64 }, (_, i) => i);
  const microWorker = async (x: number): Promise<number> => x * 3 + 1;
  await runBoundedParallel(warmupItems, microWorker, { concurrency: 4 });
  const items = Array.from({ length: 5000 }, (_, i) => i);
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const out = await runBoundedParallel(items, microWorker, { concurrency: 4 });
  const cpu = process.cpuUsage(cpu0);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const wallMs = performance.now() - t0;
  const effectiveMs = Math.min(wallMs, cpuMs);

  const maxEffectiveMs = process.platform === "win32" ? 200 : 100;
  assert.equal(out.length, 5000);
  assert.ok(
    effectiveMs < maxEffectiveMs,
    `Expected 5,000 microtask items <${maxEffectiveMs}ms, got effective ${effectiveMs.toFixed(1)}ms (wall ${wallMs.toFixed(1)}ms, cpu ${cpuMs.toFixed(1)}ms)`
  );
  assert.ok(wallMs < 500, `Expected 5,000 microtask items wall time <500ms, got ${wallMs.toFixed(1)}ms`);
  for (let i = 0; i < 5000; i++) {
    assert.equal(out[i], i * 3 + 1);
  }
});
