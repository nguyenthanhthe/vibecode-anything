import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCdpPlaywright, isCdpPlaywright } from "./cdp-browser.js";
import { VibecodeError, errorMessage } from "./errors.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "./exec.js";
import type {
  AdapterProbeResults,
  IngestDeps,
  PlaywrightBrowserLike,
  PlaywrightLaunchOptions,
  PlaywrightLike,
  SharpLike,
  VerifyDeps
} from "./types.js";

export interface SystemBrowserInfo {
  path: string;
  name: string;
}

export interface FindSystemBrowserDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsSync?: (p: string) => boolean;
}

export interface AdapterProbeDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  globalRoot?: string | null;
  findSystemBrowser?: typeof findSystemBrowser;
}

export interface LaunchBrowserOptions extends PlaywrightLaunchOptions {
  source?: "playwright" | "playwright-core";
  featureName?: string;
  env?: NodeJS.ProcessEnv;
  findSystemBrowser?: typeof findSystemBrowser;
}

type PlaywrightSource = "playwright" | "playwright-core" | "cdp";

interface PlaywrightMeta {
  source: PlaywrightSource;
  packagePath?: string;
}

interface ResolvedPlaywrightPackage {
  source: PlaywrightSource;
  pw: PlaywrightLike;
  packagePath?: string;
  version: string;
}

const PLAYWRIGHT_INSTALL_HINT = "npm install -D playwright && npx playwright install chromium";
const PLAYWRIGHT_CORE_BROWSER_HINT =
  "playwright-core was found, but no system Chrome/Edge/Chromium browser was detected. Install Google Chrome or Microsoft Edge, set VIBECODE_CHROME_PATH to a browser executable, or run: npm install -D playwright && npx playwright install chromium";
const MISSING_EXECUTABLE_RE = /executable doesn't exist|failed to launch|not found|enoent/i;

const playwrightMeta = new WeakMap<object, PlaywrightMeta>();
let cachedGlobalRoot: string | null | undefined;

function safeExists(existsFn: (p: string) => boolean, targetPath: string): boolean {
  try {
    return existsFn(targetPath);
  } catch {
    return false;
  }
}

function spawnOk(cmd: string, args: readonly string[]): boolean {
  try {
    const res = isWindowsCmdShim(cmd)
      ? (() => {
          const spec = buildWindowsCmdSpawn(cmd, args);
          return spawnSync(spec.command, spec.args, {
            encoding: "utf8",
            timeout: 5000,
            shell: false,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
            windowsHide: true
          });
        })()
      : spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, shell: false, windowsHide: true });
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

export function findSystemBrowser(deps: FindSystemBrowserDeps = {}): SystemBrowserInfo | null {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exists = deps.existsSync ?? fs.existsSync;

  const customPath = env.VIBECODE_CHROME_PATH?.trim();
  if (customPath && safeExists(exists, customPath)) {
    return { path: customPath, name: "VIBECODE_CHROME_PATH" };
  }

  const candidates: SystemBrowserInfo[] = [];
  if (platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    candidates.push(
      { path: path.win32.join(programFiles, "Google\\Chrome\\Application\\chrome.exe"), name: "Google Chrome" },
      { path: path.win32.join(programFilesX86, "Google\\Chrome\\Application\\chrome.exe"), name: "Google Chrome" }
    );
    if (env.LOCALAPPDATA) {
      candidates.push({
        path: path.win32.join(env.LOCALAPPDATA, "Google\\Chrome\\Application\\chrome.exe"),
        name: "Google Chrome"
      });
    }
    candidates.push(
      { path: path.win32.join(programFiles, "Microsoft\\Edge\\Application\\msedge.exe"), name: "Microsoft Edge" },
      { path: path.win32.join(programFilesX86, "Microsoft\\Edge\\Application\\msedge.exe"), name: "Microsoft Edge" }
    );
    // Discover Playwright cached Chromium binaries (%LOCALAPPDATA%\ms-playwright)
    if (env.LOCALAPPDATA && !deps.existsSync) {
      const msPwDir = path.win32.join(env.LOCALAPPDATA, "ms-playwright");
      try {
        if (fs.existsSync(msPwDir)) {
          const entries = fs.readdirSync(msPwDir).sort().reverse();
          for (const e of entries) {
            if (e.startsWith("chromium-")) {
              candidates.push({ path: path.win32.join(msPwDir, e, "chrome-win64\\chrome.exe"), name: "Playwright Chromium" });
              candidates.push({ path: path.win32.join(msPwDir, e, "chrome-win\\chrome.exe"), name: "Playwright Chromium" });
            } else if (e.startsWith("chromium_headless_shell-")) {
              candidates.push({ path: path.win32.join(msPwDir, e, "chrome-headless-shell-win64\\chrome-headless-shell.exe"), name: "Playwright Chromium Headless" });
              candidates.push({ path: path.win32.join(msPwDir, e, "chrome-win\\headless_shell.exe"), name: "Playwright Chromium Headless" });
            }
          }
        }
      } catch { /* ignore unreadable cache */ }
    }
  } else if (platform === "darwin") {
    candidates.push(
      { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", name: "Google Chrome" },
      { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", name: "Microsoft Edge" },
      { path: "/Applications/Chromium.app/Contents/MacOS/Chromium", name: "Chromium" }
    );
    if (!deps.existsSync) {
      const msPwDir = path.posix.join(env.HOME || os.homedir(), "Library/Caches/ms-playwright");
      try {
        if (fs.existsSync(msPwDir)) {
          for (const e of fs.readdirSync(msPwDir).sort().reverse()) {
            if (e.startsWith("chromium-")) {
              candidates.push({ path: path.posix.join(msPwDir, e, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"), name: "Playwright Chromium" });
              candidates.push({ path: path.posix.join(msPwDir, e, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"), name: "Playwright Chromium" });
            }
          }
        }
      } catch { /* ignore */ }
    }
  } else {
    candidates.push(
      { path: "/usr/bin/google-chrome", name: "Google Chrome" },
      { path: "/usr/bin/google-chrome-stable", name: "Google Chrome" },
      { path: "/usr/bin/chromium", name: "Chromium" },
      { path: "/usr/bin/chromium-browser", name: "Chromium" },
      { path: "/usr/bin/microsoft-edge", name: "Microsoft Edge" }
    );
    if (!deps.existsSync) {
      const msPwDir = path.posix.join(env.HOME || os.homedir(), ".cache/ms-playwright");
      try {
        if (fs.existsSync(msPwDir)) {
          for (const e of fs.readdirSync(msPwDir).sort().reverse()) {
            if (e.startsWith("chromium-")) {
              candidates.push({ path: path.posix.join(msPwDir, e, "chrome-linux/chrome"), name: "Playwright Chromium" });
            }
          }
        }
      } catch { /* ignore */ }
    }
  }

  for (const candidate of candidates) {
    if (safeExists(exists, candidate.path)) {
      return candidate;
    }
  }
  return null;
}

function resolveGlobalNpmRoot(deps: AdapterProbeDeps): string | null {
  if (deps.globalRoot !== undefined) {
    const trimmed = deps.globalRoot?.trim();
    return trimmed ? trimmed : null;
  }
  if (cachedGlobalRoot !== undefined) return cachedGlobalRoot;
  // Fast env-based check avoids ~350ms synchronous `cmd.exe /c npm.cmd root -g` on Windows.
  const env = deps.env ?? process.env;
  const directCandidates: string[] = [];
  if (env.npm_config_prefix) {
    directCandidates.push(
      process.platform === "win32"
        ? path.join(env.npm_config_prefix, "node_modules")
        : path.join(env.npm_config_prefix, "lib", "node_modules")
    );
  }
  if (process.platform === "win32" && env.APPDATA) {
    directCandidates.push(path.join(env.APPDATA, "npm", "node_modules"));
  }
  for (const dir of directCandidates) {
    if (safeExists(fs.existsSync, dir)) {
      cachedGlobalRoot = dir;
      return cachedGlobalRoot;
    }
  }
  try {
    const isWin = process.platform === "win32";
    const res = isWin
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm.cmd", "root", "-g"], {
          encoding: "utf8",
          timeout: 3000,
          windowsHide: true
        })
      : spawnSync("npm", ["root", "-g"], {
          encoding: "utf8",
          timeout: 3000,
          windowsHide: true
        });
    const out = !res.error && res.status === 0 ? String(res.stdout ?? "").trim() : "";
    cachedGlobalRoot = out || null;
  } catch {
    cachedGlobalRoot = null;
  }
  return cachedGlobalRoot;
}

function extractExportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;
  for (const key of ["import", "node", "default"]) {
    const nested = extractExportTarget(rec[key]);
    if (nested) return nested;
  }
  return null;
}

function resolveDirectPackageEntry(pkgDir: string, probeBaseDir: string): string | null {
  try {
    return createRequire(path.join(probeBaseDir, "_probe_.js")).resolve(pkgDir);
  } catch {
    // Fall back to reading package.json for pure-ESM packages without a require condition.
  }
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!safeExists(fs.existsSync, pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      main?: unknown;
      module?: unknown;
      exports?: unknown;
    };
    const candidates: Array<string | null> = [];
    if (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)) {
      const exportsObj = pkg.exports as Record<string, unknown>;
      candidates.push(extractExportTarget(exportsObj["."]), extractExportTarget(pkg.exports));
    } else {
      candidates.push(extractExportTarget(pkg.exports));
    }
    if (typeof pkg.module === "string") candidates.push(pkg.module);
    if (typeof pkg.main === "string") candidates.push(pkg.main);
    candidates.push("index.mjs", "index.js");

    for (const rel of candidates) {
      if (!rel) continue;
      const abs = path.resolve(pkgDir, rel);
      if (safeExists(fs.existsSync, abs) && fs.statSync(abs).isFile()) {
        return abs;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveSpecInDir(dir: string, spec: string, preferDirect: boolean): string | null {
  const resolvedDir = path.resolve(dir);
  if (preferDirect) {
    const directPkgDir = path.join(resolvedDir, spec);
    if (safeExists(fs.existsSync, path.join(directPkgDir, "package.json"))) {
      const directEntry = resolveDirectPackageEntry(directPkgDir, resolvedDir);
      if (directEntry) return directEntry;
    }
    try {
      return createRequire(path.join(resolvedDir, "_probe_.js")).resolve(spec);
    } catch {
      return null;
    }
  }

  try {
    return createRequire(path.join(resolvedDir, "package.json")).resolve(spec);
  } catch {
    const nodeModulesPkgDir = path.join(resolvedDir, "node_modules", spec);
    if (safeExists(fs.existsSync, path.join(nodeModulesPkgDir, "package.json"))) {
      return resolveDirectPackageEntry(nodeModulesPkgDir, resolvedDir);
    }
    return null;
  }
}

function resolveOwnPackagePath(spec: string): string | undefined {
  try {
    const resolved = import.meta.resolve(spec);
    if (resolved.startsWith("file:")) {
      return fileURLToPath(resolved);
    }
    return resolved;
  } catch {
    try {
      return createRequire(import.meta.url).resolve(spec);
    } catch {
      return undefined;
    }
  }
}

function extractPlaywright(mod: Record<string, unknown>): PlaywrightLike | null {
  const direct = mod as Partial<PlaywrightLike>;
  if (direct.chromium && typeof direct.chromium.launch === "function") {
    return direct as PlaywrightLike;
  }
  const def = mod.default as Partial<PlaywrightLike> | undefined;
  if (def && typeof def === "object" && def.chromium && typeof def.chromium.launch === "function") {
    return def as PlaywrightLike;
  }
  return null;
}

function readVersionValue(candidate: unknown): string | null {
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  if (typeof candidate === "function") {
    try {
      const out = (candidate as () => unknown)();
      if (typeof out === "string" && out.trim()) return out.trim();
    } catch {
      return null;
    }
  }
  return null;
}

function readVersionFromPackageJson(packagePath: string | undefined, spec: string): string | null {
  if (!packagePath) return null;
  let dir = path.dirname(packagePath);
  let fallbackVersion: string | null = null;
  for (let depth = 0; depth < 6; depth++) {
    const pkgJson = path.join(dir, "package.json");
    if (safeExists(fs.existsSync, pkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJson, "utf8")) as { name?: unknown; version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          if (parsed.name === spec) return parsed.version.trim();
          if (!fallbackVersion) fallbackVersion = parsed.version.trim();
        }
      } catch {
        // Ignore unreadable package.json files and keep walking up.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallbackVersion;
}

function readPlaywrightVersion(
  mod: Record<string, unknown>,
  packagePath: string | undefined,
  spec: string
): string {
  const def = mod.default as Record<string, unknown> | undefined;
  const direct = readVersionValue(mod.version) ?? (def && typeof def === "object" ? readVersionValue(def.version) : null);
  if (direct) return direct;
  return readVersionFromPackageJson(packagePath, spec) ?? "unknown";
}

function recordPlaywrightMeta(mod: Record<string, unknown>, pw: PlaywrightLike, meta: PlaywrightMeta): void {
  playwrightMeta.set(mod, meta);
  playwrightMeta.set(pw as object, meta);
  if (mod.default && typeof mod.default === "object") {
    playwrightMeta.set(mod.default as object, meta);
  }
}

async function resolvePackage(
  spec: PlaywrightSource,
  deps: AdapterProbeDeps
): Promise<ResolvedPlaywrightPackage | null> {
  const candidates: Array<{ mod: Record<string, unknown>; packagePath?: string }> = [];

  const ownMod = await tryImport(spec);
  if (ownMod) {
    candidates.push({ mod: ownMod, packagePath: resolveOwnPackagePath(spec) });
  }

  if (candidates.length === 0) {
    const cwd = deps.cwd ?? process.cwd();
    const cwdEntry = resolveSpecInDir(cwd, spec, false);
    if (cwdEntry) {
      const mod = await tryImport(pathToFileURL(cwdEntry).href);
      if (mod) candidates.push({ mod, packagePath: cwdEntry });
    }
  }

  if (candidates.length === 0) {
    const env = deps.env ?? process.env;
    const nodePathDirs = (env.NODE_PATH ?? "")
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const dir of nodePathDirs) {
      const entry = resolveSpecInDir(dir, spec, true);
      if (!entry) continue;
      const mod = await tryImport(pathToFileURL(entry).href);
      if (mod) {
        candidates.push({ mod, packagePath: entry });
        break;
      }
    }
  }

  if (candidates.length === 0) {
    const globalRoot = resolveGlobalNpmRoot(deps);
    if (globalRoot) {
      const entry = resolveSpecInDir(globalRoot, spec, true);
      if (entry) {
        const mod = await tryImport(pathToFileURL(entry).href);
        if (mod) candidates.push({ mod, packagePath: entry });
      }
    }
  }

  for (const candidate of candidates) {
    const pw = extractPlaywright(candidate.mod);
    if (!pw) continue;
    const meta: PlaywrightMeta = {
      source: spec,
      ...(candidate.packagePath ? { packagePath: candidate.packagePath } : {})
    };
    recordPlaywrightMeta(candidate.mod, pw, meta);
    return {
      source: spec,
      pw,
      ...(candidate.packagePath ? { packagePath: candidate.packagePath } : {}),
      version: readPlaywrightVersion(candidate.mod, candidate.packagePath, spec)
    };
  }
  return null;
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

function toProbeDeps(deps: AdapterProbeDeps | IngestDeps | VerifyDeps): AdapterProbeDeps {
  const record = deps as Record<string, unknown>;
  return {
    ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
    ...(record.env && typeof record.env === "object" ? { env: record.env as NodeJS.ProcessEnv } : {}),
    ...(record.globalRoot === null || typeof record.globalRoot === "string"
      ? { globalRoot: record.globalRoot }
      : {}),
    ...(typeof record.findSystemBrowser === "function"
      ? { findSystemBrowser: record.findSystemBrowser as typeof findSystemBrowser }
      : {})
  };
}

export async function probeAdapters(deps: AdapterProbeDeps = {}): Promise<AdapterProbeResults> {
  const env = deps.env ?? process.env;
  const discoverBrowser = deps.findSystemBrowser ?? findSystemBrowser;
  const browser = discoverBrowser({ env });

  const results: AdapterProbeResults = {
    playwright: { available: false, installHint: PLAYWRIGHT_INSTALL_HINT },
    ffmpeg: { available: false, installHint: "Install ffmpeg and ensure it is on PATH (or set VIBECODE_FFMPEG_PATH)." },
    ffprobe: { available: false, installHint: "Install ffprobe (part of ffmpeg) and ensure it is on PATH (or set VIBECODE_FFPROBE_PATH)." },
    sharp: { available: false, installHint: "npm install sharp (optional accelerator; native PNG parsing still works)." }
  };

  if (browser) {
    results.playwright.browserPath = browser.path;
    results.playwright.browserName = browser.name;
  }

  const resolvedPw = (await resolvePackage("playwright", deps)) ?? (await resolvePackage("playwright-core", deps));
  if (resolvedPw) {
    results.playwright.source = resolvedPw.source;
    results.playwright.version = resolvedPw.version;
    if (resolvedPw.packagePath) {
      results.playwright.packagePath = resolvedPw.packagePath;
    }
    if (resolvedPw.source === "playwright-core" && !browser) {
      results.playwright.available = false;
      results.playwright.installHint = PLAYWRIGHT_CORE_BROWSER_HINT;
    } else {
      results.playwright.available = true;
    }
  } else if (browser && env.VIBECODE_DISABLE_CDP !== "1" && typeof globalThis.WebSocket === "function") {
    results.playwright.available = true;
    results.playwright.source = "cdp" as PlaywrightSource;
    results.playwright.version = "built-in";
  }

  const ffmpegBin = env.VIBECODE_FFMPEG_PATH || "ffmpeg";
  const ffprobeBin = env.VIBECODE_FFPROBE_PATH || "ffprobe";
  if (spawnOk(ffmpegBin, ["-version"])) {
    results.ffmpeg.available = true;
    results.ffmpeg.path = ffmpegBin;
  }
  if (spawnOk(ffprobeBin, ["-version"])) {
    results.ffprobe.available = true;
    results.ffprobe.path = ffprobeBin;
  }

  const sharpMod = await tryImport("sharp");
  if (sharpMod) {
    results.sharp.available = true;
    results.sharp.version = readSharpVersion(sharpMod);
  }

  return results;
}

export async function loadPlaywright(deps: AdapterProbeDeps | IngestDeps | VerifyDeps = {}): Promise<PlaywrightLike | null> {
  const probeDeps = toProbeDeps(deps);
  const resolved = (await resolvePackage("playwright", probeDeps)) ?? (await resolvePackage("playwright-core", probeDeps));
  if (resolved) return resolved.pw;
  const env = probeDeps.env ?? process.env;
  if (env.VIBECODE_DISABLE_CDP === "1" || typeof globalThis.WebSocket !== "function") {
    return null;
  }
  const discoverBrowser = probeDeps.findSystemBrowser ?? findSystemBrowser;
  const browser = discoverBrowser({ env });
  if (!browser) return null;
  const cdpPw = createCdpPlaywright(browser.path);
  playwrightMeta.set(cdpPw, { source: "cdp" });
  return cdpPw;
}

export function getPlaywrightBackend(pw: unknown): "cdp" | "playwright" {
  if (isCdpPlaywright(pw)) return "cdp";
  if (pw && typeof pw === "object" && playwrightMeta.get(pw as object)?.source === "cdp") {
    return "cdp";
  }
  return "playwright";
}

export async function launchBrowser(
  pw: PlaywrightLike,
  options?: LaunchBrowserOptions
): Promise<PlaywrightBrowserLike> {
  const env = options?.env ?? process.env;
  const featureName = options?.featureName || "Browser automation";
  const discoverBrowser = options?.findSystemBrowser ?? findSystemBrowser;
  const normalizedPw = extractPlaywright(pw as unknown as Record<string, unknown>) ?? pw;
  const meta = playwrightMeta.get(pw as object) ?? playwrightMeta.get(normalizedPw as object);
  const isCore =
    options?.source === "playwright-core" || (options?.source === undefined && meta?.source === "playwright-core");

  const envChrome = env.VIBECODE_CHROME_PATH?.trim();
  const exe =
    options?.executablePath ||
    (envChrome && safeExists(fs.existsSync, envChrome) ? envChrome : undefined);

  const baseOpts: PlaywrightLaunchOptions = {
    headless: options?.headless ?? true,
    ...(options?.args ? { args: options.args } : {})
  };
  const hint = isCore ? PLAYWRIGHT_CORE_BROWSER_HINT : PLAYWRIGHT_INSTALL_HINT;

  if (exe) {
    try {
      return await normalizedPw.chromium.launch({ ...baseOpts, executablePath: exe });
    } catch (err: unknown) {
      throw new VibecodeError(
        "ADAPTER_MISSING",
        `${featureName} requires Playwright Chromium (${errorMessage(err)})`,
        { adapter: "playwright", installHint: hint }
      );
    }
  }

  if (isCore) {
    const browser = discoverBrowser({ env });
    if (!browser) {
      throw new VibecodeError(
        "ADAPTER_MISSING",
        `${featureName} requires Playwright Chromium (playwright-core found, but no system browser binary was detected)`,
        { adapter: "playwright", installHint: PLAYWRIGHT_CORE_BROWSER_HINT }
      );
    }
    try {
      return await normalizedPw.chromium.launch({ ...baseOpts, executablePath: browser.path });
    } catch (err: unknown) {
      throw new VibecodeError(
        "ADAPTER_MISSING",
        `${featureName} requires Playwright Chromium (${errorMessage(err)})`,
        { adapter: "playwright", installHint: PLAYWRIGHT_CORE_BROWSER_HINT }
      );
    }
  }

  try {
    return await normalizedPw.chromium.launch(baseOpts);
  } catch (err: unknown) {
    const msg = errorMessage(err);
    if (MISSING_EXECUTABLE_RE.test(msg)) {
      const browser = discoverBrowser({ env });
      if (browser) {
        try {
          return await normalizedPw.chromium.launch({ ...baseOpts, executablePath: browser.path });
        } catch (retryErr: unknown) {
          throw new VibecodeError(
            "ADAPTER_MISSING",
            `${featureName} requires Playwright Chromium (${errorMessage(retryErr)})`,
            { adapter: "playwright", installHint: PLAYWRIGHT_INSTALL_HINT }
          );
        }
      }
    }
    throw new VibecodeError(
      "ADAPTER_MISSING",
      `${featureName} requires Playwright Chromium (${msg})`,
      { adapter: "playwright", installHint: PLAYWRIGHT_INSTALL_HINT }
    );
  }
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
