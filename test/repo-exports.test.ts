import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02, IngestResult } from "../dist/core/types.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { ingestRepo, scanExportsFromFile, scanExportsFromText } from "../dist/ingestors/api-repo.js";
import { verifyContract } from "../dist/oracles/index.js";

function withTempDir(prefix: string, fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    });
}

function makeRepoContract(name: string, source: string, ing: IngestResult): ContractV02 {
  const base = makeDefaultContract({ name, domain: "repo", source });
  const contract: ContractV02 = {
    ...base,
    target: {
      name,
      domains: ["repo"],
      sources: ing.sources
    },
    artifacts: ing.artifacts,
    invariants: ing.invariants
  };
  const check = validateContract(contract);
  assert.equal(check.ok, true, `invalid contract: ${JSON.stringify(check.errors)}`);
  return contract;
}

test("repo exports: package.json exports with types before import selects runtime file, not .d.ts", async () => {
  await withTempDir("vibecode-repo-types-first-", async (dir) => {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "types-first-pkg",
        version: "1.0.0",
        type: "module",
        types: "./dist/index.d.ts",
        main: "./dist/index.cjs",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            require: "./dist/index.cjs",
            import: "./dist/index.js",
            default: "./dist/fallback.js"
          }
        }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "dist", "index.d.ts"),
      "export interface OnlyInDts { id: string; }\nexport declare function dtsOnly(): void;\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "dist", "index.cjs"),
      "exports.cjsOnly = () => 1;\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "dist", "index.js"),
      "export function runtimeInit() { return true; }\nexport const VERSION = '1.0.0';\n",
      "utf8"
    );

    const ing = await ingestRepo({ source: dir, cwd: dir });
    assert.equal(ing.invariants.length, 1);
    const inv = ing.invariants[0];
    assert.equal(inv.id, "inv-repo-exports");
    assert.equal(inv.input.modulePath, "dist/index.js");
    assert.deepEqual(inv.expected.filesPresent, ["dist/index.js"]);

    const names = (inv.expected.exports || []).map((e) => e.name);
    assert.ok(names.includes("runtimeInit"));
    assert.ok(names.includes("VERSION"));
    assert.ok(!names.includes("OnlyInDts"));
    assert.ok(!names.includes("dtsOnly"));
    assert.ok(!names.includes("cjsOnly"));

    const contract = makeRepoContract("types-first-pkg", dir, ing);
    const report = await verifyContract(contract, { target: dir, cwd: dir });
    assert.equal(report.gate.passed, true, JSON.stringify(report.results));
  });
});

test("repo exports: recursive 3-level barrels, namespace re-exports, named/default re-exports, and cycle termination", async () => {
  await withTempDir("vibecode-repo-barrels-", async (dir) => {
    fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "barrel-pkg",
        version: "1.0.0",
        type: "module"
      }),
      "utf8"
    );

    // 3-level star barrel chain using TS source files imported via `.js` specifiers and extensionless specifiers
    fs.writeFileSync(
      path.join(dir, "src", "index.ts"),
      [
        'export * from "./level1.js";',
        'export * as utils from "./u.js";',
        'export { a, b as c, default as Foo } from "./m.js";',
        'export * from "./cycleA.js";'
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "level1.ts"),
      'export * from "./level2";\nexport const lvl1 = 1;\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "level2.ts"),
      'export * from "./deep";\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "deep", "index.ts"),
      "export function deepLeaf(): number { return 42; }\nexport default function ignoredStarDefault(): void {}\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "u.ts"),
      "export function helperUtil(): string { return 'ok'; }\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "m.ts"),
      "export const a = 1;\nexport function b(): number { return 2; }\nexport default class DefaultM {}\n",
      "utf8"
    );

    // Circular `cycleA.ts` <-> `cycleB.ts` `export *` cycle
    fs.writeFileSync(
      path.join(dir, "src", "cycleA.ts"),
      'export const fromCycleA = "A";\nexport * from "./cycleB.js";\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "cycleB.ts"),
      'export const fromCycleB = "B";\nexport * from "./cycleA.js";\n',
      "utf8"
    );

    const scanned = scanExportsFromFile(path.join(dir, "src", "index.ts"));
    const byName = new Map(scanned.map((e) => [e.name, e.kind]));

    assert.equal(byName.get("lvl1"), "const");
    assert.equal(byName.get("deepLeaf"), "function");
    assert.ok(!byName.has("default"), "export * must not re-export default");
    assert.ok(byName.has("utils"), "export * as utils must be exported");
    assert.equal(byName.get("a"), "const");
    assert.equal(byName.get("c"), "function");
    assert.ok(!byName.has("b"), "renamed export b as c must expose c, not b");
    assert.ok(byName.has("Foo"), "export { default as Foo } must expose Foo");
    assert.equal(byName.get("fromCycleA"), "const");
    assert.equal(byName.get("fromCycleB"), "const");

    const ing = await ingestRepo({ source: dir, cwd: dir });
    const contract = makeRepoContract("barrel-pkg", dir, ing);
    const report = await verifyContract(contract, { target: dir, cwd: dir });
    assert.equal(report.gate.passed, true, JSON.stringify(report.results));
  });
});

test("repo exports: filters out TypeScript type/interface exports while preserving runtime symbols", async () => {
  const sampleTs = [
    "export type Foo = { id: string };",
    "export interface Bar { count: number; }",
    "export type { Baz, Internal as ExternalType };",
    'export type { RemoteType } from "./remote.js";',
    'export type * from "./all-types.js";',
    'export type * as TypeNs from "./all-types.js";',
    "const okFn = () => 1;",
    "type Qux = string;",
    "export { type Qux, okFn as aliasedOk };",
    "export function realFn(): number { return 1; }",
    "export class RealClass {}",
    "export const REAL_CONST = 42;"
  ].join("\n");

  const textExports = scanExportsFromText(sampleTs);
  const textNames = textExports.map((e) => e.name);
  assert.ok(textNames.includes("aliasedOk"));
  assert.ok(textNames.includes("realFn"));
  assert.ok(textNames.includes("RealClass"));
  assert.ok(textNames.includes("REAL_CONST"));

  for (const typeOnly of ["Foo", "Bar", "Baz", "Internal", "ExternalType", "RemoteType", "TypeNs", "Qux", "okFn"]) {
    assert.ok(!textNames.includes(typeOnly), `unexpected type-only or unaliased symbol: ${typeOnly}`);
  }

  await withTempDir("vibecode-repo-types-filter-", async (dir) => {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "remote.ts"), "export interface RemoteType { ok: boolean; }\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", "all-types.ts"), "export type Hidden = number;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", "index.ts"), sampleTs + "\n", "utf8");

    const fileExports = scanExportsFromFile(path.join(dir, "src", "index.ts"));
    const fileNames = fileExports.map((e) => e.name);
    assert.deepEqual(
      [...fileNames].sort(),
      ["REAL_CONST", "RealClass", "aliasedOk", "realFn"]
    );
  });
});

test("repo exports: multi-subpath package emits separate invariants without cross-contamination and catches secondary drops", async () => {
  await withTempDir("vibecode-repo-subpaths-", async (dir) => {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "multi-subpath-pkg",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: "./dist/index.js"
          },
          "./cli": {
            types: "./dist/cli.d.ts",
            import: "./dist/cli.js"
          }
        }
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(dir, "dist", "index.d.ts"), "export declare function coreRun(): void;\n", "utf8");
    fs.writeFileSync(path.join(dir, "dist", "cli.d.ts"), "export declare function parseCliArgs(): void;\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "dist", "index.js"),
      "export function coreRun() { return 'core'; }\nexport const CORE_VERSION = '1.0.0';\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "dist", "cli.js"),
      "export function parseCliArgs(argv) { return argv; }\nexport function runCli() { return 0; }\n",
      "utf8"
    );

    const ing = await ingestRepo({ source: dir, cwd: dir });
    assert.equal(ing.invariants.length, 2);

    const rootInv = ing.invariants.find((i) => i.id === "inv-repo-exports");
    const cliInv = ing.invariants.find((i) => i.id === "inv-repo-exports-cli");
    assert.ok(rootInv, "expected inv-repo-exports");
    assert.ok(cliInv, "expected inv-repo-exports-cli");

    assert.equal(rootInv.input.modulePath, "dist/index.js");
    assert.deepEqual(rootInv.expected.filesPresent, ["dist/index.js", "dist/cli.js"]);
    const rootNames = (rootInv.expected.exports || []).map((e) => e.name);
    assert.deepEqual([...rootNames].sort(), ["CORE_VERSION", "coreRun"]);

    assert.equal(cliInv.input.modulePath, "dist/cli.js");
    const cliNames = (cliInv.expected.exports || []).map((e) => e.name);
    assert.deepEqual([...cliNames].sort(), ["parseCliArgs", "runCli"]);

    const contract = makeRepoContract("multi-subpath-pkg", dir, ing);
    const passReport = await verifyContract(contract, { target: dir, cwd: dir });
    assert.equal(passReport.gate.passed, true, JSON.stringify(passReport.results));

    // Drop an export in secondary `./cli` entrypoint and verify oracle catches it
    fs.writeFileSync(
      path.join(dir, "dist", "cli.js"),
      "export function parseCliArgs(argv) { return argv; }\n",
      "utf8"
    );
    const failReport = await verifyContract(contract, { target: dir, cwd: dir });
    assert.equal(failReport.gate.passed, false);
    const cliResult = failReport.results.find((r) => r.id === "inv-repo-exports-cli");
    assert.ok(cliResult, "expected result for inv-repo-exports-cli");
    assert.equal(cliResult.status, "fail");
    assert.ok(cliResult.failures?.some((f) => f.includes("missing export runCli")));
  });
});

test("repo exports: dogfood self-check on vibecode-anything repo root passes and detects core SDK exports", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const ing = await ingestRepo({ source: repoRoot, cwd: repoRoot });
  const rootInv = ing.invariants.find((i) => i.id === "inv-repo-exports");
  assert.ok(rootInv, "expected inv-repo-exports");
  assert.ok(
    rootInv.input.modulePath === "dist/index.js" || rootInv.input.modulePath === "src/index.ts",
    `expected runtime entrypoint, got ${String(rootInv.input.modulePath)}`
  );

  const exportNames = new Set((rootInv.expected.exports || []).map((e) => e.name));
  for (const required of ["ingest", "verifyContract", "createCdpPlaywright", "parseYaml"]) {
    assert.ok(exportNames.has(required), `missing expected dogfood export: ${required}`);
  }

  const contract = makeRepoContract("vibecode-anything", repoRoot, ing);
  const report = await verifyContract(contract, { target: repoRoot, cwd: repoRoot });
  assert.equal(report.gate.passed, true, JSON.stringify(report.results));
});
