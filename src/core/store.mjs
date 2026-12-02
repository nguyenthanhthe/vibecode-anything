import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.mjs";
import { normalizeContract, assertValidContract } from "./schema.mjs";

export const CONTRACT_DIR = ".vibecode";
export const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");
export const LAST_REPORT_FILE = path.join(CONTRACT_DIR, "last-report.json");
export const ARTIFACTS_DIR = path.join(CONTRACT_DIR, "artifacts");
export const CACHE_DIR = path.join(CONTRACT_DIR, "cache");

export function resolveWorkspace(cwd = process.cwd()) {
  const rootDir = path.resolve(cwd);
  return {
    rootDir,
    contractPath: path.join(rootDir, CONTRACT_FILE),
    reportPath: path.join(rootDir, LAST_REPORT_FILE),
    artifactsDir: path.join(rootDir, ARTIFACTS_DIR),
    cacheDir: path.join(rootDir, CACHE_DIR)
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readContract(cwd = process.cwd()) {
  const { contractPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(contractPath)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Missing ${CONTRACT_FILE}. Run 'vibecode-anything init' first.`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  } catch (err) {
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse ${CONTRACT_FILE}: ${err.message}`, { details: err });
  }
  const normalized = normalizeContract(raw);
  assertValidContract(normalized);
  return normalized;
}

export function readRawContract(cwd = process.cwd()) {
  const { contractPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(contractPath)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Missing ${CONTRACT_FILE}. Run 'vibecode-anything init' first.`);
  }
  return JSON.parse(fs.readFileSync(contractPath, "utf8"));
}

export function writeContract(contract, cwd = process.cwd(), { force = false } = {}) {
  const { rootDir, contractPath } = resolveWorkspace(cwd);
  const contractDir = path.join(rootDir, CONTRACT_DIR);
  ensureDir(contractDir);
  if (fs.existsSync(contractPath) && !force) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`);
  }
  const normalized = normalizeContract(contract);
  assertValidContract(normalized);
  const tmp = contractPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, contractPath);
  return contractPath;
}

export function saveArtifact(bufferOrPath, relName, cwd = process.cwd()) {
  const { artifactsDir } = resolveWorkspace(cwd);
  ensureDir(artifactsDir);
  // sanitize relName to prevent path traversal
  const safeRel = relName.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.\.(\/|$)/g, "");
  const outPath = path.join(artifactsDir, ...safeRel.split("/"));
  ensureDir(path.dirname(outPath));
  if (Buffer.isBuffer(bufferOrPath) || bufferOrPath instanceof Uint8Array) {
    fs.writeFileSync(outPath, bufferOrPath);
  } else {
    fs.copyFileSync(bufferOrPath, outPath);
  }
  return safeRel;
}

export function writeLastReport(report, cwd = process.cwd()) {
  const { reportPath } = resolveWorkspace(cwd);
  ensureDir(path.dirname(reportPath));
  const tmp = reportPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, reportPath);
  return reportPath;
}

export function readLastReport(cwd = process.cwd()) {
  const { reportPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(reportPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch {
    return null;
  }
}

export function artifactPath(relName, cwd = process.cwd()) {
  const { artifactsDir } = resolveWorkspace(cwd);
  return path.join(artifactsDir, ...relName.replace(/\\/g, "/").split("/"));
}
