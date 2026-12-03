import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "./errors.js";
import { normalizeContract, assertValidContract } from "./schema.js";
import type { ContractV02, Invariant, ParityReport, WorkspacePaths } from "./types.js";

export const CONTRACT_DIR = ".vibecode";
export const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");
export const SPEC_FILE = path.join(CONTRACT_DIR, "SPEC.md");
export const HOLDOUTS_FILE = path.join(CONTRACT_DIR, "holdouts.json");
export const LAST_REPORT_FILE = path.join(CONTRACT_DIR, "last-report.json");
export const ARTIFACTS_DIR = path.join(CONTRACT_DIR, "artifacts");
export const CACHE_DIR = path.join(CONTRACT_DIR, "cache");

export function resolveWorkspace(cwd = process.cwd()): WorkspacePaths {
  const rootDir = path.resolve(cwd);
  return {
    rootDir,
    contractPath: path.join(rootDir, CONTRACT_FILE),
    reportPath: path.join(rootDir, LAST_REPORT_FILE),
    artifactsDir: path.join(rootDir, ARTIFACTS_DIR),
    cacheDir: path.join(rootDir, CACHE_DIR),
    specPath: path.join(rootDir, SPEC_FILE),
    holdoutsPath: path.join(rootDir, HOLDOUTS_FILE)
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

export function writeContract(
  contract: unknown,
  cwd = process.cwd(),
  {
    force = false,
    preserveHoldouts = false,
    replaceHoldouts = false
  }: { force?: boolean; preserveHoldouts?: boolean; replaceHoldouts?: boolean } = {}
): string {
  const { rootDir, contractPath, holdoutsPath } = resolveWorkspace(cwd);
  const contractDir = path.join(rootDir, CONTRACT_DIR);
  ensureDir(contractDir);
  if (fs.existsSync(contractPath) && !force) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`);
  }
  const normalized = normalizeContract(contract);
  assertValidContract(normalized);

  const visible = normalized.invariants.filter((inv) => inv.holdout !== true);
  const holdouts = normalized.invariants.filter((inv) => inv.holdout === true);
  const visibleIds = new Set(visible.map((inv) => inv.id));
  const visibleSlices = normalized.slices
    ? normalized.slices.map((slice) => ({
        ...slice,
        invariantIds: slice.invariantIds.filter((id) => visibleIds.has(id))
      }))
    : undefined;
  const visibleContract: ContractV02 = {
    ...normalized,
    invariants: visible,
    ...(visibleSlices ? { slices: visibleSlices } : {})
  };

  const tmp = contractPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(visibleContract, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, contractPath);

  if (holdouts.length > 0) {
    const holdoutsTmp = holdoutsPath + ".tmp";
    fs.writeFileSync(
      holdoutsTmp,
      JSON.stringify({ schemaVersion: normalized.schemaVersion, invariants: holdouts }, null, 2) + "\n",
      "utf8"
    );
    fs.renameSync(holdoutsTmp, holdoutsPath);
  } else if (replaceHoldouts && !preserveHoldouts && fs.existsSync(holdoutsPath)) {
    fs.rmSync(holdoutsPath, { force: true });
  }

  return contractPath;
}

export function readHoldouts(cwd = process.cwd()): Invariant[] {
  const { holdoutsPath } = resolveWorkspace(cwd);
  if (!fs.existsSync(holdoutsPath)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(holdoutsPath, "utf8"));
  } catch (err: unknown) {
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse ${HOLDOUTS_FILE}: ${errorMessage(err)}`, { details: err });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray((raw as Record<string, unknown>).invariants)) {
    throw new VibecodeError("CONTRACT_INVALID", `${HOLDOUTS_FILE} must be a JSON object with an invariants array.`);
  }
  const rawInvariants = (raw as Record<string, unknown>).invariants as unknown[];
  const synthetic = normalizeContract({
    schemaVersion: "0.2.0",
    target: { name: "holdouts", domains: ["cli"], sources: [] },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
    invariants: rawInvariants
  });
  assertValidContract(synthetic);
  return synthetic.invariants.map((inv) => ({ ...inv, holdout: true }));
}

export function readContractWithHoldouts(cwd = process.cwd()): ContractV02 {
  const contract = readContract(cwd);
  const holdouts = readHoldouts(cwd);
  if (holdouts.length === 0) return contract;
  const seen = new Set(contract.invariants.map((inv) => inv.id));
  const extra = holdouts.filter((inv) => !seen.has(inv.id));
  return {
    ...contract,
    invariants: [...contract.invariants, ...extra]
  };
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
