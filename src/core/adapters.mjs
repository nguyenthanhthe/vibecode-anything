import { spawnSync } from "node:child_process";

function spawnOk(cmd, args) {
  try {
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, shell: useShell });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

async function tryImport(spec) {
  try {
    const mod = await import(spec);
    return mod;
  } catch {
    return null;
  }
}

export async function probeAdapters(deps = {}) {
  const results = {
    playwright: { available: false, installHint: "npm install -D playwright && npx playwright install chromium" },
    ffmpeg: { available: false, installHint: "Install ffmpeg and ensure it is on PATH (or set VIBECODE_FFMPEG_PATH)." },
    ffprobe: { available: false, installHint: "Install ffprobe (part of ffmpeg) and ensure it is on PATH (or set VIBECODE_FFPROBE_PATH)." },
    sharp: { available: false, installHint: "npm install sharp (optional accelerator; native PNG parsing still works)." }
  };

  // playwright
  const pw = await tryImport("playwright");
  if (pw) {
    results.playwright.available = true;
    results.playwright.version = pw.version || "unknown";
  } else {
    const pwc = await tryImport("playwright-core");
    if (pwc) {
      results.playwright.available = true;
      results.playwright.version = pwc.version || "unknown";
    }
  }

  // ffmpeg / ffprobe
  const ffmpegBin = process.env.VIBECODE_FFMPEG_PATH || "ffmpeg";
  const ffprobeBin = process.env.VIBECODE_FFPROBE_PATH || "ffprobe";
  if (spawnOk(ffmpegBin, ["-version"])) {
    results.ffmpeg.available = true;
    results.ffmpeg.path = ffmpegBin;
  }
  if (spawnOk(ffprobeBin, ["-version"])) {
    results.ffprobe.available = true;
    results.ffprobe.path = ffprobeBin;
  }

  // sharp
  const sharpMod = await tryImport("sharp");
  if (sharpMod) {
    results.sharp.available = true;
    try {
      results.sharp.version = sharpMod.default?.versions?.sharp || sharpMod.versions?.sharp || "unknown";
    } catch {
      results.sharp.version = "unknown";
    }
  }

  return results;
}

export async function loadPlaywright(deps = {}) {
  try {
    return await import("playwright");
  } catch {
    try {
      return await import("playwright-core");
    } catch {
      return null;
    }
  }
}

export async function loadSharp(deps = {}) {
  try {
    const mod = await import("sharp");
    return mod.default || mod;
  } catch {
    return null;
  }
}

export function findFfmpeg(deps = {}) {
  const ffmpeg = process.env.VIBECODE_FFMPEG_PATH || "ffmpeg";
  const ffprobe = process.env.VIBECODE_FFPROBE_PATH || "ffprobe";
  const okFfmpeg = spawnOk(ffmpeg, ["-version"]) ? ffmpeg : null;
  const okFfprobe = spawnOk(ffprobe, ["-version"]) ? ffprobe : null;
  return { ffmpeg: okFfmpeg, ffprobe: okFfprobe };
}
