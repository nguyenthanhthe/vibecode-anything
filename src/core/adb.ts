import fs from "node:fs";
import { VibecodeError } from "./errors.js";
import { spawnBoundedCommand } from "./exec.js";
import { PNG_SIG } from "./png.js";
import { STRICT_CONTROL_CHARS_RE } from "./security.js";
import type { AdbExecFn, AdbExecResult } from "./types.js";

export const ANDROID_REMOTE_SCREENCAP = "/sdcard/.vc_cap.png";
export const ANDROID_REMOTE_UI_XML = "/sdcard/.vc_ui.xml";

export interface AdbDeviceEntry {
  serial: string;
  state: string;
}

export interface AndroidSourceSpec {
  packageName?: string;
  activity?: string;
  apkPath?: string;
}

export interface UiAutomatorSummary {
  texts: string[];
  resourceIds: string[];
  contentDescs: string[];
  nodeCount: number;
}

export interface AndroidCrashCheckResult {
  crashed: boolean;
  excerpt?: string;
}

const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const ACTIVITY_NAME_RE = /^[A-Za-z0-9_.$]+$/;
const DEVICE_SERIAL_RE = /^[A-Za-z0-9._:+-]+$/;

export function createDefaultAdbExec(): AdbExecFn {
  const adbBin = process.env.VIBECODE_ADB_PATH?.trim() || "adb";
  return async (args: string[], options?: { timeoutMs?: number; cwd?: string }): Promise<AdbExecResult> => {
    const res = await spawnBoundedCommand(adbBin, args, {
      timeoutMs: options?.timeoutMs ?? 20_000,
      cwd: options?.cwd
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
      error: res.error
    };
  };
}

function isMissingBinaryError(res: AdbExecResult): boolean {
  const code = (res.error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT";
}

export function assertAdbAvailable(res: AdbExecResult): void {
  if (isMissingBinaryError(res)) {
    throw new VibecodeError(
      "ADAPTER_MISSING",
      "adb CLI was not found on PATH. Install Android Platform Tools to use --domain android.",
      {
        adapter: "adb",
        installHint: "Install Android Platform Tools (adb) and add it to PATH, or set VIBECODE_ADB_PATH."
      }
    );
  }
}

/** Parse `adb devices` stdout into serial + state records. */
export function parseAdbDevices(stdout: string): AdbDeviceEntry[] {
  const devices: AdbDeviceEntry[] = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      devices.push({ serial: parts[0], state: parts[1] });
    }
  }
  return devices;
}

/** Resolve explicit --device serial or auto-pick the first online ("device") serial. */
export async function resolveAndroidDevice(
  explicitDevice: string | undefined,
  adbExec: AdbExecFn,
  timeoutMs = 10_000
): Promise<string> {
  if (explicitDevice !== undefined && explicitDevice.trim().length > 0) {
    const serial = explicitDevice.trim();
    if (STRICT_CONTROL_CHARS_RE.test(serial) || !DEVICE_SERIAL_RE.test(serial)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid Android --device serial: ${JSON.stringify(serial)}`);
    }
    return serial;
  }

  const res = await adbExec(["devices"], { timeoutMs });
  assertAdbAvailable(res);
  if (res.timedOut) {
    throw new VibecodeError("EXEC_TIMEOUT", "adb devices timed out.");
  }
  if (res.exitCode !== 0 && !res.stdout) {
    throw new VibecodeError("EXEC_ERROR", `adb devices failed: ${res.stderr.trim() || `exit ${String(res.exitCode)}`}`);
  }
  const devices = parseAdbDevices(res.stdout);
  const online = devices.find((d) => d.state === "device");
  if (!online) {
    throw new VibecodeError(
      "TARGET_MISSING",
      devices.length > 0
        ? `No online Android device found (${devices.map((d) => `${d.serial}:${d.state}`).join(", ")}). Connect an online device or pass --device <serial>.`
        : "No online Android device/emulator found via 'adb devices'. Connect a device or pass --device <serial>."
    );
  }
  return online.serial;
}

/**
 * Parse Android source/target specifications:
 * - `com.example.app/.MainActivity`
 * - `com.example.app/com.example.app.MainActivity`
 * - `com.example.app`
 * - `path/to/app.apk`
 * - `path/to/app.apk::com.example.app/.MainActivity`
 */
export function parseAndroidSourceSpec(raw: string): AndroidSourceSpec {
  const trimmed = String(raw || "").trim();
  if (!trimmed || STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError("TARGET_MISSING", "Android source/target must specify a package, package/activity, or .apk path.");
  }

  let apkPath: string | undefined;
  let component = trimmed;

  if (trimmed.includes("::")) {
    const idx = trimmed.indexOf("::");
    apkPath = trimmed.slice(0, idx).trim();
    component = trimmed.slice(idx + 2).trim();
  } else if (/\.apk$/i.test(trimmed)) {
    return { apkPath: trimmed };
  }

  if (!component) {
    return { ...(apkPath ? { apkPath } : {}) };
  }

  const slashIdx = component.indexOf("/");
  if (slashIdx >= 0) {
    const packageName = component.slice(0, slashIdx).trim();
    const activity = component.slice(slashIdx + 1).trim();
    if (!PACKAGE_NAME_RE.test(packageName)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid Android package name: ${JSON.stringify(packageName)}`);
    }
    if (!activity || !ACTIVITY_NAME_RE.test(activity)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid Android activity name: ${JSON.stringify(activity)}`);
    }
    return {
      ...(apkPath ? { apkPath } : {}),
      packageName,
      activity
    };
  }

  if (!PACKAGE_NAME_RE.test(component)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid Android source/target "${component}". Expected <package>, <package>/<activity>, or <path.apk>[::<package>/<activity>].`
    );
  }

  return {
    ...(apkPath ? { apkPath } : {}),
    packageName: component
  };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Zero-dependency parser for Android `uiautomator dump` XML hierarchy. */
export function parseUiAutomatorXml(xml: string): UiAutomatorSummary {
  const texts: string[] = [];
  const resourceIds: string[] = [];
  const contentDescs: string[] = [];
  const seenTexts = new Set<string>();
  const seenIds = new Set<string>();
  const seenDescs = new Set<string>();
  let nodeCount = 0;

  const nodeRe = /<node\b([^>]*?)\/?>/g;
  const attrRe = /\b(text|resource-id|content-desc)="([^"]*)"/g;
  let nodeMatch: RegExpExecArray | null;
  while ((nodeMatch = nodeRe.exec(xml)) !== null) {
    nodeCount++;
    const attrs = nodeMatch[1];
    attrRe.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrs)) !== null) {
      const name = attrMatch[1];
      const val = decodeXmlEntities(attrMatch[2]).trim();
      if (!val) continue;
      if (name === "text" && !seenTexts.has(val)) {
        seenTexts.add(val);
        texts.push(val);
      } else if (name === "resource-id" && !seenIds.has(val)) {
        seenIds.add(val);
        resourceIds.push(val);
      } else if (name === "content-desc" && !seenDescs.has(val)) {
        seenDescs.add(val);
        contentDescs.push(val);
      }
    }
  }

  return { texts, resourceIds, contentDescs, nodeCount };
}

/** Detect fatal AndroidRuntime crashes in `adb logcat -d` output. */
export function hasFatalAndroidCrash(logcat: string, packageName?: string): AndroidCrashCheckResult {
  const lines = String(logcat || "").split(/\r?\n/);
  const fatalIdx = lines.findIndex(
    (line) => /FATAL EXCEPTION/i.test(line) || /\bE(?:\s+|\/)AndroidRuntime\b/.test(line)
  );
  if (fatalIdx < 0) return { crashed: false };

  const block = lines.slice(fatalIdx, fatalIdx + 8).join("\n");
  if (packageName) {
    const hasProcessLine = lines.slice(fatalIdx, fatalIdx + 6).some((l) => /Process:\s*/.test(l));
    if (hasProcessLine && !block.includes(packageName)) {
      return { crashed: false };
    }
  }
  const excerpt = lines
    .slice(fatalIdx, fatalIdx + 4)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ")
    .slice(0, 240);
  return { crashed: true, excerpt };
}

/**
 * Capture an Android screenshot safely across Windows/macOS/Linux:
 * Uses `adb shell screencap -p /sdcard/.vc_cap.png` followed by `adb pull`
 * (avoiding Windows PowerShell `exec-out >` UTF-16 corruption).
 */
export async function captureAndroidScreenshot(
  serial: string,
  localOutPath: string,
  adbExec: AdbExecFn,
  timeoutMs = 20_000
): Promise<void> {
  const cap = await adbExec(["-s", serial, "shell", "screencap", "-p", ANDROID_REMOTE_SCREENCAP], { timeoutMs });
  assertAdbAvailable(cap);
  if (cap.timedOut || cap.exitCode !== 0) {
    throw new VibecodeError(
      "EXEC_ERROR",
      `adb screencap failed on device ${serial}: ${cap.stderr.trim() || `exit ${String(cap.exitCode)}`}`
    );
  }

  const pull = await adbExec(["-s", serial, "pull", ANDROID_REMOTE_SCREENCAP, localOutPath], { timeoutMs });
  assertAdbAvailable(pull);
  // Best-effort remote cleanup
  try {
    await adbExec(["-s", serial, "shell", "rm", "-f", ANDROID_REMOTE_SCREENCAP], { timeoutMs: 5_000 });
  } catch {
    // ignore cleanup failure
  }

  if (pull.timedOut || pull.exitCode !== 0) {
    throw new VibecodeError(
      "EXEC_ERROR",
      `adb pull failed for screenshot on device ${serial}: ${pull.stderr.trim() || `exit ${String(pull.exitCode)}`}`
    );
  }

  if (!fs.existsSync(localOutPath)) {
    throw new VibecodeError("EXEC_ERROR", `adb pull did not create local screenshot file at ${localOutPath}`);
  }
  const header = fs.readFileSync(localOutPath).subarray(0, 8);
  if (header.length < 8 || !header.equals(PNG_SIG)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Pulled Android screenshot is not a valid PNG file: ${localOutPath}`);
  }
}

/** Dump and pull Android UI hierarchy XML safely via `/sdcard/.vc_ui.xml`. */
export async function captureAndroidUiXml(
  serial: string,
  localXmlPath: string,
  adbExec: AdbExecFn,
  timeoutMs = 20_000
): Promise<string> {
  const dump = await adbExec(["-s", serial, "shell", "uiautomator", "dump", ANDROID_REMOTE_UI_XML], { timeoutMs });
  assertAdbAvailable(dump);
  if (dump.timedOut || dump.exitCode !== 0) {
    throw new VibecodeError(
      "EXEC_ERROR",
      `adb uiautomator dump failed on device ${serial}: ${dump.stderr.trim() || `exit ${String(dump.exitCode)}`}`
    );
  }

  const pull = await adbExec(["-s", serial, "pull", ANDROID_REMOTE_UI_XML, localXmlPath], { timeoutMs });
  assertAdbAvailable(pull);
  try {
    await adbExec(["-s", serial, "shell", "rm", "-f", ANDROID_REMOTE_UI_XML], { timeoutMs: 5_000 });
  } catch {
    // ignore cleanup failure
  }

  if (pull.timedOut || pull.exitCode !== 0 || !fs.existsSync(localXmlPath)) {
    throw new VibecodeError(
      "EXEC_ERROR",
      `adb pull failed for UI hierarchy XML on device ${serial}: ${pull.stderr.trim() || `exit ${String(pull.exitCode)}`}`
    );
  }

  return fs.readFileSync(localXmlPath, "utf8");
}
