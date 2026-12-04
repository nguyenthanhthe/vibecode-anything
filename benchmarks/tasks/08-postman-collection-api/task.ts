import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 08 — Postman Collection v2.1 API contract (auto-detected without --domain, nested folders,
 * query params, saved 200 JSON schema + subset assertions).
 * Reference server is pure Node HTTP on an ephemeral loopback port; supports subtle mutation flags
 * that still return HTTP 200 valid JSON so naive liveness/JSON checks pass while the contract oracle fails.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "08-postman-collection-api";
export const title = "API: Postman Collection v2.1 auto-ingest (saved schema & subset)";
export const domain = "api";

export interface CatalogApiOptions {
  arrayItemTypeDrift?: boolean;
  missingSavedField?: boolean;
  wrongSubsetStatus?: boolean;
}

interface CatalogItem {
  id: number;
  sku: string;
  priceCents: number | string;
}

export function makeCatalogHandler(options: CatalogApiOptions = {}): http.RequestListener {
  const {
    arrayItemTypeDrift = false,
    missingSavedField = false,
    wrongSubsetStatus = false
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
      sendJson(200, { ok: true, service: "catalog", version: "2.1.0" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/catalog") {
      const activeParam = u.searchParams.get("active");
      const items: CatalogItem[] = [
        {
          id: 1,
          sku: "PRO-1",
          priceCents: arrayItemTypeDrift ? "1999" : 1999
        }
      ];
      const payload: Record<string, unknown> = {
        status: wrongSubsetStatus ? "paused" : activeParam === "false" ? "inactive" : "active",
        items
      };
      if (!missingSavedField) {
        payload.currency = "USD";
      }
      sendJson(200, payload);
      return;
    }

    sendJson(404, { error: "not found" });
  };
}

export function startCatalogServer(
  options: CatalogApiOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeCatalogHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from Catalog HTTP server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopCatalogServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function ingestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "collection.postman_collection.json"),
    name: id,
    ...(url ? { baseUrl: url } : {})
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("08-postman-collection-api needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: CatalogApiOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startCatalogServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopCatalogServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const collectionPath = path.join(dir, "collection.postman_collection.json");
  if (!fs.existsSync(collectionPath)) {
    throw new Error("08-postman-collection-api is missing collection.postman_collection.json");
  }
}
