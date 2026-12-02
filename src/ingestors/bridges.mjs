import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.mjs";

function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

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

function normalizeImportedInvariant(inv, i, fallbackDomain) {
  if (!isObject(inv)) throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Invariant at index ${i} must be an object`);
  const domain = inv.domain || fallbackDomain || "cli";
  const type = inv.type || (domain === "cli" ? "command" : domain === "api" ? "http" : "command");
  return {
    id: inv.id || `inv-bridge-${i + 1}`,
    domain,
    type,
    severity: inv.severity === "soft" ? "soft" : "hard",
    description: inv.description || `Imported invariant ${i + 1}`,
    tags: Array.isArray(inv.tags) ? inv.tags : ["bridge"],
    sourceId: inv.sourceId || "src-1",
    input: isObject(inv.input) ? inv.input : {},
    expected: isObject(inv.expected) ? inv.expected : {},
    tolerance: isObject(inv.tolerance) ? inv.tolerance : {}
  };
}

function contractLike(doc) {
  return isObject(doc) && (Array.isArray(doc.invariants) || isObject(doc.contract));
}

async function importBridge(kind, filePath, options = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new VibecodeError("TARGET_MISSING", `${kind} bridge requires --source <file.json>`);
  }
  const abs = path.resolve(options.cwd || process.cwd(), filePath);
  const doc = loadJson(abs);
  const contractDoc = isObject(doc.contract) ? doc.contract : doc;
  if (!contractLike(contractDoc)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `${kind} bridge file must contain invariants or contract.invariants`);
  }
  const rawInvs = Array.isArray(contractDoc.invariants) ? contractDoc.invariants : [];
  const invariants = rawInvs.map((inv, i) => normalizeImportedInvariant(inv, i, inv.domain || "cli"));
  return {
    domain: invariants[0]?.domain || "cli",
    sources: [{ id: "src-1", kind, ref: filePath, meta: { bridge: kind } }],
    artifacts: { root: ".vibecode/artifacts", files: isObject(contractDoc?.artifacts?.files) ? contractDoc.artifacts.files : {} },
    invariants,
    warnings: []
  };
}

export function importRea(filePath, options = {}) {
  return importBridge("rea", filePath, options);
}

export function importCliAnything(filePath, options = {}) {
  return importBridge("cli-anything", filePath, options);
}
