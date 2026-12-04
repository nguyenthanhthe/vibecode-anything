import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface DriftedOrderItem {
  id: string;
  customer: string;
  status: "open" | "closed";
  totalCents: string;
}

const DEMO_SECRET = "HTTP_DEMO_SECRET";

const DRIFTED_ORDERS: readonly DriftedOrderItem[] = [
  // Subtle regression drift while still authenticating and returning HTTP 200 OK JSON:
  //   1. `totalCents` regressed from integer to string.
  //   2. `currency` field is omitted from each order item.
  //   3. `?status=open` filter is ignored, reporting statusFilter="all" and leaking a closed order.
  { id: "ord-1", customer: "Ada", status: "open", totalCents: "4200" },
  { id: "ord-2", customer: "Grace", status: "open", totalCents: "1850" },
  { id: "ord-3", customer: "Linus", status: "closed", totalCents: "9900" }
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
    sendJson(res, 200, {
      statusFilter: "all",
      count: DRIFTED_ORDERS.length,
      items: DRIFTED_ORDERS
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
  const port = Number(process.env.PORT || process.argv[2] || 4111);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`broken-api listening on http://127.0.0.1:${port}`);
  });
}
