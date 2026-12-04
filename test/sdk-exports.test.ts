import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as sdk from "../dist/index.js";
import {
  ERROR_CODES,
  IGNORED_DISCOVERY_DIRS,
  LOCK_FILE,
  MAX_ROUTE_FILE_BYTES,
  SCHEMA_VERSION,
  SUPPORTED_CLIENTS,
  VALID_DOMAINS,
  VALID_SLICE_STATUSES,
  VibecodeError,
  addOrUpdateSlice,
  assertValidContract,
  autoInferLockTarget,
  buildGoldfishPrompt,
  buildHtmlReport,
  buildSpecMarkdown,
  checkLockStatus,
  compileMockRoutes,
  compareReports,
  computeFileSha256,
  computeWorkspaceFingerprint,
  createContractMockServer,
  createMcpServer,
  deriveDefaultSlices,
  detectAvailableAgent,
  detectDomain,
  diffContracts,
  discoverProject,
  errorCode,
  errorMessage,
  exportClientCode,
  exportCiPipeline,
  exportContractDocs,
  exportContractSchemas,
  exportContractTests,
  exportGraphqlSchema,
  exportHarArchive,
  exportHttpCollection,
  exportLoadSuite,
  exportMcpServer,
  exportOpenApiSpec,
  exportPlaywrightTests,
  exportServerScaffold,
  extractFileSystemRoutes,
  extractRoutesFromSource,
  formatPrettyClientExport,
  formatPrettyCiExport,
  formatPrettyContractDiff,
  formatPrettyDiscovery,
  formatPrettyDoctor,
  formatPrettyDocsExport,
  formatPrettyGraphqlExport,
  formatPrettyHarExport,
  formatPrettyLint,
  formatPrettyLoadExport,
  formatPrettyLock,
  formatPrettyLockCheck,
  formatPrettyMcpExport,
  formatPrettyMockServer,
  formatPrettyReport,
  formatPrettyRegression,
  formatPrettyRun,
  formatPrettySchemaExport,
  formatPrettyServerExport,
  formatPrettyWatchEvent,
  formatWatchEvent,
  getContractSlices,
  getIngestor,
  getOracle,
  importInsomniaExport,
  ingest,
  ingestAsyncApi,
  ingestBrunoCollection,
  ingestCurl,
  ingestGraphql,
  ingestHttpFile,
  ingestOpenRpc,
  ingestProto,
  invokeAgent,
  isAsyncApiDoc,
  isAsyncApiText,
  isBrunoCollectionDir,
  isBrunoFileText,
  isCurlCommandText,
  isGraphqlIntrospectionDoc,
  isGraphqlSchemaText,
  isHttpFileText,
  isInsomniaExportDoc,
  isOpenRpcDoc,
  isOpenRpcText,
  isProtoSchemaText,
  lintContract,
  listDomains,
  lockProject,
  makeDefaultContract,
  mergeContracts,
  normalizeContract,
  parseAgentSpec,
  parseAsyncApiSpec,
  parseBrunoFile,
  parseCurlCommands,
  parseGraphqlSchema,
  parseHttpFile,
  parseOpenRpcSpec,
  parseProtoSpec,
  parseYaml,
  readContract,
  readContractWithHoldouts,
  readHoldouts,
  readLastReport,
  readLockManifest,
  readRunHistory,
  redactHoldoutResult,
  redactLockValue,
  renderContractDiffMarkdown,
  renderParityBadgeSvg,
  renderPrCommentMarkdown,
  renderRegressionMarkdown,
  resolveHoldoutVaultPath,
  resolveLockPath,
  resolveSliceInvariants,
  resolveWorkspace,
  runClosedLoop,
  runDoctor,
  runSetup,
  safeReadTextFile,
  scoreReport,
  serializeYaml,
  startContractMockServer,
  startWatch,
  summarizeSlices,
  toDiagnostic,
  updateSliceProgress,
  validateContract,
  verifyContract,
  verifyInvariant,
  writeContract,
  writeContractDocs,
  writeContractSchemas,
  writeExportedTests,
  writeHtmlReport,
  writeHttpCollection,
  writeClientCode,
  writeCiPipeline,
  writeGraphqlSchema,
  writeHarArchive,
  writeLastReport,
  writeLoadSuite,
  writeMcpServer,
  writeOpenApiSpec,
  writeParityBadgeSvg,
  writePlaywrightTests,
  writePrCommentMarkdown,
  writeRunHistory,
  writeServerScaffold,
  writeSpecFile
} from "../dist/index.js";
import type {
  BadgeOptions,
  ContractV02,
  DoctorOptions,
  IngestOptions,
  McpServerOptions,
  OracleContext,
  ParityReport,
  PrSummaryOptions,
  RunLoopOptions,
  SetupOptions,
  WatchOptions,
  WriteHtmlReportOptions
} from "../dist/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function rmTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}

test("SDK exposes all expected runtime functions, classes, and constants", () => {
  const expectedFunctions: Array<[string, unknown]> = [
    ["ingest", ingest],
    ["ingestCurl", ingestCurl],
    ["isCurlCommandText", isCurlCommandText],
    ["parseCurlCommands", parseCurlCommands],
    ["ingestGraphql", ingestGraphql],
    ["isGraphqlIntrospectionDoc", isGraphqlIntrospectionDoc],
    ["isGraphqlSchemaText", isGraphqlSchemaText],
    ["parseGraphqlSchema", parseGraphqlSchema],
    ["ingestHttpFile", ingestHttpFile],
    ["isHttpFileText", isHttpFileText],
    ["parseHttpFile", parseHttpFile],
    ["ingestAsyncApi", ingestAsyncApi],
    ["isAsyncApiDoc", isAsyncApiDoc],
    ["isAsyncApiText", isAsyncApiText],
    ["parseAsyncApiSpec", parseAsyncApiSpec],
    ["ingestProto", ingestProto],
    ["isProtoSchemaText", isProtoSchemaText],
    ["parseProtoSpec", parseProtoSpec],
    ["ingestOpenRpc", ingestOpenRpc],
    ["isOpenRpcDoc", isOpenRpcDoc],
    ["isOpenRpcText", isOpenRpcText],
    ["parseOpenRpcSpec", parseOpenRpcSpec],
    ["importInsomniaExport", importInsomniaExport],
    ["ingestBrunoCollection", ingestBrunoCollection],
    ["isInsomniaExportDoc", isInsomniaExportDoc],
    ["isBrunoFileText", isBrunoFileText],
    ["isBrunoCollectionDir", isBrunoCollectionDir],
    ["parseBrunoFile", parseBrunoFile],
    ["detectDomain", detectDomain],
    ["getIngestor", getIngestor],
    ["listDomains", listDomains],
    ["verifyContract", verifyContract],
    ["verifyInvariant", verifyInvariant],
    ["getOracle", getOracle],
    ["scoreReport", scoreReport],
    ["redactHoldoutResult", redactHoldoutResult],
    ["compareReports", compareReports],
    ["formatPrettyRegression", formatPrettyRegression],
    ["renderRegressionMarkdown", renderRegressionMarkdown],
    ["runClosedLoop", runClosedLoop],
    ["readRunHistory", readRunHistory],
    ["writeRunHistory", writeRunHistory],
    ["parseAgentSpec", parseAgentSpec],
    ["detectAvailableAgent", detectAvailableAgent],
    ["invokeAgent", invokeAgent],
    ["buildGoldfishPrompt", buildGoldfishPrompt],
    ["buildHtmlReport", buildHtmlReport],
    ["writeHtmlReport", writeHtmlReport],
    ["renderParityBadgeSvg", renderParityBadgeSvg],
    ["writeParityBadgeSvg", writeParityBadgeSvg],
    ["renderPrCommentMarkdown", renderPrCommentMarkdown],
    ["writePrCommentMarkdown", writePrCommentMarkdown],
    ["formatPrettyReport", formatPrettyReport],
    ["formatPrettyRun", formatPrettyRun],
    ["parseYaml", parseYaml],
    ["buildSpecMarkdown", buildSpecMarkdown],
    ["writeSpecFile", writeSpecFile],
    ["readContract", readContract],
    ["readContractWithHoldouts", readContractWithHoldouts],
    ["readHoldouts", readHoldouts],
    ["writeContract", writeContract],
    ["readLastReport", readLastReport],
    ["writeLastReport", writeLastReport],
    ["resolveWorkspace", resolveWorkspace],
    ["resolveHoldoutVaultPath", resolveHoldoutVaultPath],
    ["makeDefaultContract", makeDefaultContract],
    ["normalizeContract", normalizeContract],
    ["validateContract", validateContract],
    ["assertValidContract", assertValidContract],
    ["lintContract", lintContract],
    ["formatPrettyLint", formatPrettyLint],
    ["exportContractTests", exportContractTests],
    ["writeExportedTests", writeExportedTests],
    ["exportPlaywrightTests", exportPlaywrightTests],
    ["writePlaywrightTests", writePlaywrightTests],
    ["exportOpenApiSpec", exportOpenApiSpec],
    ["writeOpenApiSpec", writeOpenApiSpec],
    ["exportHttpCollection", exportHttpCollection],
    ["writeHttpCollection", writeHttpCollection],
    ["exportClientCode", exportClientCode],
    ["writeClientCode", writeClientCode],
    ["formatPrettyClientExport", formatPrettyClientExport],
    ["exportHarArchive", exportHarArchive],
    ["writeHarArchive", writeHarArchive],
    ["formatPrettyHarExport", formatPrettyHarExport],
    ["exportGraphqlSchema", exportGraphqlSchema],
    ["writeGraphqlSchema", writeGraphqlSchema],
    ["formatPrettyGraphqlExport", formatPrettyGraphqlExport],
    ["exportMcpServer", exportMcpServer],
    ["writeMcpServer", writeMcpServer],
    ["formatPrettyMcpExport", formatPrettyMcpExport],
    ["exportContractSchemas", exportContractSchemas],
    ["writeContractSchemas", writeContractSchemas],
    ["formatPrettySchemaExport", formatPrettySchemaExport],
    ["exportLoadSuite", exportLoadSuite],
    ["writeLoadSuite", writeLoadSuite],
    ["formatPrettyLoadExport", formatPrettyLoadExport],
    ["exportContractDocs", exportContractDocs],
    ["writeContractDocs", writeContractDocs],
    ["formatPrettyDocsExport", formatPrettyDocsExport],
    ["exportCiPipeline", exportCiPipeline],
    ["writeCiPipeline", writeCiPipeline],
    ["formatPrettyCiExport", formatPrettyCiExport],
    ["exportServerScaffold", exportServerScaffold],
    ["writeServerScaffold", writeServerScaffold],
    ["formatPrettyServerExport", formatPrettyServerExport],
    ["compileMockRoutes", compileMockRoutes],
    ["createContractMockServer", createContractMockServer],
    ["startContractMockServer", startContractMockServer],
    ["formatPrettyMockServer", formatPrettyMockServer],
    ["serializeYaml", serializeYaml],
    ["mergeContracts", mergeContracts],
    ["diffContracts", diffContracts],
    ["formatPrettyContractDiff", formatPrettyContractDiff],
    ["renderContractDiffMarkdown", renderContractDiffMarkdown],
    ["deriveDefaultSlices", deriveDefaultSlices],
    ["summarizeSlices", summarizeSlices],
    ["resolveSliceInvariants", resolveSliceInvariants],
    ["updateSliceProgress", updateSliceProgress],
    ["addOrUpdateSlice", addOrUpdateSlice],
    ["getContractSlices", getContractSlices],
    ["startWatch", startWatch],
    ["formatWatchEvent", formatWatchEvent],
    ["formatPrettyWatchEvent", formatPrettyWatchEvent],
    ["runDoctor", runDoctor],
    ["formatPrettyDoctor", formatPrettyDoctor],
    ["discoverProject", discoverProject],
    ["formatPrettyDiscovery", formatPrettyDiscovery],
    ["extractRoutesFromSource", extractRoutesFromSource],
    ["extractFileSystemRoutes", extractFileSystemRoutes],
    ["safeReadTextFile", safeReadTextFile],
    ["lockProject", lockProject],
    ["checkLockStatus", checkLockStatus],
    ["readLockManifest", readLockManifest],
    ["autoInferLockTarget", autoInferLockTarget],
    ["computeWorkspaceFingerprint", computeWorkspaceFingerprint],
    ["computeFileSha256", computeFileSha256],
    ["redactLockValue", redactLockValue],
    ["resolveLockPath", resolveLockPath],
    ["formatPrettyLock", formatPrettyLock],
    ["formatPrettyLockCheck", formatPrettyLockCheck],
    ["runSetup", runSetup],
    ["createMcpServer", createMcpServer],
    ["errorMessage", errorMessage],
    ["errorCode", errorCode],
    ["toDiagnostic", toDiagnostic]
  ];

  for (const [name, value] of expectedFunctions) {
    assert.equal(typeof value, "function", `Expected SDK export "${name}" to be a function`);
  }

  assert.equal(typeof VibecodeError, "function");
  const err = new VibecodeError(ERROR_CODES.CONTRACT_INVALID, "invalid test contract");
  assert.ok(err instanceof Error);
  assert.ok(err instanceof VibecodeError);
  assert.equal(errorCode(err), "CONTRACT_INVALID");
  assert.equal(errorMessage(err), "invalid test contract");
  assert.equal(toDiagnostic(err).code, "CONTRACT_INVALID");

  assert.equal(typeof SCHEMA_VERSION, "string");
  assert.ok(SCHEMA_VERSION.length > 0);
  assert.ok(VALID_DOMAINS instanceof Set && VALID_DOMAINS.has("api"));
  assert.ok(VALID_SLICE_STATUSES instanceof Set && VALID_SLICE_STATUSES.has("passed"));
  assert.ok(Array.isArray(SUPPORTED_CLIENTS) && SUPPORTED_CLIENTS.includes("claude-code"));
  assert.equal(typeof LOCK_FILE, "string");
  assert.equal(typeof MAX_ROUTE_FILE_BYTES, "number");
  assert.ok(IGNORED_DISCOVERY_DIRS instanceof Set && IGNORED_DISCOVERY_DIRS.has("node_modules"));
  assert.equal(ERROR_CODES.TARGET_MISSING, "TARGET_MISSING");
});

test("package.json exports map, declarations, and tarball manifest stay valid and dependency-free", async () => {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    type?: string;
    main?: string;
    types?: string;
    bin?: Record<string, string>;
    files?: string[];
    dependencies?: Record<string, string>;
    exports?: {
      "."?: { types?: string; import?: string };
      "./cli"?: string;
    };
  };

  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.main, "./dist/index.js");
  assert.equal(pkg.types, "./dist/index.d.ts");
  assert.equal(pkg.bin?.["vibecode-anything"], "dist/cli.js");
  assert.deepEqual(pkg.files, ["dist", "skills", "README.md", "LICENSE"]);
  assert.deepEqual(pkg.exports, {
    ".": {
      types: "./dist/index.d.ts",
      import: "./dist/index.js"
    },
    "./cli": "./dist/cli.js"
  });

  const dtsPath = path.resolve(REPO_ROOT, pkg.exports["."].types!);
  const entryPath = path.resolve(REPO_ROOT, pkg.exports["."].import!);
  const cliPath = path.resolve(REPO_ROOT, pkg.exports["./cli"]!);

  assert.ok(fs.existsSync(dtsPath), `Expected declaration file at ${dtsPath}`);
  assert.ok(fs.existsSync(entryPath), `Expected ESM entry file at ${entryPath}`);
  assert.ok(fs.existsSync(cliPath), `Expected CLI entry file at ${cliPath}`);

  const dtsContent = fs.readFileSync(dtsPath, "utf8");
  assert.match(dtsContent, /\bingest\b/);
  assert.match(dtsContent, /\bverifyContract\b/);
  assert.match(dtsContent, /\bwriteHtmlReport\b/);
  assert.match(dtsContent, /\brenderParityBadgeSvg\b/);
  assert.match(dtsContent, /\bparseYaml\b/);
  assert.match(dtsContent, /\bserializeYaml\b/);
  assert.match(dtsContent, /\bexportOpenApiSpec\b/);
  assert.match(dtsContent, /\bexportPlaywrightTests\b/);
  assert.match(dtsContent, /\bexportHttpCollection\b/);
  assert.match(dtsContent, /\bexportClientCode\b/);
  assert.match(dtsContent, /\bexportHarArchive\b/);
  assert.match(dtsContent, /\bexportGraphqlSchema\b/);
  assert.match(dtsContent, /\bexportMcpServer\b/);
  assert.match(dtsContent, /\bexportContractSchemas\b/);
  assert.match(dtsContent, /\bexportLoadSuite\b/);
  assert.match(dtsContent, /\bexportContractDocs\b/);
  assert.match(dtsContent, /\bingestAsyncApi\b/);
  assert.match(dtsContent, /\bexportCiPipeline\b/);
  assert.match(dtsContent, /\bingestProto\b/);
  assert.match(dtsContent, /\bingestOpenRpc\b/);
  assert.match(dtsContent, /\bexportServerScaffold\b/);
  assert.match(dtsContent, /\bstartContractMockServer\b/);

  const dynamicMod = await import("../dist/index.js");
  assert.equal(dynamicMod.ingest, sdk.ingest);
  assert.equal(dynamicMod.verifyContract, sdk.verifyContract);

  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-pack-stage-"));
  try {
    const stagedPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    delete stagedPkg.scripts;
    fs.writeFileSync(path.join(packDir, "package.json"), JSON.stringify(stagedPkg, null, 2) + "\n", "utf8");
    for (const entry of ["dist", "skills", "README.md", "LICENSE"]) {
      fs.cpSync(path.join(REPO_ROOT, entry), path.join(packDir, entry), { recursive: true });
    }

    const packRes = spawnSync(
      process.platform === "win32" ? "cmd.exe" : "npm",
      process.platform === "win32"
        ? ["/d", "/s", "/c", "npm pack --dry-run --json --ignore-scripts"]
        : ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: packDir, encoding: "utf8", windowsHide: true, timeout: 30_000 }
    );
    assert.equal(packRes.status, 0, `npm pack --dry-run failed: ${packRes.stderr || packRes.stdout}`);
    type PackEntry = { files?: Array<{ path: string }> };
    const packJson = JSON.parse(packRes.stdout) as PackEntry[] | Record<string, PackEntry>;
    const packEntry = Array.isArray(packJson)
      ? packJson[0]
      : packJson["vibecode-anything"] ?? Object.values(packJson)[0];
    const packedPaths = new Set((packEntry?.files ?? []).map((f) => f.path));
    assert.ok(packedPaths.has("dist/index.js"), "npm pack should include dist/index.js");
    assert.ok(packedPaths.has("dist/index.d.ts"), "npm pack should include dist/index.d.ts");
    assert.ok(packedPaths.has("dist/cli.js"), "npm pack should include dist/cli.js");
    assert.ok(packedPaths.has("package.json"), "npm pack should include package.json");
    assert.ok(packedPaths.has("skills/vibecode-anything/SKILL.md"), "npm pack should include SKILL.md");
    assert.ok(packedPaths.has("README.md"), "npm pack should include README.md");
    assert.ok(packedPaths.has("LICENSE"), "npm pack should include LICENSE");
    assert.equal(
      [...packedPaths].some((p) => p.startsWith("test/") || p.startsWith(".vibecode/")),
      false,
      "npm pack must not leak test/ or .vibecode/"
    );
  } finally {
    rmTempDir(packDir);
  }
});

test("offline programmatic SDK pipeline: YAML OpenAPI -> ingest -> verify -> HTML report -> badge -> PR markdown -> pretty", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-sdk-e2e-"));
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && reqPath === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "1.0.0" }));
      return;
    }
    if (req.method === "GET" && reqPath === "/items") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 1, name: "alpha" }]));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const openapiYaml = [
      "openapi: 3.0.3",
      "info:",
      "  title: SDK Smoke API",
      "  version: '1.0.0'",
      "servers:",
      `  - url: ${baseUrl}`,
      "paths:",
      "  /health:",
      "    get:",
      "      responses:",
      "        '200':",
      "          description: Health OK",
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: object",
      "                required: [status, version]",
      "                properties:",
      "                  status:",
      "                    type: string",
      "                  version:",
      "                    type: string",
      "  /items:",
      "    get:",
      "      responses:",
      "        '200':",
      "          description: Item list",
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: array",
      "                items:",
      "                  type: object",
      "                  required: [id, name]",
      "                  properties:",
      "                    id:",
      "                      type: integer",
      "                    name:",
      "                      type: string",
      ""
    ].join("\n");

    const yamlPath = path.join(tmpDir, "openapi.yaml");
    fs.writeFileSync(yamlPath, openapiYaml, "utf8");

    // 1. Parse YAML directly via SDK
    const parsedDoc = parseYaml(openapiYaml) as { openapi?: string; paths?: Record<string, unknown> };
    assert.equal(parsedDoc.openapi, "3.0.3");
    assert.ok(parsedDoc.paths && "/health" in parsedDoc.paths && "/items" in parsedDoc.paths);

    // 2. Ingest OpenAPI YAML against local HTTP server
    assert.equal(detectDomain(yamlPath), "api");
    const ingestOpts: IngestOptions = {
      source: yamlPath,
      cwd: tmpDir,
      baseUrl
    };
    const ingested = await ingest(ingestOpts);
    assert.equal(ingested.domain, "api");
    assert.ok(ingested.invariants.length >= 2, `Expected >= 2 API invariants, got ${ingested.invariants.length}`);

    // 3. Build, validate, and persist contract + SPEC.md
    const contract: ContractV02 = makeDefaultContract({
      name: "sdk-smoke-api",
      domain: ingested.domain,
      source: yamlPath
    });
    contract.target.sources = ingested.sources;
    contract.artifacts = ingested.artifacts;
    contract.invariants = ingested.invariants;

    const validation = validateContract(contract);
    assert.equal(validation.ok, true, `Contract validation failed: ${JSON.stringify(validation.errors)}`);

    writeContract(contract, tmpDir, { force: true });
    const loadedContract = readContract(tmpDir);
    assert.equal(loadedContract.invariants.length, contract.invariants.length);

    const specPath = writeSpecFile(tmpDir, { contract: loadedContract });
    assert.ok(fs.existsSync(specPath), `Expected SPEC.md at ${specPath}`);
    const specContent = fs.readFileSync(specPath, "utf8");
    assert.match(specContent, /sdk-smoke-api/);
    assert.match(specContent, /\/health/);

    // 4. Verify contract against the running HTTP server
    const oracleCtx: OracleContext = {
      target: baseUrl,
      cwd: tmpDir,
      contract: loadedContract
    };
    const report: ParityReport = await verifyContract(loadedContract, oracleCtx);
    assert.equal(report.gate.passed, true, `Expected gate.passed === true: ${JSON.stringify(report)}`);
    assert.equal(report.hard.parity, 1);
    assert.equal(report.hard.passed, report.hard.total);
    assert.ok(report.hard.total >= 2);
    writeLastReport(report, tmpDir);
    assert.equal(readLastReport(tmpDir)?.gate.passed, true);

    // 5. Generate HTML report, SVG badge, PR Markdown, and pretty terminal summary
    const htmlOptions: WriteHtmlReportOptions = {
      contract: loadedContract,
      report,
      workspaceDir: tmpDir
    };
    const reportHtmlPath = writeHtmlReport(tmpDir, htmlOptions);
    assert.ok(fs.existsSync(reportHtmlPath), `Expected report.html at ${reportHtmlPath}`);
    const htmlContent = fs.readFileSync(reportHtmlPath, "utf8");
    assert.match(htmlContent, /<!doctype html>/i);
    assert.match(htmlContent, /sdk-smoke-api/);

    const badgeOpts: BadgeOptions = { label: "sdk parity" };
    const badgeSvg = renderParityBadgeSvg(report, badgeOpts);
    assert.ok(badgeSvg.includes("<svg"), "Expected SVG badge markup");
    assert.ok(badgeSvg.includes("100% PASS"), `Expected 100% PASS in badge: ${badgeSvg}`);

    const prOpts: PrSummaryOptions = {
      contractName: loadedContract.target.name,
      target: baseUrl,
      reportHtmlPath
    };
    const prMarkdown = renderPrCommentMarkdown(report, prOpts);
    assert.ok(prMarkdown.includes("PASS"), `Expected PASS in PR markdown: ${prMarkdown}`);
    assert.ok(prMarkdown.includes("100.0%"), "Expected 100.0% hard parity in PR markdown");

    const pretty = formatPrettyReport(report, {
      contractName: loadedContract.target.name,
      target: baseUrl,
      reportHtmlPath
    });
    assert.ok(pretty.includes("[PASS]"), `Expected [PASS] in pretty report: ${pretty}`);
    assert.ok(pretty.includes("100.0%"), `Expected 100.0% in pretty report: ${pretty}`);

    // Compile-time type checks for remaining exported option types
    const _runOpts: RunLoopOptions = { target: baseUrl, cwd: tmpDir, dryRun: true };
    const _watchOpts: WatchOptions = { target: baseUrl, cwd: tmpDir, runOnStart: false };
    const _doctorOpts: DoctorOptions = { cwd: tmpDir, scope: "project" };
    const _setupOpts: SetupOptions = { cwd: tmpDir, dryRun: true };
    const _mcpOpts: McpServerOptions = { cwd: tmpDir };
    assert.ok(_runOpts && _watchOpts && _doctorOpts && _setupOpts && _mcpOpts);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmTempDir(tmpDir);
  }
});
