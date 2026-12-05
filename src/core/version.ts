import fs from "node:fs";
import { fileURLToPath } from "node:url";

const FALLBACK_VERSION = "0.5.0";

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to bundled release version if package.json cannot be read.
  }
  return FALLBACK_VERSION;
}

export const PACKAGE_VERSION: string = readPackageVersion();
