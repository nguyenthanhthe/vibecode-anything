import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 07 — OpenAPI 3.0.3 YAML API contract ($ref schemas, nested fields, enums, query params, 404 error path).
 * Reference server is pure Node HTTP on an ephemeral loopback port; supports subtle mutation flags
 * that still return HTTP 200 valid JSON so naive liveness/JSON checks pass while the contract oracle fails.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "07-openapi-yaml-api";
export const title = "API: OpenAPI 3.0.3 YAML spec ($ref, nested schema, enum, content-type)";
export const domain = "api";

export interface PetstoreApiOptions {
  nestedTypeMismatch?: boolean;
  missingNestedRequired?: boolean;
  enumDrift?: boolean;
  wrongContentType?: boolean;
}

interface PetRecord {
  id: number;
  name: string;
  status: string;
  owner: {
    id: number;
    handle?: string;
    verified: boolean;
  };
  meta: {
    rating: number | string;
    vaccinated: boolean;
  };
}

function buildPetFixture(): PetRecord[] {
  return [
    {
      id: 1,
      name: "Mochi",
      status: "available",
      owner: { id: 42, handle: "@hana", verified: true },
      meta: { rating: 4.9, vaccinated: true }
    },
    {
      id: 2,
      name: "Biscuit",
      status: "pending",
      owner: { id: 43, handle: "@kai", verified: true },
      meta: { rating: 4.7, vaccinated: true }
    }
  ];
}

export function makePetstoreHandler(options: PetstoreApiOptions = {}): http.RequestListener {
  const {
    nestedTypeMismatch = false,
    missingNestedRequired = false,
    enumDrift = false,
    wrongContentType = false
  } = options;

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const contentType = wrongContentType
      ? "text/plain; charset=utf-8"
      : "application/json; charset=utf-8";

    const sendPayload = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": contentType,
        "content-length": Buffer.byteLength(body)
      });
      res.end(body);
    };

    const pets = buildPetFixture();

    if (req.method === "GET" && u.pathname === "/pets") {
      const statusFilter = u.searchParams.get("status") || "available";
      const items = pets.filter((pet) => pet.status === statusFilter);
      sendPayload(200, {
        statusFilter,
        count: items.length,
        items
      });
      return;
    }

    const petMatch = /^\/pets\/(\d+)$/.exec(u.pathname);
    if (req.method === "GET" && petMatch) {
      const petId = Number(petMatch[1]);
      const found = pets.find((pet) => pet.id === petId);
      if (!found) {
        sendPayload(404, { code: "NOT_FOUND", message: `Pet ${petId} not found` });
        return;
      }
      const pet: PetRecord = {
        ...found,
        owner: { ...found.owner },
        meta: { ...found.meta }
      };
      if (nestedTypeMismatch) {
        pet.meta.rating = String(pet.meta.rating);
      }
      if (missingNestedRequired) {
        delete pet.owner.handle;
      }
      if (enumDrift) {
        pet.status = "archived";
      }
      sendPayload(200, pet);
      return;
    }

    sendPayload(404, { code: "NOT_FOUND", message: `Route ${u.pathname} not found` });
  };
}

export function startPetstoreServer(
  options: PetstoreApiOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makePetstoreHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from Petstore HTTP server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopPetstoreServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function ingestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    domain: "api",
    source: path.join(dir, "petstore.yaml"),
    name: id,
    offline: true,
    ...(url ? { baseUrl: url } : {})
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("07-openapi-yaml-api needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: PetstoreApiOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startPetstoreServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopPetstoreServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const specPath = path.join(dir, "petstore.yaml");
  if (!fs.existsSync(specPath)) {
    throw new Error("07-openapi-yaml-api is missing petstore.yaml");
  }
}
