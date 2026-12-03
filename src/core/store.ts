import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "./errors.js";
import { normalizeContract, assertValidContract } from "./schema.js";
import type { ContractV02, ParityReport, WorkspacePaths } from "./types.js";

export const CONTRACT_DIR = ".vibecode";
export const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");
export const LAST_REPORT_FILE = path.join(CONTRACT_DIR, "last-report.json");
export const SPEC_FILE = path.join(CONTRACT_DIR, "SPEC.md");
export const HTML_REPORT_FILE = path.join(CONTRACT_DIR, "report.html");
export const ARTIFACTS_DIR = path.join(CONTRACT_DIR, "artifacts");
export const CACHE_DIR = path.join(CONTRACT_DIR, "cache");

export function resolveWorkspace(cwd = process.cwd()): WorkspacePaths {
  const rootDir = path.resolve(cwd);
  return {
    rootDir,
    contractPath: path.join(rootDir, CONTRACT_FILE),
    reportPath: path.join(rootDir, LAST_REPORT_FILE),
    specPath: path.join(rootDir, SPEC_FILE),
    htmlReportPath: path.join(rootDir, HTML_REPORT_FILE),
    artifactsDir: path.join(rootDir, ARTIFACTS_DIR),
    cacheDir: path.join(rootDir, CACHE_DIR)
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readContract(cwd = process.cwd()): ContractV02 {
  const { contractPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(contractPath)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Missing ${CONTRACT_FILE}. Run 'vibecode-anything init' first.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  } catch (err: unknown) {
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse ${CONTRACT_FILE}: ${errorMessage(err)}`, { details: err });
  }
  const normalized = normalizeContract(raw);
  assertValidContract(normalized);
  return normalized;
}

export function readRawContract(cwd = process.cwd()): unknown {
  const { contractPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(contractPath)) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Missing ${CONTRACT_FILE}. Run 'vibecode-anything init' first.`);
  }
  return JSON.parse(fs.readFileSync(contractPath, "utf8"));
}

export function writeContract(contract: unknown, cwd = process.cwd(), { force = false }: { force?: boolean } = {}): string {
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

export function saveArtifact(bufferOrPath: Buffer | Uint8Array | string, relName: string, cwd = process.cwd()): string {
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

export function writeLastReport(report: ParityReport, cwd = process.cwd()): string {
  const { reportPath } = resolveWorkspace(cwd);
  ensureDir(path.dirname(reportPath));
  const tmp = reportPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, reportPath);
  return reportPath;
}

export function readLastReport(cwd = process.cwd()): ParityReport | null {
  const { reportPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(reportPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(reportPath, "utf8")) as ParityReport;
  } catch {
    return null;
  }
}

export function artifactPath(relName: string, cwd = process.cwd()): string {
  const { artifactsDir } = resolveWorkspace(cwd);
  return path.join(artifactsDir, ...relName.replace(/\\/g, "/").split("/"));
}
