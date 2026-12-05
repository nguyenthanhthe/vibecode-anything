import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_ROUTE_FILE_BYTES,
  extractFileSystemRoutes,
  extractRoutesFromSource,
  safeReadTextFile
} from "../dist/discovery/routes.js";
import { discoverProject, formatPrettyDiscovery } from "../dist/discovery/discover.js";
import type { ProjectDiscoveryReport } from "../dist/discovery/discover.js";
import { VibecodeError } from "../dist/core/errors.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function writeFixtureFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function withTempDir(prefix: string, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function assertAllPosixPaths(report: ProjectDiscoveryReport): void {
  assert.equal(report.rootDir.includes("\\"), false, `rootDir should use forward slashes: ${report.rootDir}`);
  for (const m of report.manifests) {
    assert.equal(m.path.includes("\\"), false, `manifest path should be POSIX: ${m.path}`);
  }
  for (const ep of report.entrypoints) {
    if (ep.path) assert.equal(ep.path.includes("\\"), false, `entrypoint path should be POSIX: ${ep.path}`);
    assert.equal(ep.source.includes("\\"), false, `entrypoint source should be POSIX: ${ep.source}`);
  }
  for (const r of report.routes) {
    assert.equal(r.source.includes("\\"), false, `route source should be POSIX: ${r.source}`);
  }
  for (const s of report.specs) {
    assert.equal(s.path.includes("\\"), false, `spec path should be POSIX: ${s.path}`);
  }
}

test("dogfood: discoverProject on vibecode-anything repository itself", () => {
  const report = discoverProject(REPO_ROOT);

  assert.equal(report.ok, true);
  assert.equal(report.schemaVersion, "1.0.0");
  assert.equal(report.projectName, "vibecode-anything");
  assert.ok(report.ecosystems.includes("node"));
  assert.equal(report.primaryDomain, "cli");
  assert.ok(report.suggestedDomains.includes("cli"));
  assert.ok(report.suggestedDomains.includes("repo"));

  // Verifies CLI bin `dist/cli.js` and repo exports
  const cliEntry = report.entrypoints.find((e) => e.kind === "cli" && e.name === "vibecode-anything");
  assert.ok(cliEntry, "should discover vibecode-anything CLI bin");
  assert.equal(cliEntry.path, "dist/cli.js");
  assert.equal(cliEntry.command, "node dist/cli.js");

  const repoEntries = report.entrypoints.filter((e) => e.kind === "repo");
  assert.ok(repoEntries.some((e) => e.path === "dist/index.js"), "should discover package.json runtime export dist/index.js");
  assert.ok(repoEntries.some((e) => e.path === "src/index.ts"), "should discover src/index.ts");
  assert.ok(
    !repoEntries.some((e) => (e.path ?? "").endsWith(".d.ts")),
    "must never pick .d.ts type declarations as runtime repo exports"
  );

  // Ready-to-run lock & ingest commands
  assert.ok(report.commands.some((c) => c.action === "lock" && c.command.includes("vibecode-anything lock")));
  assert.ok(report.commands.some((c) => c.action === "ingest" && c.command.includes("vibecode-anything ingest")));

  // All paths normalized to POSIX forward slashes
  assertAllPosixPaths(report);

  // Zero secrets or vault paths emitted
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(".vibecode-vault"), false);
  assert.equal(serialized.includes("holdouts.json"), false);
});

test("Express/Fastify/Hono/Koa routes, OpenAPI/HTTP/GraphQL/Postman/HAR specs, and safe port inference", () => {
  withTempDir("vibecode-disc-node-api-", (dir) => {
    writeFixtureFiles(dir, {
      "package.json": JSON.stringify(
        {
          name: "acme-api",
          version: "1.2.3",
          main: "./src/index.ts",
          scripts: {
            dev: "PORT=4000 API_KEY=sk_live_should_never_leak tsx watch src/server.ts",
            start: "node dist/server.js --port 8080"
          },
          dependencies: {
            express: "^4.19.0",
            fastify: "^4.26.0",
            hono: "^4.0.0",
            koa: "^2.15.0"
          }
        },
        null,
        2
      ),
      ".env": "PORT=9999\nDATABASE_URL=postgres://admin:supersecret@db.local/app\nJWT_SECRET=real-secret-do-not-read\n",
      ".env.example": "PORT=4500\nJWT_SECRET=example-token-do-not-emit\nAPI_KEY=example-key-do-not-emit\n",
      "src/index.ts": "export const version = '1.2.3';\n",
      "src/express-routes.ts": `
        import express from "express";
        const app = express();
        const quoteRe = /'/g; // regex literal with quote must not break tokenizer
        // app.get("/commented-out", () => {});
        /* router.post("/block-commented", () => {}); */
        const fakeDoc = 'app.get("/inside-string", () => {})';
        headers.get("/not-a-route");
        map.get("not-a-route");
        axios.get("/outbound-client-not-a-route");

        app
          .get("/health", (_req, res) => res.json({ ok: true }))
          .post(
            "/api/orders",
            createOrder
          );

        router.route("/api/books/:id")
          .get(getBook)
          .put(updateBook)
          .delete(deleteBook);

        app.listen(3000);
      `,
      "src/fastify-hono-koa.ts": `
        import Fastify from "fastify";
        const server = Fastify();
        server.get<{ Params: { id: string } }>("/v1/items/:id", async () => ({}));
        server.route({
          method: ["GET", "HEAD"],
          url: "/v1/status",
          handler: async () => ({ ok: true })
        });
        honoApp.patch("/v1/profile", updateProfile);
        honoApp.all("/v1/proxy/*", proxyHandler);
        koaRouter.del("/v1/legacy/:id", deleteLegacy);
        server.listen({ port: 3100 });
        // invalid ports should be ignored:
        const badPort = { port: 70000 };
        const zeroPort = { port: 0 };
      `,
      "specs/openapi.yaml": `
openapi: 3.0.3
info:
  title: Acme API
  version: 1.0.0
paths:
  /health:
    get:
      responses:
        "200":
          description: ok
`,
      "specs/requests.http": "GET http://localhost:3000/health\n",
      "specs/schema.graphql": "type Query { health: String }\n",
      "specs/collection.postman.json": JSON.stringify({
        info: {
          _postman_id: "11111111-2222-3333-4444-555555555555",
          name: "Acme Collection",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        item: []
      }),
      "specs/session.har": JSON.stringify({ log: { version: "1.2", entries: [] } })
    });

    const report = discoverProject(dir);
    assertAllPosixPaths(report);

    assert.equal(report.projectName, "acme-api");
    assert.equal(report.primaryDomain, "api");
    assert.ok(report.suggestedDomains.includes("api"));
    assert.ok(report.suggestedDomains.includes("repo"));

    const fwIds = new Set(report.frameworks.map((f) => f.id));
    assert.ok(fwIds.has("express"));
    assert.ok(fwIds.has("fastify"));
    assert.ok(fwIds.has("hono"));
    assert.ok(fwIds.has("koa"));

    const routeSigs = new Set(report.routes.map((r) => `${r.method} ${r.path}`));
    assert.ok(routeSigs.has("GET /health"));
    assert.ok(routeSigs.has("POST /api/orders"));
    assert.ok(routeSigs.has("GET /api/books/:id"));
    assert.ok(routeSigs.has("PUT /api/books/:id"));
    assert.ok(routeSigs.has("DELETE /api/books/:id"));
    assert.ok(routeSigs.has("GET /v1/items/:id"));
    assert.ok(routeSigs.has("GET /v1/status"));
    assert.ok(routeSigs.has("HEAD /v1/status"));
    assert.ok(routeSigs.has("PATCH /v1/profile"));
    assert.ok(routeSigs.has("ALL /v1/proxy/*"));
    assert.ok(routeSigs.has("DELETE /v1/legacy/:id"));

    // False positives excluded
    assert.equal(routeSigs.has("GET /commented-out"), false);
    assert.equal(routeSigs.has("POST /block-commented"), false);
    assert.equal(routeSigs.has("GET /inside-string"), false);
    assert.equal(routeSigs.has("GET /not-a-route"), false);
    assert.equal(routeSigs.has("GET /outbound-client-not-a-route"), false);

    // Spec artifacts discovered
    const specKinds = new Map(report.specs.map((s) => [s.kind, s]));
    assert.equal(specKinds.get("openapi")?.path, "specs/openapi.yaml");
    assert.equal(specKinds.get("http-file")?.path, "specs/requests.http");
    assert.equal(specKinds.get("graphql")?.path, "specs/schema.graphql");
    assert.equal(specKinds.get("postman")?.path, "specs/collection.postman.json");
    assert.equal(specKinds.get("har")?.path, "specs/session.har");

    // Inferred ports: 3000, 3100, 4000, 4500 (.env.example), 8080; NEVER 9999 (.env), 0, or 70000
    assert.deepEqual(report.ports, [3000, 3100, 4000, 4500, 8080]);

    // Zero secrets anywhere in report
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("real-secret-do-not-read"), false);
    assert.equal(serialized.includes("supersecret"), false);
    assert.equal(serialized.includes("example-token-do-not-emit"), false);
    assert.equal(serialized.includes("example-key-do-not-emit"), false);
    assert.equal(serialized.includes("sk_live_should_never_leak"), false);

    // Script secret was redacted in manifest & entrypoint
    const pkgManifest = report.manifests.find((m) => m.kind === "package.json");
    assert.ok(pkgManifest?.scripts?.dev?.includes("API_KEY=[REDACTED]"));

    // Suggested slices & commands
    assert.ok(report.slices.some((s) => s.id === "slice-api-specs"));
    assert.ok(report.slices.some((s) => s.domain === "api" && s.items.length > 0));
    assert.ok(report.commands.some((c) => c.command.includes("specs/openapi.yaml")));
    assert.ok(report.commands.some((c) => c.command.includes("--from-har")));
  });
});

test("Next.js App Router & Pages Router route discovery", () => {
  withTempDir("vibecode-disc-nextjs-", (dir) => {
    writeFixtureFiles(dir, {
      "package.json": JSON.stringify({
        name: "next-storefront",
        scripts: { dev: "next dev -p 3005" },
        dependencies: { next: "^15.0.0", react: "^19.0.0", "react-dom": "^19.0.0" }
      }),
      "next.config.mjs": "export default {};\n",
      "app/page.tsx": "export default function Home() { return null; }\n",
      "app/(marketing)/pricing/page.tsx": "export default function Pricing() { return null; }\n",
      "app/@modal/login/page.tsx": "export default function LoginModal() { return null; }\n",
      "app/_components/page.tsx": "export default function PrivateComponent() { return null; }\n",
      "app/api/health/route.ts": `
        // export function DELETE() {}
        export async function GET() { return Response.json({ ok: true }); }
        export const POST = async () => Response.json({ created: true });
      `,
      "app/api/users/[id]/route.mjs": `
        function updateUser() {}
        function removeUser() {}
        export { updateUser as PATCH, removeUser as DELETE };
      `,
      "pages/index.tsx": "export default function LegacyHome() { return null; }\n",
      "pages/about.jsx": "export default function About() { return null; }\n",
      "pages/blog/[slug].tsx": "export default function Post() { return null; }\n",
      "pages/_app.tsx": "export default function App() { return null; }\n",
      "pages/_document.tsx": "export default function Doc() { return null; }\n",
      "pages/_error.tsx": "export default function Err() { return null; }\n",
      "pages/api/ping.ts": `
        export default function handler(req: any, res: any) {
          if (req.method === "POST") return res.status(201).json({ pong: true });
          if (req.method === "GET") return res.status(200).json({ pong: true });
        }
      `,
      "pages/api/echo/index.js": `
        export default function handler(_req, res) {
          res.status(200).json({ ok: true });
        }
      `
    });

    const report = discoverProject(dir);
    assertAllPosixPaths(report);

    const fwIds = new Set(report.frameworks.map((f) => f.id));
    assert.ok(fwIds.has("nextjs"));
    assert.ok(fwIds.has("react"));
    assert.ok(report.suggestedDomains.includes("api"));
    assert.ok(report.suggestedDomains.includes("web"));
    assert.deepEqual(report.ports, [3005]);

    const routes = new Set(report.routes.map((r) => `${r.kind}:${r.framework}:${r.method} ${r.path}`));
    // App Router API
    assert.ok(routes.has("api:nextjs-app:GET /api/health"));
    assert.ok(routes.has("api:nextjs-app:POST /api/health"));
    assert.equal(routes.has("api:nextjs-app:DELETE /api/health"), false, "commented handler must not be extracted");
    assert.ok(routes.has("api:nextjs-app:PATCH /api/users/:id"));
    assert.ok(routes.has("api:nextjs-app:DELETE /api/users/:id"));

    // App Router Web Pages
    assert.ok(routes.has("web:nextjs-app:GET /"));
    assert.ok(routes.has("web:nextjs-app:GET /pricing"));
    assert.ok(routes.has("web:nextjs-app:GET /login"));
    assert.equal(
      report.routes.some((r) => r.source.includes("_components")),
      false,
      "private _components folder must be ignored"
    );

    // Pages Router Web & API
    assert.ok(routes.has("web:nextjs-pages:GET /"));
    assert.ok(routes.has("web:nextjs-pages:GET /about"));
    assert.ok(routes.has("web:nextjs-pages:GET /blog/:slug"));
    assert.ok(routes.has("api:nextjs-pages:GET /api/ping"));
    assert.ok(routes.has("api:nextjs-pages:POST /api/ping"));
    assert.ok(routes.has("api:nextjs-pages:ALL /api/echo"));

    // Excluded special Next.js pages
    assert.equal(report.routes.some((r) => r.source.includes("_app")), false);
    assert.equal(report.routes.some((r) => r.source.includes("_document")), false);
    assert.equal(report.routes.some((r) => r.source.includes("_error")), false);

    // Web commands include static discovered routes
    const webCmd = report.commands.find((c) => c.domain === "web");
    assert.ok(webCmd);
    assert.ok(webCmd.command.includes("http://127.0.0.1:3005"));
    assert.ok(webCmd.command.includes("--route"));
  });
});

test("Python FastAPI + Flask + pyproject.toml + requirements.txt + Makefile discovery", () => {
  withTempDir("vibecode-disc-python-", (dir) => {
    writeFixtureFiles(dir, {
      "pyproject.toml": `
[project]
name = "py-service"
version = "0.2.0"
dependencies = [
  "fastapi[standard]>=0.110.0",
  "uvicorn>=0.29.0",
]

[project.scripts]
py-service-cli = "py_service.cli:main"
`,
      "requirements.txt": "# web deps\nflask==3.0.2\ngunicorn>=21.0\n",
      Makefile: `
.PHONY: dev test build

dev:
\tuvicorn app.main:app --reload --port 8000

test:
\tpytest -q

build:
\tpython -m build
`,
      "app/main.py": `
from fastapi import FastAPI, APIRouter

"""
@app.get("/inside-docstring")
def fake_doc():
    pass
"""

# @app.get("/inside-comment")

app = FastAPI()
router = APIRouter(prefix="/v1")

@app.get("/health")
async def health():
    return {"ok": True}

@router.post(
    # create item
    "/items/{item_id}",
    status_code=201,
)
async def create_item(item_id: str):
    return {"id": item_id}
`,
      "app/legacy_flask.py": `
from flask import Flask, Blueprint

flask_app = Flask(__name__)
bp = Blueprint("admin", __name__, url_prefix="/admin")

@bp.delete("/users/<int:user_id>")
def delete_user(user_id):
    return "", 204

@flask_app.route("/login", methods=["GET", "POST"])
def login():
    return "ok"

@flask_app.route("/about")
def about():
    return "about"
`
    });

    const report = discoverProject(dir);
    assertAllPosixPaths(report);

    assert.equal(report.projectName, "py-service");
    assert.deepEqual(report.ecosystems, ["python"]);

    const fwIds = new Set(report.frameworks.map((f) => f.id));
    assert.ok(fwIds.has("fastapi"));
    assert.ok(fwIds.has("flask"));

    // Makefile targets parsed
    const makefile = report.manifests.find((m) => m.kind === "Makefile");
    assert.ok(makefile);
    assert.deepEqual(makefile.targets, ["dev", "test", "build"]);

    // CLI script from pyproject.toml + make:dev script entrypoint
    assert.ok(report.entrypoints.some((e) => e.kind === "cli" && e.name === "py-service-cli"));
    assert.ok(report.entrypoints.some((e) => e.kind === "script" && e.command === "make dev"));

    // FastAPI & Flask routes
    const routeSigs = new Set(report.routes.map((r) => `${r.method} ${r.path}`));
    assert.ok(routeSigs.has("GET /health"));
    assert.ok(routeSigs.has("POST /v1/items/{item_id}"));
    assert.ok(routeSigs.has("DELETE /admin/users/<int:user_id>"));
    assert.ok(routeSigs.has("GET /login"));
    assert.ok(routeSigs.has("POST /login"));
    assert.ok(routeSigs.has("GET /about"));

    // Commented & docstring decorators ignored
    assert.equal(routeSigs.has("GET /inside-docstring"), false);
    assert.equal(routeSigs.has("GET /inside-comment"), false);

    // Port 8000 inferred from Makefile uvicorn recipe
    assert.deepEqual(report.ports, [8000]);
  });
});

test("Rust Cargo.toml and Go go.mod multi-ecosystem discovery", () => {
  withTempDir("vibecode-disc-rust-go-", (dir) => {
    writeFixtureFiles(dir, {
      "Cargo.toml": `
[package]
name = "edge-gateway"
version = "0.5.0"

[dependencies]
axum = "0.7"
clap = { version = "4.5", features = ["derive"] }

[[bin]]
name = "edge-cli"
path = "src/main.rs"
`,
      "src/main.rs": "use axum::Router;\nuse clap::Parser;\nfn main() {}\n",
      "src/lib.rs": "pub fn version() -> &'static str { \"0.5.0\" }\n",
      "go-svc/go.mod": `
module github.com/acme/go-svc

go 1.22

require (
  github.com/gin-gonic/gin v1.10.0
  github.com/gofiber/fiber/v2 v2.52.0
)
`,
      "go-svc/main.go": `
package main
import "net/http"
func main() {
  http.ListenAndServe(":9090", nil)
}
`
    });

    const report = discoverProject(dir);
    assertAllPosixPaths(report);

    assert.equal(report.projectName, "edge-gateway");
    assert.ok(report.ecosystems.includes("rust"));
    assert.ok(report.ecosystems.includes("go"));

    const fwIds = new Set(report.frameworks.map((f) => f.id));
    assert.ok(fwIds.has("axum"));
    assert.ok(fwIds.has("clap"));
    assert.ok(fwIds.has("gin"));
    assert.ok(fwIds.has("fiber"));

    assert.ok(report.entrypoints.some((e) => e.kind === "cli" && e.name === "edge-cli"));
    assert.ok(report.entrypoints.some((e) => e.kind === "repo" && e.path === "src/lib.rs"));
    assert.deepEqual(report.ports, [9090]);
  });
});

test("security: symlink escape, cyclic symlink, path traversal bin, huge file cap, binary guard, malformed JSON, and ReDoS", () => {
  withTempDir("vibecode-disc-outside-", (outsideDir) => {
    writeFixtureFiles(outsideDir, {
      "secret-server.ts": 'app.get("/escaped-outside-route", () => {});\napp.listen(61234);\n',
      "outside-openapi.yaml": "openapi: 3.0.0\npaths: {}\n"
    });

    withTempDir("vibecode-disc-workspace-", (workDir) => {
      const oversizedContent = `app.get("/oversized-route", () => {});\n${"// ".repeat(110_000)}\n`;
      assert.ok(Buffer.byteLength(oversizedContent, "utf8") > MAX_ROUTE_FILE_BYTES);

      writeFixtureFiles(workDir, {
        // Malformed package.json should produce a warning, never crash
        "package.json": "{ invalid json !!!",
        // Sub-package with path traversal in `bin` must be rejected
        "subpkg/package.json": JSON.stringify({
          name: "traversal-pkg",
          bin: "../../outside-evil.js"
        }),
        // Malformed OpenAPI JSON should warn, never crash
        "broken-openapi.json": '{"openapi": "3.0.0", invalid',
        // Oversized source file (> 256 KiB) must be skipped
        "src/huge.ts": oversizedContent,
        // Binary file with NUL bytes must be skipped cleanly
        "src/binary.ts": Buffer.from([0x00, 0x01, 0x02, 0x61, 0x70, 0x70]),
        // Valid sibling file should still be discovered
        "src/ok.ts": 'import express from "express";\napp.get("/safe-ok", handler);\n',
        // Ignored noise directory must never be scanned
        "node_modules/fake-dep/index.js": 'app.get("/from-node-modules", handler);\n',
        "dist/bundle.js": 'app.get("/from-dist", handler);\n',
        "nested/sub/keep.txt": "ok\n"
      });

      // Create escaping directory link (NTFS junction on Windows works without admin; symlink on POSIX)
      const escapeDirLink = path.join(workDir, "escape-link");
      const cyclicLink = path.join(workDir, "nested", "loop-back");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(outsideDir, escapeDirLink, linkType);
      fs.symlinkSync(workDir, cyclicLink, linkType);

      // Optionally test file symlink escape when OS allows unprivileged file symlinks
      try {
        fs.symlinkSync(path.join(outsideDir, "secret-server.ts"), path.join(workDir, "escape-file.ts"), "file");
      } catch {
        // Windows without Developer Mode may return EPERM for file symlinks; junction above already covers traversal
      }

      const report = discoverProject(workDir);
      assertAllPosixPaths(report);

      // Escaping symlinks & cyclic symlinks were skipped without hanging or leaking outside routes/specs/ports
      assert.ok(report.stats.symlinksSkipped >= 2, `expected >=2 skipped symlinks, got ${report.stats.symlinksSkipped}`);
      assert.equal(report.routes.some((r) => r.path === "/escaped-outside-route"), false);
      assert.equal(report.specs.some((s) => s.path.includes("outside-openapi")), false);
      assert.equal(report.ports.includes(61234), false);

      // Path traversal `bin` in subpkg/package.json was blocked
      assert.equal(report.entrypoints.some((e) => e.kind === "cli"), false);

      // Oversized file was skipped
      assert.ok(report.stats.oversizedFilesSkipped >= 1);
      assert.equal(report.routes.some((r) => r.path === "/oversized-route"), false);
      assert.deepEqual(extractRoutesFromSource(oversizedContent, "src/huge.ts"), []);

      // Binary file returns null in safeReadTextFile and [] in extractRoutesFromSource
      assert.equal(safeReadTextFile(path.join(workDir, "src/binary.ts")), null);
      assert.deepEqual(extractRoutesFromSource("app.get(\"/x\");\0binary", "src/binary.ts"), []);

      // Noise directories skipped
      assert.equal(report.routes.some((r) => r.path === "/from-node-modules"), false);
      assert.equal(report.routes.some((r) => r.path === "/from-dist"), false);

      // Malformed JSON produced warnings without crashing, while valid sibling route was still extracted
      assert.ok(report.warnings.some((w) => w.includes("package.json")));
      assert.ok(report.warnings.some((w) => w.includes("broken-openapi.json")));
      assert.ok(report.routes.some((r) => r.method === "GET" && r.path === "/safe-ok"));

      // Bounds enforcement (`maxFiles` and `maxDepth`)
      const boundedFiles = discoverProject(workDir, { maxFiles: 2 });
      assert.equal(boundedFiles.stats.truncated, true);
      assert.equal(boundedFiles.stats.filesScanned, 2);

      const depthZero = discoverProject(workDir, { maxDepth: 0 });
      assert.equal(depthZero.routes.some((r) => r.path === "/safe-ok"), false);
    });
  });

  // ReDoS linear-time resilience on pathological 200 KiB input
  const pathologicalJs = `app.get(${" ".repeat(180_000)}"/linear-ok", h);\n${"app.get(".repeat(2_000)}`;
  const startMs = Date.now();
  const res = extractRoutesFromSource(pathologicalJs, "stress.ts");
  const elapsedMs = Date.now() - startMs;
  assert.ok(res.some((r) => r.method === "GET" && r.path === "/linear-ok"));
  assert.ok(elapsedMs < 500, `linear route extraction took too long: ${elapsedMs}ms`);

  // Missing rootDir throws structured VibecodeError
  assert.throws(
    () => discoverProject(path.join(os.tmpdir(), "vibecode-definitely-does-not-exist-99999")),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
});

test("extractFileSystemRoutes handles src/app, catch-all dynamic segments, and missing readers safely", () => {
  const routes = extractFileSystemRoutes(
    [
      "src/app/docs/[...slug]/page.tsx",
      "src/app/shop/[[...tags]]/page.ts",
      "src/app/api/items/[id]/route.ts",
      "src/pages/api/users/[id].ts",
      "src/pages/_app.tsx",
      "src/pages/about.test.tsx"
    ],
    (rel) => {
      if (rel.endsWith("route.ts")) return "export function GET() {}\nexport const PUT = () => {};\n";
      return null;
    }
  );

  const sigs = new Set(routes.map((r) => `${r.kind}:${r.method} ${r.path}`));
  assert.ok(sigs.has("web:GET /docs/*slug"));
  assert.ok(sigs.has("web:GET /shop/*tags"));
  assert.ok(sigs.has("api:GET /api/items/:id"));
  assert.ok(sigs.has("api:PUT /api/items/:id"));
  assert.ok(sigs.has("api:ALL /api/users/:id"));
  assert.equal(routes.some((r) => r.source.includes("_app")), false);
  assert.equal(routes.some((r) => r.source.includes(".test.")), false);
});

test("formatPrettyDiscovery renders cleanly both without ANSI color and with ANSI color", () => {
  const report = discoverProject(REPO_ROOT);

  const plain = formatPrettyDiscovery(report);
  assert.equal(ANSI_RE.test(plain), false, "default pretty output must not contain ANSI codes");
  assert.ok(plain.includes("vibecode-anything discover"));
  assert.ok(plain.includes("vibecode-anything"));
  assert.ok(plain.includes("[CLI]"));
  assert.ok(plain.includes("Entrypoints"));
  assert.ok(plain.includes("Ready-to-Run Commands:"));
  assert.ok(plain.includes("Scan:"));

  const plainExplicit = formatPrettyDiscovery(report, { color: false });
  assert.equal(plainExplicit, plain);

  const colored = formatPrettyDiscovery(report, { color: true });
  assert.equal(ANSI_RE.test(colored), true, "color: true output must contain ANSI escape codes");
  assert.ok(colored.includes("vibecode-anything discover"));
  assert.ok(colored.includes("Ready-to-Run Commands:"));
});

test("Cycle 12 discovery: detects AsyncAPI, OpenRPC, Proto, Insomnia, Bruno specs and test-import commands", () => {
  withTempDir("vibecode-disc-c12-specs-", (dir) => {
    writeFixtureFiles(dir, {
      "package.json": JSON.stringify({ name: "multi-spec-app", version: "1.0.0" }, null, 2),
      "specs/events.asyncapi.yaml": "asyncapi: '2.6.0'\ninfo:\n  title: Events\n  version: '1.0.0'\nchannels:\n  user/signedup:\n    publish:\n      message:\n        payload:\n          type: object\n",
      "specs/rpc.openrpc.json": JSON.stringify({
        openrpc: "1.2.6",
        info: { title: "RPC", version: "1.0.0" },
        methods: [{ name: "ping", params: [], result: { name: "pong", schema: { type: "string" } } }]
      }),
      "specs/service.proto": 'syntax = "proto3";\nservice Health {\n  rpc Check (Ping) returns (Pong);\n}\nmessage Ping {}\nmessage Pong {}\n',
      "specs/insomnia.json": JSON.stringify({
        _type: "export",
        __export_format: 4,
        resources: [{ _id: "req_1", _type: "request", name: "Ping", method: "GET", url: "http://127.0.0.1:4000/ping" }]
      }),
      "specs/bruno-api/bruno.json": JSON.stringify({ version: "1", name: "BrunoAPI", type: "collection" }),
      "specs/bruno-api/health.bru": "meta {\n  name: health\n  type: http\n}\nget {\n  url: http://127.0.0.1:4000/health\n}\n",
      "tests/api.test.mjs": 'import test from "node:test";\ntest("health", async () => {});\n'
    });

    const report = discoverProject(dir);
    assertAllPosixPaths(report);

    const specsByKind = new Map(report.specs.map((s) => [s.kind, s]));
    assert.equal(specsByKind.get("asyncapi")?.path, "specs/events.asyncapi.yaml");
    assert.equal(specsByKind.get("asyncapi")?.ingestDomain, "asyncapi");
    assert.equal(specsByKind.get("openrpc")?.path, "specs/rpc.openrpc.json");
    assert.equal(specsByKind.get("openrpc")?.ingestDomain, "openrpc");
    assert.equal(specsByKind.get("proto")?.path, "specs/service.proto");
    assert.equal(specsByKind.get("proto")?.ingestDomain, "proto");
    assert.equal(specsByKind.get("insomnia")?.path, "specs/insomnia.json");
    assert.equal(specsByKind.get("insomnia")?.ingestDomain, "insomnia");
    assert.equal(specsByKind.get("bruno")?.path, "specs/bruno-api");
    assert.equal(specsByKind.get("bruno")?.ingestDomain, "bruno");

    // Bruno collection dir suppresses duplicate standalone .bru spec entry
    assert.equal(report.specs.filter((s) => s.kind === "bruno").length, 1);

    // Commands include both lock/ingest for new spec domains and --from-tests suggestion
    assert.ok(report.commands.some((c) => c.command.includes("--domain asyncapi --source specs/events.asyncapi.yaml")));
    assert.ok(report.commands.some((c) => c.command.includes("--domain proto --source specs/service.proto")));
    assert.ok(report.commands.some((c) => c.command.includes("--from-tests tests")));
  });
});

test("Cycle 12 dogfood: discoverProject on vibecode-anything keeps cli/repo first, excludes example ports, and suggests --from-tests", () => {
  const report = discoverProject(REPO_ROOT);
  assert.equal(report.primaryDomain, "cli");
  assert.equal(report.suggestedDomains[0], "cli");
  assert.equal(report.suggestedDomains[1], "repo");
  for (const examplePort of [4013, 4014, 4099, 5173]) {
    assert.equal(report.ports.includes(examplePort), false, `dogfood report should not leak example port ${examplePort}`);
  }
  assert.ok(
    report.commands.some((c) => c.action === "ingest" && c.command.includes("--from-tests test")),
    `expected --from-tests test command in ${JSON.stringify(report.commands)}`
  );
});

