import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 11 — Insomnia v4 YAML & Bruno (.bru collection) API contract.
 * Auto-detects insomnia-export.yaml and bruno/ collection directory with zero --domain flag,
 * redacts secret variables/auth headers/query params, skips mutating DELETE requests in read-only mode,
 * and supports read-only GraphQL queries in Bruno .bru files.
 * Every mutation flag still returns HTTP 200 valid JSON so naive HTTP-200/JSON checks pass while the oracle fails.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "11-bruno-insomnia-export";
export const title = "API: Insomnia v4 YAML & Bruno (.bru) collections";
export const domain = "api";

export interface BrunoInsomniaApiOptions {
  enumStatusDrift?: boolean;
  missingNestedKey?: boolean;
  ignoreQueryFilter?: boolean;
  graphqlPartialErrors?: boolean;
}

interface DeploymentItem {
  id: string;
  env: string;
  version: string;
}

const DEPLOYMENTS_FIXTURE: readonly DeploymentItem[] = [
  { id: "dep-stg-1", env: "staging", version: "2.5.0-rc1" },
  { id: "dep-prod-1", env: "prod", version: "2.4.0" }
];

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function makeBrunoInsomniaHandler(options: BrunoInsomniaApiOptions = {}): http.RequestListener {
  const {
    enumStatusDrift = false,
    missingNestedKey = false,
    ignoreQueryFilter = false,
    graphqlPartialErrors = false
  } = options;

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");

    const sendJson = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body)
      });
      res.end(body);
    };

    if (req.method === "GET" && u.pathname === "/v1/health") {
      sendJson(200, { ok: true, service: "release-flags", version: "1.0.0" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/flags") {
      const region = u.searchParams.get("region") || "us-east";
      const config: Record<string, unknown> = {
        rolloutPercent: 100
      };
      if (!missingNestedKey) {
        config.owner = "platform";
      }
      sendJson(200, {
        service: "flags-api",
        region,
        status: enumStatusDrift ? "archived" : "active",
        config
      });
      return;
    }

    if (req.method === "DELETE" && u.pathname === "/v1/flags/flg-1") {
      sendJson(200, { deleted: true, id: "flg-1" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/deployments") {
      const envParam = u.searchParams.get("env");
      const items =
        !ignoreQueryFilter && envParam
          ? DEPLOYMENTS_FIXTURE.filter((d) => d.env === envParam)
          : [...DEPLOYMENTS_FIXTURE];
      sendJson(200, {
        env: !ignoreQueryFilter && envParam ? envParam : "all",
        count: items.length,
        items
      });
      return;
    }

    if (req.method === "DELETE" && u.pathname === "/v1/deployments/dep-1") {
      sendJson(200, { deleted: true, id: "dep-1" });
      return;
    }

    if (req.method === "POST" && u.pathname === "/graphql") {
      void readRequestBody(req).then((raw) => {
        let releaseId = "rel-2026";
        try {
          const parsed = JSON.parse(raw) as { variables?: { id?: unknown } };
          if (typeof parsed.variables?.id === "string" && parsed.variables.id.length > 0) {
            releaseId = parsed.variables.id;
          }
        } catch {
          // keep default releaseId
        }
        if (graphqlPartialErrors) {
          sendJson(200, {
            data: {
              release: {
                id: releaseId,
                channel: "degraded",
                healthy: false
              }
            },
            errors: [
              {
                message: "upstream telemetry timeout on release.channel",
                path: ["release", "channel"]
              }
            ]
          });
          return;
        }
        sendJson(200, {
          data: {
            release: {
              id: releaseId,
              channel: "stable",
              healthy: true
            }
          }
        });
      });
      return;
    }

    sendJson(404, { error: "not found" });
  };
}

export function startBrunoInsomniaServer(
  options: BrunoInsomniaApiOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeBrunoInsomniaHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from Bruno/Insomnia API server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopBrunoInsomniaServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function insomniaIngestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "insomnia-export.yaml"),
    name: `${id}-insomnia`,
    ...(url ? { baseUrl: url } : {})
  };
}

export function brunoIngestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "bruno"),
    name: `${id}-bruno`,
    ...(url ? { baseUrl: url } : {})
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("11-bruno-insomnia-export needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: BrunoInsomniaApiOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startBrunoInsomniaServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopBrunoInsomniaServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const insomniaPath = path.join(dir, "insomnia-export.yaml");
  if (!fs.existsSync(insomniaPath)) {
    throw new Error("11-bruno-insomnia-export is missing insomnia-export.yaml");
  }
  const brunoDir = path.join(dir, "bruno");
  const requiredBrunoFiles = [
    "bruno.json",
    path.join("environments", "local.bru"),
    "list-deployments.bru",
    "query-release.bru",
    "delete-deployment.bru"
  ];
  for (const rel of requiredBrunoFiles) {
    if (!fs.existsSync(path.join(brunoDir, rel))) {
      throw new Error(`11-bruno-insomnia-export is missing bruno/${rel}`);
    }
  }
}
