#!/usr/bin/env node
import http from "node:http";
import type { AddressInfo } from "node:net";

const tasks = [
  { id: 1, title: "Write spec", status: "todo" },
  { id: 2, title: "Sketch layout", status: "doing" },
  { id: 3, title: "Ship v0", status: "done" }
];
let nextId = 4;

function page(title: string): string {
  const columns = ["todo", "doing", "done"];
  const cards = tasks
    .map((t) => `<li data-id="${t.id}" data-status="${t.status}">${t.title}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Mini Kanban</title></head>
<body>
  <header><h1>Mini Kanban</h1></header>
  <nav><a href="/">Board</a> · <a href="/board">Full board</a></nav>
  <main>
    <h2>${title}</h2>
    <form method="post" action="/api/tasks">
      <input name="title" placeholder="New task" aria-label="New task">
      <button type="submit">Add task</button>
    </form>
    <ul id="tasks">${cards}</ul>
    ${columns
      .map(
        (c) =>
          `<section data-column="${c}"><h2>${c[0].toUpperCase() + c.slice(1)}</h2><ul>${tasks
            .filter((t) => t.status === c)
            .map((t) => `<li>${t.title}</li>`)
            .join("")}</ul></section>`
      )
      .join("\n    ")}
  </main>
  <footer>vibecode-anything benchmark fixture</footer>
</body>
</html>`;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendHtml(res: http.ServerResponse, html: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
  res.end(html);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/board")) {
    sendHtml(res, page(url.pathname === "/board" ? "All tasks" : "Today"));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/tasks") {
    sendJson(res, 200, { tasks });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/tasks") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { title?: unknown; status?: unknown } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        sendJson(res, 400, { error: "invalid json" });
        return;
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) {
        sendJson(res, 422, { error: "title is required" });
        return;
      }
      const task = { id: nextId++, title, status: typeof body.status === "string" ? body.status : "todo" };
      tasks.push(task);
      sendJson(res, 201, task);
    });
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found");
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  process.stdout.write(`LISTENING ${port}\n`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
