import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertAdbAvailable,
  captureAndroidScreenshot,
  captureAndroidUiXml,
  createDefaultAdbExec,
  hasFatalAndroidCrash,
  parseAndroidSourceSpec,
  parseUiAutomatorXml,
  resolveAndroidDevice
} from "../core/adb.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { saveArtifact } from "../core/store.js";
import { computeDHash, decodeImage } from "../core/visual.js";
import type {
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant
} from "../core/types.js";

const DEFAULT_ANDROID_TIMEOUT_MS = 25_000;
const MAX_UI_TEXTS = 10;
const MAX_UI_RESOURCE_IDS = 10;

export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = typeof options.source === "string" ? options.source.trim() : "";
  if (!source) {
    throw new VibecodeError(
      "TARGET_MISSING",
      "Android ingestor requires --source <package[/activity] or app.apk::package/activity>."
    );
  }

  const spec = parseAndroidSourceSpec(source);
  if (!spec.packageName) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      'Android APK source must include a package name via "<path.apk>::<package>[/<activity>]".'
    );
  }

  const adbExec = deps.adbExec ?? createDefaultAdbExec();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_ANDROID_TIMEOUT_MS;
  const cwd = options.cwd ?? process.cwd();
  const warnings: Diagnostic[] = [];

  const serial = await resolveAndroidDevice(options.device, adbExec, timeoutMs);

  // 1. Optional APK install
  if (spec.apkPath) {
    const resolvedApk = path.resolve(cwd, spec.apkPath);
    const installRes = await adbExec(["-s", serial, "install", "-r", resolvedApk], { timeoutMs, cwd });
    assertAdbAvailable(installRes);
    if (installRes.timedOut || installRes.exitCode !== 0 || /\bFailure\b/i.test(`${installRes.stdout}\n${installRes.stderr}`)) {
      warnings.push({
        code: "EXEC_ERROR",
        message: `adb install failed during ingest: ${(installRes.stderr || installRes.stdout).trim() || `exit ${String(installRes.exitCode)}`}`
      });
    }
  }

  // 2. Package presence check
  const pmRes = await adbExec(["-s", serial, "shell", "pm", "path", spec.packageName], { timeoutMs });
  assertAdbAvailable(pmRes);
  if (pmRes.exitCode !== 0 || !pmRes.stdout.includes("package:")) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Package ${spec.packageName} was not found on device ${serial} via 'pm path'.`
    });
  }

  // 3. Clear logcat & launch activity
  await adbExec(["-s", serial, "logcat", "-c"], { timeoutMs: 5_000 });
  const launchArgs = spec.activity
    ? ["-s", serial, "shell", "am", "start", "-W", "-n", `${spec.packageName}/${spec.activity}`]
    : ["-s", serial, "shell", "monkey", "-p", spec.packageName, "-c", "android.intent.category.LAUNCHER", "1"];
  const launchRes = await adbExec(launchArgs, { timeoutMs });
  assertAdbAvailable(launchRes);
  if (launchRes.exitCode !== 0 || /\bError\b/i.test(`${launchRes.stdout}\n${launchRes.stderr}`)) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Activity launch returned warning/error: ${(launchRes.stderr || launchRes.stdout).trim() || `exit ${String(launchRes.exitCode)}`}`
    });
  }

  // 4. Process alive check
  const pidRes = await adbExec(["-s", serial, "shell", "pidof", spec.packageName], { timeoutMs: 10_000 });
  assertAdbAvailable(pidRes);
  if (pidRes.exitCode !== 0 || !/^\d+/.test(pidRes.stdout.trim())) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Process ${spec.packageName} was not alive during baseline ingest (pidof returned empty).`
    });
  }

  // 5. Logcat fatal crash check
  const logcatRes = await adbExec(["-s", serial, "logcat", "-d", "-s", "AndroidRuntime:E"], { timeoutMs: 10_000 });
  assertAdbAvailable(logcatRes);
  const crashCheck = hasFatalAndroidCrash(logcatRes.stdout, spec.packageName);
  if (crashCheck.crashed) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Fatal AndroidRuntime crash observed during baseline ingest: ${crashCheck.excerpt ?? "FATAL EXCEPTION"}`
    });
  }

  const tmpDir = deps.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-android-ingest-"));
  const ownsTmp = !deps.tmpDir;
  let uiTexts: string[] = [];
  let uiResourceIds: string[] = [];
  const artifactsFiles: Record<string, string> = {};
  const invariants: Invariant[] = [];

  try {
    // 6. UI hierarchy dump
    try {
      const xmlPath = path.join(tmpDir, "ui.xml");
      const xml = await captureAndroidUiXml(serial, xmlPath, adbExec, timeoutMs);
      const parsedUi = parseUiAutomatorXml(xml);
      uiTexts = parsedUi.texts.slice(0, MAX_UI_TEXTS);
      uiResourceIds = parsedUi.resourceIds.slice(0, MAX_UI_RESOURCE_IDS);
    } catch (err: unknown) {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: `UI hierarchy capture skipped during ingest: ${errorMessage(err)}`
      });
    }

    invariants.push({
      id: "inv-android-app",
      domain: "android",
      type: "android_app",
      severity: "hard",
      description: `Android app ${spec.packageName}${spec.activity ? `/${spec.activity}` : ""} launches cleanly without crash and renders expected UI hierarchy`,
      tags: ["android", "adb", "ui"],
      sourceId: "src-1",
      input: {
        packageName: spec.packageName,
        ...(spec.activity ? { activity: spec.activity } : {}),
        ...(spec.apkPath ? { apkPath: spec.apkPath } : {}),
        ...(options.device ? { device: options.device } : {}),
        timeoutMs
      },
      expected: {
        packageInstalled: true,
        activityLaunched: true,
        processAlive: true,
        noFatalCrash: true,
        ...(uiTexts.length > 0 ? { uiTexts } : {}),
        ...(uiResourceIds.length > 0 ? { uiResourceIds } : {})
      },
      tolerance: {}
    });

    // 7. Reference screenshot capture via screencap + adb pull (Windows-safe)
    try {
      const pngPath = path.join(tmpDir, "reference.png");
      await captureAndroidScreenshot(serial, pngPath, adbExec, timeoutMs);
      const relArtifact = saveArtifact(pngPath, "android-reference.png", cwd);
      artifactsFiles.android_reference = relArtifact;

      const decoded = await decodeImage(pngPath, { sharp: deps.sharp });
      const refHash = computeDHash(decoded);

      invariants.push({
        id: "inv-android-visual",
        domain: "android",
        type: "android_visual",
        severity: "soft",
        description: `Android visual parity for ${spec.packageName} against captured reference screenshot`,
        tags: ["android", "adb", "visual"],
        sourceId: "src-1",
        input: {
          packageName: spec.packageName,
          ...(spec.activity ? { activity: spec.activity } : {}),
          ...(options.device ? { device: options.device } : {}),
          referenceArtifact: "android_reference",
          timeoutMs
        },
        expected: {
          nonBlank: true,
          dimensions: { width: decoded.width, height: decoded.height },
          referenceHash: refHash
        },
        tolerance: {
          minSSIM: 0.85,
          maxPixelDiffRatio: 0.15
        }
      });
    } catch (err: unknown) {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: `Android reference screenshot capture skipped during ingest: ${errorMessage(err)}`
      });
    }
  } finally {
    if (ownsTmp) {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }

  return {
    domain: "android",
    sources: [
      {
        id: "src-1",
        kind: "android",
        ref: source,
        meta: {
          packageName: spec.packageName,
          ...(spec.activity ? { activity: spec.activity } : {}),
          ...(spec.apkPath ? { apkPath: spec.apkPath } : {}),
          serial
        }
      }
    ],
    artifacts: {
      root: ".vibecode/artifacts",
      files: artifactsFiles
    },
    invariants,
    warnings
  };
}
