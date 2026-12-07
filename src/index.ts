// Ingestors
export {
  detectDomain,
  getIngestor,
  ingest,
  listDomains
} from "./ingestors/index.js";
export {
  ingest as ingestMcp,
  parseMcpProbeSpec
} from "./ingestors/mcp.js";
export type { ParsedMcpProbeSpec } from "./ingestors/mcp.js";
export {
  DEFAULT_STREAM_MAX_BYTES,
  DEFAULT_STREAM_MAX_EVENTS,
  DEFAULT_STREAM_TIMEOUT_MS,
  DEFAULT_WS_MAX_MESSAGE_BYTES,
  ingest as ingestStream,
  parseStreamProbeSpec
} from "./ingestors/stream.js";
export type { ParsedStreamProbeSpec } from "./ingestors/stream.js";
// Oracles
export {
  getOracle,
  redactRuntimeVarsDeep,
  verifyContract,
  verifyInvariant
} from "./oracles/index.js";
export { evaluateAntiCheat } from "./core/anti-cheat.js";
export {
  verifyInvariant as verifyMcpInvariant,
  verifyMcpProtocol
} from "./oracles/mcp.js";
export {
  evaluateStaticUiStates,
  verifyUiStates
} from "./oracles/ui-states.js";
export type {
  StaticUiStatesResult,
  UiStateCheck,
  UiStateCheckKind,
  UiStateCheckOutcome,
  UiStateTrigger
} from "./oracles/ui-states.js";
// Multi-domain targets & secret-safe runtime workflow variables
export {
  MAX_RUNTIME_VARS,
  MAX_RUNTIME_VAR_VALUE_CHARS,
  RUNTIME_VAR_ENV_PREFIX,
  collectRuntimeSecretValues,
  inferDomainForInvariant,
  mergeRuntimeVars,
  parseRuntimeVarEntries,
  parseTargetMapEntries,
  redactRuntimeVars,
  resolveTargetForInvariant,
  validateRuntimeVarsObject,
  validateTargetMapObject
} from "./core/target-map.js";
export type { TargetMap } from "./core/target-map.js";
export {
  CookieJar,
  interpolateWorkflowValue,
  verifyHttpWorkflow
} from "./oracles/http-workflow.js";
export type {
  HttpWorkflowInput,
  HttpWorkflowStep,
  HttpWorkflowStepExpected,
  WorkflowScope,
  WorkflowStepRecord,
  WorkflowStepSummary
} from "./oracles/http-workflow.js";
export type {
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowPollSpec
} from "./core/types.js";
export {
  decodeWsFrames,
  encodeWsClientFrame,
  parseNdjsonText,
  parseSseText,
  verifyHttpStream,
  verifyWsProtocol
} from "./oracles/stream.js";
export type {
  DecodeWsFramesResult,
  HttpStreamExpected,
  HttpStreamInput,
  NdjsonParseError,
  NdjsonParseResult,
  SseEvent,
  StreamEventExpectation,
  WsFrame,
  WsProtocolExpected,
  WsProtocolInput,
  WsProtocolStep
} from "./oracles/stream.js";
export {
  DEFAULT_PERF_RUNS,
  DEFAULT_PERF_TIMEOUT_MS,
  DEFAULT_PERF_WARMUP,
  MAX_PERF_BODY_BYTES,
  MAX_PERF_RUNS,
  MAX_PERF_TIMEOUT_MS,
  MAX_PERF_WARMUP,
  computeLatencyPercentiles,
  evaluatePerfBudget,
  verifyPerfBudget
} from "./oracles/perf-budget.js";
export type {
  LatencyPercentiles,
  PerfBudgetEvaluation,
  PerfBudgetInput,
  PerfBudgetKind,
  PerfBudgetSpec,
  PerfSample
} from "./oracles/perf-budget.js";
// Parity scoring & holdout redaction
export {
  redactHoldoutResult,
  scoreReport
} from "./core/parity.js";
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
  VALID_INVARIANT_TYPES,
  VALID_UI_STATE_CHECK_KINDS,
  assertValidContract,
  makeDefaultContract,
  normalizeContract,
  queryJsonPath,
  validateContract,
  validateJsonSchema
} from "./core/schema.js";
// Incremental slices
export {
  addOrUpdateSlice,
  deriveDefaultSlices,
  getContractSlices,
  resolveSliceInvariants,
  summarizeSlices,
  updateSliceProgress
} from "./core/slices.js";
export {
  MAX_IMPACT_FILE_BYTES,
  MAX_IMPACT_FILES_INPUT,
  MAX_IMPACT_GRAPH_FILES,
  analyzeImpact,
  buildLocalImportGraph,
  collectTransitiveImporters,
  extractLocalImportSpecifiers,
  formatPrettyImpact,
  getGitChangedFiles,
  isImportGraphTruncated
} from "./core/impact.js";
export type {
  GitChangedFilesOptions,
  ImpactAnalysisOptions,
  ImpactAnalysisReport,
  ImpactFallbackReason,
  InvariantImpactMatch
} from "./core/impact.js";
// Security helpers
export {
  FORBIDDEN_OBJECT_KEYS,
  asciiLower,
  hasCrossPlatformPathEscape,
  isForbiddenObjectKey,
  redactSensitiveText,
  stripTerminalEscapes
} from "./core/security.js";
// Refactor safety lock
export {
  LOCK_FILE,
  autoInferLockTarget,
  checkLockStatus,
  computeCanonicalContractSha256,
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
// Declarative stateful fixtures & guaranteed rollback
export {
  DEFAULT_FIXTURE_HOOK_TIMEOUT_MS,
  MAX_FIXTURE_HOOK_TIMEOUT_MS,
  MAX_FIXTURE_HOOKS,
  MAX_FIXTURE_SEED_BYTES,
  MAX_FIXTURE_SEED_FILES,
  MAX_FIXTURE_SNAPSHOT_FILES,
  MAX_FIXTURE_SNAPSHOT_PATHS,
  MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES,
  captureWorkspaceSnapshots,
  formatPrettyFixtureSummary,
  isSensitiveHeaderName,
  restoreWorkspaceSnapshots,
  runWithFixtures,
  validateContractFixtures
} from "./core/fixtures.js";
export type {
  ContractFixtures,
  FixtureCommandHook,
  FixtureExecutionOptions,
  FixtureHttpHook,
  FixturePhaseKind,
  FixturePhaseRecord,
  FixtureRunSummary,
  FixtureSeedFile,
  FixtureValidationResult,
  FormatPrettyFixtureSummaryOptions,
  RestoreWorkspaceSnapshotsResult,
  WorkspaceSnapshot,
  WorkspaceSnapshotDirEntry,
  WorkspaceSnapshotEntry,
  WorkspaceSnapshotFileEntry
} from "./core/fixtures.js";
// Diagnostics: spatial visual analysis, root-cause failure triage & flake detection
export {
  computeBBoxShiftVectors,
  computeSpatialHeatmapFromFiles,
  computeSpatialQuadrantHeatmap
} from "./diagnostics/spatial.js";
export type {
  BBoxShiftVector,
  SpatialCell,
  SpatialHeatmapOptions,
  SpatialHeatmapResult,
  SpatialQuadrantId
} from "./diagnostics/spatial.js";
export {
  buildRepairBrief,
  classifyFailure,
  diagnoseReport,
  formatPrettyDiagnosis
} from "./diagnostics/diagnose.js";
export type {
  DiagnoseReportOptions,
  DiagnosisConfidence,
  DiagnosisItem,
  DiagnosisReport,
  FailureCategory,
  FailureClassification,
  FormatPrettyDiagnosisOptions
} from "./diagnostics/diagnose.js";
// Client MCP + skill setup
export {
  SUPPORTED_CLIENTS,
  runSetup
} from "./setup/index.js";
// MCP server
export {
  createMcpServer
} from "./mcp/server.js";
// Semantic visual verification, WCAG 2.1 contrast & design tokens
export {
  VALID_VERIFY_MODES,
  VALID_WCAG_LEVELS,
  applyVerifyModeToInvariant,
  auditWcagContrast,
  computeContrastRatio,
  computeRelativeLuminance,
  extractDesignTokens,
  formatPrettyWcagAudit,
  normalizeWcagLevel,
  parseHexColor,
  rgbToHex
} from "./core/visual-semantic.js";
export type {
  DesignTokenReport,
  RgbColor,
  SemanticModeDecision,
  VerifyMode,
  WcagContrastAuditReport,
  WcagContrastViolation,
  WcagLevel
} from "./core/visual-semantic.js";
// Multi-viewport responsive layout audit
export {
  DEFAULT_RESPONSIVE_VIEWPORTS,
  auditResponsiveViewport,
  auditResponsiveViewports,
  detectClippedOrTinyTargets,
  detectElementOverlaps,
  detectHorizontalOverflow,
  extractResponsiveSnapshotFromHtml,
  formatPrettyResponsive
} from "./core/responsive.js";
export type {
  ResponsiveAuditOptions,
  ResponsiveAuditReport,
  ResponsiveElementBox,
  ResponsiveIssue,
  ResponsiveIssueKind,
  ResponsiveViewportName,
  ResponsiveViewportSnapshot,
  ResponsiveViewportSpec,
  ViewportAuditResult
} from "./core/responsive.js";
// Bounded parallel scheduler
export {
  DEFAULT_VERIFY_CONCURRENCY,
  MAX_VERIFY_CONCURRENCY,
  normalizeConcurrency,
  runBoundedParallel
} from "./core/scheduler.js";
export type {
  BoundedParallelOptions
} from "./core/scheduler.js";
// Local Plugin SDK & built-in reference plugins
export {
  DEFAULT_PLUGIN_TIMEOUT_MS,
  MAX_PLUGIN_TIMEOUT_MS,
  MIN_PLUGIN_TIMEOUT_MS,
  PluginRegistry,
  RESERVED_CORE_DOMAINS,
  RESERVED_CORE_INVARIANT_TYPES,
  loadLocalPlugins,
  runWithPluginTimeout
} from "./plugins/registry.js";
export type {
  IngestorPlugin,
  LoadLocalPluginsOptions,
  LoadLocalPluginsResult,
  OraclePlugin,
  PluginKind,
  PluginSummary,
  RegisterPluginOptions,
  ReporterPlugin,
  VibecodePlugin
} from "./plugins/registry.js";
export {
  createDefaultPluginRegistry,
  ndjsonSummaryReporterPlugin,
  stateFileDiffOraclePlugin,
  svgA11yOraclePlugin
} from "./plugins/builtins.js";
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
// v0.5.0: Version, Project Config, Test Runner, Android ADB & SKILL.md Drift Helpers
export { PACKAGE_VERSION } from "./core/version.js";
export {
  DEFAULT_CONFIG_FILE,
  formatCommandSpecForDisplay,
  loadProjectConfig,
  resolveCommandTokens
} from "./core/config.js";
export type { LoadedProjectConfig, VibecodeConfig } from "./core/config.js";
export { extractTestSummary, ingest as ingestTestRunner } from "./ingestors/test-runner.js";
export type { TestSummaryExtraction } from "./ingestors/test-runner.js";
// Live HTTP/API traffic recording proxy
export {
  DEFAULT_RECORD_HOST,
  DEFAULT_RECORD_OUT_PATH,
  DEFAULT_RECORD_UPSTREAM_TIMEOUT_MS,
  MAX_RECORD_BODY_BYTES,
  MAX_RECORD_REQUESTS,
  RECORD_LOOP_GUARD_HEADER,
  buildHarFromRecorded,
  createRecordingProxy,
  formatPrettyRecordProxy,
  isBlockedUpstreamIp,
  normalizeRoutePrefixes,
  resolveSafeRecordOutPath,
  startRecordingProxy,
  validateUpstreamUrl
} from "./core/record-proxy.js";
export type {
  BuildRecordedHarOptions,
  BuildRecordedHarResult,
  CreatedRecordingProxy,
  FormatPrettyRecordProxyOptions,
  RecordProxyOptions,
  RecordProxyStopReason,
  RecordProxySummary,
  RecordedExchange,
  RunningRecordingProxy
} from "./core/record-proxy.js";
// Managed candidate server lifecycle (--serve / --wait-on / --serve-timeout)
export {
  DEFAULT_SERVE_POLL_INTERVAL_MS,
  DEFAULT_SERVE_TIMEOUT_MS,
  MAX_SERVE_OUTPUT_TAIL_BYTES,
  MAX_SERVE_TIMEOUT_MS,
  MIN_SERVE_TIMEOUT_MS,
  startManagedServe,
  validateServeCommand,
  validateWaitOnTarget,
  withManagedServe
} from "./core/serve.js";
export type {
  ManagedServeHandle,
  ManagedServeOptions,
  WaitOnTarget
} from "./core/serve.js";
// Instant live A/B differential comparison (compare / vibecode_compare)
export {
  VALID_COMPARE_NORMALIZE_MODES,
  applyNormalizeModesToInvariants,
  compareLiveTargets,
  formatPrettyCompare,
  parseNormalizeModes
} from "./core/compare.js";
export type {
  CompareDeps,
  CompareOptions,
  CompareResult,
  CompareSummary,
  FormatPrettyCompareOptions
} from "./core/compare.js";
// Stdio JSON-RPC 2.0 MCP differential client
export {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_CATALOG_ITEMS,
  MAX_MCP_FRAME_BYTES,
  MAX_MCP_GARBAGE_BYTES,
  MAX_MCP_HEADER_BYTES,
  MAX_MCP_JSON_DEPTH,
  MAX_MCP_PAGINATION_PAGES,
  MAX_MCP_STDERR_BYTES,
  MAX_MCP_STDOUT_BUFFER_BYTES,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  connectMcpClient,
  sanitizeMcpJsonValue,
  validateMcpCmdShimTokens
} from "./core/mcp-client.js";
export { createCdpPlaywright } from "./core/cdp-browser.js";
export { findSystemBrowser, probeAdapters, loadPlaywright, launchBrowser } from "./core/adapters.js";
export { probeHttpStreamLive } from "./ingestors/stream.js";
