import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
import { isSensitiveHeader, isSensitiveQueryParam, redactHeaders } from "./trace.js";
import type {
  Diagnostic,
  Domain,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  InvariantSeverity,
  InvariantTolerance,
  InvariantType,
  JsonSchema,
  WebFlowStep
} from "../core/types.js";

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" && v.trim() ? v : fallback;
}

function loadJson(filePath: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    throw new VibecodeError("TARGET_MISSING", `Bridge file not found: ${filePath}`, { details: errorMessage(err) });
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  try {
    return JSON.parse(raw);
  } catch (err: unknown) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Invalid JSON in bridge file: ${errorMessage(err)}`);
  }
}

function slugify(text: unknown, fallback = "item"): string {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base: unknown, used: Set<string>): string {
  let id = slugify(base, "inv");
  if (!id.startsWith("inv-")) id = `inv-${id}`;
  if (!used.has(id)) { used.add(id); return id; }
  let n = 2;
  while (used.has(`${id}-${n}`)) n++;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function normalizeSeverity(v: unknown): InvariantSeverity {
  return v === "soft" ? "soft" : "hard";
}

function normalizeTags(tags: unknown, extra: string[] = []): string[] {
  const out: string[] = [];
  for (const t of [...extra, ...(Array.isArray(tags) ? tags : [])]) {
    if (typeof t === "string" && t.trim() && !out.includes(t)) out.push(t.trim());
  }
  return out.length ? out : extra.length ? extra : ["bridge"];
}

function pushWarning(warnings: Diagnostic[], code: string, message: string, details?: unknown): void {
  warnings.push({ code, message, ...(details !== undefined ? { details } : {}) });
}

function finalizeInvariant(
  raw: unknown,
  { kind, fallbackDomain, index, usedIds }: { kind: string; fallbackDomain: string; index: number; usedIds: Set<string>; warnings: Diagnostic[] }
): Invariant {
  if (!isObject(raw)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge invariant at index ${index} must be an object`);
  }
  const domain = str(raw.domain, fallbackDomain || "cli");
  const type = str(raw.type, domain === "cli" ? "command" : domain === "api" ? "http" : domain === "web" ? "web_route" : "command");
  const idBase = str(raw.id) || `inv-${kind}-${type}-${index + 1}`;
  const inv: Invariant = {
    id: uniqueId(idBase, usedIds),
    domain: domain as Domain,
    type: type as InvariantType,
    severity: normalizeSeverity(raw.severity),
    description: str(raw.description, `Imported ${kind} ${type} invariant ${index + 1}`),
    tags: normalizeTags(raw.tags, ["bridge", kind]),
    sourceId: str(raw.sourceId, "src-1"),
    input: isObject(raw.input) ? (raw.input as InvariantInput) : {},
    expected: isObject(raw.expected) ? (raw.expected as InvariantExpected) : {},
    tolerance: isObject(raw.tolerance) ? (raw.tolerance as InvariantTolerance) : {}
  };
  return inv;
}

function validateInvariantsOrThrow(invariants: Invariant[], kind: string): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: { name: kind, domains: ["cli"], sources: [{ id: "src-1", kind, ref: kind }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  };
  const res = validateContract(contract);
  if (!res.ok) {
    const err = res.errors[0];
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge produced invalid invariant: ${err.path} ${err.message}`, { details: res.errors });
  }
}

function extractArtifactFiles(doc: Record<string, unknown>): Record<string, string> {
  const files: Record<string, string> = {};
  if (isObject(doc.artifacts) && isObject(doc.artifacts.files)) {
    for (const [k, v] of Object.entries(doc.artifacts.files)) {
      if (typeof v === "string") files[k] = v;
    }
  }
  return files;
}

function normalizePassThroughContract(doc: Record<string, unknown>, kind: string, warnings: Diagnostic[]): IngestResult {
  const contractDoc = isObject(doc.contract) ? doc.contract : doc;
  const rawInvs = asArray(contractDoc.invariants);
  if (rawInvs.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file contains no invariants`);
  }
  const usedIds = new Set<string>();
  const invariants = rawInvs.map((inv, i) =>
    finalizeInvariant(inv, {
      kind,
      fallbackDomain: (isObject(inv) && typeof inv.domain === "string" ? inv.domain : "") || "cli",
      index: i,
      usedIds,
      warnings
    })
  );
  validateInvariantsOrThrow(invariants, kind);
  return {
    domain: invariants[0]?.domain || "cli",
    sources: [{ id: "src-1", kind, ref: "inline", meta: { bridge: kind } }],
    artifacts: { root: ".vibecode/artifacts", files: extractArtifactFiles(contractDoc) },
    invariants,
    warnings
  };
}

function looksLikeContractDoc(doc: unknown): boolean {
  return isObject(doc) && (Array.isArray(doc.invariants) || isObject(doc.contract));
}

function firstObject(doc: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> | null {
  for (const k of keys) {
    if (isObject(doc[k])) return doc[k];
    if (Array.isArray(doc[k])) return { [k]: doc[k] };
  }
  return null;
}

function getReaPayload(doc: Record<string, unknown>): Record<string, unknown> | null {
  if (!isObject(doc)) return null;
  const nested = firstObject(doc, ["analysis", "spec", "manifest", "report", "rea", "output"]);
  const base = nested ? { ...nested, ...doc, ...nested } : doc;
  return base;
}

function getCliAnythingPayload(doc: Record<string, unknown>): Record<string, unknown> | null {
  if (!isObject(doc)) return null;
  const nested = firstObject(doc, ["cli_anything", "cliAnything", "harness", "spec", "manifest", "report", "analysis"]);
  const base = nested ? { ...nested, ...doc, ...nested } : doc;
  return base;
}

function coerceStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "string" && v.trim()) return [v];
  return [];
}

function convertReaRoutes(items: unknown[], usedIds: Set<string>, warnings: Diagnostic[]): Invariant[] {
  const out: Invariant[] = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.routes[${i}] is not an object; skipped`); return; }
    const p = str(item.path, str(item.url, str(item.route, "")));
    if (!p) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.routes[${i}] missing path; skipped`); return; }
    const pathVal = p.startsWith("/") ? p : `/${p}`;
    const expected: InvariantExpected = isObject(item.expected) ? { ...(item.expected as InvariantExpected) } : {};
    if (item.status !== undefined && expected.status === undefined) expected.status = item.status as number | number[];
    if (item.title !== undefined && expected.titleContains === undefined) expected.titleContains = String(item.title);
    if (item.titleContains !== undefined && expected.titleContains === undefined) expected.titleContains = String(item.titleContains);
    if (Array.isArray(item.landmarks) && expected.landmarks === undefined) expected.landmarks = item.landmarks as InvariantExpected["landmarks"];
    if (Array.isArray(item.boundingBoxes) && expected.boundingBoxes === undefined) expected.boundingBoxes = item.boundingBoxes as InvariantExpected["boundingBoxes"];
    if (expected.status === undefined) expected.status = 200;
    const inv: Invariant = {
      id: uniqueId(str(item.id, `inv-rea-route-${slugify(pathVal)}`), usedIds),
      domain: "web",
      type: "web_route",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA route ${pathVal}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "web", "route"]),
      sourceId: str(item.sourceId, "src-1"),
      input: { path: pathVal, ...(isObject(item.input) ? (item.input as InvariantInput) : {}) },
      expected,
      tolerance: isObject(item.tolerance) ? (item.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaFlows(items: unknown[], usedIds: Set<string>, warnings: Diagnostic[]): Invariant[] {
  const out: Invariant[] = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.flows[${i}] is not an object; skipped`); return; }
    const startPath = str(item.startPath, str(item.start_path, str(item.path, "/")));
    const steps = Array.isArray(item.steps) ? (item.steps as WebFlowStep[]) : [];
    const expected: InvariantExpected = isObject(item.expected) ? { ...(item.expected as InvariantExpected) } : {};
    if (Array.isArray(item.assertions) && expected.assertions === undefined) expected.assertions = item.assertions;
    if (Array.isArray(item.networkCalls) && expected.networkCalls === undefined) expected.networkCalls = item.networkCalls as InvariantExpected["networkCalls"];
    if (Array.isArray(item.network_calls) && expected.networkCalls === undefined) expected.networkCalls = item.network_calls as InvariantExpected["networkCalls"];
    const inv: Invariant = {
      id: uniqueId(str(item.id, `inv-rea-flow-${slugify(item.name || startPath)}`), usedIds),
      domain: "web",
      type: "web_flow",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA flow ${str(item.name, startPath)}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "web", "flow"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        startPath: startPath.startsWith("/") ? startPath : `/${startPath}`,
        steps,
        ...(isObject(item.input) ? (item.input as InvariantInput) : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? (item.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaEndpoints(items: unknown[], usedIds: Set<string>, warnings: Diagnostic[]): Invariant[] {
  const out: Invariant[] = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.endpoints[${i}] is not an object; skipped`); return; }
    const method = str(item.method, "GET").toUpperCase();
    const p = str(item.path, str(item.url, ""));
    if (!p) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.endpoints[${i}] missing path; skipped`); return; }
    const pathVal = p.startsWith("/") ? p : `/${p}`;
    const expected: InvariantExpected = isObject(item.expected) ? { ...(item.expected as InvariantExpected) } : {};
    if (item.status !== undefined && expected.status === undefined) expected.status = item.status as number | number[];
    if (item.jsonSchema !== undefined && expected.jsonSchema === undefined) expected.jsonSchema = item.jsonSchema as InvariantExpected["jsonSchema"];
    if (item.jsonSubset !== undefined && expected.jsonSubset === undefined) expected.jsonSubset = item.jsonSubset;
    if (item.jsonPaths !== undefined && expected.jsonPaths === undefined) expected.jsonPaths = item.jsonPaths as InvariantExpected["jsonPaths"];
    if (expected.status === undefined) expected.status = 200;
    const inv: Invariant = {
      id: uniqueId(str(item.id, `inv-rea-http-${method.toLowerCase()}-${slugify(pathVal)}`), usedIds),
      domain: "api",
      type: "http",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA endpoint ${method} ${pathVal}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "api", "http"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        method,
        path: pathVal,
        ...(isObject(item.headers) ? { headers: item.headers as Record<string, string> } : {}),
        ...(isObject(item.query) ? { query: item.query as Record<string, string | number | boolean> } : {}),
        ...(item.body !== undefined ? { body: item.body } : {}),
        ...(isObject(item.input) ? (item.input as InvariantInput) : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? (item.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function copyExpectedAliases(
  source: Record<string, unknown>,
  expected: InvariantExpected,
  mapping: ReadonlyArray<readonly [string, keyof InvariantExpected]>
): void {
  const target = expected as Record<string, unknown>;
  for (const [from, to] of mapping) {
    if (source[from] !== undefined && target[to] === undefined) {
      target[to] = source[from];
    }
  }
}

function convertReaCommands(items: unknown[], usedIds: Set<string>, warnings: Diagnostic[]): Invariant[] {
  const out: Invariant[] = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.commands[${i}] is not an object; skipped`); return; }
    const args = coerceStringArray(item.args ?? item.argv ?? item.command);
    const expected: InvariantExpected = isObject(item.expected) ? { ...(item.expected as InvariantExpected) } : {};
    copyExpectedAliases(item, expected, [
      ["exitCode", "exitCode"], ["exit_code", "exitCode"],
      ["stdoutContains", "stdoutContains"], ["stdout_contains", "stdoutContains"],
      ["stderrContains", "stderrContains"], ["stderr_contains", "stderrContains"],
      ["goldenStdout", "goldenStdout"], ["golden_stdout", "goldenStdout"],
      ["jsonSchema", "jsonSchema"], ["json_schema", "jsonSchema"],
      ["jsonPaths", "jsonPaths"], ["json_paths", "jsonPaths"]
    ]);
    const inv: Invariant = {
      id: uniqueId(str(item.id, `inv-rea-cli-${slugify(args.join("-") || item.name || i + 1)}`), usedIds),
      domain: "cli",
      type: "command",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA command ${args.join(" ") || "(no args)"}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "cli", "command"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        args,
        ...(item.stdin !== undefined ? { stdin: item.stdin as string | null } : {}),
        ...(isObject(item.env) ? { env: item.env as Record<string, string | undefined> } : {}),
        ...(isObject(item.input) ? (item.input as InvariantInput) : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? (item.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaScreens(items: unknown[], usedIds: Set<string>, warnings: Diagnostic[]): Invariant[] {
  const out: Invariant[] = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.screens[${i}] is not an object; skipped`); return; }
    const ref = str(item.referenceArtifact, str(item.reference_artifact, str(item.reference, "")));
    const dims = item.dimensions || item.size;
    const hasDims = isObject(dims) && Number.isFinite(Number(dims.width)) && Number.isFinite(Number(dims.height));
    if (!ref || !hasDims) {
      pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.screens[${i}] missing referenceArtifact/dimensions; skipped`, { id: item.id, referenceArtifact: ref || null });
      return;
    }
    const expected: InvariantExpected = isObject(item.expected) ? { ...(item.expected as InvariantExpected) } : {};
    const inv: Invariant = {
      id: uniqueId(str(item.id, `inv-rea-screen-${slugify(item.name || i + 1)}`), usedIds),
      domain: "image",
      type: str(item.type, "image_layout") as InvariantType,
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA screen ${str(item.name, String(i + 1))}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "image"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        referenceArtifact: ref,
        dimensions: { width: Number(dims.width), height: Number(dims.height) },
        ...(isObject(item.input) ? (item.input as InvariantInput) : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? (item.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaManifest(doc: Record<string, unknown>, kind: string, warnings: Diagnostic[]): IngestResult {
  const payload = getReaPayload(doc) || doc;
  const routes = asArray(payload.routes || payload.pages);
  const flows = asArray(payload.flows || payload.interactions);
  const endpoints = asArray(payload.endpoints || payload.api || payload.apis);
  const commands = asArray(payload.commands || payload.cli || payload.cliCommands);
  const screens = asArray(payload.screens || payload.images);
  const usedIds = new Set<string>();
  const invariants = [
    ...convertReaRoutes(routes, usedIds, warnings),
    ...convertReaFlows(flows, usedIds, warnings),
    ...convertReaEndpoints(endpoints, usedIds, warnings),
    ...convertReaCommands(commands, usedIds, warnings),
    ...convertReaScreens(screens, usedIds, warnings)
  ];

  if (invariants.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "rea bridge file contains no convertible invariants", {
      details: { keys: isObject(payload) ? Object.keys(payload) : [] }
    });
  }
  validateInvariantsOrThrow(invariants, kind);
  return {
    domain: invariants[0]?.domain || "cli",
    sources: [{ id: "src-1", kind, ref: "inline", meta: { bridge: kind, format: "rea-manifest" } }],
    artifacts: { root: ".vibecode/artifacts", files: extractArtifactFiles(payload) },
    invariants,
    warnings
  };
}

function extractCliAnythingCommands(payload: Record<string, unknown>): unknown[] {
  if (Array.isArray(payload?.commands)) return payload.commands;
  if (Array.isArray(payload?.subcommands)) return payload.subcommands;
  if (isObject(payload?.cli) && Array.isArray(payload.cli.commands)) return payload.cli.commands;
  if (isObject(payload?.cli) && Array.isArray(payload.cli.subcommands)) return payload.cli.subcommands;
  if (Array.isArray(payload?.commandTree)) return payload.commandTree;
  return [];
}

function convertCliAnythingTestCases(
  testCases: unknown[],
  { baseArgs, usedIds, warnings, commandName }: { baseArgs: string[]; usedIds: Set<string>; warnings: Diagnostic[]; commandName: string }
): Invariant[] {
  const out: Invariant[] = [];
  testCases.forEach((tc, i) => {
    if (!isObject(tc)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `cli-anything test case ${commandName}[${i}] not an object; skipped`); return; }
    const tcArgs = coerceStringArray(tc.args ?? tc.argv ?? tc.command);
    const args = [...baseArgs, ...tcArgs];
    const expected: InvariantExpected = isObject(tc.expected) ? { ...(tc.expected as InvariantExpected) } : {};
    copyExpectedAliases(tc, expected, [
      ["exit_code", "exitCode"], ["exitCode", "exitCode"],
      ["stdout_contains", "stdoutContains"], ["stdoutContains", "stdoutContains"],
      ["stderr_contains", "stderrContains"], ["stderrContains", "stderrContains"],
      ["golden_stdout", "goldenStdout"], ["goldenStdout", "goldenStdout"],
      ["json_schema", "jsonSchema"], ["jsonSchema", "jsonSchema"],
      ["json_paths", "jsonPaths"], ["jsonPaths", "jsonPaths"],
      ["stdout_regex", "stdoutRegex"], ["stdoutRegex", "stdoutRegex"]
    ]);
    const inv: Invariant = {
      id: uniqueId(str(tc.id, `inv-cli-anything-${slugify([...baseArgs, tc.name || i + 1].join("-"))}`), usedIds),
      domain: "cli",
      type: "command",
      severity: normalizeSeverity(tc.severity),
      description: str(tc.description, `CLI-Anything ${commandName} ${args.join(" ") || "(no args)"}`),
      tags: normalizeTags(tc.tags, ["bridge", "cli-anything", "cli", "command"]),
      sourceId: str(tc.sourceId, "src-1"),
      input: {
        args,
        ...(tc.stdin !== undefined ? { stdin: tc.stdin as string | null } : {}),
        ...(isObject(tc.env) ? { env: tc.env as Record<string, string | undefined> } : {}),
        ...(isObject(tc.input) ? { input: tc.input } : {})
      },
      expected,
      tolerance: isObject(tc.tolerance) ? (tc.tolerance as InvariantTolerance) : {}
    };
    out.push(inv);
  });
  return out;
}

function walkCliAnythingCommands(
  commands: unknown[],
  prefixArgs: string[],
  usedIds: Set<string>,
  warnings: Diagnostic[],
  out: Invariant[],
  parentName = "root"
): void {
  commands.forEach((cmd, i) => {
    if (!isObject(cmd)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `cli-anything command ${parentName}[${i}] not an object; skipped`); return; }
    const name = str(cmd.name, str(cmd.command, ""));
    const cmdArgs = coerceStringArray(cmd.args ?? cmd.argv);
    const ownArgs = name ? [...prefixArgs, name, ...cmdArgs] : [...prefixArgs, ...cmdArgs];
    const commandLabel = ownArgs.join(" ") || name || `command-${i + 1}`;

    const tests = asArray(cmd.test_cases || cmd.tests || cmd.probes || cmd.examples || cmd.cases);
    if (tests.length > 0) {
      out.push(...convertCliAnythingTestCases(tests, { baseArgs: ownArgs, usedIds, warnings, commandName: commandLabel }));
    } else if (name || cmdArgs.length || cmd.expected || cmd.exit_code !== undefined || cmd.exitCode !== undefined) {
      // Treat command itself as a probe if it carries expectation-ish fields
      const hasExpectation = cmd.expected !== undefined || cmd.exit_code !== undefined || cmd.exitCode !== undefined || cmd.stdout_contains !== undefined || cmd.stdoutContains !== undefined;
      if (hasExpectation) {
        out.push(...convertCliAnythingTestCases([{ ...cmd, args: cmdArgs }], { baseArgs: prefixArgs.concat(name ? [name] : []), usedIds, warnings, commandName: commandLabel }));
      }
    }

    const children = asArray(cmd.subcommands || cmd.commands || cmd.children);
    if (children.length > 0) walkCliAnythingCommands(children, ownArgs, usedIds, warnings, out, commandLabel);
  });
}

function convertCliAnythingManifest(doc: Record<string, unknown>, kind: string, warnings: Diagnostic[]): IngestResult {
  const payload = getCliAnythingPayload(doc) || doc;
  const commands = extractCliAnythingCommands(payload);
  const rootTests = asArray(payload.test_cases || payload.tests || payload.probes || payload.examples);
  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];

  // Root-level tests (apply to base command, no subcommand prefix beyond optional cli entrypoint)
  const entryObj = isObject(payload.entrypoint) ? payload.entrypoint : undefined;
  const cliObj = isObject(payload.cli) ? payload.cli : undefined;
  const binaryObj = isObject(payload.binary) ? payload.binary : undefined;
  const entryArgs = coerceStringArray(entryObj?.args || cliObj?.args || binaryObj?.args);
  const baseName = str(entryObj?.name, str(cliObj?.name, str(binaryObj?.name, str(payload.name, ""))));
  const basePrefix = baseName ? [baseName, ...entryArgs] : [...entryArgs];
  if (rootTests.length > 0) {
    invariants.push(...convertCliAnythingTestCases(rootTests, { baseArgs: basePrefix, usedIds, warnings, commandName: baseName || "root" }));
  }

  if (commands.length > 0) {
    walkCliAnythingCommands(commands, basePrefix, usedIds, warnings, invariants, baseName || "root");
  }

  // Fallback: some formats put command-like objects at top-level "cases"
  if (invariants.length === 0 && Array.isArray(payload.cases)) {
    invariants.push(...convertCliAnythingTestCases(payload.cases, { baseArgs: basePrefix, usedIds, warnings, commandName: baseName || "root" }));
  }

  if (invariants.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "cli-anything bridge file contains no convertible invariants", {
      details: { keys: isObject(payload) ? Object.keys(payload) : [] }
    });
  }
  validateInvariantsOrThrow(invariants, kind);
  return {
    domain: "cli",
    sources: [{ id: "src-1", kind, ref: "inline", meta: { bridge: kind, format: "cli-anything-manifest" } }],
    artifacts: { root: ".vibecode/artifacts", files: extractArtifactFiles(payload) },
    invariants,
    warnings
  };
}

async function importBridge(kind: string, filePath: string, options: IngestOptions = {}): Promise<IngestResult> {
  if (!filePath || typeof filePath !== "string") {
    throw new VibecodeError("TARGET_MISSING", `${kind} bridge requires --source <file.json>`);
  }
  const abs = path.resolve(options.cwd || process.cwd(), filePath);
  const doc = loadJson(abs);
  if (!isObject(doc)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file must contain a JSON object`);
  }

  const warnings: Diagnostic[] = [];
  let result: IngestResult;
  if (looksLikeContractDoc(doc) && !options.forceManifest) {
    try {
      result = normalizePassThroughContract(doc, kind, warnings);
    } catch (err: unknown) {
      // If it's contract-shaped but invalid as pass-through, try manifest conversion for rea/cli-anything
      if (kind === "rea") result = convertReaManifest(doc, kind, warnings);
      else if (kind === "cli-anything") result = convertCliAnythingManifest(doc, kind, warnings);
      else throw err;
    }
  } else if (kind === "rea") {
    result = convertReaManifest(doc, kind, warnings);
  } else if (kind === "cli-anything") {
    result = convertCliAnythingManifest(doc, kind, warnings);
  } else {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file must contain invariants or contract.invariants`);
  }

  result.sources[0].ref = filePath;
  result.warnings = warnings;
  return result;
}

export async function importRea(filePath: string, options: IngestOptions = {}): Promise<IngestResult> {
  return importBridge("rea", filePath, options);
}

export async function importCliAnything(filePath: string, options: IngestOptions = {}): Promise<IngestResult> {
  return importBridge("cli-anything", filePath, options);
}

const POSTMAN_MAX_DEPTH = 16;
const POSTMAN_MAX_INVARIANTS = 50;
const POSTMAN_MAX_BODY_BYTES = 128 * 1024;
const POSTMAN_MAX_JSON_SCHEMA_DEPTH = 16;
const POSTMAN_MAX_JSON_SCHEMA_KEYS = 200;
const POSTMAN_SECRET_VAR_RE =
  /(?:token|secret|pass(?:word|wd)?|api[-_]?key|apikey|auth|jwt|cookie|session|credential|private[-_]?key)/i;
const POSTMAN_VAR_RE = /\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g;
const POSTMAN_VAR_TEST_RE = /\{\{\s*([^{}\s][^{}]*?)\s*\}\}/;
const POSTMAN_SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const POSTMAN_MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

interface PostmanVariableContext {
  safeVars: Map<string, string>;
  secretVarNames: Set<string>;
}

interface ParsedPostmanUrl {
  pathname: string;
  query: Record<string, string>;
  origin: string;
}

function isPostmanItemLike(entry: unknown, depth = 0): boolean {
  if (!isObject(entry) || depth > POSTMAN_MAX_DEPTH) return false;
  if (typeof entry.request === "string" || isObject(entry.request)) return true;
  if (Array.isArray(entry.item)) {
    return entry.item.length === 0 || entry.item.some((child) => isPostmanItemLike(child, depth + 1));
  }
  return false;
}

export function isPostmanCollectionDoc(doc: unknown): doc is Record<string, unknown> {
  if (!isObject(doc)) return false;
  // Reject OpenAPI/Swagger, HAR, and vibecode/rea/cli-anything documents cleanly
  if (doc.openapi !== undefined || doc.swagger !== undefined || isObject(doc.paths)) return false;
  if (isObject(doc.log) && Array.isArray(doc.log.entries)) return false;
  if (Array.isArray(doc.invariants) || isObject(doc.contract)) return false;
  if (doc.cli_anything !== undefined || doc.cliAnything !== undefined || doc.rea !== undefined) return false;

  if (!Array.isArray(doc.item)) return false;
  if (!isObject(doc.info)) return false;

  const info = doc.info;
  if (typeof info.schema === "string") {
    const schemaLower = info.schema.toLowerCase();
    if (
      schemaLower.includes("schema.getpostman.com/json/collection") ||
      schemaLower.includes("schema.postman.com/json/collection")
    ) {
      return true;
    }
  }
  if (typeof info._postman_id === "string" && info._postman_id.trim().length > 0) {
    return true;
  }
  if (typeof info.name === "string" && info.name.trim().length > 0) {
    return doc.item.length > 0 && doc.item.some((entry) => isPostmanItemLike(entry, 0));
  }
  return false;
}

function isSecretPostmanVarName(name: string, secretVarNames: ReadonlySet<string>): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return secretVarNames.has(trimmed.toLowerCase()) || POSTMAN_SECRET_VAR_RE.test(trimmed);
}

function containsSecretVarPlaceholder(text: string, secretVarNames: ReadonlySet<string>): boolean {
  POSTMAN_VAR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = POSTMAN_VAR_RE.exec(text)) !== null) {
    if (isSecretPostmanVarName(match[1], secretVarNames)) return true;
  }
  return false;
}

function buildSafePostmanVariables(doc: Record<string, unknown>): PostmanVariableContext {
  const safeVars = new Map<string, string>();
  const secretVarNames = new Set<string>();
  for (const entry of asArray(doc.variable)) {
    if (!isObject(entry) || entry.disabled === true) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (!key) continue;
    const isSecretType = typeof entry.type === "string" && entry.type.trim().toLowerCase() === "secret";
    if (isSecretType || POSTMAN_SECRET_VAR_RE.test(key)) {
      secretVarNames.add(key.toLowerCase());
      continue;
    }
    if (entry.value !== undefined && entry.value !== null) {
      safeVars.set(key, String(entry.value));
    }
  }
  return { safeVars, secretVarNames };
}

function interpolateSafePostmanVars(text: string, vars: PostmanVariableContext): string {
  let out = text;
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    out = out.replace(POSTMAN_VAR_RE, (full, rawName: string) => {
      const name = rawName.trim();
      if (isSecretPostmanVarName(name, vars.secretVarNames)) return full;
      const val = vars.safeVars.get(name);
      if (val === undefined) return full;
      changed = true;
      return val;
    });
    if (!changed) break;
  }
  return out;
}

function synthesizePostmanJsonSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= POSTMAN_MAX_JSON_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length ? synthesizePostmanJsonSchema(value[0], depth + 1) : {} };
  }
  if (isObject(value)) {
    const entries = Object.entries(value).slice(0, POSTMAN_MAX_JSON_SCHEMA_KEYS);
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      properties[k] = synthesizePostmanJsonSchema(v, depth + 1);
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

function buildPostmanPathVariables(rawVariables: unknown, vars: PostmanVariableContext): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of asArray(rawVariables)) {
    if (!isObject(entry) || entry.disabled === true) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (!key || isSecretPostmanVarName(key, vars.secretVarNames)) continue;
    if (entry.value === undefined || entry.value === null) continue;
    const rawVal = String(entry.value);
    if (containsSecretVarPlaceholder(rawVal, vars.secretVarNames)) continue;
    const resolved = interpolateSafePostmanVars(rawVal, vars).trim();
    if (resolved && !POSTMAN_VAR_TEST_RE.test(resolved)) {
      out.set(key, resolved);
    }
  }
  return out;
}

function normalizePostmanPathSegment(
  rawSegment: string,
  vars: PostmanVariableContext,
  pathVars: ReadonlyMap<string, string>
): string[] {
  let seg = rawSegment;
  try {
    seg = decodeURIComponent(seg);
  } catch {
    // keep raw segment if percent-encoding is malformed
  }
  const colonMatch = /^:([A-Za-z0-9_-]+)$/.exec(seg);
  if (colonMatch) {
    const paramName = colonMatch[1];
    if (isSecretPostmanVarName(paramName, vars.secretVarNames)) return ["sample"];
    return [encodeURIComponent(pathVars.get(paramName) ?? "sample")];
  }
  if (containsSecretVarPlaceholder(seg, vars.secretVarNames)) {
    return ["sample"];
  }
  let interpolated = interpolateSafePostmanVars(seg, vars);
  if (containsSecretVarPlaceholder(interpolated, vars.secretVarNames)) {
    return ["sample"];
  }
  interpolated = interpolated.replace(POSTMAN_VAR_RE, "sample");
  return interpolated
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => encodeURIComponent(part));
}

function normalizePostmanPathname(
  rawPathname: string,
  vars: PostmanVariableContext,
  pathVars: ReadonlyMap<string, string>
): string {
  const out: string[] = [];
  for (const part of rawPathname.split("/").filter((s) => s.length > 0)) {
    out.push(...normalizePostmanPathSegment(part, vars, pathVars));
  }
  return out.length === 0 ? "/" : `/${out.join("/")}`;
}

function sanitizePostmanQueryPairs(
  pairs: ReadonlyArray<readonly [string, string]>,
  vars: PostmanVariableContext
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of pairs) {
    if (containsSecretVarPlaceholder(rawKey, vars.secretVarNames)) continue;
    const key = interpolateSafePostmanVars(rawKey, vars).trim();
    if (!key || containsSecretVarPlaceholder(key, vars.secretVarNames)) continue;
    if (isSensitiveQueryParam(key) || POSTMAN_SECRET_VAR_RE.test(key)) continue;
    if (containsSecretVarPlaceholder(rawVal, vars.secretVarNames)) continue;
    const val = interpolateSafePostmanVars(rawVal, vars);
    if (containsSecretVarPlaceholder(val, vars.secretVarNames)) continue;
    out[key] = val;
  }
  return out;
}

function parseOriginAndBasePath(rawBase: string | undefined): { origin: string; basePath: string } {
  if (!rawBase || !rawBase.trim()) return { origin: "", basePath: "" };
  try {
    const u = new URL(/^https?:\/\//i.test(rawBase.trim()) ? rawBase.trim() : `http://${rawBase.trim()}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return { origin: "", basePath: "" };
    return { origin: u.origin, basePath: u.pathname.replace(/\/+$/, "") };
  } catch {
    return { origin: "", basePath: "" };
  }
}

function parsePostmanUrlString(
  rawUrl: string,
  vars: PostmanVariableContext,
  pathVars: ReadonlyMap<string, string>,
  fallbackBaseUrl?: string
): ParsedPostmanUrl | null {
  let candidate = interpolateSafePostmanVars(rawUrl.trim(), vars);
  if (!candidate) return null;

  const fallback = parseOriginAndBasePath(fallbackBaseUrl);
  const leadingVar = /^\{\{\s*([^{}\s][^{}]*?)\s*\}\}/.exec(candidate);
  if (leadingVar) {
    // Unresolved or secret leading origin placeholder: strip it and fall back to options.baseUrl or relative path
    candidate = candidate.slice(leadingVar[0].length) || "/";
  }

  let origin = "";
  let rawPathname = "/";
  const rawQueryPairs: Array<readonly [string, string]> = [];

  const tryParseAbsolute = (input: string): URL | null => {
    try {
      const u = new URL(input);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u;
    } catch {
      return null;
    }
  };

  let parsed: URL | null = null;
  let syntheticOrigin = false;
  if (/^https?:\/\//i.test(candidate)) {
    parsed = tryParseAbsolute(candidate);
    if (!parsed) {
      // Unresolved variable inside authority (e.g. https://{{host}}/items): salvage path+query
      const authMatch = /^https?:\/\/[^/?#]*(.*)$/i.exec(candidate);
      const rest = authMatch?.[1] || "/";
      parsed = tryParseAbsolute(`${fallback.origin || "http://localhost"}${rest.startsWith("/") || rest.startsWith("?") ? rest : `/${rest}`}`);
      syntheticOrigin = !fallback.origin;
    }
  } else if (candidate.startsWith("/") || candidate.startsWith("?")) {
    const base = fallback.origin ? `${fallback.origin}${fallback.basePath}` : "http://localhost";
    const joined = candidate.startsWith("?")
      ? `${base}/${candidate}`
      : `${base}${candidate}`;
    parsed = tryParseAbsolute(joined);
    syntheticOrigin = !fallback.origin;
  } else {
    // Schemeless host/path such as "api.example.com/v1/items"
    parsed = tryParseAbsolute(`https://${candidate}`);
    if (!parsed) {
      const restMatch = /^[^/?#]*(.*)$/.exec(candidate);
      const rest = restMatch?.[1] || "/";
      parsed = tryParseAbsolute(`${fallback.origin || "http://localhost"}${rest.startsWith("/") ? rest : `/${rest}`}`);
      syntheticOrigin = !fallback.origin;
    }
  }

  if (!parsed) return null;
  origin = syntheticOrigin ? "" : parsed.origin;
  rawPathname = parsed.pathname || "/";
  for (const [k, v] of parsed.searchParams.entries()) {
    rawQueryPairs.push([k, v]);
  }

  return {
    origin,
    pathname: normalizePostmanPathname(rawPathname, vars, pathVars),
    query: sanitizePostmanQueryPairs(rawQueryPairs, vars)
  };
}

function parsePostmanUrl(
  rawUrl: unknown,
  vars: PostmanVariableContext,
  fallbackBaseUrl?: string
): ParsedPostmanUrl | null {
  if (typeof rawUrl === "string") {
    return parsePostmanUrlString(rawUrl, vars, new Map(), fallbackBaseUrl);
  }
  if (!isObject(rawUrl)) return null;

  const pathVars = buildPostmanPathVariables(rawUrl.variable, vars);
  const hasHost = (Array.isArray(rawUrl.host) && rawUrl.host.length > 0) || (typeof rawUrl.host === "string" && rawUrl.host.trim().length > 0);
  const hasPath = Array.isArray(rawUrl.path) || (typeof rawUrl.path === "string" && rawUrl.path.trim().length > 0);
  const hasQuery = Array.isArray(rawUrl.query);

  if (!hasHost && !hasPath) {
    if (typeof rawUrl.raw === "string") {
      const fromRaw = parsePostmanUrlString(rawUrl.raw, vars, pathVars, fallbackBaseUrl);
      if (!fromRaw) return null;
      if (hasQuery) {
        const pairs = collectPostmanQueryPairs(rawUrl.query as unknown[]);
        fromRaw.query = sanitizePostmanQueryPairs(pairs, vars);
      }
      return fromRaw;
    }
    return null;
  }

  const fallback = parseOriginAndBasePath(fallbackBaseUrl);
  let origin = "";
  let hostBasePath = "";

  if (hasHost) {
    const rawHost = Array.isArray(rawUrl.host)
      ? rawUrl.host.filter((s): s is string => typeof s === "string" && s.trim().length > 0).join(".")
      : String(rawUrl.host).trim();
    const interpHost = interpolateSafePostmanVars(rawHost, vars).trim();
    if (interpHost && !POSTMAN_VAR_TEST_RE.test(interpHost)) {
      if (/^https?:\/\//i.test(interpHost)) {
        const parsedHost = parseOriginAndBasePath(interpHost);
        origin = parsedHost.origin;
        hostBasePath = parsedHost.basePath;
      } else {
        const rawProto = typeof rawUrl.protocol === "string" && rawUrl.protocol.trim()
          ? interpolateSafePostmanVars(rawUrl.protocol.trim(), vars).replace(/:$/, "")
          : "https";
        const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
        const rawPort = typeof rawUrl.port === "string" || typeof rawUrl.port === "number"
          ? interpolateSafePostmanVars(String(rawUrl.port).trim(), vars)
          : "";
        const portPart = /^\d+$/.test(rawPort) ? `:${rawPort}` : "";
        const parsedHost = parseOriginAndBasePath(`${proto}://${interpHost}${portPart}`);
        origin = parsedHost.origin;
        hostBasePath = parsedHost.basePath;
      }
    } else if (fallback.origin) {
      origin = fallback.origin;
      hostBasePath = fallback.basePath;
    }
  } else if (fallback.origin) {
    origin = fallback.origin;
    hostBasePath = fallback.basePath;
  }

  const segments: string[] = [];
  if (hostBasePath) {
    for (const seg of hostBasePath.split("/").filter((s) => s.length > 0)) {
      segments.push(seg);
    }
  }
  if (Array.isArray(rawUrl.path)) {
    for (const seg of rawUrl.path) {
      if (typeof seg === "string" && seg.length > 0) {
        segments.push(...normalizePostmanPathSegment(seg, vars, pathVars));
      }
    }
  } else if (typeof rawUrl.path === "string" && rawUrl.path.trim().length > 0) {
    const cleanPath = rawUrl.path.split(/[?#]/)[0];
    for (const seg of cleanPath.split("/").filter((s) => s.length > 0)) {
      segments.push(...normalizePostmanPathSegment(seg, vars, pathVars));
    }
  } else if (typeof rawUrl.raw === "string") {
    const fromRaw = parsePostmanUrlString(rawUrl.raw, vars, pathVars, fallbackBaseUrl);
    if (fromRaw) {
      if (!origin && fromRaw.origin) origin = fromRaw.origin;
      const query = hasQuery
        ? sanitizePostmanQueryPairs(collectPostmanQueryPairs(rawUrl.query as unknown[]), vars)
        : fromRaw.query;
      return { origin, pathname: fromRaw.pathname, query };
    }
  }

  let query: Record<string, string> = {};
  if (hasQuery) {
    query = sanitizePostmanQueryPairs(collectPostmanQueryPairs(rawUrl.query as unknown[]), vars);
  } else if (typeof rawUrl.raw === "string") {
    const fromRaw = parsePostmanUrlString(rawUrl.raw, vars, pathVars, fallbackBaseUrl);
    if (fromRaw) query = fromRaw.query;
  }

  return {
    origin,
    pathname: segments.length > 0 ? `/${segments.join("/")}` : "/",
    query
  };
}

function collectPostmanQueryPairs(rawQuery: unknown[]): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (const entry of rawQuery) {
    if (!isObject(entry) || entry.disabled === true) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (!key) continue;
    const val = entry.value === undefined || entry.value === null ? "" : String(entry.value);
    pairs.push([key, val]);
  }
  return pairs;
}

function collectPostmanHeaders(rawHeader: unknown, vars: PostmanVariableContext): Record<string, string> {
  const entries: Array<readonly [string, string]> = [];
  if (Array.isArray(rawHeader)) {
    for (const item of rawHeader) {
      if (!isObject(item) || item.disabled === true) continue;
      const key = str(item.key, str(item.name, "")).trim();
      if (!key) continue;
      const val = item.value === undefined || item.value === null ? "" : String(item.value);
      entries.push([key, val]);
    }
  } else if (typeof rawHeader === "string") {
    for (const line of rawHeader.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key) entries.push([key, val]);
    }
  } else if (isObject(rawHeader)) {
    for (const [rawKey, rawVal] of Object.entries(rawHeader)) {
      const key = rawKey.trim();
      if (!key || rawVal === undefined || rawVal === null) continue;
      entries.push([key, String(rawVal)]);
    }
  }

  const candidate: Record<string, string> = {};
  for (const [key, rawVal] of entries) {
    if (isSensitiveHeader(key) || POSTMAN_SECRET_VAR_RE.test(key)) continue;
    if (containsSecretVarPlaceholder(rawVal, vars.secretVarNames)) continue;
    const resolvedVal = interpolateSafePostmanVars(rawVal, vars);
    if (containsSecretVarPlaceholder(resolvedVal, vars.secretVarNames)) continue;
    candidate[key] = resolvedVal;
  }
  return redactHeaders(candidate, "strip");
}

function extractPostmanRequestBody(rawBody: unknown, vars: PostmanVariableContext): { body: unknown; isJson: boolean } {
  if (!isObject(rawBody) || rawBody.disabled === true) return { body: undefined, isJson: false };
  const mode = typeof rawBody.mode === "string" ? rawBody.mode.trim().toLowerCase() : "";
  if (mode === "raw" || (mode === "" && typeof rawBody.raw === "string")) {
    if (typeof rawBody.raw !== "string" || !rawBody.raw.trim()) return { body: undefined, isJson: false };
    if (rawBody.raw.length > POSTMAN_MAX_BODY_BYTES) return { body: undefined, isJson: false };
    const safeRaw = interpolateSafePostmanVars(rawBody.raw, vars).replace(POSTMAN_VAR_RE, (full, rawName: string) =>
      isSecretPostmanVarName(rawName, vars.secretVarNames) ? "[REDACTED]" : full
    );
    try {
      const parsed: unknown = JSON.parse(safeRaw);
      return { body: parsed, isJson: true };
    } catch {
      return { body: safeRaw, isJson: false };
    }
  }
  if (mode === "urlencoded" && Array.isArray(rawBody.urlencoded)) {
    const params = new URLSearchParams();
    for (const entry of rawBody.urlencoded) {
      if (!isObject(entry) || entry.disabled === true) continue;
      const key = typeof entry.key === "string" ? entry.key.trim() : "";
      if (!key || isSensitiveQueryParam(key) || POSTMAN_SECRET_VAR_RE.test(key)) continue;
      const rawVal = entry.value === undefined || entry.value === null ? "" : String(entry.value);
      if (containsSecretVarPlaceholder(rawVal, vars.secretVarNames)) continue;
      params.append(key, interpolateSafePostmanVars(rawVal, vars));
    }
    const serialized = params.toString();
    return serialized ? { body: serialized, isJson: false } : { body: undefined, isJson: false };
  }
  return { body: undefined, isJson: false };
}

function extractPostmanResponseStatusCode(resp: Record<string, unknown>): number | null {
  for (const field of [resp.code, resp.status]) {
    if (typeof field === "number" && Number.isInteger(field) && field >= 100 && field <= 599) {
      return field;
    }
    if (typeof field === "string" && /^\d{3}$/.test(field.trim())) {
      const num = Number(field.trim());
      if (num >= 100 && num <= 599) return num;
    }
  }
  return null;
}

function findPostmanResponseContentType(resp: Record<string, unknown>): string | null {
  const rawHeaders = resp.header ?? resp.headers;
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (!isObject(item)) continue;
      const key = str(item.key, str(item.name, "")).trim().toLowerCase();
      if (key === "content-type" && typeof item.value === "string" && item.value.trim()) {
        return item.value.trim();
      }
    }
  } else if (isObject(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.trim().toLowerCase() === "content-type" && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }
  return null;
}

function buildPostmanExpected(rawResponses: unknown): InvariantExpected {
  const candidates: Array<{ resp: Record<string, unknown>; code: number }> = [];
  for (const entry of asArray(rawResponses)) {
    if (!isObject(entry)) continue;
    const code = extractPostmanResponseStatusCode(entry);
    if (code !== null) candidates.push({ resp: entry, code });
  }

  const chosen = candidates.find((c) => c.code >= 200 && c.code < 300) ?? candidates[0];
  if (!chosen) return { status: 200 };

  const expected: InvariantExpected = { status: chosen.code };
  const rawBody = typeof chosen.resp.body === "string" ? chosen.resp.body : "";
  const trimmedBody = rawBody.trim();
  let parsedJsonOk = false;

  if (trimmedBody.length > 0 && rawBody.length <= POSTMAN_MAX_BODY_BYTES) {
    try {
      const parsed: unknown = JSON.parse(trimmedBody);
      parsedJsonOk = true;
      if (isObject(parsed) || Array.isArray(parsed)) {
        expected.jsonSchema = synthesizePostmanJsonSchema(parsed);
      }
      if (isObject(parsed)) {
        expected.jsonSubset = parsed;
      }
    } catch {
      // non-JSON example body; keep status assertion only
    }
  }

  const rawContentType = findPostmanResponseContentType(chosen.resp);
  if (rawContentType && (parsedJsonOk || rawContentType.toLowerCase().includes("json"))) {
    const mediaType = rawContentType.split(";")[0].trim().toLowerCase();
    if (mediaType) {
      expected.headers = { "content-type": mediaType };
    }
  }

  return expected;
}

export async function importPostmanCollection(
  sourcePath: string,
  options: IngestOptions = {}
): Promise<IngestResult> {
  if (!sourcePath || typeof sourcePath !== "string") {
    throw new VibecodeError("TARGET_MISSING", "postman bridge requires --source <collection.postman_collection.json>");
  }
  const abs = path.resolve(options.cwd || process.cwd(), sourcePath);
  const doc = loadJson(abs);
  if (!isPostmanCollectionDoc(doc)) {
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      "File is not a valid Postman Collection v2.0/v2.1 JSON document"
    );
  }

  const info = isObject(doc.info) ? doc.info : {};
  const collectionName = str(info.name, path.basename(sourcePath));
  const vars = buildSafePostmanVariables(doc);
  const includeMutating = options.includeMutating === true;
  const warnings: Diagnostic[] = [];
  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  let skippedMutatingCount = 0;
  let truncatedByCap = false;
  let truncatedByDepth = false;
  let firstOrigin = "";

  const walkItems = (items: unknown[], folderTrail: string[], depth: number): void => {
    for (const entry of items) {
      if (!isObject(entry)) continue;

      const entryName = str(entry.name, "");
      if (entry.request !== undefined && (typeof entry.request === "string" || isObject(entry.request))) {
        const req = entry.request;
        const method = typeof req === "string" ? "GET" : str(req.method, "GET").trim().toUpperCase();

        if (POSTMAN_MUTATING_METHODS.has(method)) {
          if (!includeMutating) {
            skippedMutatingCount += 1;
          } else {
            emitRequest(req, method, entryName, folderTrail, entry.response);
          }
        } else if (POSTMAN_SAFE_METHODS.has(method)) {
          emitRequest(req, method, entryName, folderTrail, entry.response);
        }
      }

      if (Array.isArray(entry.item)) {
        if (depth >= POSTMAN_MAX_DEPTH) {
          truncatedByDepth = true;
          continue;
        }
        const nextTrail = entryName ? [...folderTrail, entryName] : folderTrail;
        walkItems(entry.item, nextTrail, depth + 1);
      }
    }
  };

  const emitRequest = (
    req: string | Record<string, unknown>,
    method: string,
    itemName: string,
    folderTrail: string[],
    rawResponses: unknown
  ): void => {
    if (invariants.length >= POSTMAN_MAX_INVARIANTS) {
      truncatedByCap = true;
      return;
    }
    const rawUrl = typeof req === "string" ? req : req.url;
    const parsedUrl = parsePostmanUrl(rawUrl, vars, options.baseUrl);
    if (!parsedUrl) {
      pushWarning(
        warnings,
        "BRIDGE_FORMAT_WARNING",
        `Skipped Postman request "${[...folderTrail, itemName || method].join(" / ")}" with missing or invalid URL.`
      );
      return;
    }
    if (!firstOrigin && parsedUrl.origin) firstOrigin = parsedUrl.origin;

    const headers = typeof req === "string" ? {} : collectPostmanHeaders(req.header ?? req.headers, vars);
    const { body, isJson } = typeof req === "string" ? { body: undefined, isJson: false } : extractPostmanRequestBody(req.body, vars);
    if (isJson && body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }

    const expected = buildPostmanExpected(rawResponses);
    const breadcrumbParts = [...folderTrail, ...(itemName ? [itemName] : [])];
    const breadcrumb = breadcrumbParts.join(" / ");
    const description = breadcrumb
      ? `Postman ${breadcrumb} (${method} ${parsedUrl.pathname})`
      : `Postman ${method} ${parsedUrl.pathname}`;
    const folderTags = folderTrail.map((f) => slugify(f)).filter(Boolean);
    const idSeed = breadcrumbParts.length > 0 ? `${method.toLowerCase()}-${breadcrumbParts.join("-")}` : `${method.toLowerCase()}-${parsedUrl.pathname}`;

    const input: InvariantInput = {
      method,
      path: parsedUrl.pathname,
      ...(Object.keys(parsedUrl.query).length > 0 ? { query: parsedUrl.query } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body !== undefined ? { body } : {})
    };

    invariants.push({
      id: uniqueId(`inv-postman-${slugify(idSeed)}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description,
      tags: normalizeTags(folderTags, ["bridge", "postman", "api", "http"]),
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  };

  walkItems(asArray(doc.item), [], 0);

  if (skippedMutatingCount > 0) {
    pushWarning(
      warnings,
      "BRIDGE_FORMAT_WARNING",
      `Skipped ${skippedMutatingCount} mutating Postman request(s) (POST/PUT/PATCH/DELETE); pass includeMutating: true to include them.`,
      { skippedMutatingCount }
    );
  }
  if (truncatedByCap) {
    pushWarning(
      warnings,
      "BRIDGE_FORMAT_WARNING",
      `Postman collection exceeded maximum of ${POSTMAN_MAX_INVARIANTS} emitted invariants; remaining requests were skipped.`
    );
  }
  if (truncatedByDepth) {
    pushWarning(
      warnings,
      "BRIDGE_FORMAT_WARNING",
      `Postman collection folder nesting exceeded maximum depth of ${POSTMAN_MAX_DEPTH}; deeper folders were skipped.`
    );
  }

  validateInvariantsOrThrow(invariants, "postman");

  const rawResolvedBaseUrl =
    (typeof options.baseUrl === "string" && options.baseUrl.trim()) || firstOrigin || undefined;
  let resolvedBaseUrl: string | undefined;
  if (rawResolvedBaseUrl) {
    try {
      const u = new URL(rawResolvedBaseUrl);
      u.username = "";
      u.password = "";
      const safeParams = new URLSearchParams();
      for (const [k, v] of u.searchParams.entries()) {
        if (!isSensitiveQueryParam(k.trim())) safeParams.append(k, v);
      }
      u.search = safeParams.toString();
      resolvedBaseUrl = u.toString().replace(/\/$/, "") === u.origin ? u.origin : u.toString();
    } catch {
      resolvedBaseUrl = undefined;
    }
  }

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "postman",
        ref: sourcePath,
        meta: {
          collectionName,
          ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
