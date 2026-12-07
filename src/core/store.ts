import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError, errorCode, errorMessage } from "./errors.js";
import { normalizeContract, assertValidContract } from "./schema.js";
import {
  STRICT_CONTROL_CHARS_RE,
  isInsideVaultDirectory,
  resolvePathViaExistingAncestor,
  sanitizeSingleLine
} from "./security.js";
import type { ContractV02, Invariant, ParityReport, WorkspacePaths } from "./types.js";

export const CONTRACT_DIR = ".vibecode";
export const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");
export const SPEC_FILE = path.join(CONTRACT_DIR, "SPEC.md");
export const HOLDOUTS_FILE = path.join(CONTRACT_DIR, "holdouts.json");
export const LAST_REPORT_FILE = path.join(CONTRACT_DIR, "last-report.json");
export const REPORT_HTML_FILE = path.join(CONTRACT_DIR, "report.html");
export const HISTORY_FILE = path.join(CONTRACT_DIR, "history.json");
export const ARTIFACTS_DIR = path.join(CONTRACT_DIR, "artifacts");
export const CACHE_DIR = path.join(CONTRACT_DIR, "cache");

export function resolveHoldoutVaultPath(cwd = process.cwd()): string {
  const resolved = path.resolve(cwd);
  let canonical = resolved;
  if (fs.existsSync(resolved)) {
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
  }
  const keySource = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const workspaceKey = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  const vaultBase = envVault ? path.resolve(envVault) : path.join(os.homedir(), ".vibecode-vault");
  return path.join(vaultBase, workspaceKey, "holdouts.json");
}

export function resolveWorkspace(cwd = process.cwd()): WorkspacePaths {
  const rootDir = path.resolve(cwd);
  return {
    rootDir,
    contractPath: path.join(rootDir, CONTRACT_FILE),
    reportPath: path.join(rootDir, LAST_REPORT_FILE),
    artifactsDir: path.join(rootDir, ARTIFACTS_DIR),
    cacheDir: path.join(rootDir, CACHE_DIR),
    specPath: path.join(rootDir, SPEC_FILE),
    holdoutsPath: resolveHoldoutVaultPath(rootDir),
    legacyHoldoutsPath: path.join(rootDir, HOLDOUTS_FILE),
    reportHtmlPath: path.join(rootDir, REPORT_HTML_FILE),
    historyPath: path.join(rootDir, HISTORY_FILE)
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function statRegularFileOrMissing(filePath: string, label: string): "exists" | "missing" {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err: unknown) {
    if (errorCode(err) === "ENOENT") return "missing";
    throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect ${label}: ${errorMessage(err)}`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new VibecodeError("CONTRACT_INVALID", `Refusing to read symlinked or non-regular ${label}.`);
  }
  return "exists";
}

function assertNotSymlinkTarget(resolvedPath: string): void {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedPath);
  } catch (err: unknown) {
    if (errorCode(err) === "ENOENT") return;
    throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect output path: ${errorMessage(err)}`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new VibecodeError("CONTRACT_INVALID", "Refusing to write to symlinked or non-regular file target.");
  }
}

export function writeTextFileAtomically(
  filePath: string,
  content: string,
  options: {
    mode?: number;
    allowVaultTarget?: boolean;
    beforeRename?: (resolvedPath: string, tmpPath: string) => void;
  } = {}
): string {
  if (typeof filePath !== "string" || !filePath.trim() || STRICT_CONTROL_CHARS_RE.test(filePath)) {
    throw new VibecodeError("CONTRACT_INVALID", "Output file path is invalid.");
  }
  const resolved = path.resolve(filePath);
  assertNotSymlinkTarget(resolved);

  if (options.allowVaultTarget !== true) {
    if (isInsideVaultDirectory(resolved)) {
      throw new VibecodeError("CONTRACT_INVALID", "Refusing to write inside holdout vault directory.");
    }
    const viaAncestor = resolvePathViaExistingAncestor(resolved);
    if (!viaAncestor || isInsideVaultDirectory(viaAncestor)) {
      throw new VibecodeError("CONTRACT_INVALID", "Refusing to write through symlinked or vault ancestor directory.");
    }
  }

  ensureDir(path.dirname(resolved));
  assertNotSymlinkTarget(resolved);

  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${resolved}.${process.pid}.${rand}.tmp`;
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, flags, options.mode ?? 0o666);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.closeSync(fd);
    fd = null;
    options.beforeRename?.(resolved, tmpPath);
    fs.renameSync(tmpPath, resolved);
    return resolved;
  } catch (err: unknown) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export interface WriteExportOutputOptions {
  mode?: number;
  allowVaultTarget?: boolean;
  beforeRename?: (resolvedPath: string, tmpPath: string) => void;
  label?: string;
}

/** Validates export output path (rejecting empty/NUL/directory/symlink/vault targets) and atomically writes rendered content. */
export function writeExportOutputFile(
  fnName: string,
  outPath: unknown,
  render: string | (() => string),
  options: WriteExportOutputOptions = {}
): string {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0") || STRICT_CONTROL_CHARS_RE.test(outPath)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${fnName} requires a valid non-empty outPath without NUL bytes.`
    );
  }
  const resolvedOut = path.resolve(outPath.trim());
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(resolvedOut);
  } catch (err: unknown) {
    if (errorCode(err) !== "ENOENT") {
      throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect output path: ${errorMessage(err)}`);
    }
  }
  if (lstat) {
    if (lstat.isSymbolicLink()) {
      throw new VibecodeError("CONTRACT_INVALID", "Refusing to write to symlinked or non-regular file target.");
    }
    if (lstat.isDirectory()) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Cannot write ${options.label ?? "output"}: "${sanitizeSingleLine(resolvedOut, 240)}" is a directory.`,
        { fallbackHint: "Pass a file path rather than a directory." }
      );
    }
    if (!lstat.isFile()) {
      throw new VibecodeError("CONTRACT_INVALID", "Refusing to write to symlinked or non-regular file target.");
    }
  }
  const content = typeof render === "function" ? render() : render;
  return writeTextFileAtomically(resolvedOut, content, {
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.allowVaultTarget !== undefined ? { allowVaultTarget: options.allowVaultTarget } : {}),
    ...(options.beforeRename ? { beforeRename: options.beforeRename } : {})
  });
}

export function readContract(cwd = process.cwd()): ContractV02 {
  const { contractPath } = resolveWorkspace(cwd);
  if (statRegularFileOrMissing(contractPath, CONTRACT_FILE) === "missing") {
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
  if (statRegularFileOrMissing(contractPath, CONTRACT_FILE) === "missing") {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Missing ${CONTRACT_FILE}. Run 'vibecode-anything init' first.`);
  }
  return JSON.parse(fs.readFileSync(contractPath, "utf8"));
}

function parseHoldoutsFile(filePath: string, label: string): Invariant[] {
  statRegularFileOrMissing(filePath, label);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    const code = errorCode(err) ?? "READ_ERROR";
    throw new VibecodeError("CONTRACT_INVALID", `Failed to read ${label} (${code}).`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err: unknown) {
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse ${label}: ${errorMessage(err)}`, { details: err });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray((raw as Record<string, unknown>).invariants)) {
    throw new VibecodeError("CONTRACT_INVALID", `${label} must be a JSON object with an invariants array.`);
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

function writeHoldoutsFile(holdoutsPath: string, schemaVersion: string, invariants: Invariant[]): void {
  writeTextFileAtomically(holdoutsPath, JSON.stringify({ schemaVersion, invariants }, null, 2) + "\n", {
    allowVaultTarget: true
  });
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
  const initial = resolveWorkspace(cwd);
  if (fs.existsSync(initial.contractPath) && !force) {
    throw new VibecodeError("CONTRACT_INVALID", `Contract already exists at ${CONTRACT_FILE}. Use --force to overwrite.`);
  }
  const normalized = normalizeContract(contract);
  assertValidContract(normalized);

  const contractDir = path.join(initial.rootDir, CONTRACT_DIR);
  ensureDir(contractDir);
  const { contractPath, holdoutsPath, legacyHoldoutsPath } = resolveWorkspace(initial.rootDir);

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

  writeTextFileAtomically(contractPath, JSON.stringify(visibleContract, null, 2) + "\n");

  if (legacyHoldoutsPath && fs.existsSync(legacyHoldoutsPath)) {
    if (holdouts.length === 0 && (!replaceHoldouts || preserveHoldouts) && !fs.existsSync(holdoutsPath)) {
      try {
        const migrated = parseHoldoutsFile(legacyHoldoutsPath, HOLDOUTS_FILE);
        if (migrated.length > 0) {
          writeHoldoutsFile(holdoutsPath, normalized.schemaVersion, migrated);
        }
      } catch {
        // Corrupt legacy file: skip migrating invalid payload, still unlink below.
      }
    }
    fs.rmSync(legacyHoldoutsPath, { force: true });
  }

  if (holdouts.length > 0) {
    writeHoldoutsFile(holdoutsPath, normalized.schemaVersion, holdouts);
  } else if (replaceHoldouts && !preserveHoldouts && fs.existsSync(holdoutsPath)) {
    fs.rmSync(holdoutsPath, { force: true });
  }

  return contractPath;
}

export function readHoldouts(cwd = process.cwd()): Invariant[] {
  const { holdoutsPath, legacyHoldoutsPath } = resolveWorkspace(cwd);
  if (statRegularFileOrMissing(holdoutsPath, "holdout vault") === "exists") {
    return parseHoldoutsFile(holdoutsPath, "holdout vault");
  }
  if (legacyHoldoutsPath && statRegularFileOrMissing(legacyHoldoutsPath, HOLDOUTS_FILE) === "exists") {
    return parseHoldoutsFile(legacyHoldoutsPath, HOLDOUTS_FILE);
  }
  return [];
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
  return writeTextFileAtomically(reportPath, JSON.stringify(report, null, 2) + "\n");
}

export function readLastReport(cwd = process.cwd()): ParityReport | null {
  const { reportPath } = resolveWorkspace(cwd);
  if (statRegularFileOrMissing(reportPath, LAST_REPORT_FILE) === "missing") return null;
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
