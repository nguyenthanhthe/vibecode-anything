import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as sdk from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("sdk: exports core v0.6.0 agent-first API with zero runtime dependencies", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.version, "0.6.0");
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.equal(sdk.PACKAGE_VERSION, "0.6.0");

  const required = [
    "ingest",
    "detectDomain",
    "listDomains",
    "verifyContract",
    "verifyInvariant",
    "compareLiveTargets",
    "lockProject",
    "checkLockStatus",
    "diagnoseReport",
    "runClosedLoop",
    "startRecordingProxy",
    "startManagedServe",
    "createMcpServer",
    "createCdpPlaywright",
    "connectMcpClient",
    "loadPlaywright",
    "findSystemBrowser",
    "evaluateAntiCheat",
    "redactHoldoutResult",
    "scoreReport",
    "runSetup",
    "makeDefaultContract",
    "validateContract",
    "writeContract",
    "readContract",
    "readHoldouts"
  ];
  for (const name of required) {
    assert.equal(typeof (sdk as Record<string, unknown>)[name], "function", `Missing SDK export: ${name}`);
  }
});

test("sdk: removes deleted human DevTools, exporters, and html-report", () => {
  const removed = [
    "writeHtmlReport",
    "renderHtmlReport",
    "exportContractTests",
    "exportOpenApi",
    "exportHttpCollection",
    "startContractMockServer",
    "lintContract",
    "mergeContracts",
    "startWatch",
    "runDoctor",
    "analyzeFlakes",
    "ingestProto",
    "ingestAsyncApi",
    "ingestOpenRpc",
    "ingestAndroid",
    "ingestVideo"
  ];
  for (const name of removed) {
    assert.equal(name in sdk, false, `Removed bloat symbol still exported: ${name}`);
  }
  assert.deepEqual(sdk.listDomains().sort(), ["api", "cli", "mcp", "repo", "script", "stream", "test", "url", "web"]);
});
