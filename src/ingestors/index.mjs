import path from "node:path";
import fs from "node:fs";
import { VibecodeError } from "../core/errors.mjs";
import { ingest as ingestCli } from "./cli.mjs";

const INGESTORS = {
  cli: ingestCli,
  script: ingestCli
};

const IMAGE_EXTS_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS_EXT = new Set([".mp4", ".mov", ".webm", ".mkv", ".gif", ".avi", ".m4v"]);
// Sidecar files that legitimately accompany an ordered keyframe directory.
const FRAMES_SIDECAR_EXTS = new Set([".srt", ".vtt"]);

// Lazy-loaded registries for milestone modules (M2-M4/M3 bridges).
const LAZY = {
  image: () => import("./image.mjs"),
  web: () => import("./web.mjs"),
  url: () => import("./web.mjs"),
  api: () => import("./api-repo.mjs"),
  repo: () => import("./api-repo.mjs"),
  video: () => import("./video.mjs"),
  rea: () => import("./bridges.mjs"),
  "cli-anything": () => import("./bridges.mjs")
};

export function listDomains() {
  return [...new Set([...Object.keys(INGESTORS), ...Object.keys(LAZY)])];
}

export function detectDomain(source) {
  if (typeof source !== "string") return "cli";
  const s = source.trim();
  if (/^https?:\/\//i.test(s)) return "web";
  if (fs.existsSync(s)) {
    const st = fs.statSync(s);
    if (st.isDirectory()) {
      // A directory of ordered keyframes (plus optional .srt/.vtt sidecars) is a video
      // reference; anything else is a repo.
      try {
        const entries = fs
          .readdirSync(s)
          .filter((f) => !f.startsWith(".") && !FRAMES_SIDECAR_EXTS.has(path.extname(f).toLowerCase()));
        const images = entries.filter((f) => IMAGE_EXTS_EXT.has(path.extname(f).toLowerCase()));
        if (images.length > 0 && images.length === entries.length) return "video";
      } catch {
        // fall through to repo
      }
      return "repo";
    }
    const ext = path.extname(s).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) return "image";
    if (VIDEO_EXTS_EXT.has(ext)) return "video";
    if (ext === ".json") {
      try {
        const doc = JSON.parse(fs.readFileSync(s, "utf8"));
        if (doc && typeof doc === "object" && !Array.isArray(doc) && (doc.openapi || doc.swagger) && doc.paths) {
          return "api";
        }
      } catch {
        // fall through
      }
    }
  }
  return "cli";
}

export async function getIngestor(domain) {
  if (INGESTORS[domain]) return INGESTORS[domain];
  if (LAZY[domain]) {
    const mod = await LAZY[domain]();
    if (domain === "rea") return (options) => mod.importRea(options.source, options);
    if (domain === "cli-anything") return (options) => mod.importCliAnything(options.source, options);
    if (domain === "api") return mod.ingestApi;
    if (domain === "repo") return mod.ingestRepo;
    return mod.ingest;
  }
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown ingest domain: ${domain}`);
}

export async function ingest(options = {}, deps = {}) {
  const domain = options.domain || detectDomain(options.source);
  const fn = await getIngestor(domain);
  const result = await fn(options, deps);
  return {
    domain: result.domain || domain,
    sources: result.sources || [],
    artifacts: result.artifacts || { root: ".vibecode/artifacts", files: {} },
    invariants: result.invariants || [],
    warnings: result.warnings || []
  };
}
