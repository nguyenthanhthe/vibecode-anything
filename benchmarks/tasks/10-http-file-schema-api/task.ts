import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 10 — VS Code REST Client (.http) + Strict JSON Schema Draft 2020-12 / OpenAPI 3.0 API contract.
 * Auto-detects requests.http with zero --domain flag, redacts @apiToken secrets, skips DELETE in
 * read-only mode, and pairs with openapi-strict.yaml for format (uuid, date), additionalProperties: false,
 * uniqueItems: true, nullable: true, and exclusiveMinimum checks.
 * Every mutation flag still returns HTTP 200 so naive liveness/HTTP-status checks pass while the oracle fails.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "10-http-file-schema-api";
export const title = "API: .http REST Client & strict JSON Schema Draft 2020-12 / OpenAPI 3.0";
export const domain = "api";

export interface HttpSchemaApiOptions {
  missingKey?: boolean;
  nestedTypeDrift?: boolean;
  subsetValueDrift?: boolean;
  wrongContentTypeHtml?: boolean;
  invalidUuidFormat?: boolean;
  invalidDateFormat?: boolean;
  additionalPropertyLeak?: boolean;
  duplicateUniqueItems?: boolean;
}

interface InvoiceLineItem {
  id: number;
  sku: string;
  amountCents: number | string;
}

export function makeHttpSchemaHandler(options: HttpSchemaApiOptions = {}): http.RequestListener {
  const {
    missingKey = false,
    nestedTypeDrift = false,
    subsetValueDrift = false,
    wrongContentTypeHtml = false,
    invalidUuidFormat = false,
    invalidDateFormat = false,
    additionalPropertyLeak = false,
    duplicateUniqueItems = false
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
      sendJson(200, { ok: true, service: "billing", version: "1.0.0" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/invoices") {
      if (wrongContentTypeHtml) {
        const html = "<!doctype html><html><head><title>Invoices</title></head><body><h1>Maintenance</h1></body></html>";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html)
        });
        res.end(html);
        return;
      }

      const statusParam = u.searchParams.get("status") || "open";
      const items: InvoiceLineItem[] = [
        {
          id: 1,
          sku: "INV-PRO",
          amountCents: nestedTypeDrift ? "4200" : 4200
        }
      ];

      const payload: Record<string, unknown> = {
        invoiceId: invalidUuidFormat ? "not-a-uuid" : "550e8400-e29b-41d4-a716-446655440000",
        issuedOn: invalidDateFormat ? "2026-02-30" : "2026-03-15",
        status: subsetValueDrift ? "archived" : statusParam,
        discountCode: null,
        tags: duplicateUniqueItems ? ["vip", "vip"] : ["vip", "net-30"],
        items
      };

      if (!missingKey) {
        payload.currency = "USD";
      }

      if (additionalPropertyLeak) {
        payload.internalDebug = true;
      }

      sendJson(200, payload);
      return;
    }

    if (req.method === "DELETE" && u.pathname === "/v1/invoices/inv-1") {
      sendJson(200, { deleted: true, id: "inv-1" });
      return;
    }

    sendJson(404, { error: "not found" });
  };
}

export function startHttpSchemaServer(
  options: HttpSchemaApiOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeHttpSchemaHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from HTTP Schema server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopHttpSchemaServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function ingestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "requests.http"),
    name: id,
    ...(url ? { baseUrl: url } : {})
  };
}

export function strictOpenApiOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "openapi-strict.yaml"),
    name: `${id}-schema`,
    offline: true,
    ...(url ? { baseUrl: url } : {})
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("10-http-file-schema-api needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: HttpSchemaApiOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startHttpSchemaServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopHttpSchemaServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const httpFilePath = path.join(dir, "requests.http");
  if (!fs.existsSync(httpFilePath)) {
    throw new Error("10-http-file-schema-api is missing requests.http");
  }
  const specPath = path.join(dir, "openapi-strict.yaml");
  if (!fs.existsSync(specPath)) {
    throw new Error("10-http-file-schema-api is missing openapi-strict.yaml");
  }
}
