import path from "node:path";
import fs from "node:fs";
import { VibecodeError } from "../core/errors.js";
import { ingest as ingestCli } from "./cli.js";
import { isPostmanCollectionDoc } from "./bridges.js";
import { isCurlCommandText } from "./curl.js";
import { isGraphqlIntrospectionDoc, isGraphqlSchemaText } from "./graphql.js";
import { isHttpFileText } from "./http-file.js";
import { isBrunoCollectionDir, isBrunoFileText, isInsomniaExportDoc } from "./api-collections.js";
import { isAsyncApiDoc, isAsyncApiText } from "./asyncapi.js";
import { isOpenRpcDoc, isOpenRpcText } from "./openrpc.js";
import { isProtoSchemaText } from "./proto.js";
import type { Domain, IngestDeps, IngestOptions, IngestResult, IngestorFn } from "../core/types.js";

const INGESTORS: Record<string, IngestorFn> = {
  cli: ingestCli,
  script: ingestCli
};

const IMAGE_EXTS_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS_EXT = new Set([".mp4", ".mov", ".webm", ".mkv", ".gif", ".avi", ".m4v"]);
// Sidecar files that legitimately accompany an ordered keyframe directory.
const FRAMES_SIDECAR_EXTS = new Set([".srt", ".vtt"]);
const OPENAPI_YAML_HEAD_BYTES = 65_536;
const OPENAPI_YAML_HEADER_RE = /^\s*(?:openapi|swagger)\s*:/m;
const OPENAPI_YAML_PATHS_RE = /^\s*paths\s*:/m;
const INSOMNIA_YAML_TYPE_RE = /^\s*_type\s*:\s*['"]?export['"]?\s*$/m;
const INSOMNIA_YAML_FORMAT_RE = /^\s*__export_format\s*:\s*4\b/m;

function stripBomText(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function readFileHeadUtf8(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// Lazy-loaded registries for milestone modules (M2-M4/M3 bridges).
const LAZY: Record<string, () => Promise<IngestorFn>> = {
  image: async () => (await import("./image.js")).ingest,
  web: async () => (await import("./web.js")).ingest,
  url: async () => (await import("./web.js")).ingest,
  api: async () => (await import("./api-repo.js")).ingestApi,
  repo: async () => (await import("./api-repo.js")).ingestRepo,
  video: async () => (await import("./video.js")).ingest,
  rea: async () => {
    const mod = await import("./bridges.js");
    return (options = {}) => mod.importRea(options.source || "", options);
  },
  "cli-anything": async () => {
    const mod = await import("./bridges.js");
    return (options = {}) => mod.importCliAnything(options.source || "", options);
  },
  postman: async () => {
    const mod = await import("./bridges.js");
    return (options = {}) => mod.importPostmanCollection(options.source || "", options);
  },
  curl: async () => (await import("./curl.js")).ingestCurl,
  graphql: async () => (await import("./graphql.js")).ingestGraphql,
  "http-file": async () => (await import("./http-file.js")).ingestHttpFile,
  insomnia: async () => {
    const mod = await import("./api-collections.js");
    return (options = {}, deps = {}) => mod.importInsomniaExport(options.source || "", options, deps);
  },
  bruno: async () => {
    const mod = await import("./api-collections.js");
    return (options = {}, deps = {}) => mod.ingestBrunoCollection(options.source || "", options, deps);
  },
  asyncapi: async () => (await import("./asyncapi.js")).ingestAsyncApi,
  openrpc: async () => (await import("./openrpc.js")).ingestOpenRpc,
  proto: async () => (await import("./proto.js")).ingestProto,
  test: async () => (await import("./test-runner.js")).ingest,
  android: async () => (await import("./android.js")).ingest,
  mcp: async () => (await import("./mcp.js")).ingest,
  stream: async () => (await import("./stream.js")).ingest
};

export function listDomains(): string[] {
  return [...new Set([...Object.keys(INGESTORS), ...Object.keys(LAZY)])];
}

export function detectDomain(source: unknown): Domain {
  if (typeof source !== "string") return "cli";
  const s = source.trim();
  if (/^wss?:\/\//i.test(s)) return "stream";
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
        // fall through to bruno / repo
      }
      if (isBrunoCollectionDir(s)) return "api";
      return "repo";
    }
    const ext = path.extname(s).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) return "image";
    if (VIDEO_EXTS_EXT.has(ext)) return "video";
    if (ext === ".har") return "api";
    if (ext === ".curl") return "api";
    if (ext === ".bru") return "api";
    if (ext === ".http" || ext === ".rest") return "api";
    if (ext === ".graphql" || ext === ".gql") return "api";
    if (ext === ".proto") return "api";
    if (ext === ".sh" || ext === ".txt") {
      try {
        const head = readFileHeadUtf8(s, OPENAPI_YAML_HEAD_BYTES);
        if (isCurlCommandText(head)) return "api";
        if (isHttpFileText(head)) return "api";
        if (isGraphqlSchemaText(head)) return "api";
        if (isBrunoFileText(head)) return "api";
        if (isProtoSchemaText(head)) return "api";
      } catch {
        // fall through
      }
    }
    if (ext === ".yaml" || ext === ".yml") {
      try {
        const head = stripBomText(readFileHeadUtf8(s, OPENAPI_YAML_HEAD_BYTES));
        if (isOpenRpcText(head)) return "api";
        if (isAsyncApiText(head)) return "api";
        if (OPENAPI_YAML_HEADER_RE.test(head) && OPENAPI_YAML_PATHS_RE.test(head)) return "api";
        if (INSOMNIA_YAML_TYPE_RE.test(head) && INSOMNIA_YAML_FORMAT_RE.test(head)) return "api";
      } catch {
        // fall through
      }
    }
    if (ext === ".json") {
      try {
        const doc: unknown = JSON.parse(stripBomText(fs.readFileSync(s, "utf8")));
        if (doc && typeof doc === "object" && !Array.isArray(doc)) {
          const rec = doc as Record<string, unknown>;
          if (isOpenRpcDoc(doc)) return "api";
          if (isAsyncApiDoc(doc)) return "api";
          if ((rec.openapi || rec.swagger) && rec.paths) return "api";
          if (isPostmanCollectionDoc(doc)) return "api";
          if (isInsomniaExportDoc(doc)) return "api";
          if (isGraphqlIntrospectionDoc(doc)) return "api";
        }
      } catch {
        // fall through
      }
    }
  }
  if (isCurlCommandText(s)) return "api";
  if (isHttpFileText(s)) return "api";
  if (isBrunoFileText(s)) return "api";
  if (isGraphqlSchemaText(s)) return "api";
  if (isOpenRpcText(s)) return "api";
  if (isAsyncApiText(s)) return "api";
  if (isProtoSchemaText(s)) return "api";
  if (s.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (isOpenRpcDoc(parsed)) return "api";
      if (isAsyncApiDoc(parsed)) return "api";
      if (isInsomniaExportDoc(parsed)) return "api";
    } catch {
      // ignore
    }
  } else if (INSOMNIA_YAML_TYPE_RE.test(s) && INSOMNIA_YAML_FORMAT_RE.test(s)) {
    return "api";
  }
  return "cli";
}

export async function getIngestor(domain: string): Promise<IngestorFn> {
  if (INGESTORS[domain]) return INGESTORS[domain];
  if (LAZY[domain]) {
    return LAZY[domain]();
  }
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unknown ingest domain: ${domain}`);
}

export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const effectiveOptions: IngestOptions =
    options.force !== undefined && options.forceManifest === undefined
      ? { ...options, forceManifest: options.force }
      : options;
  const hasFromCommands = typeof effectiveOptions.fromCommands === "string" && effectiveOptions.fromCommands.trim().length > 0;
  const hasFromHar = typeof effectiveOptions.fromHar === "string" && effectiveOptions.fromHar.trim().length > 0;
  if (hasFromCommands && hasFromHar) {
    throw new VibecodeError("CONTRACT_INVALID", "Cannot combine --from-commands and --from-har in a single ingest.");
  }

  let domain: string;
  let result: IngestResult;
  const resolvedSourceHar =
    !hasFromHar &&
    !hasFromCommands &&
    typeof effectiveOptions.source === "string" &&
    effectiveOptions.source.trim().length > 0 &&
    (!effectiveOptions.domain || effectiveOptions.domain === "api")
      ? (() => {
          const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), effectiveOptions.source.trim());
          if (path.extname(candidate).toLowerCase() !== ".har") return null;
          try {
            return fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : null;
          } catch {
            return null;
          }
        })()
      : null;

  if (hasFromCommands) {
    domain = "cli";
    const { ingestFromCommands } = await import("./trace.js");
    result = await ingestFromCommands(effectiveOptions, deps);
  } else if (hasFromHar) {
    domain = "api";
    const { ingestFromHar } = await import("./trace.js");
    result = await ingestFromHar(effectiveOptions, deps);
  } else if (resolvedSourceHar) {
    domain = "api";
    const { ingestFromHar } = await import("./trace.js");
    result = await ingestFromHar({ ...effectiveOptions, fromHar: resolvedSourceHar }, deps);
  } else {
    let postmanSource: string | null = null;
    let insomniaSource: string | null = null;
    let asyncapiSource: string | null = null;
    let openrpcSource: string | null = null;
    if (
      typeof effectiveOptions.source === "string" &&
      effectiveOptions.source.trim().length > 0 &&
      (!effectiveOptions.domain || effectiveOptions.domain === "api")
    ) {
      const trimmed = effectiveOptions.source.trim();
      const hasNewline = /[\r\n]/.test(trimmed);
      if (trimmed.startsWith("{")) {
        try {
          const parsed: unknown = JSON.parse(stripBomText(trimmed));
          if (isOpenRpcDoc(parsed)) {
            openrpcSource = trimmed;
          } else if (isAsyncApiDoc(parsed)) {
            asyncapiSource = trimmed;
          } else if (isPostmanCollectionDoc(parsed)) {
            postmanSource = trimmed;
          } else if (isInsomniaExportDoc(parsed)) {
            insomniaSource = trimmed;
          }
        } catch {
          // fall through
        }
      } else if (!hasNewline) {
        const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
        const ext = path.extname(candidate).toLowerCase();
        if (ext === ".json") {
          try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              const parsed: unknown = JSON.parse(stripBomText(fs.readFileSync(candidate, "utf8")));
              if (isOpenRpcDoc(parsed)) {
                openrpcSource = candidate;
              } else if (isAsyncApiDoc(parsed)) {
                asyncapiSource = candidate;
              } else if (isPostmanCollectionDoc(parsed)) {
                postmanSource = candidate;
              } else if (isInsomniaExportDoc(parsed)) {
                insomniaSource = candidate;
              }
            }
          } catch {
            // ignore malformed JSON here and let downstream ingestor report structured error
          }
        } else if (ext === ".yaml" || ext === ".yml") {
          try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              const head = stripBomText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES));
              if (isOpenRpcText(head)) {
                openrpcSource = candidate;
              } else if (isAsyncApiText(head)) {
                asyncapiSource = candidate;
              } else if (INSOMNIA_YAML_TYPE_RE.test(head) && INSOMNIA_YAML_FORMAT_RE.test(head)) {
                insomniaSource = candidate;
              }
            }
          } catch {
            // ignore read errors here
          }
        }
      } else if (isOpenRpcText(trimmed)) {
        openrpcSource = trimmed;
      } else if (isAsyncApiText(trimmed)) {
        asyncapiSource = trimmed;
      } else if (INSOMNIA_YAML_TYPE_RE.test(trimmed) && INSOMNIA_YAML_FORMAT_RE.test(trimmed)) {
        insomniaSource = trimmed;
      }
    }
    if (openrpcSource) {
      domain = "api";
      const { ingestOpenRpc } = await import("./openrpc.js");
      result = await ingestOpenRpc(effectiveOptions, deps);
    } else if (asyncapiSource) {
      domain = "api";
      const { ingestAsyncApi } = await import("./asyncapi.js");
      result = await ingestAsyncApi(effectiveOptions, deps);
    } else if (postmanSource) {
      domain = "api";
      const { importPostmanCollection } = await import("./bridges.js");
      result = await importPostmanCollection(postmanSource, effectiveOptions);
    } else if (insomniaSource) {
      domain = "api";
      const { importInsomniaExport } = await import("./api-collections.js");
      result = await importInsomniaExport(insomniaSource, effectiveOptions, deps);
    } else {
      let routeCurl = false;
      if (
        typeof effectiveOptions.source === "string" &&
        effectiveOptions.source.trim().length > 0 &&
        (!effectiveOptions.domain || effectiveOptions.domain === "api")
      ) {
        const trimmed = effectiveOptions.source.trim();
        if (isCurlCommandText(trimmed)) {
          routeCurl = true;
        } else if (!/[\r\n]/.test(trimmed)) {
          const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
          const ext = path.extname(candidate).toLowerCase();
          if (ext === ".curl" || ext === ".sh" || ext === ".txt") {
            try {
              if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                if (ext === ".curl" || isCurlCommandText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES))) {
                  routeCurl = true;
                }
              }
            } catch {
              // fall through
            }
          }
        }
      }
      if (routeCurl) {
        domain = "api";
        const { ingestCurl } = await import("./curl.js");
        result = await ingestCurl(effectiveOptions, deps);
      } else {
        let routeGraphql = false;
        if (
          typeof effectiveOptions.source === "string" &&
          effectiveOptions.source.trim().length > 0 &&
          (!effectiveOptions.domain || effectiveOptions.domain === "api")
        ) {
          const trimmed = effectiveOptions.source.trim();
          if (isGraphqlSchemaText(trimmed)) {
            routeGraphql = true;
          } else if (!/[\r\n]/.test(trimmed)) {
            const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
            const ext = path.extname(candidate).toLowerCase();
            if (ext === ".graphql" || ext === ".gql") {
              routeGraphql = true;
            } else if (ext === ".json") {
              try {
                if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                  const parsed: unknown = JSON.parse(fs.readFileSync(candidate, "utf8"));
                  if (isGraphqlIntrospectionDoc(parsed)) {
                    routeGraphql = true;
                  }
                }
              } catch {
                // fall through
              }
            } else if (ext === ".txt") {
              try {
                if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                  if (isGraphqlSchemaText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES))) {
                    routeGraphql = true;
                  }
                }
              } catch {
                // fall through
              }
            }
          } else if (trimmed.startsWith("{")) {
            try {
              const parsed: unknown = JSON.parse(trimmed);
              if (isGraphqlIntrospectionDoc(parsed)) {
                routeGraphql = true;
              }
            } catch {
              // fall through
            }
          }
        }
        if (routeGraphql) {
          domain = "api";
          const { ingestGraphql } = await import("./graphql.js");
          result = await ingestGraphql(effectiveOptions, deps);
        } else {
          let routeHttpFile = false;
          if (
            typeof effectiveOptions.source === "string" &&
            effectiveOptions.source.trim().length > 0 &&
            (!effectiveOptions.domain || effectiveOptions.domain === "api")
          ) {
            const trimmed = effectiveOptions.source.trim();
            if (isHttpFileText(trimmed)) {
              routeHttpFile = true;
            } else if (!/[\r\n]/.test(trimmed)) {
              const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
              const ext = path.extname(candidate).toLowerCase();
              if (ext === ".http" || ext === ".rest") {
                routeHttpFile = true;
              } else if (ext === ".txt") {
                try {
                  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                    if (isHttpFileText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES))) {
                      routeHttpFile = true;
                    }
                  }
                } catch {
                  // fall through
                }
              }
            }
          }
          if (routeHttpFile) {
            domain = "api";
            const { ingestHttpFile } = await import("./http-file.js");
            result = await ingestHttpFile(effectiveOptions, deps);
          } else {
            let routeBruno = false;
            if (
              typeof effectiveOptions.source === "string" &&
              effectiveOptions.source.trim().length > 0 &&
              (!effectiveOptions.domain || effectiveOptions.domain === "api")
            ) {
              const trimmed = effectiveOptions.source.trim();
              if (isBrunoFileText(trimmed)) {
                routeBruno = true;
              } else if (!/[\r\n]/.test(trimmed)) {
                const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
                const ext = path.extname(candidate).toLowerCase();
                if (ext === ".bru") {
                  routeBruno = true;
                } else if (isBrunoCollectionDir(candidate)) {
                  routeBruno = true;
                } else if (ext === ".txt") {
                  try {
                    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                      if (isBrunoFileText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES))) {
                        routeBruno = true;
                      }
                    }
                  } catch {
                    // fall through
                  }
                }
              }
            }
            if (routeBruno) {
              domain = "api";
              const { ingestBrunoCollection } = await import("./api-collections.js");
              result = await ingestBrunoCollection(effectiveOptions.source || "", effectiveOptions, deps);
            } else {
              let routeProto = false;
              if (
                typeof effectiveOptions.source === "string" &&
                effectiveOptions.source.trim().length > 0 &&
                (!effectiveOptions.domain || effectiveOptions.domain === "api")
              ) {
                const trimmed = effectiveOptions.source.trim();
                if (isProtoSchemaText(trimmed)) {
                  routeProto = true;
                } else if (!/[\r\n]/.test(trimmed)) {
                  const candidate = path.resolve(effectiveOptions.cwd || process.cwd(), trimmed);
                  const ext = path.extname(candidate).toLowerCase();
                  if (ext === ".proto") {
                    routeProto = true;
                  } else if (ext === ".txt") {
                    try {
                      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                        if (isProtoSchemaText(readFileHeadUtf8(candidate, OPENAPI_YAML_HEAD_BYTES))) {
                          routeProto = true;
                        }
                      }
                    } catch {
                      // fall through
                    }
                  }
                }
              }
              if (routeProto) {
                domain = "api";
                const { ingestProto } = await import("./proto.js");
                result = await ingestProto(effectiveOptions, deps);
              } else {
                const hasSource = typeof effectiveOptions.source === "string" && effectiveOptions.source.trim().length > 0;
                const hasApiFlow =
                  effectiveOptions.flow !== undefined &&
                  effectiveOptions.flow !== null &&
                  (Array.isArray(effectiveOptions.flow) ||
                    (typeof effectiveOptions.flow === "object" &&
                      Array.isArray((effectiveOptions.flow as { steps?: unknown }).steps)));
                domain = effectiveOptions.domain || (!hasSource && hasApiFlow ? "api" : detectDomain(effectiveOptions.source));
                const fn = await getIngestor(domain);
                result = await fn(effectiveOptions, deps);
              }
            }
          }
        }
      }
    }
  }

  return {
    domain: result.domain || (domain as Domain),
    sources: result.sources || [],
    artifacts: result.artifacts || { root: ".vibecode/artifacts", files: {} },
    invariants: result.invariants || [],
    warnings: result.warnings || []
  };
}
