import { spawnSync } from "node:child_process";
import type { AdapterProbeResults, PlaywrightLike, SharpLike } from "./types.js";

function spawnOk(cmd: string, args: readonly string[]): boolean {
  try {
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, shell: useShell });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

async function tryImport(spec: string): Promise<Record<string, unknown> | null> {
  try {
    const mod = (await import(spec)) as Record<string, unknown>;
    return mod;
  } catch {
    return null;
  }
}

function readSharpVersion(mod: Record<string, unknown>): string {
  try {
    const def = mod.default as { versions?: { sharp?: unknown } } | undefined;
    const top = mod.versions as { sharp?: unknown } | undefined;
    const ver = def?.versions?.sharp ?? top?.sharp;
    return typeof ver === "string" && ver ? ver : "unknown";
  } catch {
    return "unknown";
  }
}

export async function probeAdapters(_deps: unknown = {}): Promise<AdapterProbeResults> {
  const results: AdapterProbeResults = {
    playwright: { available: false, installHint: "npm install -D playwright && npx playwright install chromium" },
    ffmpeg: { available: false, installHint: "Install ffmpeg and ensure it is on PATH (or set VIBECODE_FFMPEG_PATH)." },
    ffprobe: { available: false, installHint: "Install ffprobe (part of ffmpeg) and ensure it is on PATH (or set VIBECODE_FFPROBE_PATH)." },
    sharp: { available: false, installHint: "npm install sharp (optional accelerator; native PNG parsing still works)." }
  };

  // playwright
  const pw = await tryImport("playwright");
  if (pw) {
    results.playwright.available = true;
    results.playwright.version = typeof pw.version === "string" ? pw.version : "unknown";
  } else {
    const pwc = await tryImport("playwright-core");
    if (pwc) {
      results.playwright.available = true;
      results.playwright.version = typeof pwc.version === "string" ? pwc.version : "unknown";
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
    results.sharp.version = readSharpVersion(sharpMod);
  }

  return results;
}

export async function loadPlaywright(_deps: unknown = {}): Promise<PlaywrightLike | null> {
  const pw = await tryImport("playwright");
  if (pw) return pw as unknown as PlaywrightLike;
  const pwc = await tryImport("playwright-core");
  if (pwc) return pwc as unknown as PlaywrightLike;
  return null;
}

export async function loadSharp(_deps: unknown = {}): Promise<SharpLike | null> {
  const mod = await tryImport("sharp");
  if (!mod) return null;
  return (mod.default || mod) as unknown as SharpLike;
}

export function findFfmpeg(_deps: unknown = {}): { ffmpeg: string | null; ffprobe: string | null } {
  const ffmpeg = process.env.VIBECODE_FFMPEG_PATH || "ffmpeg";
  const ffprobe = process.env.VIBECODE_FFPROBE_PATH || "ffprobe";
  const okFfmpeg = spawnOk(ffmpeg, ["-version"]) ? ffmpeg : null;
  const okFfprobe = spawnOk(ffprobe, ["-version"]) ? ffprobe : null;
  return { ffmpeg: okFfmpeg, ffprobe: okFfprobe };
}
