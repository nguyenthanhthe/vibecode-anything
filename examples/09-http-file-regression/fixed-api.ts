import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface OrderRecord {
  id: string;
  customer: string;
  status: "open" | "closed";
  totalCents: number;
  currency: "USD";
}

const DEMO_SECRET = "HTTP_DEMO_SECRET";

const ORDERS: readonly OrderRecord[] = [
  { id: "ord-1", customer: "Ada", status: "open", totalCents: 4200, currency: "USD" },
  { id: "ord-2", customer: "Grace", status: "open", totalCents: 1850, currency: "USD" },
  { id: "ord-3", customer: "Linus", status: "closed", totalCents: 9900, currency: "USD" }
];

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req: IncomingMessage, url: URL): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader !== `Bearer ${DEMO_SECRET}`) {
    return false;
  }
  const tokenParam = url.searchParams.get("token");
  if (tokenParam !== null && tokenParam !== DEMO_SECRET) {
    return false;
  }
  return true;
}

export function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/v1/health") {
    sendJson(res, 200, { ok: true, service: "orders-api", version: "2.1.0" });
    return;
  }

  if (req.method === "GET" && pathname === "/v1/orders") {
    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: "unauthorized", message: "Invalid demo credentials" });
      return;
    }
    const statusParam = url.searchParams.get("status")?.trim() || "";
    const filtered = statusParam ? ORDERS.filter((order) => order.status === statusParam) : ORDERS;
    sendJson(res, 200, {
      statusFilter: statusParam || "all",
      count: filtered.length,
      items: filtered
    });
    return;
  }

  if (req.method === "DELETE" && pathname === "/v1/orders/ord-1") {
    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: "unauthorized", message: "Invalid demo credentials" });
      return;
    }
    sendJson(res, 200, { deleted: "ord-1" });
    return;
  }

  sendJson(res, 404, { error: "not_found", message: `Route ${pathname} not found` });
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4112);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`fixed-api listening on http://127.0.0.1:${port}`);
  });
}
