import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>StatusPulse — Service Dashboard</title></head>
<body>
  <header><strong>StatusPulse</strong></header>
  <nav><a href="/">Dashboard</a> <a href="/pricing">Pricing</a></nav>
  <main>
    <h1>StatusPulse Dashboard</h1>
    <h2>Active Monitors</h2>
    <ul>
      <li>API Gateway — 99.98% uptime</li>
      <li>Auth Service — 99.95% uptime</li>
      <li>Billing Worker — 100.00% uptime</li>
    </ul>
  </main>
  <footer>StatusPulse Inc.</footer>
</body>
</html>
`;

const PRICING_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>StatusPulse — Plans</title></head>
<body>
  <header><strong>StatusPulse</strong></header>
  <nav><a href="/">Dashboard</a> <a href="/pricing">Pricing</a></nav>
  <main>
    <h1>Pricing Plans</h1>
    <h2>Choose Your Tier</h2>
    <table>
      <thead><tr><th>Plan</th><th>Checks</th><th>Price</th></tr></thead>
      <tbody>
        <tr><td>Starter</td><td>10 monitors</td><td>$19/mo</td></tr>
        <tr><td>Pro</td><td>50 monitors</td><td>$49/mo</td></tr>
        <tr><td>Team</td><td>200 monitors</td><td>$129/mo</td></tr>
      </tbody>
    </table>
  </main>
  <footer>StatusPulse Inc.</footer>
</body>
</html>
`;

export function handler(req: IncomingMessage, res: ServerResponse): void {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HOME_HTML);
    return;
  }
  if (urlPath === "/pricing") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PRICING_HTML);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

export function createServer(): Server {
  return http.createServer(handler);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || process.argv[2] || 4101);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`reference-app listening on http://127.0.0.1:${port}`);
  });
}
