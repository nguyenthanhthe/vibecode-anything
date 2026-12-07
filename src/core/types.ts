/**
 * Shared TypeScript types and interfaces for vibecode-anything.
 */

import type { HttpWorkflowInput, HttpWorkflowStep, HttpWorkflowStepExpected } from "../oracles/http-workflow.js";
import type { StreamEventExpectation } from "../oracles/stream.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { ContractFixtures, FixtureRunSummary } from "./fixtures.js";
import type { TargetMap } from "./target-map.js";
import type { VerifyMode, WcagLevel } from "./visual-semantic.js";

export type { ContractFixtures, FixtureRunSummary, HttpWorkflowInput, VerifyMode, WcagLevel };

export type Domain = "cli" | "web" | "image" | "video" | "api" | "repo" | "test" | "android" | "mcp" | "stream";

export type CommandSpec = string | string[];

export interface AdbExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: Error | null;
}

export type AdbExecFn = (
  args: string[],
  options?: { timeoutMs?: number; cwd?: string }
) => Promise<AdbExecResult> | AdbExecResult;

export type IngestDomain =
  | Domain
  | "script"
  | "url";

export type InvariantSeverity = "hard" | "soft";

export type InvariantType =
  | "command"
  | "web_route"
  | "web_flow"
  | "web_network"
  | "web_ui_states"
  | "image_layout"
  | "image_perceptual"
  | "video_timeline"
  | "http"
  | "http_workflow"
  | "http_stream"
  | "ws_protocol"
  | "perf_budget"
  | "repo_exports"
  | "android_app"
  | "android_visual"
  | "mcp_protocol"
  | "plugin_svg_a11y"
  | "plugin_state_file"
  | `plugin_${string}`;

export type SoftGateMode = "warn" | "fail";

export type NormalizeMode = "crlf" | "ansi" | "timestamps" | "paths" | "trim" | "ids" | "uuids";

export type InvariantStatus = "pass" | "fail" | "skipped" | "warn" | "error";

export type GateStatus = "pass" | "pass_with_warnings" | "fail" | "incomplete";

export type NextAction =
  | "none"
  | "fix_hard_invariants_first"
  | "investigate_anti_cheat"
  | "add_or_enable_invariants_or_adapters"
  | "review_soft_warnings";

export type ErrorCode =
  | "CONTRACT_INVALID"
  | "CONTRACT_NOT_FOUND"
  | "ADAPTER_MISSING"
  | "ADAPTER_DEGRADED"
  | "TARGET_MISSING"
  | "EXEC_TIMEOUT"
  | "POLL_TIMEOUT"
  | "UNSUPPORTED_FORMAT"
  | "BRIDGE_FORMAT_ERROR"
  | "CONFIG_INVALID"
  | "NOT_FOUND"
  | "EXEC_ERROR"
  | "CONTRACT_TAMPERED"
  | "INTERNAL_ERROR"
  | "PARSE_WARNING"
  | "READ_WARNING"
  | "BRIDGE_FORMAT_WARNING"
  | "UNKNOWN_CLIENT";

export interface VibecodeErrorOptions {
  adapter?: string;
  installHint?: string;
  fallbackHint?: string;
  details?: unknown;
}

/** Structured diagnostic envelope shared across modules, CLI, and MCP. */
export interface Diagnostic {
  code: string;
  message: string;
  adapter?: string;
  installHint?: string;
  fallbackHint?: string;
  details?: unknown;
}

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

export interface JsonSchema {
  type?: string | string[];
  nullable?: boolean;
  format?: string;
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  items?: JsonSchema | JsonSchema[];
  minProperties?: number;
  maxProperties?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  not?: JsonSchema;
  $ref?: string;
  example?: unknown;
  default?: unknown;
  [key: string]: unknown;
}

export interface JsonPathAssertion {
  path: string;
  equals?: unknown;
  matches?: string;
}

export interface JsonPathQueryResult {
  found: boolean;
  value: unknown;
  blocked?: boolean;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface DecodedImage extends RgbaImage {
  format: string;
  backend: "png-native" | "sharp";
}

export interface ImageDimensions {
  format: "png" | "jpeg" | "webp";
  width: number;
  height: number;
}

export interface PaletteEntry {
  hex: string;
  weight: number;
}

export interface BBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutRegion {
  id: string;
  bbox: BBox;
  kind?: "text_band" | "media_block" | "ui_chrome";
}

export interface MatchedRegion {
  refId: string;
  candId: string;
  iou: number;
}

export interface TypographyBand {
  level: "display" | "heading" | "body" | "caption";
  estimatedHeightPx: number;
  bandCount: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface DiffLinesOptions {
  context?: number;
  maxLines?: number;
}

export interface DiffLinesResult {
  identical: boolean;
  added: number;
  removed: number;
  truncated: boolean;
  unified: string;
}

export interface JsonSubsetDiff {
  path: string;
  expected: unknown;
  actual: unknown;
}

export interface CommandExecOptions {
  stdin?: string | null;
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  shell?: boolean;
}

export interface CommandExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error: Error | null;
}

export interface WorkspacePaths {
  rootDir: string;
  contractPath: string;
  reportPath: string;
  artifactsDir: string;
  cacheDir: string;
  specPath: string;
  holdoutsPath: string;
  legacyHoldoutsPath?: string;
  reportHtmlPath?: string;
  historyPath?: string;
}

export interface AdapterProbeEntry {
  available: boolean;
  installHint: string;
  version?: string;
  path?: string;
  source?: "playwright" | "playwright-core" | "cdp";
  packagePath?: string;
  browserPath?: string;
  browserName?: string;
}

export interface AdapterProbeResults {
  playwright: AdapterProbeEntry;
  ffmpeg: AdapterProbeEntry;
  ffprobe: AdapterProbeEntry;
  sharp: AdapterProbeEntry;
}

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface FfmpegFrame {
  path: string;
  timestampMs: number;
}

export interface FfmpegAdapter {
  ffmpeg?: string;
  ffprobe?: string;
  probeDuration(src: string): number | null;
  probeScenes(src: string, sceneThreshold: number, maxFrames: number, options?: { crop?: string }): number[] | null;
  extractFrames(src: string, timestampsMs: number[], outDir: string, options?: { crop?: string }): FfmpegFrame[];
}

export interface ExtractedVideoState {
  id: string;
  timestampMs: number;
  path: string;
  img: DecodedImage;
  dHash: string;
  palette: PaletteEntry[];
  regions: LayoutRegion[];
  subtitleCue: string | null;
}

export interface VideoTransition {
  from: string;
  to: string;
  changedRegion: BBox;
  minDeltaSSIM: number;
  eventHint: string;
  audioCue: string | null;
  subtitleCue: string | null;
}

export interface ContractGenerator {
  name: string;
  version: string;
  adapter: string;
}

export interface ContractSource {
  id: string;
  kind: string;
  ref: string;
  meta: Record<string, unknown>;
}

export interface ContractTarget {
  name: string;
  domains: Domain[];
  sources: ContractSource[];
}

export interface ContractArtifacts {
  root: string;
  files: Record<string, string>;
}

export interface ParityThresholdDefaults {
  minSSIM: number;
  maxPixelDiffRatio: number;
  colorDelta: number;
  minLayoutIoU: number;
  minPaletteSimilarity: number;
  stateMatchFloor: number;
  minMotionRegionIoU: number;
}

export interface ParityThresholds {
  hardBehavioralParity: number;
  softPerceptualParity: number;
  softGateMode: SoftGateMode;
  defaults: ParityThresholdDefaults;
}

export interface WebLandmark {
  tag: string;
  required?: boolean;
  textContains?: string;
}

export interface WebInteractiveLandmark {
  role: string;
  tag: string;
  name?: string;
  altNames?: string[];
}

export interface FsEffectEntry {
  path: string;
  status: "created" | "modified" | "deleted";
  sha256?: string;
  normalizedSha256?: string;
  normalizedSize?: number;
  size?: number;
  preview?: string;
}

export interface AntiCheatReport {
  status: "clean" | "suspected";
  reasons: string[];
}

export interface WebBoundingBox {
  selector?: string;
  id?: string;
  bbox: BBox;
}

export interface WebFlowStep {
  action: string;
  selector?: string;
  value?: unknown;
  key?: string;
  url?: string;
  path?: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  timeoutMs?: number;
  text?: string;
  [key: string]: unknown;
}

export interface HttpWorkflowPollSpec {
  intervalMs?: number;
  maxAttempts?: number;
  maxDurationMs?: number;
  untilStatus?: number | number[];
  untilJsonPath?: JsonPathAssertion[];
  untilBodyContains?: string | string[];
}

export interface HttpWorkflowHmacSpec {
  header: string;
  secret?: string;
  secretVar?: string;
  algorithm?: "sha256" | "sha1" | "sha512";
  prefix?: string;
  encoding?: "hex" | "base64";
  format?: "raw" | "github" | "stripe";
  timestampHeader?: string;
  timestampSec?: number;
  toleranceSec?: number;
}

export interface HttpWorkflowCallbackSpec {
  method?: string;
  path?: string;
  timeoutMs?: number;
  hmac?: HttpWorkflowHmacSpec;
}

export interface InvariantStep {
  action?: string;
  selector?: string;
  value?: unknown;
  key?: string;
  url?: string;
  path?: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  timeoutMs?: number;
  text?: string;
  id?: string;
  method?: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: unknown;
  extract?: Record<string, string>;
  expected?: HttpWorkflowStepExpected;
  poll?: HttpWorkflowPollSpec;
  callback?: HttpWorkflowCallbackSpec;
  hmacSign?: HttpWorkflowHmacSpec;
  json?: unknown;
  code?: number;
  textExact?: string;
  textContains?: string;
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths?: JsonPathAssertion[];
}

export interface WebDomAssertion {
  selector: string;
  count?: number;
  minCount?: number;
  value?: string;
  textContains?: string;
  attr?: { name: string; equals: string };
}

export interface WebStorageAssertion {
  storage?: "local" | "session";
  key: string;
  equals?: string;
  contains?: string;
  exists?: boolean;
}

export interface WebNetworkExpectation {
  method?: string;
  pathPattern?: string;
  path?: string;
  status?: number;
  contentType?: string;
  jsonSchema?: JsonSchema;
}

export interface RepoExportEntry {
  name: string;
  kind: string;
}

export interface VideoStateExpected {
  id: string;
  timestampMs?: number;
  keyframeArtifact: string;
  dHash?: string;
  palette?: PaletteEntry[];
  regions?: LayoutRegion[];
  subtitleCue?: string | null;
  required?: boolean;
}

export interface VideoTransitionExpected {
  from: string;
  to: string;
  changedRegion?: BBox;
  minDeltaSSIM?: number;
  eventHint?: string;
  audioCue?: string | null;
  subtitleCue?: string | null;
}

export interface ImageDimensionsExpected {
  width?: number;
  height?: number;
  aspectRatio?: number;
  aspectRatioTolerance?: number;
}

export type McpProtocolOp =
  | "handshake"
  | "list_tools"
  | "list_resources"
  | "list_prompts"
  | "rpc"
  | "raw";

export type McpFramingMode = "ndjson" | "content-length" | "auto";

export interface McpToolExpectation {
  name: string;
  title?: string;
  requiredArgs?: string[];
  inputSchema?: JsonSchema;
  inputSchemaSubset?: unknown;
  outputSchema?: JsonSchema;
}

export interface McpResourceExpectation {
  uri: string;
  name?: string;
  mimeType?: string;
}

export interface McpPromptExpectation {
  name: string;
  requiredArgs?: string[];
}

export interface McpProtocolInput {
  op?: McpProtocolOp;
  method?: string;
  params?: unknown;
  rawFrame?: string;
  rawTimeoutMs?: number;
  framing?: McpFramingMode;
  protocolVersion?: string;
  clientInfo?: { name: string; version: string };
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  vars?: Record<string, string>;
}

export interface McpProtocolExpected {
  requireCleanStdout?: boolean;
  protocolVersion?: string | string[];
  capabilities?: string[];
  serverInfo?: { name?: string; version?: string };
  tools?: McpToolExpectation[];
  exactToolNames?: string[];
  resources?: McpResourceExpectation[];
  exactResourceUris?: string[];
  prompts?: McpPromptExpectation[];
  exactPromptNames?: string[];
  expectRpcError?: boolean;
  rpcErrorCode?: number | number[];
  expectToolIsError?: boolean;
  allowToolOrRpcError?: boolean;
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths?: JsonPathAssertion[];
  textExact?: string;
  textContains?: string[];
  normalize?: NormalizeMode[];
  maxLatencyMs?: number;
  mustSurviveAfter?: boolean;
  allowSilentDrop?: boolean;
}

export interface InvariantInput {
  kind?: "http" | "command";
  runs?: number;
  warmupRuns?: number;
  args?: string[];
  stdin?: string | null;
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  shell?: boolean;
  path?: string;
  urlPath?: string;
  startPath?: string;
  triggerPath?: string;
  viewport?: Viewport;
  waitUntil?: string;
  steps?: Array<WebFlowStep | InvariantStep>;
  finallySteps?: HttpWorkflowStep[];
  vars?: Record<string, string>;
  cookieJar?: boolean;
  callbackServer?: boolean;
  format?: "sse" | "ndjson" | "auto";
  maxBytes?: number;
  maxEvents?: number;
  maxMessageBytes?: number;
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  modulePath?: string;
  language?: string;
  referenceArtifact?: string;
  orderMode?: string;
  perceptualOnly?: boolean;
  dimensions?: ImageDimensionsExpected;
  fsDiff?: boolean;
  storageState?: string;
  ignorePaths?: string[];
  packageName?: string;
  activity?: string;
  apkPath?: string;
  device?: string;
  op?: McpProtocolOp;
  params?: unknown;
  rawFrame?: string;
  rawTimeoutMs?: number;
  framing?: McpFramingMode;
  protocolVersion?: string;
  clientInfo?: { name: string; version: string };
  [key: string]: unknown;
}

export interface InvariantExpected {
  exitCode?: number | number[];
  stdoutExact?: string | null;
  stdoutContains?: string[];
  stdoutNotContains?: string[];
  stdoutRegex?: string[];
  stderrExact?: string | null;
  stderrContains?: string[];
  stderrNonEmpty?: boolean;
  goldenStdout?: string | null;
  referenceOutputHash?: string;
  normalize?: NormalizeMode[];
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths?: JsonPathAssertion[];
  status?: number | number[];
  maxLatencyMs?: number;
  maxP50Ms?: number;
  maxP95Ms?: number;
  maxP99Ms?: number;
  maxMeanMs?: number;
  maxDurationMs?: number;
  maxBytes?: number;
  minBytes?: number;
  maxErrorRate?: number;
  minEvents?: number;
  maxEvents?: number;
  forbidMalformedEvents?: boolean;
  ignoreEmptyKeepalives?: boolean;
  terminalEvent?: StreamEventExpectation;
  orderedEvents?: StreamEventExpectation[];
  closeCode?: number;
  bodyExact?: string;
  bodyContains?: string | string[];
  headers?: Record<string, string>;
  titleContains?: string;
  landmarks?: WebLandmark[];
  boundingBoxes?: WebBoundingBox[];
  finalUrlIncludes?: string;
  visibleText?: string[];
  hiddenText?: string[];
  domAssertions?: WebDomAssertion[];
  storageAssertions?: WebStorageAssertion[];
  dialogs?: string[];
  networkCalls?: WebNetworkExpectation[];
  noConsoleErrors?: boolean;
  noUncaughtExceptions?: boolean;
  dimensions?: ImageDimensionsExpected;
  nonBlank?: boolean;
  palette?: PaletteEntry[];
  regions?: LayoutRegion[];
  typographyHierarchy?: TypographyBand[];
  referenceHash?: string | null;
  durationMs?: number;
  states?: VideoStateExpected[];
  transitions?: VideoTransitionExpected[];
  filesPresent?: string[];
  exports?: RepoExportEntry[];
  assertions?: unknown[];
  fsEffects?: FsEffectEntry[];
  interactiveLandmarks?: WebInteractiveLandmark[];
  noPageErrors?: boolean;
  noServerErrors?: boolean;
  wcagLevel?: WcagLevel;
  responsiveViewports?: Array<{ name: string; width: number; height: number }>;
  requireViewBox?: boolean;
  requireAccessibleName?: boolean;
  minElements?: number;
  requiredIds?: string[];
  packageInstalled?: boolean;
  activityLaunched?: boolean;
  processAlive?: boolean;
  noFatalCrash?: boolean;
  uiTexts?: string[];
  uiResourceIds?: string[];
  requireCleanStdout?: boolean;
  protocolVersion?: string | string[];
  capabilities?: string[];
  serverInfo?: { name?: string; version?: string };
  tools?: McpToolExpectation[];
  exactToolNames?: string[];
  resources?: McpResourceExpectation[];
  exactResourceUris?: string[];
  prompts?: McpPromptExpectation[];
  exactPromptNames?: string[];
  expectRpcError?: boolean;
  rpcErrorCode?: number | number[];
  expectToolIsError?: boolean;
  allowToolOrRpcError?: boolean;
  textExact?: string;
  textContains?: string[];
  mustSurviveAfter?: boolean;
  allowSilentDrop?: boolean;
  [key: string]: unknown;
}

export interface InvariantTolerance {
  minSSIM?: number;
  maxPixelDiffRatio?: number;
  colorDelta?: number;
  minLayoutIoU?: number;
  minPaletteSimilarity?: number;
  stateMatchFloor?: number;
  minKeyframeSSIM?: number;
  maxHammingDistance?: number;
  minMotionRegionIoU?: number;
  [key: string]: unknown;
}

export interface Invariant {
  id: string;
  domain: Domain;
  type: InvariantType;
  severity: InvariantSeverity;
  description: string;
  tags: string[];
  sourceId?: string;
  holdout?: boolean;
  holdoutHint?: string;
  input: InvariantInput;
  expected: InvariantExpected;
  tolerance: InvariantTolerance;
}

export type SliceStatus = "pending" | "in_progress" | "passed" | "failed" | "skipped";

export interface ContractSlice {
  id: string;
  title: string;
  description?: string;
  invariantIds: string[];
  dependsOn?: string[];
  status: SliceStatus;
  lastVerifiedAt?: string;
  lastScore?: number;
  notes?: string;
}

export interface SliceSummaryItem {
  id: string;
  title: string;
  status: SliceStatus;
  invariantCount: number;
  dependsOn: string[];
  lastVerifiedAt?: string;
  lastScore?: number;
}

export interface SliceSummary {
  total: number;
  passed: number;
  failed: number;
  inProgress: number;
  pending: number;
  skipped: number;
  completionRatio: number;
  nextSlice: string | null;
  slices: SliceSummaryItem[];
}

export interface ContractV02 {
  schemaVersion: string;
  createdAt: string;
  generator: ContractGenerator;
  target: ContractTarget;
  artifacts: ContractArtifacts;
  thresholds: ParityThresholds;
  invariants: Invariant[];
  slices?: ContractSlice[];
  fixtures?: ContractFixtures;
}

export interface InvariantResult {
  id: string;
  type: InvariantType | string;
  severity: InvariantSeverity;
  status: InvariantStatus;
  score: number;
  failures?: string[];
  reason?: string;
  diff?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  diagnostic?: Diagnostic;
  durationMs?: number;
  repro?: string;
}

export interface OracleInvariantOutcome {
  status: InvariantStatus;
  score: number;
  failures?: string[];
  reason?: string;
  diff?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  diagnostic?: Diagnostic;
}

export interface ParityReport {
  schemaVersion: string;
  timestamp: string;
  passed: number;
  total: number;
  parity: number;
  compositeScore: number;
  hard: {
    passed: number;
    failed: number;
    skipped: number;
    evaluated: number;
    total: number;
    parity: number;
  };
  soft: {
    passed: number;
    warned: number;
    failed: number;
    skipped: number;
    evaluated: number;
    total: number;
    meanScore: number;
    parity: number;
  };
  gate: {
    passed: boolean;
    status: GateStatus;
    exitCode: number;
    reasons: string[];
  };
  nextAction: NextAction;
  antiCheat?: AntiCheatReport;
  fixtureSummary?: FixtureRunSummary;
  results: InvariantResult[];
}

export interface CliProbeSpec {
  name?: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string | undefined>;
  expected?: InvariantExpected;
  holdout?: boolean;
  holdoutHint?: string;
}

export type McpProbeSpec =
  | {
      name?: string;
      op?: McpProtocolOp;
      method: string;
      params?: unknown;
      expected?: InvariantExpected;
      holdout?: boolean;
      holdoutHint?: string;
    }
  | {
      name?: string;
      op: "raw";
      rawFrame: string;
      expected?: InvariantExpected;
      holdout?: boolean;
      holdoutHint?: string;
    };

export type ProbeSpec = CliProbeSpec | McpProbeSpec;

export interface McpClientOptions {
  command: CommandSpec;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  framing?: McpFramingMode;
  protocolVersion?: string;
  clientInfo?: { name: string; version: string };
  platform?: NodeJS.Platform;
}

export interface McpStdoutHygiene {
  clean: boolean;
  garbageLines: number;
  garbageBytes: number;
  samples: string[];
  prototypePollutionAttempted: boolean;
}

export interface McpJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: McpJsonRpcError;
}

export interface McpRpcResponse {
  id: string | number;
  result?: unknown;
  error?: McpJsonRpcError;
  durationMs: number;
}

export interface McpRawFrameResult {
  response?: McpJsonRpcResponse;
  error?: McpJsonRpcError;
  result?: unknown;
  closedEarly: boolean;
  timedOut: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: Record<string, unknown>;
}

export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDescriptor {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  raw: unknown;
  durationMs: number;
}

export interface McpPingResult {
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: McpJsonRpcError;
}

export interface McpListToolsResult {
  supported: boolean;
  tools: McpToolDescriptor[];
  pages: number;
  truncated: boolean;
  durationMs: number;
}

export interface McpListResourcesResult {
  supported: boolean;
  resources: McpResourceDescriptor[];
  pages: number;
  truncated: boolean;
  durationMs: number;
}

export interface McpListPromptsResult {
  supported: boolean;
  prompts: McpPromptDescriptor[];
  pages: number;
  truncated: boolean;
  durationMs: number;
}

export interface McpClient {
  readonly framing: McpFramingMode;
  readonly detectedFraming: "ndjson" | "content-length" | null;
  readonly pid: number | undefined;
  initialize(params?: {
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    clientInfo?: { name: string; version: string };
    timeoutMs?: number;
  }): Promise<McpInitializeResult>;
  ping(opts?: { timeoutMs?: number }): Promise<McpPingResult>;
  listTools(opts?: { timeoutMs?: number }): Promise<McpListToolsResult>;
  listResources(opts?: { timeoutMs?: number }): Promise<McpListResourcesResult>;
  listPrompts(opts?: { timeoutMs?: number }): Promise<McpListPromptsResult>;
  callTool(name: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<McpRpcResponse>;
  readResource(uri: string, opts?: { timeoutMs?: number }): Promise<McpRpcResponse>;
  getPrompt(name: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<McpRpcResponse>;
  request(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<McpRpcResponse>;
  sendRawFrame(rawText: string, opts?: { timeoutMs?: number }): Promise<McpRawFrameResult>;
  getStdoutHygiene(): McpStdoutHygiene;
  getStderrTail(): string;
  close(): Promise<void>;
}

export type McpClientFactory = (options: McpClientOptions) => Promise<McpClient> | McpClient;

export interface WebRouteOption {
  path?: string;
  viewport?: Viewport;
  waitUntil?: string;
  id?: string;
  titleContains?: string;
}

export interface WebFlowOption {
  id?: string;
  description?: string;
  startPath?: string;
  path?: string;
  viewport?: Viewport;
  steps?: WebFlowStep[];
  expected?: InvariantExpected;
}

export interface ApiEndpointOption {
  id?: string;
  method?: string;
  path?: string;
  url?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  expectedStatus?: number | number[];
  jsonSchema?: JsonSchema;
  jsonPaths?: JsonPathAssertion[];
  format?: "sse" | "ndjson" | "auto";
  maxEvents?: number;
  timeoutMs?: number;
}

export interface IngestOptions {
  domain?: IngestDomain | string;
  source?: string;
  sourceArgv?: string[];
  name?: string;
  cwd?: string;
  probes?: Array<string | string[] | ProbeSpec> | string | ProbeSpec;
  holdoutProbes?: Array<string | string[] | ProbeSpec> | string | ProbeSpec;
  noDefaultProbes?: boolean;
  allowDegraded?: boolean;
  device?: string;
  routes?: Array<string | WebRouteOption>;
  flow?: WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | null;
  endpoints?: Array<string | ApiEndpointOption> | null;
  endpointsFile?: string;
  baseUrl?: string;
  includeMutating?: boolean;
  offline?: boolean;
  sceneThreshold?: number;
  maxFrames?: number;
  defaults?: Record<string, unknown>;
  forceManifest?: boolean;
  force?: boolean;
  noSpec?: boolean;
  crawlDepth?: number;
  holdoutRoutes?: string[];
  crop?: string;
  env?: Record<string, string>;
  vars?: Record<string, string>;
  fsDiff?: boolean;
  headers?: Record<string, string>;
  storageState?: string;
  fromCommands?: string;
  fromHar?: string;
  fromTests?: string;
}

export interface IngestResult {
  domain: Domain;
  sources: ContractSource[];
  artifacts: ContractArtifacts;
  invariants: Invariant[];
  warnings: Diagnostic[];
  specPath?: string;
}

export interface HttpResponseObservation {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
}

export interface FetchRouteObservation {
  status: number;
  title: string;
  landmarks: WebLandmark[];
  html: string;
  headers?: Record<string, string>;
}

export interface PlaywrightResponseLike {
  url(): string;
  status(): number;
  request(): { method(): string };
  headers(): Record<string, string>;
}

export interface PlaywrightConsoleMessageLike {
  type(): string;
  text(): string;
}

export interface PlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  title(): Promise<string>;
  $$eval<R>(selector: string, pageFunction: (elements: Element[]) => R): Promise<R>;
  $eval<R>(selector: string, pageFunction: (element: Element) => R): Promise<R>;
  screenshot(options?: { path?: string; fullPage?: boolean }): Promise<Buffer>;
  close?(): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  selectOption(selector: string, value: unknown): Promise<unknown>;
  waitForFunction?<Arg>(
    pageFunction: (arg: Arg) => unknown,
    arg: Arg,
    options?: { timeout?: number }
  ): Promise<unknown>;
  waitForTimeout?(timeout: number): Promise<void>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  waitForLoadState?(state?: "load" | "domcontentloaded" | "networkidle", options?: { timeout?: number }): Promise<void>;
  setExtraHTTPHeaders?(headers: Record<string, string>): Promise<void>;
  setViewportSize?(viewport: Viewport): Promise<void>;
  content?(): Promise<string>;
  url?(): string;
  evaluate<R>(pageFunction: () => R): Promise<R>;
  on?(event: "response", listener: (res: PlaywrightResponseLike) => void): void;
  on?(event: "console", listener: (msg: PlaywrightConsoleMessageLike) => void): void;
  on?(event: "pageerror", listener: (err: Error) => void): void;
  __networkCalls?: Array<{ method: string; pathPattern: string; status: number; contentType?: string }>;
  __consoleErrors?: string[];
  __pageErrors?: string[];
}

export interface PlaywrightLaunchOptions {
  headless?: boolean;
  executablePath?: string;
  args?: string[];
}

export interface PlaywrightContextOptions {
  viewport?: Viewport;
  extraHTTPHeaders?: Record<string, string>;
  storageState?: string;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newPage(options?: PlaywrightContextOptions): Promise<PlaywrightPageLike>;
  newContext?(options?: PlaywrightContextOptions): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightLike {
  version?: string;
  chromium: {
    launch(options?: PlaywrightLaunchOptions): Promise<PlaywrightBrowserLike>;
  };
}

export interface SharpPipelineLike {
  ensureAlpha(): SharpPipelineLike;
  raw(): SharpPipelineLike;
  toBuffer(options: { resolveWithObject: true }): Promise<{
    data: Buffer | Uint8Array;
    info: { width: number; height: number };
  }>;
}

export type SharpLike = (input: Buffer) => SharpPipelineLike;

export interface IngestDeps {
  tmpDir?: string;
  timeoutMs?: number;
  sharp?: SharpLike | null;
  playwright?: PlaywrightLike | null;
  ffmpegAdapter?: FfmpegAdapter | null;
  adbExec?: AdbExecFn;
  mcpClientFactory?: McpClientFactory;
  fetchRoute?: (
    url: string,
    viewport?: Viewport,
    timeoutMs?: number,
    headers?: Record<string, string>
  ) => Promise<FetchRouteObservation>;
  fetchJson?: (
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number }
  ) => Promise<HttpResponseObservation>;
}

export type IngestorFn = (options?: IngestOptions, deps?: IngestDeps) => Promise<IngestResult>;

export interface VerifyOptions {
  target?: string;
  targetArgv?: string[];
  device?: string;
  strict?: boolean;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  pluginRegistry?: PluginRegistry;
  invariantIds?: string[];
  sliceIds?: string[];
  cwd?: string;
  revealHoldouts?: boolean;
  useCache?: boolean;
  fsDiff?: boolean;
}

export interface OracleContext {
  target?: string;
  /** Optional argv array for shell-free command spawning (e.g. from .vibecode/config.json). */
  targetArgv?: string[];
  /** Optional Android ADB device serial override (--device <serial>). */
  device?: string;
  /** Optional per-domain target overrides (e.g. { web: "http://localhost:3000", cli: "./bin/app" }). */
  targets?: TargetMap;
  /** Runtime workflow variables (secrets); never cached, always redacted from outputs. */
  vars?: Record<string, string>;
  cwd?: string;
  contract?: ContractV02;
  artifactsDir?: string;
  cacheDir?: string;
  strict?: boolean;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  pluginRegistry?: PluginRegistry;
  invariantIds?: string[];
  viewport?: Viewport;
  currentInvariantId?: string;
  runtimeCache?: Record<string, unknown>;
  revealHoldouts?: boolean;
  useCache?: boolean;
  fsDiff?: boolean;
  headers?: Record<string, string>;
  storageState?: string;
  skipFixtures?: boolean;
  allowFixtureCommands?: boolean;
  /** Skip loading pre-existing workspace/vault holdouts while still verifying & redacting contract-inline holdouts. */
  skipWorkspaceHoldouts?: boolean;
}

export interface VerifyDeps {
  sharp?: SharpLike | null;
  playwright?: PlaywrightLike | null;
  ffmpegAdapter?: FfmpegAdapter | null;
  adbExec?: AdbExecFn;
  mcpClientFactory?: McpClientFactory;
  fetchImpl?: typeof fetch;
  fetchRoute?: (
    url: string,
    timeoutMs?: number,
    headers?: Record<string, string>
  ) => Promise<FetchRouteObservation>;
  fetchWithTimeout?: (
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number }
  ) => Promise<HttpResponseObservation>;
  /** Internal per-verifyContract shared browser lease (avoids launching Chrome per invariant). */
  getSharedBrowser?: (pw: PlaywrightLike, featureName?: string) => Promise<PlaywrightBrowserLike>;
  /** Internal per-verifyContract MCP client pool for stateless/read-only invariants. */
  getPooledMcpClient?: (key: string, create: () => Promise<McpClient>) => Promise<McpClient>;
  dropPooledMcpClient?: (key: string) => Promise<void>;
}

export type OracleFn = (
  invariant: Invariant,
  ctx: OracleContext,
  deps?: VerifyDeps
) => Promise<OracleInvariantOutcome>;

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult<T = unknown> {
  content: McpTextContent[];
  structuredContent?: T;
  isError?: boolean;
}

export interface McpServerDeps {
  probeAdapters?: () => Promise<AdapterProbeResults>;
  ingestDeps?: IngestDeps;
  verifyDeps?: VerifyDeps;
}

export interface McpServerOptions {
  cwd?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  deps?: McpServerDeps;
}

export interface McpServerInstance {
  start(): void;
  handleMessage(msg: unknown): Promise<unknown>;
  rootDir: string;
}

export type SetupScope = "project" | "global";

export interface SetupOptions {
  clients?: string | string[];
  scope?: SetupScope | string;
  local?: boolean;
  dryRun?: boolean;
  update?: boolean;
  cwd?: string;
  homeDir?: string;
  antigravityDir?: string;
}

export interface SetupChange {
  client: string;
  kind: "mcp" | "skill";
  path: string;
  action: "create" | "update" | "unchanged";
}

export interface SetupWarning {
  code: string;
  message: string;
  client: string;
  supported: string[];
}

export interface SetupReport {
  ok: boolean;
  dryRun: boolean;
  update?: boolean;
  scope: SetupScope;
  local: boolean;
  clients: string[];
  server: { command: string; args: string[] };
  skillSource: string;
  summary: {
    created: number;
    updated: number;
    unchanged: number;
    written: number;
    warnings: number;
  };
  changes: SetupChange[];
  written: string[];
  warnings: SetupWarning[];
}
