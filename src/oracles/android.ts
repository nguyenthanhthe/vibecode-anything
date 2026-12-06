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
import { VibecodeError } from "../core/errors.js";
import {
  STRICT_CONTROL_CHARS_RE,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  redactSensitiveText
} from "../core/security.js";
import { resolveWorkspace } from "../core/store.js";
import {
  computeDHash,
  computePixelDiff,
  computeSSIM,
  decodeImage,
  hammingDistanceHex
} from "../core/visual.js";
import type {
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

function resolveAndroidTargetSpec(invariant: Invariant, ctx: OracleContext): {
  packageName: string;
  activity?: string;
  apkPath?: string;
  device?: string;
} {
  const input = invariant.input || {};
  let packageName = typeof input.packageName === "string" ? input.packageName : undefined;
  let activity = typeof input.activity === "string" ? input.activity : undefined;
  let apkPath = typeof input.apkPath === "string" ? input.apkPath : undefined;

  if (ctx.target && ctx.target.trim().length > 0) {
    const parsed = parseAndroidSourceSpec(ctx.target.trim());
    if (parsed.apkPath) apkPath = parsed.apkPath;
    if (parsed.packageName) packageName = parsed.packageName;
    if (parsed.activity) activity = parsed.activity;
  }

  if (!packageName) {
    throw new VibecodeError(
      "TARGET_MISSING",
      `Android invariant ${invariant.id} is missing packageName (provide --target <package[/activity]>).`
    );
  }

  const device = ctx.device || (typeof input.device === "string" ? input.device : undefined);
  return {
    packageName,
    ...(activity ? { activity } : {}),
    ...(apkPath ? { apkPath } : {}),
    ...(device ? { device } : {})
  };
}

function resolveSafeArtifactsDir(ctx: OracleContext): string {
  const raw = ctx.artifactsDir;
  if (typeof raw === "string" && raw.trim().length > 0) {
    if (STRICT_CONTROL_CHARS_RE.test(raw) || isInsideVaultDirectory(raw)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Artifacts directory must remain inside workspace and outside vault directories."
      );
    }
    return path.resolve(raw);
  }
  return resolveWorkspace(ctx.cwd).artifactsDir;
}

function resolveReferenceArtifactPath(invariant: Invariant, ctx: OracleContext): string {
  const refKey = invariant.input?.referenceArtifact;
  if (!refKey || typeof refKey !== "string" || isForbiddenObjectKey(refKey)) {
    throw new VibecodeError("CONTRACT_INVALID", `Invariant ${invariant.id} missing input.referenceArtifact`);
  }
  const files = ctx.contract?.artifacts?.files || {};
  const rel = Object.prototype.hasOwnProperty.call(files, refKey) ? files[refKey] : undefined;
  if (!rel || typeof rel !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", `Reference artifact ${refKey} not found in contract.artifacts.files`);
  }
  if (
    STRICT_CONTROL_CHARS_RE.test(rel) ||
    path.isAbsolute(rel) ||
    /^[A-Za-z]:/.test(rel) ||
    isInsideVaultDirectory(rel)
  ) {
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path must remain inside .vibecode/artifacts.");
  }
  const artifactsDir = resolveSafeArtifactsDir(ctx);
  const abs = path.join(artifactsDir, ...rel.replace(/\\/g, "/").split("/"));
  if (!isPathWithinDir(abs, artifactsDir, { allowEqual: false }) || isInsideVaultDirectory(abs)) {
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path must remain inside .vibecode/artifacts and outside vault directories.");
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Reference artifact missing on disk: ${redactSensitiveText(rel)}`);
  }
  try {
    const realArtifacts = fs.realpathSync(artifactsDir);
    const realAbs = fs.realpathSync(abs);
    if (
      !isPathWithinDir(realAbs, realArtifacts, { allowEqual: false }) ||
      isInsideVaultDirectory(realArtifacts) ||
      isInsideVaultDirectory(realAbs)
    ) {
      throw new VibecodeError("CONFIG_INVALID", "Reference artifact symlink must remain inside .vibecode/artifacts and outside vault directories.");
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path could not be verified safely.");
  }
  return abs;
}

/**
 * Hard invariant oracle for `android_app`:
 * 1. Optional `adb install -r`
 * 2. Package presence (`pm path <pkg>`)
 * 3. Activity launch (`am start -W` or `monkey`)
 * 4. Process alive (`pidof <pkg>`)
 * 5. Zero fatal `AndroidRuntime` crash in `logcat`
 * 6. `uiautomator dump` XML structural assertions (expected view text / resource-ids)
 */
export async function verifyAndroidApp(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const adbExec = deps.adbExec ?? createDefaultAdbExec();
  const timeoutMs = invariant.input?.timeoutMs ?? 25_000;
  const cwd = ctx.cwd ?? process.cwd();
  const targetSpec = resolveAndroidTargetSpec(invariant, ctx);
  const expected = invariant.expected || {};

  const serial = await resolveAndroidDevice(targetSpec.device, adbExec, timeoutMs);
  const failures: string[] = [];
  const metrics: Record<string, unknown> = {
    serial,
    packageName: targetSpec.packageName,
    ...(targetSpec.activity ? { activity: targetSpec.activity } : {})
  };

  // 1. Optional APK install
  if (targetSpec.apkPath) {
    const resolvedApk = path.resolve(cwd, targetSpec.apkPath);
    const installRes = await adbExec(["-s", serial, "install", "-r", resolvedApk], { timeoutMs, cwd });
    assertAdbAvailable(installRes);
    const combined = `${installRes.stdout}\n${installRes.stderr}`;
    if (installRes.timedOut || installRes.exitCode !== 0 || /\bFailure\b/i.test(combined)) {
      failures.push(`adb install failed: ${combined.trim() || `exit ${String(installRes.exitCode)}`}`);
    }
  }

  // 2. Package presence
  if (expected.packageInstalled !== false) {
    const pmRes = await adbExec(["-s", serial, "shell", "pm", "path", targetSpec.packageName], { timeoutMs });
    assertAdbAvailable(pmRes);
    const present = pmRes.exitCode === 0 && pmRes.stdout.includes("package:");
    metrics.packageInstalled = present;
    if (!present) {
      failures.push(`Package ${targetSpec.packageName} not installed on device ${serial}`);
    }
  }

  // 3. Clear logcat & launch activity
  await adbExec(["-s", serial, "logcat", "-c"], { timeoutMs: 5_000 });
  if (expected.activityLaunched !== false) {
    const launchArgs = targetSpec.activity
      ? ["-s", serial, "shell", "am", "start", "-W", "-n", `${targetSpec.packageName}/${targetSpec.activity}`]
      : ["-s", serial, "shell", "monkey", "-p", targetSpec.packageName, "-c", "android.intent.category.LAUNCHER", "1"];
    const launchRes = await adbExec(launchArgs, { timeoutMs });
    assertAdbAvailable(launchRes);
    const combined = `${launchRes.stdout}\n${launchRes.stderr}`;
    const launched = launchRes.exitCode === 0 && !/\bError(?:\s+type\s+\d+)?:/i.test(combined);
    metrics.activityLaunched = launched;
    if (!launched) {
      failures.push(`Activity launch failed for ${targetSpec.packageName}: ${combined.trim() || `exit ${String(launchRes.exitCode)}`}`);
    }
  }

  // 4. Process alive check (`pidof <pkg>`)
  if (expected.processAlive !== false) {
    const pidRes = await adbExec(["-s", serial, "shell", "pidof", targetSpec.packageName], { timeoutMs: 10_000 });
    assertAdbAvailable(pidRes);
    const pidMatch = /^\d+/.exec(pidRes.stdout.trim());
    const alive = pidRes.exitCode === 0 && Boolean(pidMatch);
    metrics.processAlive = alive;
    if (pidMatch) metrics.pid = Number(pidMatch[0]);
    if (!alive) {
      failures.push(`Process ${targetSpec.packageName} is not running (pidof returned empty)`);
    }
  }

  // 5. Logcat fatal AndroidRuntime crash check
  if (expected.noFatalCrash !== false) {
    const logcatRes = await adbExec(["-s", serial, "logcat", "-d", "-s", "AndroidRuntime:E"], { timeoutMs: 10_000 });
    assertAdbAvailable(logcatRes);
    const crash = hasFatalAndroidCrash(logcatRes.stdout, targetSpec.packageName);
    metrics.fatalCrashDetected = crash.crashed;
    if (crash.crashed) {
      failures.push(`Fatal AndroidRuntime crash detected in logcat: ${crash.excerpt ?? "FATAL EXCEPTION"}`);
    }
  }

  // 6. uiautomator dump XML structural assertions
  const wantTexts = Array.isArray(expected.uiTexts) ? expected.uiTexts : [];
  const wantIds = Array.isArray(expected.uiResourceIds) ? expected.uiResourceIds : [];
  if (wantTexts.length > 0 || wantIds.length > 0) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-android-ui-"));
    try {
      const xml = await captureAndroidUiXml(serial, path.join(tmpDir, "ui.xml"), adbExec, timeoutMs);
      const parsed = parseUiAutomatorXml(xml);
      metrics.uiNodeCount = parsed.nodeCount;
      const textSet = new Set(parsed.texts);
      const idSet = new Set(parsed.resourceIds);
      for (const expectedText of wantTexts) {
        if (!textSet.has(expectedText) && !parsed.texts.some((t) => t.includes(expectedText))) {
          failures.push(`UI hierarchy missing expected text ${JSON.stringify(expectedText)}`);
        }
      }
      for (const expectedId of wantIds) {
        if (!idSet.has(expectedId)) {
          failures.push(`UI hierarchy missing expected resource-id ${JSON.stringify(expectedId)}`);
        }
      }
    } catch (err: unknown) {
      failures.push(`UI hierarchy dump failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }

  const safeFailures = failures.map((f) => redactSensitiveText(f));
  return {
    status: safeFailures.length === 0 ? "pass" : "fail",
    score: safeFailures.length === 0 ? 1 : 0,
    failures: safeFailures,
    metrics
  };
}

/**
 * Soft invariant oracle for `android_visual`:
 * Captures screenshot via `adb shell screencap -p /sdcard/.vc_cap.png && adb pull`
 * and compares perceptual visual parity against reference PNG artifact.
 */
export async function verifyAndroidVisual(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const adbExec = deps.adbExec ?? createDefaultAdbExec();
  const timeoutMs = invariant.input?.timeoutMs ?? 25_000;
  const device = ctx.device || (typeof invariant.input?.device === "string" ? invariant.input.device : undefined);
  const serial = await resolveAndroidDevice(device, adbExec, timeoutMs);
  const refPath = resolveReferenceArtifactPath(invariant, ctx);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-android-vis-"));
  try {
    const candPath = path.join(tmpDir, "candidate.png");
    await captureAndroidScreenshot(serial, candPath, adbExec, timeoutMs);

    const [refImg, candImg] = await Promise.all([
      decodeImage(refPath, { sharp: deps.sharp }),
      decodeImage(candPath, { sharp: deps.sharp })
    ]);

    const { ssim } = computeSSIM(refImg, candImg);
    const pixel = computePixelDiff(refImg, candImg, { colorDelta: invariant.tolerance?.colorDelta ?? 0.1 });
    const refHash = invariant.expected?.referenceHash || computeDHash(refImg);
    const candHash = computeDHash(candImg);
    const hammingDistance = hammingDistanceHex(refHash, candHash);

    const minSSIM = invariant.tolerance?.minSSIM ?? ctx.contract?.thresholds?.defaults?.minSSIM ?? 0.85;
    const maxPixelDiffRatio =
      invariant.tolerance?.maxPixelDiffRatio ?? ctx.contract?.thresholds?.defaults?.maxPixelDiffRatio ?? 0.15;

    const failures: string[] = [];
    if (ssim < minSSIM) {
      failures.push(`Android screenshot SSIM ${ssim.toFixed(4)} < minSSIM ${minSSIM}`);
    }
    if (pixel.diffRatio > maxPixelDiffRatio) {
      failures.push(`Android screenshot pixelDiffRatio ${pixel.diffRatio.toFixed(4)} > maxPixelDiffRatio ${maxPixelDiffRatio}`);
    }

    return {
      status: failures.length === 0 ? "pass" : "fail",
      score: Math.max(0, Math.min(1, ssim)),
      failures,
      metrics: {
        serial,
        ssim,
        pixelDiffRatio: pixel.diffRatio,
        hammingDistance,
        width: candImg.width,
        height: candImg.height
      }
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (invariant.type === "android_visual") {
    return verifyAndroidVisual(invariant, ctx, deps);
  }
  return verifyAndroidApp(invariant, ctx, deps);
}
