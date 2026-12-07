import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.js";
import { ingest as ingestCli } from "./cli.js";
import type { Domain, IngestDeps, IngestOptions, IngestResult, IngestorFn } from "../core/types.js";

const INGESTORS: Record<string, IngestorFn> = {
  cli: ingestCli,
  script: ingestCli
};

const OPENAPI_YAML_HEAD_BYTES = 65_536;
const OPENAPI_YAML_HEADER_RE = /^\s*(?:openapi|swagger)\s*:/m;
const OPENAPI_YAML_PATHS_RE = /^\s*paths\s*:/m;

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

const LAZY: Record<string, () => Promise<IngestorFn>> = {
  test: async () => (await import("./test-runner.js")).ingest,
  mcp: async () => (await import("./mcp.js")).ingest,
  api: async () => (await import("./api-repo.js")).ingestApi,
  stream: async () => (await import("./stream.js")).ingest,
  web: async () => (await import("./web.js")).ingest,
  url: async () => (await import("./web.js")).ingest,
  repo: async () => (await import("./api-repo.js")).ingestRepo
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
    if (st.isDirectory()) return "repo";
    const ext = path.extname(s).toLowerCase();
    if (ext === ".har") return "api";
    if (ext === ".yaml" || ext === ".yml") {
      try {
        const head = stripBomText(readFileHeadUtf8(s, OPENAPI_YAML_HEAD_BYTES));
        if (OPENAPI_YAML_HEADER_RE.test(head) && OPENAPI_YAML_PATHS_RE.test(head)) return "api";
      } catch {
        // fall through
      }
    }
    if (ext === ".json") {
      try {
        const doc: unknown = JSON.parse(stripBomText(fs.readFileSync(s, "utf8")));
        if (doc && typeof doc === "object" && !Array.isArray(doc)) {
          const rec = doc as Record<string, unknown>;
          if ((rec.openapi || rec.swagger) && rec.paths) return "api";
        }
      } catch {
        // fall through
      }
    }
  }
  return "cli";
}

export async function getIngestor(domain: string): Promise<IngestorFn> {
  if (INGESTORS[domain]) return INGESTORS[domain];
  if (LAZY[domain]) return LAZY[domain]();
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

  return {
    domain: result.domain || (domain as Domain),
    sources: result.sources || [],
    artifacts: result.artifacts || { root: ".vibecode/artifacts", files: {} },
    invariants: result.invariants || [],
    warnings: result.warnings || []
  };
}
