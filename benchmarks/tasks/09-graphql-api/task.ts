import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 09 — GraphQL SDL API contract (auto-detected without --domain, Query operations
 * with non-null types & enums, safe read-only skip warning for Mutation operations).
 * Reference server is pure Node HTTP on an ephemeral loopback port; supports subtle mutation flags
 * that still return HTTP 200 valid JSON so naive liveness/JSON checks pass while the contract oracle fails.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "09-graphql-api";
export const title = "API: GraphQL SDL auto-ingest (schema types, enums & errors)";
export const domain = "api";

export interface GraphqlApiOptions {
  partialErrorsOn200?: boolean;
  nonNullFieldNull?: boolean;
  enumValueDrift?: boolean;
}

interface OrderItemRecord {
  id: string;
  sku: string;
  priceCents: number;
  status: string;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err: unknown) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function makeGraphqlHandler(options: GraphqlApiOptions = {}): http.RequestListener {
  const {
    partialErrorsOn200 = false,
    nonNullFieldNull = false,
    enumValueDrift = false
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

    if (req.method !== "POST" || u.pathname !== "/graphql") {
      sendJson(404, { error: "not found" });
      return;
    }

    void readJsonBody(req)
      .then((parsed) => {
        const doc =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        const query = doc && typeof doc.query === "string" ? doc.query : "";
        if (!query.trim()) {
          sendJson(400, { errors: [{ message: "missing GraphQL query" }] });
          return;
        }

        const data: Record<string, unknown> = {};

        if (/\bhealth\b/.test(query)) {
          data.health = {
            status: nonNullFieldNull ? null : "ok",
            version: "1.0.0"
          };
        }

        if (/\bcatalog\b/.test(query)) {
          const items: OrderItemRecord[] = [
            {
              id: "ord-1",
              sku: "PRO-1",
              priceCents: 1999,
              status: enumValueDrift ? "ARCHIVED" : "PAID"
            },
            {
              id: "ord-2",
              sku: "PRO-2",
              priceCents: 4900,
              status: "SHIPPED"
            }
          ];
          data.catalog = items;
        }

        if (/\border\b/.test(query)) {
          const idMatch = /\border\s*\(\s*id\s*:\s*"([^"]+)"\s*\)/.exec(query);
          const orderId = idMatch ? idMatch[1] : "sample";
          const item: OrderItemRecord = {
            id: orderId,
            sku: "PRO-1",
            priceCents: 1999,
            status: "PAID"
          };
          data.order = item;
        }

        if (Object.keys(data).length === 0) {
          sendJson(400, { errors: [{ message: "unknown GraphQL operation" }] });
          return;
        }

        const payload: Record<string, unknown> = { data };
        if (partialErrorsOn200) {
          payload.errors = [{ message: "stale cache" }];
        }
        sendJson(200, payload);
      })
      .catch(() => {
        sendJson(400, { errors: [{ message: "invalid JSON body" }] });
      });
  };
}

export function startGraphqlServer(
  options: GraphqlApiOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeGraphqlHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from GraphQL HTTP server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopGraphqlServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function ingestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "schema.graphql"),
    name: id,
    ...(url ? { baseUrl: url } : {})
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("09-graphql-api needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: GraphqlApiOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startGraphqlServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopGraphqlServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const schemaPath = path.join(dir, "schema.graphql");
  if (!fs.existsSync(schemaPath)) {
    throw new Error("09-graphql-api is missing schema.graphql");
  }
}
