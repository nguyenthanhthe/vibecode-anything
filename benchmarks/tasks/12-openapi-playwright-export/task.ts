import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02 } from "../../../dist/core/types.js";

/**
 * 12 — Reverse OpenAPI 3.0.3 & Playwright Export Roundtrip.
 * Serves both REST API routes (/v1/projects, /v1/projects?status=active, POST /v1/projects, /v1/health)
 * and interactive Web + XHR routes (/, /projects, /api/projects).
 * Every mutation flag keeps HTTP 200/201 + valid JSON/HTML intact so naive liveness checks pass while
 * the roundtripped OpenAPI contract and exported Playwright test suite catch the subtle regressions.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "12-openapi-playwright-export";
export const title = "API & Web: Reverse OpenAPI 3.0.3 & Playwright Export";
export const domain = "api";

export interface OpenApiPlaywrightOptions {
  missingNestedField?: boolean;
  typeDrift?: boolean;
  ignoreQueryFilter?: boolean;
  postSchemaDrift?: boolean;
  flowDomRegression?: boolean;
  networkSchemaDrift?: boolean;
}

interface ProjectRecord {
  id: string;
  name: string;
  status: string;
  progress: number;
}

const PROJECTS_FIXTURE: readonly ProjectRecord[] = [
  { id: "prj-1", name: "Project Atlas", status: "active", progress: 80 },
  { id: "prj-2", name: "Project Borealis", status: "archived", progress: 100 }
];

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function makeOpenApiPlaywrightHandler(
  options: OpenApiPlaywrightOptions = {}
): http.RequestListener {
  const {
    missingNestedField = false,
    typeDrift = false,
    ignoreQueryFilter = false,
    postSchemaDrift = false,
    flowDomRegression = false,
    networkSchemaDrift = false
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

    const sendHtml = (status: number, html: string): void => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html)
      });
      res.end(html);
    };

    if (req.method === "GET" && u.pathname === "/v1/health") {
      sendJson(200, { ok: true, service: "projects-hub" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/projects") {
      const statusFilter = u.searchParams.get("status");
      const filtered =
        !ignoreQueryFilter && statusFilter
          ? PROJECTS_FIXTURE.filter((p) => p.status === statusFilter)
          : [...PROJECTS_FIXTURE];
      const meta: Record<string, unknown> = { version: "1.0.0" };
      if (!missingNestedField) {
        meta.owner = "core-platform";
      }
      const items = filtered.map((p, idx) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        progress: typeDrift && idx === 0 ? String(p.progress) : p.progress
      }));
      sendJson(200, {
        filter: !ignoreQueryFilter && statusFilter ? statusFilter : "all",
        count: items.length,
        meta,
        items
      });
      return;
    }

    if (req.method === "POST" && u.pathname === "/v1/projects") {
      void readRequestBody(req).then((raw) => {
        let name = "Project Nova";
        let owner = "core-platform";
        try {
          const parsed = JSON.parse(raw) as { name?: unknown; owner?: unknown };
          if (typeof parsed.name === "string" && parsed.name.trim()) {
            name = parsed.name.trim();
          }
          if (typeof parsed.owner === "string" && parsed.owner.trim()) {
            owner = parsed.owner.trim();
          }
        } catch {
          // keep deterministic defaults
        }

        if (postSchemaDrift) {
          sendJson(201, {
            id: "prj-created",
            name,
            owner,
            status: "active",
            progress: "10"
          });
          return;
        }

        sendJson(201, {
          id: "prj-created",
          name,
          owner,
          status: "active",
          progress: 10,
          created: true
        });
      });
      return;
    }

    if (req.method === "GET" && u.pathname === "/") {
      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Projects Hub</title></head>" +
          "<body><header><h1>Projects Hub</h1></header>" +
          "<nav><a href=\"/\">Home</a><a href=\"/projects\">Projects</a></nav>" +
          "<main><p>Manage active engineering workspaces.</p></main></body></html>"
      );
      return;
    }

    if (req.method === "GET" && u.pathname === "/projects") {
      const q = (u.searchParams.get("q") || "").trim().toLowerCase();
      const matching = q
        ? PROJECTS_FIXTURE.filter((p) => p.name.toLowerCase().includes(q))
        : [...PROJECTS_FIXTURE];
      const cardsHtml = flowDomRegression
        ? "<p class=\"empty-state\">Loading workspace directory...</p>"
        : matching
            .map(
              (p) =>
                `<article class="project-card" data-id="${escapeHtml(p.id)}">` +
                `<h3>${escapeHtml(p.name)}</h3><span>${escapeHtml(p.status)}</span>` +
                `</article>`
            )
            .join("");

      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Projects Hub</title></head>" +
          "<body><header><h1>Projects Hub</h1></header>" +
          "<nav><a href=\"/\">Home</a><a href=\"/projects\">Projects</a></nav>" +
          "<main>" +
          "<form id=\"filter-form\" method=\"get\" action=\"/projects\">" +
          `<input id="project-search" name="q" value="${escapeHtml(q)}" />` +
          "<button id=\"apply-filter\" type=\"submit\">Apply Filter</button>" +
          "</form>" +
          `<section id="results" data-api="/api/projects">${cardsHtml}</section>` +
          "</main></body></html>"
      );
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/projects") {
      sendJson(200, {
        service: "projects-hub",
        count: networkSchemaDrift ? String(PROJECTS_FIXTURE.length) : PROJECTS_FIXTURE.length,
        items: PROJECTS_FIXTURE.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.status,
          progress: p.progress
        }))
      });
      return;
    }

    sendJson(404, { error: "not found" });
  };
}

export function startOpenApiPlaywrightServer(
  options: OpenApiPlaywrightOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeOpenApiPlaywrightHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from 12-openapi-playwright-export server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopOpenApiPlaywrightServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export function traceIngestOptions({ dir = HERE, url }: { dir?: string; url?: string } = {}) {
  return {
    source: path.join(dir, "projects-trace.har"),
    name: `${id}-trace`,
    ...(url ? { baseUrl: url } : {})
  };
}

export function buildWebPlaywrightContract(baseUrl: string): ContractV02 {
  const contract = makeDefaultContract({
    name: `${id}-web`,
    domain: "web",
    source: baseUrl
  });
  contract.target.domains = ["web"];
  contract.target.sources = [{ id: "src-web", kind: "web", ref: baseUrl, meta: {} }];
  contract.invariants = [
    {
      id: "inv-web-flow-projects",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Projects filter flow renders Project Atlas card with zero console/page errors",
      tags: ["web", "flow", "playwright"],
      sourceId: "src-web",
      input: {
        startPath: "/projects",
        steps: [
          { action: "fill", selector: "#project-search", value: "Atlas" },
          { action: "click", selector: "#apply-filter" },
          { action: "waitForSelector", selector: ".project-card" }
        ]
      },
      expected: {
        visibleText: ["Project Atlas"],
        domAssertions: [{ selector: ".project-card", minCount: 1 }],
        noConsoleErrors: true,
        noPageErrors: true,
        noServerErrors: true
      },
      tolerance: {}
    },
    {
      id: "inv-web-network-projects",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "Projects page triggers GET /api/projects matching integer count JSON schema",
      tags: ["web", "network", "playwright"],
      sourceId: "src-web",
      input: {
        triggerPath: "/projects"
      },
      expected: {
        networkCalls: [
          {
            method: "GET",
            pathPattern: "^/api/projects$",
            status: 200,
            contentType: "application/json",
            jsonSchema: {
              type: "object",
              required: ["service", "count", "items"],
              properties: {
                service: { type: "string" },
                count: { type: "integer" },
                items: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    required: ["id", "name", "status", "progress"],
                    properties: {
                      id: { type: "string" },
                      name: { type: "string" },
                      status: { type: "string" },
                      progress: { type: "integer" }
                    }
                  }
                }
              }
            }
          }
        ]
      },
      tolerance: {}
    }
  ];
  return contract;
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("12-openapi-playwright-export needs a live url");
  return url;
}

export async function withReference<T>(
  { options = {} }: { dir?: string; options?: OpenApiPlaywrightOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startOpenApiPlaywrightServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopOpenApiPlaywrightServer(server);
  }
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const harPath = path.join(dir, "projects-trace.har");
  if (!fs.existsSync(harPath)) {
    throw new Error("12-openapi-playwright-export is missing projects-trace.har");
  }
}
