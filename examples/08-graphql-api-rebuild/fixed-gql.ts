import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface GraphqlRequestBody {
  query?: unknown;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage): Promise<GraphqlRequestBody | null> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve(null);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as GraphqlRequestBody) : null);
      } catch {
        resolve(null);
      }
    });
    req.on("error", reject);
  });
}

function extractIdArg(query: string): string {
  const match = /\bid\s*:\s*"([^"]+)"/.exec(query);
  return match ? match[1] : "sample";
}

export function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname !== "/graphql") {
    sendJson(res, 404, { error: "not_found", message: `Route ${url.pathname} not found` });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed", message: "Use POST /graphql" });
    return;
  }

  void readJsonBody(req)
    .then((body) => {
      const query = typeof body?.query === "string" ? body.query : "";
      if (!query.trim()) {
        sendJson(res, 400, { errors: [{ message: "Missing GraphQL query string" }] });
        return;
      }

      if (/\bstatus\b/.test(query)) {
        sendJson(res, 200, {
          data: {
            status: {
              healthy: true,
              version: "2.4.0",
              uptimeSeconds: 86400
            }
          }
        });
        return;
      }

      if (/\baccount\b/.test(query)) {
        const id = extractIdArg(query);
        sendJson(res, 200, {
          data: {
            account: {
              id,
              name: "Acme Labs",
              plan: "PRO",
              activeSeats: 12
            }
          }
        });
        return;
      }

      sendJson(res, 200, {
        data: null,
        errors: [{ message: "Unknown GraphQL field" }]
      });
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { errors: [{ message }] });
    });
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4110);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`fixed-gql listening on http://127.0.0.1:${port}/graphql`);
  });
}
