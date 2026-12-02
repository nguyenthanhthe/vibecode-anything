import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.mjs";
import { validateContract } from "../core/schema.mjs";

function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function asArray(v) { return Array.isArray(v) ? v : []; }
function str(v, fallback = "") { return typeof v === "string" && v.trim() ? v : fallback; }

function loadJson(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new VibecodeError("TARGET_MISSING", `Bridge file not found: ${filePath}`, { details: err.message });
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Invalid JSON in bridge file: ${err.message}`);
  }
}

function slugify(text, fallback = "item") {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base, used) {
  let id = slugify(base, "inv");
  if (!id.startsWith("inv-")) id = `inv-${id}`;
  if (!used.has(id)) { used.add(id); return id; }
  let n = 2;
  while (used.has(`${id}-${n}`)) n++;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function normalizeSeverity(v) { return v === "soft" ? "soft" : "hard"; }
function normalizeTags(tags, extra = []) {
  const out = [];
  for (const t of [...extra, ...(Array.isArray(tags) ? tags : [])]) {
    if (typeof t === "string" && t.trim() && !out.includes(t)) out.push(t.trim());
  }
  return out.length ? out : extra.length ? extra : ["bridge"];
}

function pushWarning(warnings, code, message, details) {
  warnings.push({ code, message, ...(details !== undefined ? { details } : {}) });
}

function ensureObject(name, v, warnings, context) {
  if (v === undefined) return {};
  if (isObject(v)) return v;
  pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `${context}: ${name} must be an object; ignored`);
  return {};
}

function finalizeInvariant(raw, { kind, fallbackDomain, index, usedIds, warnings }) {
  if (!isObject(raw)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge invariant at index ${index} must be an object`);
  }
  const domain = str(raw.domain, fallbackDomain || "cli");
  const type = str(raw.type, domain === "cli" ? "command" : domain === "api" ? "http" : domain === "web" ? "web_route" : "command");
  const idBase = str(raw.id) || `inv-${kind}-${type}-${index + 1}`;
  const inv = {
    id: uniqueId(idBase, usedIds),
    domain,
    type,
    severity: normalizeSeverity(raw.severity),
    description: str(raw.description, `Imported ${kind} ${type} invariant ${index + 1}`),
    tags: normalizeTags(raw.tags, ["bridge", kind]),
    sourceId: str(raw.sourceId, "src-1"),
    input: isObject(raw.input) ? raw.input : {},
    expected: isObject(raw.expected) ? raw.expected : {},
    tolerance: isObject(raw.tolerance) ? raw.tolerance : {}
  };
  return inv;
}

function validateInvariantsOrThrow(invariants, kind) {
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

function normalizePassThroughContract(doc, kind, warnings) {
  const contractDoc = isObject(doc.contract) ? doc.contract : doc;
  const rawInvs = asArray(contractDoc.invariants);
  if (rawInvs.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file contains no invariants`);
  }
  const usedIds = new Set();
  const invariants = rawInvs.map((inv, i) => finalizeInvariant(inv, { kind, fallbackDomain: inv?.domain || "cli", index: i, usedIds, warnings }));
  validateInvariantsOrThrow(invariants, kind);
  return {
    domain: invariants[0]?.domain || "cli",
    sources: [{ id: "src-1", kind, ref: "inline", meta: { bridge: kind } }],
    artifacts: { root: ".vibecode/artifacts", files: isObject(contractDoc?.artifacts?.files) ? contractDoc.artifacts.files : {} },
    invariants,
    warnings
  };
}

function looksLikeContractDoc(doc) {
  return isObject(doc) && (Array.isArray(doc.invariants) || isObject(doc.contract));
}

function firstObject(doc, keys) {
  for (const k of keys) {
    if (isObject(doc[k])) return doc[k];
    if (Array.isArray(doc[k])) return { [k]: doc[k] };
  }
  return null;
}

function getReaPayload(doc) {
  if (!isObject(doc)) return null;
  const nested = firstObject(doc, ["analysis", "spec", "manifest", "report", "rea", "output"]);
  const base = nested ? { ...nested, ...doc, ...nested } : doc;
  return base;
}

function getCliAnythingPayload(doc) {
  if (!isObject(doc)) return null;
  const nested = firstObject(doc, ["cli_anything", "cliAnything", "harness", "spec", "manifest", "report", "analysis"]);
  const base = nested ? { ...nested, ...doc, ...nested } : doc;
  return base;
}

function coerceStringArray(v) {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "string" && v.trim()) return [v];
  return [];
}

function convertReaRoutes(items, usedIds, warnings) {
  const out = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.routes[${i}] is not an object; skipped`); return; }
    const p = str(item.path, str(item.url, str(item.route, "")));
    if (!p) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.routes[${i}] missing path; skipped`); return; }
    const pathVal = p.startsWith("/") ? p : `/${p}`;
    const expected = isObject(item.expected) ? { ...item.expected } : {};
    if (item.status !== undefined && expected.status === undefined) expected.status = item.status;
    if (item.title !== undefined && expected.titleContains === undefined) expected.titleContains = String(item.title);
    if (item.titleContains !== undefined && expected.titleContains === undefined) expected.titleContains = String(item.titleContains);
    if (Array.isArray(item.landmarks) && expected.landmarks === undefined) expected.landmarks = item.landmarks;
    if (Array.isArray(item.boundingBoxes) && expected.boundingBoxes === undefined) expected.boundingBoxes = item.boundingBoxes;
    if (expected.status === undefined) expected.status = 200;
    const inv = {
      id: uniqueId(str(item.id, `inv-rea-route-${slugify(pathVal)}`), usedIds),
      domain: "web",
      type: "web_route",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA route ${pathVal}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "web", "route"]),
      sourceId: str(item.sourceId, "src-1"),
      input: { path: pathVal, ...(isObject(item.input) ? item.input : {}) },
      expected,
      tolerance: isObject(item.tolerance) ? item.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaFlows(items, usedIds, warnings) {
  const out = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.flows[${i}] is not an object; skipped`); return; }
    const startPath = str(item.startPath, str(item.start_path, str(item.path, "/")));
    const steps = Array.isArray(item.steps) ? item.steps : [];
    const expected = isObject(item.expected) ? { ...item.expected } : {};
    if (Array.isArray(item.assertions) && expected.assertions === undefined) expected.assertions = item.assertions;
    if (Array.isArray(item.networkCalls) && expected.networkCalls === undefined) expected.networkCalls = item.networkCalls;
    if (Array.isArray(item.network_calls) && expected.networkCalls === undefined) expected.networkCalls = item.network_calls;
    const inv = {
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
        ...(isObject(item.input) ? item.input : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? item.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaEndpoints(items, usedIds, warnings) {
  const out = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.endpoints[${i}] is not an object; skipped`); return; }
    const method = str(item.method, "GET").toUpperCase();
    const p = str(item.path, str(item.url, ""));
    if (!p) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.endpoints[${i}] missing path; skipped`); return; }
    const pathVal = p.startsWith("/") ? p : `/${p}`;
    const expected = isObject(item.expected) ? { ...item.expected } : {};
    if (item.status !== undefined && expected.status === undefined) expected.status = item.status;
    if (item.jsonSchema !== undefined && expected.jsonSchema === undefined) expected.jsonSchema = item.jsonSchema;
    if (item.jsonSubset !== undefined && expected.jsonSubset === undefined) expected.jsonSubset = item.jsonSubset;
    if (item.jsonPaths !== undefined && expected.jsonPaths === undefined) expected.jsonPaths = item.jsonPaths;
    if (expected.status === undefined) expected.status = 200;
    const inv = {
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
        ...(isObject(item.headers) ? { headers: item.headers } : {}),
        ...(isObject(item.query) ? { query: item.query } : {}),
        ...(item.body !== undefined ? { body: item.body } : {}),
        ...(isObject(item.input) ? item.input : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? item.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaCommands(items, usedIds, warnings) {
  const out = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.commands[${i}] is not an object; skipped`); return; }
    const args = coerceStringArray(item.args ?? item.argv ?? item.command);
    const expected = isObject(item.expected) ? { ...item.expected } : {};
    for (const [kFrom, kTo] of [["exitCode", "exitCode"], ["exit_code", "exitCode"], ["stdoutContains", "stdoutContains"], ["stdout_contains", "stdoutContains"], ["stderrContains", "stderrContains"], ["stderr_contains", "stderrContains"], ["goldenStdout", "goldenStdout"], ["golden_stdout", "goldenStdout"], ["jsonSchema", "jsonSchema"], ["json_schema", "jsonSchema"], ["jsonPaths", "jsonPaths"], ["json_paths", "jsonPaths"]]) {
      if (item[kFrom] !== undefined && expected[kTo] === undefined) expected[kTo] = item[kFrom];
    }
    const inv = {
      id: uniqueId(str(item.id, `inv-rea-cli-${slugify(args.join("-") || item.name || i + 1)}`), usedIds),
      domain: "cli",
      type: "command",
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA command ${args.join(" ") || "(no args)"}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "cli", "command"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        args,
        ...(item.stdin !== undefined ? { stdin: item.stdin } : {}),
        ...(isObject(item.env) ? { env: item.env } : {}),
        ...(isObject(item.input) ? item.input : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? item.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaScreens(items, usedIds, warnings) {
  const out = [];
  items.forEach((item, i) => {
    if (!isObject(item)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.screens[${i}] is not an object; skipped`); return; }
    const ref = str(item.referenceArtifact, str(item.reference_artifact, str(item.reference, "")));
    const dims = item.dimensions || item.size;
    const hasDims = isObject(dims) && Number.isFinite(Number(dims.width)) && Number.isFinite(Number(dims.height));
    if (!ref || !hasDims) {
      pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `rea.screens[${i}] missing referenceArtifact/dimensions; skipped`, { id: item.id, referenceArtifact: ref || null });
      return;
    }
    const expected = isObject(item.expected) ? { ...item.expected } : {};
    const inv = {
      id: uniqueId(str(item.id, `inv-rea-screen-${slugify(item.name || i + 1)}`), usedIds),
      domain: "image",
      type: str(item.type, "image_layout"),
      severity: normalizeSeverity(item.severity),
      description: str(item.description, `REA screen ${str(item.name, i + 1)}`),
      tags: normalizeTags(item.tags, ["bridge", "rea", "image"]),
      sourceId: str(item.sourceId, "src-1"),
      input: {
        referenceArtifact: ref,
        dimensions: { width: Number(dims.width), height: Number(dims.height) },
        ...(isObject(item.input) ? item.input : {})
      },
      expected,
      tolerance: isObject(item.tolerance) ? item.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function convertReaManifest(doc, kind, warnings) {
  const payload = getReaPayload(doc) || doc;
  const routes = asArray(payload.routes || payload.pages);
  const flows = asArray(payload.flows || payload.interactions);
  const endpoints = asArray(payload.endpoints || payload.api || payload.apis);
  const commands = asArray(payload.commands || payload.cli || payload.cliCommands);
  const screens = asArray(payload.screens || payload.images);
  const usedIds = new Set();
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
    artifacts: { root: ".vibecode/artifacts", files: isObject(payload?.artifacts?.files) ? payload.artifacts.files : {} },
    invariants,
    warnings
  };
}

function extractCliAnythingCommands(payload) {
  if (Array.isArray(payload?.commands)) return payload.commands;
  if (Array.isArray(payload?.subcommands)) return payload.subcommands;
  if (Array.isArray(payload?.cli?.commands)) return payload.cli.commands;
  if (Array.isArray(payload?.cli?.subcommands)) return payload.cli.subcommands;
  if (Array.isArray(payload?.commandTree)) return payload.commandTree;
  return [];
}

function convertCliAnythingTestCases(testCases, { baseArgs, usedIds, warnings, commandName }) {
  const out = [];
  testCases.forEach((tc, i) => {
    if (!isObject(tc)) { pushWarning(warnings, "BRIDGE_FORMAT_WARNING", `cli-anything test case ${commandName}[${i}] not an object; skipped`); return; }
    const tcArgs = coerceStringArray(tc.args ?? tc.argv ?? tc.command);
    const args = [...baseArgs, ...tcArgs];
    const expected = isObject(tc.expected) ? { ...tc.expected } : {};
    const mapping = [
      ["exit_code", "exitCode"], ["exitCode", "exitCode"],
      ["stdout_contains", "stdoutContains"], ["stdoutContains", "stdoutContains"],
      ["stderr_contains", "stderrContains"], ["stderrContains", "stderrContains"],
      ["golden_stdout", "goldenStdout"], ["goldenStdout", "goldenStdout"],
      ["json_schema", "jsonSchema"], ["jsonSchema", "jsonSchema"],
      ["json_paths", "jsonPaths"], ["jsonPaths", "jsonPaths"],
      ["stdout_regex", "stdoutRegex"], ["stdoutRegex", "stdoutRegex"]
    ];
    for (const [from, to] of mapping) {
      if (tc[from] !== undefined && expected[to] === undefined) expected[to] = tc[from];
    }
    const inv = {
      id: uniqueId(str(tc.id, `inv-cli-anything-${slugify([...baseArgs, tc.name || i + 1].join("-"))}`), usedIds),
      domain: "cli",
      type: "command",
      severity: normalizeSeverity(tc.severity),
      description: str(tc.description, `CLI-Anything ${commandName} ${args.join(" ") || "(no args)"}`),
      tags: normalizeTags(tc.tags, ["bridge", "cli-anything", "cli", "command"]),
      sourceId: str(tc.sourceId, "src-1"),
      input: {
        args,
        ...(tc.stdin !== undefined ? { stdin: tc.stdin } : {}),
        ...(isObject(tc.env) ? { env: tc.env } : {}),
        ...(isObject(tc.input) ? { input: tc.input } : {})
      },
      expected,
      tolerance: isObject(tc.tolerance) ? tc.tolerance : {}
    };
    out.push(inv);
  });
  return out;
}

function walkCliAnythingCommands(commands, prefixArgs, usedIds, warnings, out, parentName = "root") {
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

function convertCliAnythingManifest(doc, kind, warnings) {
  const payload = getCliAnythingPayload(doc) || doc;
  const commands = extractCliAnythingCommands(payload);
  const rootTests = asArray(payload.test_cases || payload.tests || payload.probes || payload.examples);
  const usedIds = new Set();
  const invariants = [];

  // Root-level tests (apply to base command, no subcommand prefix beyond optional cli entrypoint)
  const entryArgs = coerceStringArray(payload.entrypoint?.args || payload.cli?.args || payload.binary?.args);
  const baseName = str(payload.entrypoint?.name, str(payload.cli?.name, str(payload.binary?.name, str(payload.name, ""))));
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
    artifacts: { root: ".vibecode/artifacts", files: isObject(payload?.artifacts?.files) ? payload.artifacts.files : {} },
    invariants,
    warnings
  };
}

async function importBridge(kind, filePath, options = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new VibecodeError("TARGET_MISSING", `${kind} bridge requires --source <file.json>`);
  }
  const abs = path.resolve(options.cwd || process.cwd(), filePath);
  const doc = loadJson(abs);
  if (!isObject(doc)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file must contain a JSON object`);
  }

  const warnings = [];
  let result;
  if (looksLikeContractDoc(doc) && !options.forceManifest) {
    try {
      result = normalizePassThroughContract(doc, kind, warnings);
    } catch (err) {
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

export async function importRea(filePath, options = {}) {
  return importBridge("rea", filePath, options);
}

export async function importCliAnything(filePath, options = {}) {
  return importBridge("cli-anything", filePath, options);
}


