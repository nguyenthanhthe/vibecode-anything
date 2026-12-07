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
  CookieJar,
  DEFAULT_PLUGIN_TIMEOUT_MS,
  DEFAULT_RESPONSIVE_VIEWPORTS,
  DEFAULT_VERIFY_CONCURRENCY,
  ERROR_CODES,
  IGNORED_DISCOVERY_DIRS,
  LOCK_FILE,
  MAX_PLUGIN_TIMEOUT_MS,
  MAX_ROUTE_FILE_BYTES,
  MAX_VERIFY_CONCURRENCY,
  MIN_PLUGIN_TIMEOUT_MS,
  PluginRegistry,
  RESERVED_CORE_DOMAINS,
  RESERVED_CORE_INVARIANT_TYPES,
  SCHEMA_VERSION,
  SUPPORTED_CLIENTS,
  VALID_DOMAINS,
  VALID_SLICE_STATUSES,
  VALID_TYPES,
  VALID_VERIFY_MODES,
  VibecodeError,
  addOrUpdateSlice,
  analyzeFlakes,
  applyVerifyModeToInvariant,
  assertValidContract,
  auditResponsiveViewport,
  auditResponsiveViewports,
  auditWcagContrast,
  autoInferLockTarget,
  buildGoldfishPrompt,
  buildHtmlReport,
  buildRepairBrief,
  buildSpecMarkdown,
  checkLockStatus,
  classifyFailure,
  compileMockRoutes,
  compareReports,
  computeBBoxShiftVectors,
  computeContrastRatio,
  computeFileSha256,
  computeRelativeLuminance,
  computeSpatialHeatmapFromFiles,
  computeSpatialQuadrantHeatmap,
  computeWorkspaceFingerprint,
  createContractMockServer,
  createDefaultPluginRegistry,
  createMcpServer,
  decodeWsFrames,
  deriveDefaultSlices,
  detectAvailableAgent,
  detectClippedOrTinyTargets,
  detectDomain,
  detectElementOverlaps,
  detectHorizontalOverflow,
  detectNondeterminismKinds,
  diagnoseReport,
  diffContracts,
  discoverProject,
  encodeWsClientFrame,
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
  extractDesignTokens,
  extractFileSystemRoutes,
  extractResponsiveSnapshotFromHtml,
  extractRoutesFromSource,
  formatPrettyClientExport,
  formatPrettyCiExport,
  formatPrettyContractDiff,
  formatPrettyDiagnosis,
  formatPrettyDiscovery,
  formatPrettyDoctor,
  formatPrettyDocsExport,
  formatPrettyFlake,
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
  formatPrettyResponsive,
  formatPrettyRun,
  formatPrettySchemaExport,
  formatPrettyServerExport,
  formatPrettyWatchEvent,
  formatPrettyWcagAudit,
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
  interpolateWorkflowValue,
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
  loadLocalPlugins,
  lockProject,
  makeDefaultContract,
  mergeContracts,
  ndjsonSummaryReporterPlugin,
  normalizeConcurrency,
  normalizeContract,
  parseAgentSpec,
  parseAsyncApiSpec,
  parseBrunoFile,
  parseCurlCommands,
  parseGraphqlSchema,
  parseHexColor,
  parseHttpFile,
  parseNdjsonText,
  parseOpenRpcSpec,
  parseProtoSpec,
  parseSseText,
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
  rgbToHex,
  runBoundedParallel,
  runClosedLoop,
  runDoctor,
  runSetup,
  runWithPluginTimeout,
  safeReadTextFile,
  scoreReport,
  serializeYaml,
  startContractMockServer,
  startWatch,
  stateFileDiffOraclePlugin,
  summarizeSlices,
  svgA11yOraclePlugin,
  synthesizeNormalizeRules,
  toDiagnostic,
  updateSliceProgress,
  validateContract,
  verifyContract,
  verifyHttpStream,
  verifyHttpWorkflow,
  verifyInvariant,
  verifyWsProtocol,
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
  AnalyzeFlakesOptions,
  BBoxShiftVector,
  BadgeOptions,
  BoundedParallelOptions,
  ContractV02,
  DecodeWsFramesResult,
  DesignTokenReport,
  DiagnoseReportOptions,
  DiagnosisReport,
  DoctorOptions,
  FailureCategory,
  FlakeAnalysisReport,
  HttpStreamExpected,
  HttpStreamInput,
  HttpWorkflowInput,
  HttpWorkflowStep,
  HttpWorkflowStepExpected,
  IngestOptions,
  IngestorPlugin,
  LoadLocalPluginsOptions,
  LoadLocalPluginsResult,
  McpServerOptions,
  NdjsonParseError,
  NdjsonParseResult,
  NondeterminismKind,
  OracleContext,
  OraclePlugin,
  ParityReport,
  PluginKind,
  PluginSummary,
  PrSummaryOptions,
  RegisterPluginOptions,
  ReporterPlugin,
  ResponsiveAuditOptions,
  ResponsiveAuditReport,
  ResponsiveElementBox,
  ResponsiveIssue,
  ResponsiveIssueKind,
  ResponsiveViewportName,
  ResponsiveViewportSnapshot,
  ResponsiveViewportSpec,
  RgbColor,
  RunLoopOptions,
  SemanticModeDecision,
  SetupOptions,
  SpatialHeatmapResult,
  SseEvent,
  StreamEventExpectation,
  SuggestedNormalizeRule,
  VerifyMode,
  VibecodePlugin,
  ViewportAuditResult,
  WatchOptions,
  WcagContrastAuditReport,
  WcagContrastViolation,
  WcagLevel,
  WorkflowScope,
  WorkflowStepRecord,
  WorkflowStepSummary,
  WriteHtmlReportOptions,
  WsFrame,
  WsProtocolExpected,
  WsProtocolInput,
  WsProtocolStep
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
    ["verifyHttpWorkflow", verifyHttpWorkflow],
    ["CookieJar", CookieJar],
    ["interpolateWorkflowValue", interpolateWorkflowValue],
    ["verifyHttpStream", verifyHttpStream],
    ["verifyWsProtocol", verifyWsProtocol],
    ["parseSseText", parseSseText],
    ["parseNdjsonText", parseNdjsonText],
    ["encodeWsClientFrame", encodeWsClientFrame],
    ["decodeWsFrames", decodeWsFrames],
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
    ["computeSpatialQuadrantHeatmap", computeSpatialQuadrantHeatmap],
    ["computeSpatialHeatmapFromFiles", computeSpatialHeatmapFromFiles],
    ["computeBBoxShiftVectors", computeBBoxShiftVectors],
    ["classifyFailure", classifyFailure],
    ["buildRepairBrief", buildRepairBrief],
    ["diagnoseReport", diagnoseReport],
    ["formatPrettyDiagnosis", formatPrettyDiagnosis],
    ["detectNondeterminismKinds", detectNondeterminismKinds],
    ["synthesizeNormalizeRules", synthesizeNormalizeRules],
    ["analyzeFlakes", analyzeFlakes],
    ["formatPrettyFlake", formatPrettyFlake],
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
  assert.ok(VALID_TYPES instanceof Set && VALID_TYPES.has("http_workflow") && VALID_TYPES.has("http_stream") && VALID_TYPES.has("ws_protocol"));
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
  assert.match(dtsContent, /\bdiagnoseReport\b/);
  assert.match(dtsContent, /\banalyzeFlakes\b/);
  assert.match(dtsContent, /\bcomputeSpatialQuadrantHeatmap\b/);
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
  assert.match(dtsContent, /\bverifyHttpWorkflow\b/);
  assert.match(dtsContent, /\bCookieJar\b/);
  assert.match(dtsContent, /\binterpolateWorkflowValue\b/);
  assert.match(dtsContent, /\bverifyHttpStream\b/);
  assert.match(dtsContent, /\bverifyWsProtocol\b/);
  assert.match(dtsContent, /\bparseSseText\b/);
  assert.match(dtsContent, /\bparseNdjsonText\b/);
  assert.match(dtsContent, /\bencodeWsClientFrame\b/);
  assert.match(dtsContent, /\bdecodeWsFrames\b/);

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
    const _diagOpts: DiagnoseReportOptions = { contract: loadedContract, cwd: tmpDir, includeVisualHeatmap: false };
    const _flakeOpts: AnalyzeFlakesOptions = { runs: 2, cwd: tmpDir, target: baseUrl, revealHoldouts: false };
    const _diagReport: DiagnosisReport = await diagnoseReport(report, _diagOpts);
    const _flakeReport: FlakeAnalysisReport = await analyzeFlakes(loadedContract, _flakeOpts);
    const _cat: FailureCategory = "BEHAVIORAL_MISMATCH";
    const _kind: NondeterminismKind = "timestamps";
    const _rules: SuggestedNormalizeRule[] = synthesizeNormalizeRules([_kind]);
    const _shift: BBoxShiftVector[] = computeBBoxShiftVectors([], []);
    const _hm: SpatialHeatmapResult = computeSpatialQuadrantHeatmap(
      { width: 3, height: 3, data: new Uint8Array(3 * 3 * 4) },
      { width: 3, height: 3, data: new Uint8Array(3 * 3 * 4) }
    );
    assert.equal(_diagReport.ok, true);
    assert.equal(_flakeReport.ok, true);
    assert.ok(_cat && _rules.length === 1 && Array.isArray(_shift) && _hm.cells.length === 9);
    assert.ok(_runOpts && _watchOpts && _doctorOpts && _setupOpts && _mcpOpts);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmTempDir(tmpDir);
  }
});

test("SDK exports workflow/stream/ws helpers, types, and diagnose classifications cleanly", () => {
  const jar = new CookieJar();
  jar.storeFromHeaders("https://example.com/api", ["sid=abc123; Path=/api"]);
  assert.equal(jar.getCookieHeader("https://example.com/api/orders"), "sid=abc123");

  const scope: WorkflowScope = { vars: { id: "42" } };
  const interp = interpolateWorkflowValue("/orders/{{vars.id}}", scope);
  assert.equal(interp.value, "/orders/42");
  assert.deepEqual(interp.unresolved, []);

  const sse: SseEvent[] = parseSseText("event: done\ndata: {\"ok\":true}\n\n");
  assert.equal(sse.length, 1);
  assert.equal(sse[0].event, "done");

  const nd: NdjsonParseResult = parseNdjsonText('{"a":1}\n{"b":2}\n');
  assert.equal(nd.items.length, 2);
  const _ndErr: NdjsonParseError = { line: 1, message: "bad" };

  const frameBuf = encodeWsClientFrame(0x1, "hi", Buffer.from([1, 2, 3, 4]));
  const decoded: DecodeWsFramesResult = decodeWsFrames(frameBuf);
  const _frame: WsFrame = decoded.frames[0];
  assert.equal(_frame.payload.toString("utf8"), "hi");

  // Compile-time checks for exported workflow/stream/ws types
  const _stepExp: HttpWorkflowStepExpected = { status: 200 };
  const _wfStep: HttpWorkflowStep = { id: "s1", path: "/a", expected: _stepExp };
  const _wfIn: HttpWorkflowInput = { steps: [_wfStep] };
  const _wfRec: WorkflowStepRecord = { status: 200, headers: {}, body: null, text: "", extracted: {} };
  const _wfSum: WorkflowStepSummary = { id: "s1", method: "GET", url: "http://127.0.0.1/a", status: 200, durationMs: 1, passed: true, phase: "main", failures: [] };
  const _streamRule: StreamEventExpectation = { event: "done" };
  const _streamIn: HttpStreamInput = { path: "/sse", format: "sse" };
  const _streamExp: HttpStreamExpected = { terminalEvent: _streamRule };
  const _wsStep: WsProtocolStep = { action: "expect", textExact: "pong" };
  const _wsIn: WsProtocolInput = { path: "/ws", steps: [_wsStep] };
  const _wsExp: WsProtocolExpected = { closeCode: 1000 };
  assert.ok(_ndErr && _wfIn && _wfRec && _wfSum && _streamIn && _streamExp && _wsIn && _wsExp);

  // Diagnose classifications & type-specific guidance for http_workflow, http_stream, ws_protocol
  const wfAuth = classifyFailure({
    id: "wf-auth",
    type: "http_workflow",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["step profile failed (STATE_ORDER_BROKEN): status expected [200], got 401"]
  });
  assert.equal(wfAuth.category, "AUTH_FAILURE");
  assert.match(wfAuth.suggestedFix, /cookieJar|workflow/i);

  const wfSchema = classifyFailure({
    id: "wf-schema",
    type: "http_workflow",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["step patch failed (STATE_ORDER_BROKEN): jsonSchema $.qty: expected integer, got string"],
    diff: { code: "STATE_ORDER_BROKEN", failedStepId: "patch", steps: { patch: { jsonSchema: [{ path: "$.qty", message: "expected integer, got string" }] } } }
  });
  assert.equal(wfSchema.category, "SCHEMA_DRIFT");
  assert.match(wfSchema.suggestedFix, /workflow/i);

  const wfOrder = classifyFailure({
    id: "wf-extract",
    type: "http_workflow",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ['step create failed (STATE_ORDER_BROKEN): extract "orderId" ($.id): not found'],
    diff: { code: "STATE_ORDER_BROKEN", failedStepId: "create" }
  });
  assert.equal(wfOrder.category, "STATE_ORDER_BROKEN");
  assert.match(wfOrder.suggestedFix, /workflow|extract/i);

  const sseTrunc = classifyFailure({
    id: "sse-trunc",
    type: "http_stream",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["stream truncated: missing expected terminal event (received 1 events)"]
  });
  assert.equal(sseTrunc.category, "STREAM_TRUNCATED");
  assert.match(sseTrunc.suggestedFix, /SSE\/NDJSON|terminalEvent/i);

  const sseSchema = classifyFailure({
    id: "sse-schema",
    type: "http_stream",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["event[0].jsonSchema $.delta: expected string, got number"],
    diff: { orderedEvents: [{ index: 0, jsonSchema: [{ path: "$.delta", message: "expected string, got number" }] }] }
  });
  assert.equal(sseSchema.category, "SCHEMA_DRIFT");
  assert.match(sseSchema.suggestedFix, /SSE\/NDJSON/i);

  const sseOrder = classifyFailure({
    id: "sse-order",
    type: "http_stream",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ['event[0].event: expected "start", got "delta"'],
    diff: { orderedEvents: [{ index: 0, event: { expected: "start", actual: "delta" } }] }
  });
  assert.equal(sseOrder.category, "STATE_ORDER_BROKEN");
  assert.match(sseOrder.suggestedFix, /SSE\/NDJSON|ordering/i);

  const wsClose = classifyFailure({
    id: "ws-close",
    type: "ws_protocol",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["closeCode expected 1000, got 1001"]
  });
  assert.equal(wsClose.category, "STREAM_TRUNCATED");
  assert.match(wsClose.suggestedFix, /WebSocket|closeCode/i);

  const wsPremature = classifyFailure({
    id: "ws-premature",
    type: "ws_protocol",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["step[1] expect failed: WebSocket closed before expected message (code 1006)"]
  });
  assert.equal(wsPremature.category, "STREAM_TRUNCATED");

  const wsAuth = classifyFailure({
    id: "ws-auth",
    type: "ws_protocol",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["ws_protocol error: WebSocket handshake failed: expected HTTP 101, got 401"]
  });
  assert.equal(wsAuth.category, "AUTH_FAILURE");
  assert.match(wsAuth.suggestedFix, /WebSocket/i);

  const wsSchema = classifyFailure({
    id: "ws-schema",
    type: "ws_protocol",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ["step[1].jsonSchema $.type: expected string, got number"],
    diff: { steps: [{ step: 1, jsonSchema: [{ path: "$.type", message: "expected string, got number" }] }] }
  });
  assert.equal(wsSchema.category, "SCHEMA_DRIFT");
  assert.match(wsSchema.suggestedFix, /WebSocket/i);

  const wsOrder = classifyFailure({
    id: "ws-order",
    type: "ws_protocol",
    severity: "hard",
    status: "fail",
    score: 0,
    failures: ['step[1]: exact text mismatch (expected "ready", got "welcome")'],
    diff: { steps: [{ step: 1, textExact: { expected: "ready", actual: "welcome" } }] }
  });
  assert.equal(wsOrder.category, "STATE_ORDER_BROKEN");
  assert.match(wsOrder.suggestedFix, /WebSocket/i);
});

test("SDK exports visual-semantic (WCAG/tokens/modes) and responsive audit engines & types", () => {
  const visualAndResponsiveFns: Array<[string, unknown]> = [
    ["parseHexColor", parseHexColor],
    ["rgbToHex", rgbToHex],
    ["computeRelativeLuminance", computeRelativeLuminance],
    ["computeContrastRatio", computeContrastRatio],
    ["extractDesignTokens", extractDesignTokens],
    ["auditWcagContrast", auditWcagContrast],
    ["applyVerifyModeToInvariant", applyVerifyModeToInvariant],
    ["formatPrettyWcagAudit", formatPrettyWcagAudit],
    ["detectHorizontalOverflow", detectHorizontalOverflow],
    ["detectElementOverlaps", detectElementOverlaps],
    ["detectClippedOrTinyTargets", detectClippedOrTinyTargets],
    ["auditResponsiveViewport", auditResponsiveViewport],
    ["auditResponsiveViewports", auditResponsiveViewports],
    ["extractResponsiveSnapshotFromHtml", extractResponsiveSnapshotFromHtml],
    ["formatPrettyResponsive", formatPrettyResponsive]
  ];
  for (const [name, fn] of visualAndResponsiveFns) {
    assert.equal(typeof fn, "function", `Expected SDK export "${name}" to be a function`);
  }
  assert.ok(VALID_VERIFY_MODES instanceof Set);
  assert.deepEqual([...VALID_VERIFY_MODES].sort(), ["exact", "functional", "reskin", "structural"]);
  assert.equal(DEFAULT_RESPONSIVE_VIEWPORTS.length, 3);

  const dtsPath = path.join(REPO_ROOT, "dist", "index.d.ts");
  const dtsContent = fs.readFileSync(dtsPath, "utf8");
  for (const sym of [
    "VALID_VERIFY_MODES",
    "auditWcagContrast",
    "extractDesignTokens",
    "applyVerifyModeToInvariant",
    "DEFAULT_RESPONSIVE_VIEWPORTS",
    "auditResponsiveViewports",
    "extractResponsiveSnapshotFromHtml"
  ]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  // Runtime + type smoke checks
  const rgb: RgbColor | null = parseHexColor("#0f172a");
  assert.ok(rgb);
  assert.equal(rgbToHex(rgb), "#0f172a");
  assert.ok(computeRelativeLuminance(rgb) < 0.05);
  assert.equal(computeContrastRatio("#000000", "#ffffff"), 21);

  const imgData = new Uint8Array(64 * 48 * 4);
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 64; x++) {
      const p = (y * 64 + x) * 4;
      const isInk = x >= 8 && x < 56 && y >= 16 && y < 30;
      imgData[p] = isInk ? 248 : 15;
      imgData[p + 1] = isInk ? 250 : 23;
      imgData[p + 2] = isInk ? 252 : 42;
      imgData[p + 3] = 255;
    }
  }
  const tokens: DesignTokenReport = extractDesignTokens({ width: 64, height: 48, data: imgData });
  assert.equal(tokens.theme, "dark");
  const level: WcagLevel = "AA";
  const wcag: WcagContrastAuditReport = auditWcagContrast({ width: 64, height: 48, data: imgData }, { level });
  assert.equal(wcag.passed, true);
  const violations: WcagContrastViolation[] = wcag.violations;
  assert.equal(violations.length, 0);
  assert.match(formatPrettyWcagAudit(wcag), /PASS/);

  const mode: VerifyMode = "reskin";
  const decision: SemanticModeDecision = applyVerifyModeToInvariant(
    {
      id: "inv-p",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      description: "perceptual",
      tags: [],
      input: {},
      expected: {},
      tolerance: { minSSIM: 0.9 }
    },
    mode
  );
  assert.equal(decision.shouldRun, true);
  assert.equal(decision.enforceWcagAudit, true);

  const vpName: ResponsiveViewportName = "mobile";
  const vpSpec: ResponsiveViewportSpec = { name: vpName, width: 390, height: 844 };
  const snap: ResponsiveViewportSnapshot = extractResponsiveSnapshotFromHtml(
    '<html><head><meta name="viewport" content="width=device-width"></head><body><main>OK</main></body></html>',
    vpSpec
  );
  const opts: ResponsiveAuditOptions = { overflowTolerancePx: 1 };
  const vpRes: ViewportAuditResult = auditResponsiveViewport(snap, opts);
  const respReport: ResponsiveAuditReport = auditResponsiveViewports([snap], opts);
  const _box: ResponsiveElementBox = { id: "b1", bbox: { x: 0, y: 0, w: 100, h: 40 } };
  const _kind: ResponsiveIssueKind = "HORIZONTAL_OVERFLOW";
  const _issues: ResponsiveIssue[] = respReport.issues;
  assert.equal(vpRes.passed, true);
  assert.equal(respReport.passed, true);
  assert.equal(_issues.length, 0);
  assert.match(formatPrettyResponsive(respReport), /\[PASS\]/);
  assert.ok(_box && _kind);
});

test("SDK exports Plugin SDK, built-in reference plugins, and bounded parallel scheduler symbols & types", async () => {
  assert.equal(typeof PluginRegistry, "function");
  assert.equal(typeof loadLocalPlugins, "function");
  assert.equal(typeof runWithPluginTimeout, "function");
  assert.equal(typeof createDefaultPluginRegistry, "function");
  assert.equal(typeof normalizeConcurrency, "function");
  assert.equal(typeof runBoundedParallel, "function");

  assert.equal(DEFAULT_VERIFY_CONCURRENCY, 1);
  assert.equal(MAX_VERIFY_CONCURRENCY, 8);
  assert.equal(DEFAULT_PLUGIN_TIMEOUT_MS, 10_000);
  assert.equal(MIN_PLUGIN_TIMEOUT_MS, 50);
  assert.equal(MAX_PLUGIN_TIMEOUT_MS, 60_000);
  assert.ok(RESERVED_CORE_INVARIANT_TYPES instanceof Set && RESERVED_CORE_INVARIANT_TYPES.has("command"));
  assert.ok(RESERVED_CORE_DOMAINS instanceof Set && RESERVED_CORE_DOMAINS.has("cli"));
  assert.equal(svgA11yOraclePlugin.name, "builtin-svg-a11y");
  assert.equal(stateFileDiffOraclePlugin.name, "builtin-state-file");
  assert.equal(ndjsonSummaryReporterPlugin.name, "builtin-ndjson-summary");

  const reg = createDefaultPluginRegistry();
  const summaries: PluginSummary[] = reg.list();
  assert.equal(summaries.length, 3);
  assert.equal(normalizeConcurrency(4), 4);
  const parallelOpts: BoundedParallelOptions = { concurrency: 2 };
  const doubled = await runBoundedParallel([1, 2, 3], async (n) => n * 2, parallelOpts);
  assert.deepEqual(doubled, [2, 4, 6]);

  const dtsPath = path.join(REPO_ROOT, "dist", "index.d.ts");
  const dtsContent = fs.readFileSync(dtsPath, "utf8");
  for (const sym of [
    "PluginRegistry",
    "loadLocalPlugins",
    "runWithPluginTimeout",
    "createDefaultPluginRegistry",
    "svgA11yOraclePlugin",
    "stateFileDiffOraclePlugin",
    "ndjsonSummaryReporterPlugin",
    "DEFAULT_VERIFY_CONCURRENCY",
    "MAX_VERIFY_CONCURRENCY",
    "normalizeConcurrency",
    "runBoundedParallel"
  ]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  // Compile-time checks for exported plugin types
  const _kind: PluginKind = "oracle";
  const _regOpts: RegisterPluginOptions = { allowOverride: false };
  const _loadOpts: LoadLocalPluginsOptions = { registry: reg, maxPlugins: 4 };
  const _loadRes: LoadLocalPluginsResult = { registry: reg, loaded: [] };
  const _ing: IngestorPlugin = { kind: "ingestor", name: "t-ing", domains: ["custom_d"], ingest: () => makeDefaultContract() };
  const _ora: OraclePlugin = svgA11yOraclePlugin;
  const _rep: ReporterPlugin = ndjsonSummaryReporterPlugin;
  const _anyPlugin: VibecodePlugin = _ora;
  assert.ok(_kind && _regOpts && _loadOpts && _loadRes && _ing && _rep && _anyPlugin);
});

test("Cycle 7 SDK: target-map, runtime-var, and web_ui_states public symbols are exported and wired", async () => {
  const targetMap = await import("../dist/core/target-map.js");
  const uiStates = await import("../dist/oracles/ui-states.js");
  const exported = sdk as unknown as Record<string, unknown>;
  for (const name of Object.keys(targetMap)) {
    assert.equal(exported[name], (targetMap as Record<string, unknown>)[name], `SDK must re-export target-map symbol ${name}`);
  }
  for (const name of Object.keys(uiStates).filter((n) => n !== "verifyInvariant")) {
    assert.equal(exported[name], (uiStates as Record<string, unknown>)[name], `SDK must re-export ui-states symbol ${name}`);
  }
  assert.equal(typeof exported.redactRuntimeVarsDeep, "function");
  assert.equal((exported.VALID_INVARIANT_TYPES as Set<string>).has("web_ui_states"), true);
  assert.equal((exported.VALID_UI_STATE_CHECK_KINDS as Set<string>).has("keyboard_tab"), true);

  const secret = ["vc", "sdk", "c7", String(Date.now())].join("_");
  const scrubbed = sdk.redactRuntimeVarsDeep({ a: [`x ${secret}`], b: { [secret]: 1 } }, { K: secret });
  assert.equal(JSON.stringify(scrubbed).includes(secret), false);
  assert.deepEqual(sdk.parseTargetMapEntries(["web=http://localhost:3000"]), { web: "http://localhost:3000" });
  assert.equal(sdk.resolveTargetForInvariant({ type: "web_ui_states" }, { target: "fallback", targets: { web: "http://w" } }), "http://w");
  const typedCtx: import("../dist/index.js").OracleContext = { target: "", targets: { cli: "node app.mjs" }, vars: { K: "v" } };
  assert.equal(typedCtx.targets?.cli, "node app.mjs");
});

test("Cycle 8 SDK: impact analyzer and mutation strength auditor symbols & types are exported cleanly", async () => {
  const impactMod = await import("../dist/core/impact.js");
  const mutationMod = await import("../dist/diagnostics/mutation-audit.js");
  const exported = sdk as unknown as Record<string, unknown>;

  for (const name of Object.keys(impactMod)) {
    assert.equal(exported[name], (impactMod as Record<string, unknown>)[name], `SDK must re-export impact symbol ${name}`);
  }
  for (const name of Object.keys(mutationMod)) {
    assert.equal(exported[name], (mutationMod as Record<string, unknown>)[name], `SDK must re-export mutation-audit symbol ${name}`);
  }

  const dtsPath = path.join(REPO_ROOT, "dist", "index.d.ts");
  const dtsContent = fs.readFileSync(dtsPath, "utf8");
  for (const sym of [
    "MAX_IMPACT_GRAPH_FILES",
    "MAX_IMPACT_FILE_BYTES",
    "MAX_IMPACT_FILES_INPUT",
    "getGitChangedFiles",
    "extractLocalImportSpecifiers",
    "isImportGraphTruncated",
    "buildLocalImportGraph",
    "collectTransitiveImporters",
    "analyzeImpact",
    "formatPrettyImpact",
    "DEFAULT_MAX_HARDENING_BRIEF_CHARS",
    "DEFAULT_MIN_STRENGTH_SCORE",
    "scoreToGrade",
    "auditContractStrength",
    "formatPrettyMutationAudit"
  ]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  const contract = makeDefaultContract({ name: "c8-sdk-smoke", domain: "api", source: "http://127.0.0.1:3000" });
  contract.invariants = [
    {
      id: "inv-users",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Users endpoint",
      tags: ["api"],
      input: { method: "GET", path: "/users" },
      expected: { status: 200, headers: { "content-type": "application/json" }, jsonSchema: { type: "array" } },
      tolerance: {}
    }
  ];

  // Runtime + compile-time type checks for all Cycle 8 SDK exports
  const gitOpts: import("../dist/index.js").GitChangedFilesOptions = { includeUntracked: true };
  const impactOpts: import("../dist/index.js").ImpactAnalysisOptions = { selectAllOnEmpty: false };
  const impactReport: import("../dist/index.js").ImpactAnalysisReport = sdk.analyzeImpact(contract, ["README.md"], impactOpts);
  const reason: import("../dist/index.js").ImpactFallbackReason = impactReport.fallbackReason;
  const matches: import("../dist/index.js").InvariantImpactMatch[] = impactReport.matches;
  assert.equal(impactReport.docsOnly, true);
  assert.equal(reason, "none");
  assert.deepEqual(matches, []);
  assert.match(sdk.formatPrettyImpact(impactReport, { color: false }), /Impact analysis:/);

  const auditOpts: import("../dist/index.js").MutationAuditOptions = { strict: true, holdoutCount: 2 };
  const auditReport: import("../dist/index.js").MutationAuditReport = sdk.auditContractStrength(contract, auditOpts);
  const grade: import("../dist/index.js").StrengthGrade = sdk.scoreToGrade(auditReport.score);
  const invScores: import("../dist/index.js").InvariantStrengthScore[] = auditReport.invariants;
  const risks: import("../dist/index.js").MutationRisk[] = auditReport.topRisks;
  const sev: import("../dist/index.js").MutationRiskSeverity = risks[0]?.severity ?? "low";
  assert.equal(auditReport.grade, grade);
  assert.equal(invScores.length, 1);
  assert.match(sdk.formatPrettyMutationAudit(auditReport, { color: false }), /Oracle strength audit:/);
  assert.ok(gitOpts && sev);
});

test("Cycle 9 SDK: unified security helpers are exported and typed cleanly", async () => {
  const secMod = await import("../dist/core/security.js");
  assert.equal(sdk.FORBIDDEN_OBJECT_KEYS, secMod.FORBIDDEN_OBJECT_KEYS);
  assert.equal(sdk.isForbiddenObjectKey, secMod.isForbiddenObjectKey);
  assert.equal(sdk.asciiLower, secMod.asciiLower);
  assert.equal(sdk.stripTerminalEscapes, secMod.stripTerminalEscapes);
  assert.equal(sdk.redactSensitiveText, secMod.redactSensitiveText);
  assert.equal(sdk.hasCrossPlatformPathEscape, secMod.hasCrossPlatformPathEscape);

  const dtsContent = fs.readFileSync(path.join(REPO_ROOT, "dist", "index.d.ts"), "utf8");
  for (const sym of ["FORBIDDEN_OBJECT_KEYS", "isForbiddenObjectKey", "asciiLower", "stripTerminalEscapes"]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  assert.equal(sdk.isForbiddenObjectKey("__proto__"), true);
  assert.equal(sdk.isForbiddenObjectKey("normal"), false);
  assert.equal(sdk.asciiLower("İABC"), "İabc");
  assert.equal(sdk.stripTerminalEscapes("ok\x1b[31m\x1b]0;title\x07\u202e"), "ok");
  const dynKey = ["sk", "live", "Cycle9SdkSmoke012345"].join("_");
  assert.equal(sdk.redactSensitiveText(`prefix_${dynKey}.ts`), "prefix_[REDACTED].ts");
});

test("Cycle 10 SDK: perf-budget oracle and trends ledger public symbols & types are exported cleanly", async () => {
  const perfMod = await import("../dist/oracles/perf-budget.js");
  const trendsMod = await import("../dist/diagnostics/trends.js");
  const exported = sdk as unknown as Record<string, unknown>;

  for (const name of Object.keys(perfMod).filter((n) => n !== "verifyInvariant")) {
    assert.equal(exported[name], (perfMod as Record<string, unknown>)[name], `SDK must re-export perf-budget symbol ${name}`);
  }
  for (const name of Object.keys(trendsMod)) {
    assert.equal(exported[name], (trendsMod as Record<string, unknown>)[name], `SDK must re-export trends symbol ${name}`);
  }
  assert.equal(sdk.VALID_TYPES.has("perf_budget"), true);
  assert.equal(sdk.VALID_INVARIANT_TYPES.has("perf_budget"), true);
  assert.equal(sdk.RESERVED_CORE_INVARIANT_TYPES.has("perf_budget"), true);

  const dtsContent = fs.readFileSync(path.join(REPO_ROOT, "dist", "index.d.ts"), "utf8");
  for (const sym of [
    "DEFAULT_PERF_RUNS",
    "MAX_PERF_RUNS",
    "DEFAULT_PERF_WARMUP",
    "MAX_PERF_WARMUP",
    "DEFAULT_PERF_TIMEOUT_MS",
    "MAX_PERF_TIMEOUT_MS",
    "MAX_PERF_BODY_BYTES",
    "computeLatencyPercentiles",
    "evaluatePerfBudget",
    "verifyPerfBudget",
    "TRENDS_FILE",
    "MAX_TREND_ENTRIES",
    "MAX_TRENDS_FILE_BYTES",
    "DEFAULT_TREND_WINDOW",
    "DEFAULT_MAX_TREND_BRIEF_CHARS",
    "renderSparkline",
    "buildTrendEntry",
    "readTrendEntries",
    "appendTrendEntry",
    "analyzeTrends",
    "formatPrettyTrends"
  ]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  // Runtime + compile-time type smoke checks for Cycle 10 exports
  const kind: import("../dist/index.js").PerfBudgetKind = "http";
  const sample: import("../dist/index.js").PerfSample = { run: 1, durationMs: 12, bytes: 64, ok: true, status: 200 };
  const pct: import("../dist/index.js").LatencyPercentiles = sdk.computeLatencyPercentiles([10, 20, 30]);
  const spec: import("../dist/index.js").PerfBudgetSpec = { maxP95Ms: 50, maxBytes: 128 };
  const evalRes: import("../dist/index.js").PerfBudgetEvaluation = sdk.evaluatePerfBudget([sample], spec);
  const perfIn: import("../dist/index.js").PerfBudgetInput = { kind, path: "/health", runs: 3 };
  assert.equal(pct.p50Ms, 20);
  assert.equal(evalRes.passed, true);
  assert.ok(perfIn.runs === 3);

  const invSample: import("../dist/index.js").TrendInvariantSample = { id: "inv-1", status: "pass", durationMs: 15 };
  const trendEntry: import("../dist/index.js").TrendEntry = {
    timestamp: new Date().toISOString(),
    gateStatus: "pass",
    compositeScore: 1,
    hardPassed: 1,
    hardTotal: 1,
    hardParity: 1,
    softPassed: 0,
    softTotal: 0,
    totalDurationMs: 15,
    holdoutCount: 0,
    visibleInvariants: [invSample]
  };
  const recOpts: import("../dist/index.js").RecordTrendOptions = { mode: "exact" };
  const analyzeOpts: import("../dist/index.js").AnalyzeTrendsOptions = { window: 10 };
  const prettyOpts: import("../dist/index.js").FormatPrettyTrendsOptions = { color: false };
  const trendReport: import("../dist/index.js").TrendReport = sdk.analyzeTrends([trendEntry], analyzeOpts);
  const dir: import("../dist/index.js").TrendDirection = trendReport.direction;
  const drift: import("../dist/index.js").LatencyDriftSummary = trendReport.latencyDrift;
  const hotspots: import("../dist/index.js").HotspotEntry[] = trendReport.hotspots;
  assert.equal(dir, "insufficient_data");
  assert.equal(drift.regressed, false);
  assert.deepEqual(hotspots, []);
  assert.match(sdk.formatPrettyTrends(trendReport, prettyOpts), /\[TRENDS\]/);
  assert.ok(recOpts.mode === "exact");
});

test("Cycle 11 SDK: test-importer and fixtures public symbols & types are exported cleanly", async () => {
  const importerMod = await import("../dist/discovery/test-importer.js");
  const fixturesMod = await import("../dist/core/fixtures.js");
  const exported = sdk as unknown as Record<string, unknown>;

  for (const name of Object.keys(importerMod)) {
    assert.equal(exported[name], (importerMod as Record<string, unknown>)[name], `SDK must re-export test-importer symbol ${name}`);
  }
  for (const name of Object.keys(fixturesMod)) {
    assert.equal(exported[name], (fixturesMod as Record<string, unknown>)[name], `SDK must re-export fixtures symbol ${name}`);
  }

  const dtsContent = fs.readFileSync(path.join(REPO_ROOT, "dist", "index.d.ts"), "utf8");
  for (const sym of [
    "MAX_IMPORT_TEST_FILES",
    "MAX_IMPORT_TEST_FILE_BYTES",
    "MAX_IMPORT_INVARIANTS",
    "MAX_IMPORT_SCAN_DEPTH",
    "detectTestFramework",
    "parseTestSuiteText",
    "scanTestSuitePath",
    "buildContractFromTests",
    "ingestFromTests",
    "formatPrettyTestImport",
    "MAX_FIXTURE_SEED_FILES",
    "MAX_FIXTURE_SEED_BYTES",
    "MAX_FIXTURE_SNAPSHOT_PATHS",
    "MAX_FIXTURE_SNAPSHOT_FILES",
    "MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES",
    "MAX_FIXTURE_HOOKS",
    "DEFAULT_FIXTURE_HOOK_TIMEOUT_MS",
    "MAX_FIXTURE_HOOK_TIMEOUT_MS",
    "isSensitiveHeaderName",
    "validateContractFixtures",
    "captureWorkspaceSnapshots",
    "restoreWorkspaceSnapshots",
    "runWithFixtures",
    "formatPrettyFixtureSummary"
  ]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  // Runtime + compile-time type checks for Cycle 11 test-importer & fixtures exports
  const fw: import("../dist/index.js").TestFramework = sdk.detectTestFramework(
    'import test from "node:test"; test("ok", async () => { const res = await fetch("/health"); assert.equal(res.status, 200); });',
    "health.test.ts"
  );
  assert.equal(fw, "node-test");
  const parsed: import("../dist/index.js").ParsedTestFile = sdk.parseTestSuiteText(
    'import test from "node:test"; import assert from "node:assert/strict"; test("health ok", async () => { const res = await fetch("http://127.0.0.1:3000/health"); assert.equal(res.status, 200); });',
    "health.test.ts"
  );
  const cases: import("../dist/index.js").ImportedTestCase[] = parsed.cases;
  assert.equal(cases.length, 1);
  const importOpts: import("../dist/index.js").ImportTestsOptions = { name: "c11-sdk" };
  const built = sdk.buildContractFromTests([parsed], importOpts);
  const mockImportResult: import("../dist/index.js").ImportTestsResult = {
    contract: built.contract,
    holdoutCount: built.holdouts.length,
    filesScanned: 1,
    frameworks: built.frameworks,
    warnings: built.warnings,
    importedCount: built.contract.invariants.length + built.holdouts.length
  };
  assert.match(sdk.formatPrettyTestImport(mockImportResult, { color: false }), /import-tests/);

  const fixtures: import("../dist/index.js").ContractFixtures = {
    seedFiles: [{ path: "data/seed.json", content: '{"ok":true}', encoding: "utf8" }],
    snapshotPaths: ["data"],
    httpSetup: [{ method: "POST", path: "/__reset", expectStatus: 200 }],
    httpTeardown: [{ method: "POST", path: "/__cleanup", expectStatus: 200 }]
  };
  const valRes: import("../dist/index.js").FixtureValidationResult = sdk.validateContractFixtures(fixtures);
  assert.equal(valRes.valid, true);
  assert.equal(sdk.isSensitiveHeaderName("Authorization"), true);
  assert.equal(sdk.isSensitiveHeaderName("Accept"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c11-sdk-"));
  try {
    const execOpts: import("../dist/index.js").FixtureExecutionOptions = { cwd: tmpDir, skipFixtures: false };
    const { result, fixtureSummary } = await sdk.runWithFixtures(
      { seedFiles: [{ path: "state/hello.txt", content: "hi" }], snapshotPaths: ["state"] },
      execOpts,
      async () => fs.readFileSync(path.join(tmpDir, "state", "hello.txt"), "utf8")
    );
    const typedSummary: import("../dist/index.js").FixtureRunSummary = fixtureSummary;
    assert.equal(result, "hi");
    assert.equal(typedSummary.applied, true);
    assert.equal(typedSummary.rolledBack, true);
    assert.equal(fs.existsSync(path.join(tmpDir, "state", "hello.txt")), false);
    assert.match(sdk.formatPrettyFixtureSummary(typedSummary, { color: false }), /\[FIXTURES\] ROLLED BACK/);

    const _contractWithFixtures: ContractV02 = { ...built.contract, fixtures };
    const _ctxWithFixtures: OracleContext = { target: "http://127.0.0.1:3000", skipFixtures: true, allowFixtureCommands: false };
    const _watchWithFixtures: WatchOptions = { target: "http://127.0.0.1:3000", skipFixtures: true, allowFixtureCommands: false };
    const _ingestWithTests: IngestOptions = { fromTests: "./tests" };
    assert.ok(_contractWithFixtures.fixtures && _ctxWithFixtures.skipFixtures && _watchWithFixtures.skipFixtures && _ingestWithTests.fromTests);
  } finally {
    rmTempDir(tmpDir);
  }
});

test("Cycle 8 SDK: http_workflow poll/callback/hmac types, IngestOptions.force, optional target with targets, and VerifyOptions.fsDiff", () => {
  const dtsContent = fs.readFileSync(path.join(REPO_ROOT, "dist", "index.d.ts"), "utf8");
  for (const sym of ["HttpWorkflowPollSpec", "HttpWorkflowHmacSpec", "HttpWorkflowCallbackSpec"]) {
    assert.match(dtsContent, new RegExp(`\\b${sym}\\b`), `dist/index.d.ts missing ${sym}`);
  }

  const pollSpec: import("../dist/index.js").HttpWorkflowPollSpec = {
    intervalMs: 50,
    maxAttempts: 5,
    maxDurationMs: 2000,
    untilStatus: 200,
    untilJsonPath: [{ path: "$.status", equals: "completed" }],
    untilBodyContains: "completed"
  };
  const hmacSpec: import("../dist/index.js").HttpWorkflowHmacSpec = {
    header: "Stripe-Signature",
    secretVar: "WEBHOOK_SECRET",
    algorithm: "sha256",
    encoding: "hex",
    format: "stripe",
    toleranceSec: 300
  };
  const callbackSpec: import("../dist/index.js").HttpWorkflowCallbackSpec = {
    method: "POST",
    path: "/hook",
    timeoutMs: 3000,
    hmac: hmacSpec
  };

  const workflowStep: HttpWorkflowStep = {
    id: "poll-step",
    method: "GET",
    path: "/jobs/1",
    poll: pollSpec,
    hmacSign: hmacSpec
  };
  const callbackStep: HttpWorkflowStep = {
    id: "cb-step",
    callback: callbackSpec
  };
  const wfInput: HttpWorkflowInput = {
    steps: [workflowStep, callbackStep],
    callbackServer: true
  };
  const ingestOpts: IngestOptions = {
    domain: "api",
    force: true,
    flow: wfInput
  };
  const oracleCtxWithoutTarget: OracleContext = {
    targets: { api: "http://127.0.0.1:3000" },
    fsDiff: true
  };
  const verifyOptsWithoutTarget: import("../dist/index.js").VerifyOptions = {
    fsDiff: true,
    strict: true
  };

  assert.equal(ingestOpts.force, true);
  assert.equal(oracleCtxWithoutTarget.target, undefined);
  assert.equal(oracleCtxWithoutTarget.fsDiff, true);
  assert.equal(verifyOptsWithoutTarget.target, undefined);
  assert.equal(verifyOptsWithoutTarget.fsDiff, true);
  assert.equal(wfInput.callbackServer, true);
});
