/**
 * Public programmatic ESM + TypeScript SDK entry point for vibecode-anything.
 */

// Ingestors
export {
  detectDomain,
  getIngestor,
  ingest,
  listDomains
} from "./ingestors/index.js";
export {
  importCliAnything,
  importPostmanCollection,
  importRea,
  isPostmanCollectionDoc
} from "./ingestors/bridges.js";
export {
  ingestCurl,
  isCurlCommandText,
  parseCurlCommands
} from "./ingestors/curl.js";
export type {
  ParsedCurlRequest
} from "./ingestors/curl.js";
export {
  ingestGraphql,
  isGraphqlIntrospectionDoc,
  isGraphqlSchemaText,
  parseGraphqlSchema
} from "./ingestors/graphql.js";
export type {
  GraphqlArgSpec,
  GraphqlFieldSpec,
  GraphqlInputFieldSpec,
  GraphqlTypeDef,
  GraphqlTypeRef,
  ParsedGraphqlSchema
} from "./ingestors/graphql.js";
export {
  ingestHttpFile,
  isHttpFileText,
  parseHttpFile
} from "./ingestors/http-file.js";
export type {
  ParsedHttpFileRequest
} from "./ingestors/http-file.js";
export {
  importInsomniaExport,
  ingestBrunoCollection,
  isBrunoCollectionDir,
  isBrunoFileText,
  isInsomniaExportDoc,
  parseBrunoFile
} from "./ingestors/api-collections.js";
export type {
  ParsedBrunoRequest
} from "./ingestors/api-collections.js";
export {
  ingestAsyncApi,
  isAsyncApiDoc,
  isAsyncApiText,
  parseAsyncApiSpec
} from "./ingestors/asyncapi.js";
export type {
  ParsedAsyncApiChannel,
  ParsedAsyncApiSpec
} from "./ingestors/asyncapi.js";
export {
  ingestProto,
  isProtoSchemaText,
  parseProtoSpec
} from "./ingestors/proto.js";
export type {
  ParsedProtoField,
  ParsedProtoMessage,
  ParsedProtoRpc,
  ParsedProtoSpec
} from "./ingestors/proto.js";
export {
  ingestOpenRpc,
  isOpenRpcDoc,
  isOpenRpcText,
  parseOpenRpcSpec
} from "./ingestors/openrpc.js";
export type {
  ParsedOpenRpcMethod,
  ParsedOpenRpcParam,
  ParsedOpenRpcSpec
} from "./ingestors/openrpc.js";

// Oracles
export {
  getOracle,
  verifyContract,
  verifyInvariant
} from "./oracles/index.js";

// Parity scoring & holdout redaction
export {
  redactHoldoutResult,
  scoreReport
} from "./core/parity.js";
export {
  compareReports,
  formatPrettyRegression,
  renderRegressionMarkdown
} from "./core/regression.js";
export type {
  CompareReportsOptions,
  FormatPrettyRegressionOptions,
  RegressionInvariantChange,
  ReportRegressionResult
} from "./core/regression.js";

// Closed-loop runner
export {
  readRunHistory,
  resolveHistoryPath,
  runClosedLoop,
  sortSlicesTopologically,
  writeRunHistory
} from "./core/run.js";
export type {
  PlannedSliceInfo,
  RunHistoryEntry,
  RunLoopDeps,
  RunLoopOptions,
  RunLoopResult,
  RunStopReason
} from "./core/run.js";

// Agent adapters
export {
  CLI_AGENT_ORDER,
  QUOTA_EXCEEDED_RE,
  buildAgentCliArgs,
  buildGoldfishPrompt,
  defaultAgentCommandRunner,
  detectAvailableAgent,
  findExecutableInPath,
  invokeAgent,
  parseAgentSpec
} from "./core/agent-adapter.js";
export type {
  AgentCommandRunInput,
  AgentCommandRunner,
  AgentFailingSummaryItem,
  AgentInvokeContext,
  AgentInvokeResult,
  AgentKind,
  CliAgentKind,
  DetectAgentOptions,
  InvokeAgentOptions,
  ParsedAgentSpec
} from "./core/agent-adapter.js";

// HTML report
export {
  buildHtmlReport,
  escapeHtml,
  writeHtmlReport
} from "./core/html-report.js";
export type {
  BuildHtmlReportOptions,
  WriteHtmlReportOptions
} from "./core/html-report.js";

// Badges & PR summaries
export {
  renderParityBadgeSvg,
  renderPrCommentMarkdown,
  writeParityBadgeSvg,
  writePrCommentMarkdown
} from "./core/badge.js";
export type {
  BadgeOptions,
  PrSummaryOptions
} from "./core/badge.js";

// CI standard exporters (SARIF 2.1.0 & JUnit XML)
export {
  renderJunitXml,
  renderSarifReport,
  writeJunitXml,
  writeSarifReport
} from "./core/ci-formats.js";
export type {
  JunitXmlOptions,
  SarifReportOptions
} from "./core/ci-formats.js";

// Terminal formatters
export {
  formatPrettyDiff,
  formatPrettyReport,
  formatPrettyRun,
  formatPrettyStatus
} from "./core/format.js";
export type {
  FormatPrettyDiffOptions,
  FormatPrettyReportOptions,
  FormatPrettyRunOptions,
  FormatPrettyStatusOptions,
  PrettyStatusInput
} from "./core/format.js";

// Zero-dependency YAML parser
export {
  parseYaml
} from "./core/yaml.js";

// Deterministic SPEC.md generator
export {
  MAX_GOLDEN_CHARS,
  buildSpecMarkdown,
  writeSpecFile
} from "./core/spec-writer.js";
export type {
  WriteSpecOptions
} from "./core/spec-writer.js";

// Workspace & contract store
export {
  ARTIFACTS_DIR,
  CACHE_DIR,
  CONTRACT_DIR,
  CONTRACT_FILE,
  HISTORY_FILE,
  HOLDOUTS_FILE,
  LAST_REPORT_FILE,
  REPORT_HTML_FILE,
  SPEC_FILE,
  artifactPath,
  ensureDir,
  readContract,
  readContractWithHoldouts,
  readHoldouts,
  readLastReport,
  readRawContract,
  resolveHoldoutVaultPath,
  resolveWorkspace,
  saveArtifact,
  writeContract,
  writeLastReport
} from "./core/store.js";

// Contract schema & validation
export {
  SCHEMA_VERSION,
  VALID_DOMAINS,
  VALID_SEVERITIES,
  VALID_SLICE_STATUSES,
  VALID_TYPES,
  assertValidContract,
  makeDefaultContract,
  normalizeContract,
  queryJsonPath,
  validateContract,
  validateJsonSchema
} from "./core/schema.js";
export {
  formatPrettyLint,
  lintContract
} from "./core/lint.js";
export type {
  ContractLintIssue,
  ContractLintOptions,
  ContractLintReport,
  FormatPrettyLintOptions,
  LintSeverity
} from "./core/lint.js";
export {
  exportContractTests,
  writeExportedTests
} from "./core/test-exporter.js";
export type {
  ExportTestsOptions,
  ExportTestsResult,
  TestExportFormat,
  WriteExportedTestsOptions,
  WriteExportedTestsResult
} from "./core/test-exporter.js";
export {
  exportPlaywrightTests,
  writePlaywrightTests
} from "./core/playwright-exporter.js";
export type {
  ExportPlaywrightOptions,
  ExportPlaywrightResult,
  WritePlaywrightOptions,
  WritePlaywrightResult
} from "./core/playwright-exporter.js";
export {
  exportOpenApiSpec,
  serializeYaml,
  writeOpenApiSpec
} from "./core/openapi-export.js";
export type {
  ExportOpenApiOptions,
  ExportOpenApiResult,
  OpenApiExportFormat,
  SerializeYamlOptions,
  WriteOpenApiOptions,
  WriteOpenApiResult
} from "./core/openapi-export.js";
export {
  exportHttpCollection,
  writeHttpCollection
} from "./core/http-export.js";
export type {
  ExportHttpOptions,
  ExportHttpResult,
  HttpExportFormat,
  WriteHttpExportOptions,
  WriteHttpExportResult
} from "./core/http-export.js";
export {
  exportClientCode,
  writeClientCode,
  formatPrettyClientExport
} from "./core/client-codegen.js";
export type {
  ClientExportFormat,
  ExportClientOptions,
  ExportClientResult
} from "./core/client-codegen.js";
export {
  exportHarArchive,
  writeHarArchive,
  formatPrettyHarExport
} from "./core/har-export.js";
export type {
  ExportHarOptions,
  ExportHarResult
} from "./core/har-export.js";
export {
  exportGraphqlSchema,
  writeGraphqlSchema,
  formatPrettyGraphqlExport
} from "./core/graphql-export.js";
export type {
  ExportGraphqlOptions,
  ExportGraphqlResult,
  GraphqlExportFormat
} from "./core/graphql-export.js";
export {
  exportMcpServer,
  writeMcpServer,
  formatPrettyMcpExport
} from "./core/mcp-export.js";
export type {
  ExportMcpOptions,
  ExportMcpResult,
  McpExportFormat
} from "./core/mcp-export.js";
export {
  exportContractSchemas,
  writeContractSchemas,
  formatPrettySchemaExport
} from "./core/schema-export.js";
export type {
  ExportSchemaOptions,
  ExportSchemaResult,
  SchemaExportFormat
} from "./core/schema-export.js";
export {
  exportLoadSuite,
  writeLoadSuite,
  formatPrettyLoadExport
} from "./core/load-export.js";
export type {
  ExportLoadOptions,
  ExportLoadResult,
  LoadExportFormat
} from "./core/load-export.js";
export {
  exportContractDocs,
  writeContractDocs,
  formatPrettyDocsExport
} from "./core/docs-export.js";
export type {
  DocsExportFormat,
  ExportDocsOptions,
  ExportDocsResult
} from "./core/docs-export.js";
export {
  exportCiPipeline,
  formatPrettyCiExport,
  writeCiPipeline
} from "./core/ci-export.js";
export type {
  CiExportFormat,
  ExportCiOptions,
  ExportCiResult
} from "./core/ci-export.js";
export {
  exportServerScaffold,
  formatPrettyServerExport,
  writeServerScaffold
} from "./core/server-export.js";
export type {
  ExportServerOptions,
  ExportServerResult,
  ServerExportFormat
} from "./core/server-export.js";
export {
  compileMockRoutes,
  createContractMockServer,
  formatPrettyMockServer,
  startContractMockServer
} from "./core/mock-server.js";
export type {
  CompiledMockRoutes,
  CreatedMockServer,
  FormatPrettyMockServerOptions,
  MockRouteSpec,
  MockServerHandle,
  MockServerOptions
} from "./core/mock-server.js";
export {
  diffContracts,
  formatPrettyContractDiff,
  mergeContracts,
  renderContractDiffMarkdown
} from "./core/compose.js";
export type {
  ContractDiffResult,
  ContractInvariantModification,
  FormatPrettyContractDiffOptions,
  MergeContractsOptions,
  MergeContractsResult
} from "./core/compose.js";

// Incremental slices
export {
  addOrUpdateSlice,
  deriveDefaultSlices,
  getContractSlices,
  resolveSliceInvariants,
  summarizeSlices,
  updateSliceProgress
} from "./core/slices.js";

// Watch mode
export {
  formatPrettyWatchEvent,
  formatWatchEvent,
  startWatch
} from "./core/watch.js";
export type {
  FormatPrettyWatchOptions,
  WatchDeps,
  WatchFsWatcher,
  WatchHandle,
  WatchOptions,
  WatchRunEvent,
  WatchRunReason
} from "./core/watch.js";

// Environment diagnostics (doctor)
export {
  formatPrettyDoctor,
  runDoctor
} from "./core/doctor.js";
export type {
  BinaryProbeResult,
  DoctorAgentEntry,
  DoctorAgentsSummary,
  DoctorCheck,
  DoctorCheckStatus,
  DoctorDeps,
  DoctorOptions,
  DoctorReport,
  FormatPrettyDoctorOptions
} from "./core/doctor.js";

// Project intelligence & auto-discovery
export {
  MAX_ROUTE_FILE_BYTES,
  extractFileSystemRoutes,
  extractRoutesFromSource,
  safeReadTextFile
} from "./discovery/routes.js";
export type {
  DiscoveredRoute,
  RouteKind
} from "./discovery/routes.js";
export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  IGNORED_DISCOVERY_DIRS,
  MAX_ALLOWED_DEPTH,
  MAX_ALLOWED_FILE_BYTES,
  MAX_ALLOWED_FILES,
  discoverProject,
  formatPrettyDiscovery
} from "./discovery/discover.js";
export type {
  DiscoverProjectOptions,
  DiscoveredEntrypoint,
  DiscoveredFramework,
  DiscoveredManifest,
  DiscoveredSliceSuggestion,
  DiscoveredSpec,
  DiscoveryCommandSuggestion,
  DiscoveryScanStats,
  EntrypointKind,
  FormatPrettyDiscoveryOptions,
  FrameworkCategory,
  FrameworkEcosystem,
  ManifestKind,
  ProjectDiscoveryReport,
  SpecKind
} from "./discovery/discover.js";

// Refactor safety lock
export {
  LOCK_FILE,
  autoInferLockTarget,
  checkLockStatus,
  computeFileSha256,
  computeWorkspaceFingerprint,
  formatPrettyLock,
  formatPrettyLockCheck,
  lockProject,
  readLockManifest,
  redactLockValue,
  resolveLockPath
} from "./discovery/lock.js";
export type {
  FormatPrettyLockOptions,
  LockBaselineGate,
  LockCheckResult,
  LockDeps,
  LockDiscoverHint,
  LockManifest,
  LockProjectOptions,
  LockProjectResult
} from "./discovery/lock.js";

// Client MCP + skill setup
export {
  SUPPORTED_CLIENTS,
  runSetup
} from "./setup/index.js";

// MCP server
export {
  createMcpServer
} from "./mcp/server.js";

// Structured errors & diagnostics
export {
  ERROR_CODES,
  VibecodeError,
  errorCode,
  errorMessage,
  toDiagnostic
} from "./core/errors.js";

// Core shared types
export type * from "./core/types.js";
