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

// Plausible-looking AI draft: every route returns HTTP 200 OK JSON so naive smoke tests pass,
// yet it has three contract bugs caught by differential verification against petstore.yaml:
//   1. GET /pets returns `count` as a string ("3") instead of an integer.
//   2. GET /pets?status=available ignores the query filter and leaks a "sold" pet.
//   3. GET /pets/999 returns HTTP 200 { ok: false, pet: null } instead of HTTP 404 ErrorResponse.
export function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, service: "petstore", version: "1.0.0" });
    return;
  }

  if (req.method === "GET" && pathname === "/pets") {
    sendJson(res, 200, {
      statusFilter: "all",
      count: String(PETS.length),
      items: PETS
    });
    return;
  }

  if (req.method === "GET" && pathname.startsWith("/pets/")) {
    const id = Number.parseInt(pathname.slice("/pets/".length), 10);
    const pet = PETS.find((entry) => entry.id === id);
    if (pet) {
      sendJson(res, 200, pet);
      return;
    }
    // Bug: returns 200 OK instead of 404 ErrorResponse
    sendJson(res, 200, { ok: false, pet: null });
    return;
  }

  sendJson(res, 404, { error: "not_found", message: `Route ${pathname} not found` });
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4105);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`broken-api listening on http://127.0.0.1:${port}`);
  });
}
