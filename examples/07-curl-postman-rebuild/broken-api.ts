import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface BrokenOrderItem {
  id: string;
  customer: string;
  status: "open" | "closed";
  totalCents: string;
}

const BROKEN_ORDERS: readonly BrokenOrderItem[] = [
  // Subtle parity bugs while still returning HTTP 200 OK JSON:
  //   1. `totalCents` is serialized as a string instead of an integer.
  //   2. `currency` field is omitted from every order item.
  //   3. `?status=open` query filter is ignored, leaking a closed order.
  { id: "ord-101", customer: "Ada", status: "open", totalCents: "4200" },
  { id: "ord-102", customer: "Grace", status: "open", totalCents: "1850" },
  { id: "ord-103", customer: "Linus", status: "closed", totalCents: "9900" }
];

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

export function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, service: "orders-api", version: "1.0.0" });
    return;
  }

  if (req.method === "GET" && pathname === "/v1/orders") {
    sendJson(res, 200, {
      statusFilter: "all",
      count: BROKEN_ORDERS.length,
      items: BROKEN_ORDERS
    });
    return;
  }

  sendJson(res, 404, { error: "not_found", message: `Route ${pathname} not found` });
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4107);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`broken-api listening on http://127.0.0.1:${port}`);
  });
}
