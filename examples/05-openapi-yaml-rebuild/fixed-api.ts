import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface PetRecord {
  id: number;
  name: string;
  species: "cat" | "dog" | "parrot";
  status: "available" | "pending" | "sold";
}

const PETS: readonly PetRecord[] = [
  { id: 1, name: "Luna", species: "cat", status: "available" },
  { id: 2, name: "Mochi", species: "cat", status: "sold" },
  { id: 3, name: "Koda", species: "dog", status: "available" }
];

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

// Contract-compliant Petstore API implementation matching petstore.yaml 100%:
//   - GET /health returns 200 HealthResponse
//   - GET /pets?status=available filters by status and returns integer count
//   - GET /pets/{id} returns 200 Pet for known IDs and 404 ErrorResponse for missing IDs
export function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, service: "petstore", version: "1.0.0" });
    return;
  }

  if (req.method === "GET" && pathname === "/pets") {
    const statusParam = url.searchParams.get("status")?.trim() || "";
    const filtered = statusParam ? PETS.filter((pet) => pet.status === statusParam) : PETS;
    sendJson(res, 200, {
      statusFilter: statusParam || "all",
      count: filtered.length,
      items: filtered
    });
    return;
  }

  if (req.method === "GET" && pathname.startsWith("/pets/")) {
    const rawId = pathname.slice("/pets/".length);
    const id = /^\d+$/.test(rawId) ? Number.parseInt(rawId, 10) : Number.NaN;
    const pet = Number.isInteger(id) ? PETS.find((entry) => entry.id === id) : undefined;
    if (pet) {
      sendJson(res, 200, pet);
      return;
    }
    sendJson(res, 404, { error: "not_found", message: `Pet ${rawId} not found` });
    return;
  }

  sendJson(res, 404, { error: "not_found", message: `Route ${pathname} not found` });
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4106);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`fixed-api listening on http://127.0.0.1:${port}`);
  });
}
