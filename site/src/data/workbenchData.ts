export type WorkbenchTabId =
  | "config"
  | "exporters"
  | "ci-gate"
  | "mock-lint"
  | "sdk-plugins"
  | "watch-import"
  | "codegen-stack";

export interface WorkbenchTabMeta {
  id: WorkbenchTabId;
  label: string;
  shortLabel: string;
  subtitle: string;
}

export const WORKBENCH_TABS: WorkbenchTabMeta[] = [
  {
    id: "config",
    label: ".vibecode/config.json Builder",
    shortLabel: "Config Builder",
    subtitle: "Shell-safe CommandSpec argv arrays and deterministic v0.5.0 domain defaults",
  },
  {
    id: "exporters",
    label: "12 Zero-Dep Exporters",
    shortLabel: "12 Exporters",
    subtitle: "Strip ~/.vibecode-vault/ holdouts and secrets before emitting tests, specs, CI, or servers",
  },
  {
    id: "ci-gate",
    label: "CI Parity Gate & Remediation",
    shortLabel: "CI Parity Gate",
    subtitle: "Pin nguyenthanhthe/vibecode-anything@v0.4.0 and run diff -> diagnose -> flake -> lint",
  },
  {
    id: "mock-lint",
    label: "Mock Server & Strength Lint",
    shortLabel: "Mock & Lint",
    subtitle:
      "Ingest 11 API spec/trace formats, preview holdout-safe mock --dry-run routes, and run lint --strength + doctor",
  },
  {
    id: "sdk-plugins",
    label: "Legacy Lock, Merge & Plugin SDK",
    shortLabel: "Lock & Plugins",
    subtitle:
      "Auto-discover entrypoints, lock & tamper-check baselines, merge multi-domain contracts, and run confined --plugin oracles",
  },
  {
    id: "watch-import",
    label: "Brownfield Import & Smart Watch",
    shortLabel: "Import & Watch",
    subtitle:
      "Static --from-tests import, declarative fixture rollback, --fs-diff sandboxes, --affected / watch --smart, and diagnose --brief / flake",
  },
  {
    id: "codegen-stack",
    label: "Contract-to-Stack Codegen & Load",
    shortLabel: "Codegen & Load",
    subtitle:
      "Compile contracts into typed clients, Zod/TS guards, runnable servers, k6/node-bench load suites, llms.txt docs & CI pipelines",
  },
];

export type ConfigPresetId = "cli-parity" | "test-runner" | "android-adb" | "openapi-service";

export interface ValidVibecodeConfigFields {
  domain?: string;
  name?: string;
  source?: string | string[];
  target?: string | string[];
  noDefaultProbes?: boolean;
  device?: string;
  baseUrl?: string;
  strict?: boolean;
  fsDiff?: boolean;
  timeoutMs?: number;
}

export interface ConfigPreset {
  id: ConfigPresetId;
  label: string;
  badge: string;
  summary: string;
  config: ValidVibecodeConfigFields;
}

export const CONFIG_PRESETS: ConfigPreset[] = [
  {
    id: "cli-parity",
    label: "CLI Parity (argv)",
    badge: "cli",
    summary: "Preserves quoted flags verbatim with CommandSpec string[] arrays and sandbox fsDiff.",
    config: {
      domain: "cli",
      name: "invoice-cli",
      source: ["node", "./reference/invoice.mjs", "--currency", "USD"],
      target: ["node", "./candidate/invoice.mjs", "--currency", "USD"],
      strict: true,
      fsDiff: true,
      timeoutMs: 10000,
    },
  },
  {
    id: "test-runner",
    label: "Test Runner (--domain test)",
    badge: "test",
    summary: "Suppresses default CLI --help/--version probes so node --test or pytest suites run clean.",
    config: {
      domain: "test",
      name: "unit-parity-suite",
      source: ["node", "--test", "./test/core.test.mjs"],
      target: ["node", "--test", "./dist-test/core.test.mjs"],
      noDefaultProbes: true,
      strict: true,
      fsDiff: false,
      timeoutMs: 30000,
    },
  },
  {
    id: "android-adb",
    label: "Android ADB (--domain android)",
    badge: "android",
    summary: "Targets emulator-5554 for launch, logcat crash guard, UIAutomator XML, and screencap parity.",
    config: {
      domain: "android",
      name: "acme-wallet-android",
      source: "com.acme.wallet/.MainActivity",
      target: "com.acme.wallet.debug/.MainActivity",
      device: "emulator-5554",
      noDefaultProbes: true,
      strict: true,
      timeoutMs: 25000,
    },
  },
  {
    id: "openapi-service",
    label: "OpenAPI Service",
    badge: "openapi",
    summary: "Locks Draft 2020-12 schema and auth invariants against a local HTTP baseUrl.",
    config: {
      domain: "openapi",
      name: "petstore-api",
      source: "./specs/petstore.yaml",
      target: "http://127.0.0.1:3000",
      baseUrl: "http://127.0.0.1:3000",
      strict: true,
      fsDiff: false,
      timeoutMs: 15000,
    },
  },
];

export type ExporterCommandId =
  | "export-tests"
  | "export-openapi"
  | "export-http"
  | "export-client"
  | "export-har"
  | "export-graphql"
  | "export-mcp"
  | "export-schema"
  | "export-load"
  | "export-docs"
  | "export-ci"
  | "export-server";

export interface ExporterSpec {
  id: ExporterCommandId;
  label: string;
  category: "Tests & Replay" | "Specs & Schemas" | "Clients, Docs & CI";
  summary: string;
  formats: string[];
  defaultFormat: string | null;
  flags: string[];
  vaultNote: string;
  buildCommand: (format: string | null) => string;
  buildPreview: (format: string | null) => { filename: string; code: string };
}

export const EXPORTER_SPECS: ExporterSpec[] = [
  {
    id: "export-tests",
    label: "export-tests",
    category: "Tests & Replay",
    summary: "Compile visible behavioral invariants into standalone regression suites.",
    formats: ["node-test", "vitest", "pytest", "shell", "playwright"],
    defaultFormat: "node-test",
    flags: ["--format", "--out", "--target"],
    vaultNote: "Holdouts in ~/.vibecode-vault/ and redacted {{vars.*}} values are stripped before emission.",
    buildCommand: (format) => {
      const fmt = format ?? "node-test";
      const extMap: Record<string, string> = {
        "node-test": "vibecode-contract.test.mjs",
        vitest: "vibecode-contract.test.ts",
        pytest: "test_vibecode_contract.py",
        shell: "verify-contract.sh",
        playwright: "vibecode-contract.spec.ts",
      };
      return `vibecode-anything export-tests --format ${fmt} --target "node ./dist/app.js" --out ./tests/${extMap[fmt] ?? "vibecode-contract.test.mjs"}`;
    },
    buildPreview: (format) => {
      const fmt = format ?? "node-test";
      if (fmt === "pytest") {
        return {
          filename: "tests/test_vibecode_contract.py",
          code: `import json, subprocess\n\ndef test_visible_invoice_total():\n    proc = subprocess.run(["node", "./dist/app.js", "--qty", "4"], capture_output=True, text=True)\n    assert proc.returncode == 0\n    assert json.loads(proc.stdout)["total"] == 440.0`,
        };
      }
      if (fmt === "vitest") {
        return {
          filename: "tests/vibecode-contract.test.ts",
          code: `import { describe, expect, it } from "vitest";\nimport { execFileSync } from "node:child_process";\n\ndescribe("visible contract parity", () => {\n  it("matches $.total for qty=4", () => {\n    const out = execFileSync("node", ["./dist/app.js", "--qty", "4"], { encoding: "utf8" });\n    expect(JSON.parse(out).total).toBe(440);\n  });\n});`,
        };
      }
      if (fmt === "shell") {
        return {
          filename: "tests/verify-contract.sh",
          code: `#!/usr/bin/env bash\nset -euo pipefail\nout="$(node ./dist/app.js --qty 4)"\nprintf '%s' "$out" | grep -q '"total":440'`,
        };
      }
      if (fmt === "playwright") {
        return {
          filename: "tests/vibecode-contract.spec.ts",
          code: `import { test, expect } from "@playwright/test";\n\ntest("visible landmark & status parity", async ({ page }) => {\n  await page.goto("http://127.0.0.1:3000/");\n  await expect(page.locator("nav")).toBeVisible();\n});`,
        };
      }
      return {
        filename: "tests/vibecode-contract.test.mjs",
        code: `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { execFileSync } from "node:child_process";\n\ntest("inv-cli-calc-qty (visible)", () => {\n  const out = execFileSync("node", ["./dist/app.js", "--qty", "4"], { encoding: "utf8" });\n  assert.equal(JSON.parse(out).total, 440);\n});`,
      };
    },
  },
  {
    id: "export-openapi",
    label: "export-openapi",
    category: "Specs & Schemas",
    summary: "Compile visible HTTP invariants into OpenAPI 3.0.3 YAML or JSON.",
    formats: ["yaml", "json"],
    defaultFormat: "yaml",
    flags: ["--format", "--out", "--name", "--base-url"],
    vaultNote: "Holdout routes and Authorization/Cookie secrets are omitted from generated OpenAPI paths.",
    buildCommand: (format) =>
      `vibecode-anything export-openapi --format ${format ?? "yaml"} --name "Orders API" --base-url "http://127.0.0.1:3000" --out ./openapi.${format === "json" ? "json" : "yaml"}`,
    buildPreview: (format) =>
      format === "json"
        ? {
            filename: "openapi.json",
            code: `{\n  "openapi": "3.0.3",\n  "info": { "title": "Orders API", "version": "1.0.0" },\n  "servers": [{ "url": "http://127.0.0.1:3000" }],\n  "paths": {\n    "/pets": { "get": { "responses": { "200": { "description": "Visible parity response" } } } }\n  }\n}`,
          }
        : {
            filename: "openapi.yaml",
            code: `openapi: 3.0.3\ninfo:\n  title: Orders API\n  version: 1.0.0\nservers:\n  - url: http://127.0.0.1:3000\npaths:\n  /pets:\n    get:\n      responses:\n        "200":\n          description: Visible parity response`,
          },
  },
  {
    id: "export-http",
    label: "export-http",
    category: "Tests & Replay",
    summary: "Export visible HTTP probes as .http files, cURL scripts, or Postman v2.1 collections.",
    formats: ["http-file", "curl", "postman"],
    defaultFormat: "http-file",
    flags: ["--format", "--out", "--name", "--base-url"],
    vaultNote: "Redacts Authorization, Cookie, and API-key headers into safe placeholders.",
    buildCommand: (format) => {
      const fmt = format ?? "http-file";
      const ext = fmt === "postman" ? "postman_collection.json" : fmt === "curl" ? "probes.sh" : "probes.http";
      return `vibecode-anything export-http --format ${fmt} --base-url "http://127.0.0.1:3000" --out ./${ext}`;
    },
    buildPreview: (format) => {
      if (format === "curl") {
        return {
          filename: "probes.sh",
          code: `#!/usr/bin/env bash\ncurl -sS -f "http://127.0.0.1:3000/pets?status=sold" \\\n  -H "Accept: application/json"`,
        };
      }
      if (format === "postman") {
        return {
          filename: "postman_collection.json",
          code: `{\n  "info": { "name": "vibecode-contract", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },\n  "item": [{ "name": "GET /pets?status=sold", "request": { "method": "GET", "url": "http://127.0.0.1:3000/pets?status=sold" } }]\n}`,
        };
      }
      return {
        filename: "probes.http",
        code: `@baseUrl = http://127.0.0.1:3000\n\n### Visible probe: GET /pets\nGET {{baseUrl}}/pets?status=sold\nAccept: application/json`,
      };
    },
  },
  {
    id: "export-client",
    label: "export-client",
    category: "Clients, Docs & CI",
    summary: "Generate zero-dependency typed API clients in TypeScript, Python, or Go.",
    formats: ["ts-fetch", "python", "go"],
    defaultFormat: "ts-fetch",
    flags: ["--format", "--out", "--name", "--base-url", "--pretty"],
    vaultNote: "Emits client methods strictly for visible endpoints; vault routes never leak.",
    buildCommand: (format) => {
      const fmt = format ?? "ts-fetch";
      const file = fmt === "python" ? "client.py" : fmt === "go" ? "client.go" : "client.ts";
      return `vibecode-anything export-client --format ${fmt} --base-url "http://127.0.0.1:3000" --out ./sdk/${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "python") {
        return {
          filename: "sdk/client.py",
          code: `import urllib.request, json\n\nclass ContractClient:\n    def __init__(self, base_url="http://127.0.0.1:3000"):\n        self.base_url = base_url.rstrip("/")\n    def get_pets(self):\n        with urllib.request.urlopen(f"{self.base_url}/pets") as res:\n            return json.loads(res.read())`,
        };
      }
      if (format === "go") {
        return {
          filename: "sdk/client.go",
          code: `package client\n\nimport "net/http"\n\ntype Client struct { BaseURL string; HTTP *http.Client }\n\nfunc (c *Client) GetPets() (*http.Response, error) {\n\treturn c.HTTP.Get(c.BaseURL + "/pets")\n}`,
        };
      }
      return {
        filename: "sdk/client.ts",
        code: `export class ContractClient {\n  constructor(private readonly baseUrl = "http://127.0.0.1:3000") {}\n\n  async getPets(): Promise<unknown> {\n    const res = await fetch(\`\${this.baseUrl}/pets?status=sold\`);\n    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);\n    return res.json();\n  }\n}`,
      };
    },
  },
  {
    id: "export-har",
    label: "export-har",
    category: "Tests & Replay",
    summary: "Write redacted W3C HAR 1.2 archives from visible HTTP invariants (no --format flag).",
    formats: [],
    defaultFormat: null,
    flags: ["--out", "--name", "--base-url", "--pretty"],
    vaultNote: "All ~/.vibecode-vault/ holdouts, cookies, auth headers, and secret query tokens are scrubbed.",
    buildCommand: () =>
      `vibecode-anything export-har --name "Orders HAR" --base-url "http://127.0.0.1:3000" --out ./contract.har --pretty`,
    buildPreview: () => ({
      filename: "contract.har",
      code: `{\n  "log": {\n    "version": "1.2",\n    "creator": { "name": "vibecode-anything", "version": "0.5.0" },\n    "entries": [\n      {\n        "request": { "method": "GET", "url": "http://127.0.0.1:3000/pets?status=sold", "headers": [] },\n        "response": { "status": 200, "statusText": "OK" }\n      }\n    ]\n  }\n}`,
    }),
  },
  {
    id: "export-graphql",
    label: "export-graphql",
    category: "Specs & Schemas",
    summary: "Emit GraphQL SDL or JSON introspection from visible contract operations.",
    formats: ["sdl", "introspection"],
    defaultFormat: "sdl",
    flags: ["--format", "--out", "--name", "--pretty"],
    vaultNote: "Hidden holdout mutations and secret fields are excluded from the GraphQL type system.",
    buildCommand: (format) =>
      `vibecode-anything export-graphql --format ${format ?? "sdl"} --out ./schema.${format === "introspection" ? "json" : "graphql"} --pretty`,
    buildPreview: (format) =>
      format === "introspection"
        ? {
            filename: "schema.json",
            code: `{\n  "__schema": {\n    "queryType": { "name": "Query" },\n    "types": [{ "kind": "OBJECT", "name": "Pet", "fields": [{ "name": "id" }, { "name": "status" }] }]\n  }\n}`,
          }
        : {
            filename: "schema.graphql",
            code: `type Pet {\n  id: ID!\n  name: String!\n  status: String!\n}\n\ntype Query {\n  pets(status: String): [Pet!]!\n}`,
          },
  },
  {
    id: "export-mcp",
    label: "export-mcp",
    category: "Clients, Docs & CI",
    summary: "Generate a runnable stdio MCP server wrapping visible API/CLI contract actions.",
    formats: ["node-mjs", "ts"],
    defaultFormat: "node-mjs",
    flags: ["--format", "--out", "--name", "--base-url", "--pretty"],
    vaultNote: "Generated MCP tools only expose visible contract operations; holdout probes stay in the vault.",
    buildCommand: (format) =>
      `vibecode-anything export-mcp --format ${format ?? "node-mjs"} --base-url "http://127.0.0.1:3000" --out ./mcp-server.${format === "ts" ? "ts" : "mjs"} --pretty`,
    buildPreview: (format) => ({
      filename: format === "ts" ? "mcp-server.ts" : "mcp-server.mjs",
      code: `import readline from "node:readline";\n\nconst TOOLS = [{ name: "get_pets", description: "Visible contract probe GET /pets" }];\nconst rl = readline.createInterface({ input: process.stdin });\nrl.on("line", (line) => {\n  const req = JSON.parse(line);\n  if (req.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } }) + "\\n");\n});`,
    }),
  },
  {
    id: "export-schema",
    label: "export-schema",
    category: "Specs & Schemas",
    summary: "Compile visible response shapes into Zod validators, JSON Schema, or TypeScript interfaces.",
    formats: ["zod", "json-schema", "typescript"],
    defaultFormat: "zod",
    flags: ["--format", "--out", "--name", "--strict", "--pretty"],
    vaultNote: "Only visible invariants contribute properties; secret/holdout payloads are stripped.",
    buildCommand: (format) => {
      const fmt = format ?? "zod";
      const file = fmt === "json-schema" ? "contract.schema.json" : fmt === "typescript" ? "contract.types.ts" : "contract.zod.ts";
      return `vibecode-anything export-schema --format ${fmt} --strict --out ./${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "json-schema") {
        return {
          filename: "contract.schema.json",
          code: `{\n  "$schema": "https://json-schema.org/draft/2020-12/schema",\n  "type": "object",\n  "additionalProperties": false,\n  "required": ["id", "status"],\n  "properties": { "id": { "type": "integer" }, "status": { "type": "string" } }\n}`,
        };
      }
      if (format === "typescript") {
        return {
          filename: "contract.types.ts",
          code: `export interface PetResponse {\n  readonly id: number;\n  readonly name: string;\n  readonly status: "available" | "sold";\n}`,
        };
      }
      return {
        filename: "contract.zod.ts",
        code: `import { z } from "zod";\n\nexport const PetResponseSchema = z.object({\n  id: z.number().int(),\n  name: z.string(),\n  status: z.string(),\n}).strict();`,
      };
    },
  },
  {
    id: "export-load",
    label: "export-load",
    category: "Tests & Replay",
    summary: "Generate k6, Artillery, or zero-dep Node benchmark load tests from visible routes.",
    formats: ["k6", "artillery", "node-bench"],
    defaultFormat: "k6",
    flags: ["--format", "--out", "--name", "--base-url", "--strict", "--pretty"],
    vaultNote: "Strips vault holdouts and redacts bearer tokens before emitting load scripts.",
    buildCommand: (format) => {
      const fmt = format ?? "k6";
      const file = fmt === "artillery" ? "load.artillery.yml" : fmt === "node-bench" ? "load.bench.mjs" : "load.k6.js";
      return `vibecode-anything export-load --format ${fmt} --base-url "http://127.0.0.1:3000" --strict --out ./${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "artillery") {
        return {
          filename: "load.artillery.yml",
          code: `config:\n  target: "http://127.0.0.1:3000"\n  phases:\n    - duration: 30\n      arrivalRate: 10\nscenarios:\n  - flow:\n      - get:\n          url: "/pets?status=sold"`,
        };
      }
      if (format === "node-bench") {
        return {
          filename: "load.bench.mjs",
          code: `const t0 = performance.now();\nconst res = await fetch("http://127.0.0.1:3000/pets?status=sold");\nconsole.log({ status: res.status, ms: Math.round(performance.now() - t0) });`,
        };
      }
      return {
        filename: "load.k6.js",
        code: `import http from "k6/http";\nimport { check } from "k6";\n\nexport default function () {\n  const res = http.get("http://127.0.0.1:3000/pets?status=sold");\n  check(res, { "status is 200": (r) => r.status === 200 });\n}`,
      };
    },
  },
  {
    id: "export-docs",
    label: "export-docs",
    category: "Clients, Docs & CI",
    summary: "Emit human and LLM-ready contract docs in Markdown, static HTML, or llms.txt format.",
    formats: ["markdown", "html", "llms-txt"],
    defaultFormat: "markdown",
    flags: ["--format", "--out", "--name", "--base-url", "--strict", "--pretty"],
    vaultNote: "Documents visible invariants only; ~/.vibecode-vault/ holdouts are never published.",
    buildCommand: (format) => {
      const fmt = format ?? "markdown";
      const file = fmt === "html" ? "contract-docs.html" : fmt === "llms-txt" ? "llms.txt" : "CONTRACT.md";
      return `vibecode-anything export-docs --format ${fmt} --base-url "http://127.0.0.1:3000" --out ./${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "llms-txt") {
        return {
          filename: "llms.txt",
          code: `# Orders API Contract\n> Visible behavioral invariants exported by vibecode-anything v0.5.0\n\n## Endpoints\n- GET /pets?status=sold -> HTTP 200 (JSON array)`,
        };
      }
      if (format === "html") {
        return {
          filename: "contract-docs.html",
          code: `<!doctype html><html><head><title>Orders API Contract</title></head><body><h1>Visible Contract</h1><p>GET /pets?status=sold -&gt; 200</p></body></html>`,
        };
      }
      return {
        filename: "CONTRACT.md",
        code: `# Orders API — Contract Reference\n\n| ID | Route | Expected |\n| :--- | :--- | :--- |\n| inv-api-status | GET /pets?status=sold | HTTP 200 JSON |`,
      };
    },
  },
  {
    id: "export-ci",
    label: "export-ci",
    category: "Clients, Docs & CI",
    summary: "Generate GitHub Actions, GitLab CI, or Makefile parity gate definitions.",
    formats: ["github-actions", "gitlab-ci", "makefile"],
    defaultFormat: "github-actions",
    flags: ["--format", "--out", "--name", "--target", "--strict", "--cache", "--pretty"],
    vaultNote: "CI jobs verify visible contracts cleanly without requiring holdout files in git.",
    buildCommand: (format) => {
      const fmt = format ?? "github-actions";
      const file = fmt === "gitlab-ci" ? ".gitlab-ci.yml" : fmt === "makefile" ? "Makefile.vibecode" : ".github/workflows/parity.yml";
      return `vibecode-anything export-ci --format ${fmt} --target "node ./dist/app.js" --strict --cache --out ./${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "gitlab-ci") {
        return {
          filename: ".gitlab-ci.yml",
          code: `vibecode_parity:\n  image: node:22\n  script:\n    - npx vibecode-anything verify --target "node ./dist/app.js" --strict --cache`,
        };
      }
      if (format === "makefile") {
        return {
          filename: "Makefile.vibecode",
          code: `.PHONY: parity\nparity:\n\tnpx vibecode-anything verify --target "node ./dist/app.js" --strict --cache`,
        };
      }
      return {
        filename: ".github/workflows/parity.yml",
        code: `name: Parity Gate\non: [push, pull_request]\njobs:\n  parity:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: nguyenthanhthe/vibecode-anything@v0.4.0\n        with:\n          target: "node ./dist/app.js"\n          strict: "true"\n          cache: "true"`,
      };
    },
  },
  {
    id: "export-server",
    label: "export-server",
    category: "Clients, Docs & CI",
    summary: "Scaffold a runnable Node HTTP, Express TypeScript, or Python HTTP server from contract routes.",
    formats: ["node-http", "express-ts", "python-http"],
    defaultFormat: "node-http",
    flags: ["--format", "--out", "--name", "--port", "--strict", "--pretty"],
    vaultNote: "Scaffolds visible endpoints only; secret tokens and vault holdout expectations remain isolated.",
    buildCommand: (format) => {
      const fmt = format ?? "node-http";
      const file = fmt === "express-ts" ? "server.ts" : fmt === "python-http" ? "server.py" : "server.mjs";
      return `vibecode-anything export-server --format ${fmt} --port 4010 --strict --out ./${file} --pretty`;
    },
    buildPreview: (format) => {
      if (format === "express-ts") {
        return {
          filename: "server.ts",
          code: `import express from "express";\nconst app = express();\napp.get("/pets", (_req, res) => res.status(200).json([{ id: 9, status: "sold" }]));\napp.listen(4010);`,
        };
      }
      if (format === "python-http") {
        return {
          filename: "server.py",
          code: `from http.server import BaseHTTPRequestHandler, HTTPServer\nclass Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.end_headers()\n        self.wfile.write(b'[{"id":9,"status":"sold"}]')\nHTTPServer(("127.0.0.1", 4010), Handler).serve_forever()`,
        };
      }
      return {
        filename: "server.mjs",
        code: `import http from "node:http";\nconst server = http.createServer((req, res) => {\n  if (req.url?.startsWith("/pets")) { res.writeHead(200, { "content-type": "application/json" }); res.end('[{"id":9,"status":"sold"}]'); return; }\n  res.writeHead(404).end();\n});\nserver.listen(4010, "127.0.0.1");`,
      };
    },
  },
];

export interface CiGateToggles {
  strict: boolean;
  cache: boolean;
  sarif: boolean;
  junit: boolean;
  badge: boolean;
  baseline: boolean;
}

export const DEFAULT_CI_TOGGLES: CiGateToggles = {
  strict: true,
  cache: true,
  sarif: true,
  junit: true,
  badge: true,
  baseline: true,
};

export function buildActionYaml(toggles: CiGateToggles): string {
  const lines = [
    "# .github/workflows/parity.yml",
    "- name: Vibecode Anything Parity Gate",
    "  uses: nguyenthanhthe/vibecode-anything@v0.4.0",
    "  with:",
    '    target: "node ./dist/server.js"',
  ];
  if (toggles.strict) lines.push('    strict: "true"');
  if (toggles.cache) lines.push('    cache: "true"');
  if (toggles.baseline) lines.push('    baseline: ".vibecode/baseline-report.json"');
  if (toggles.badge) lines.push('    badge: ".vibecode/parity.svg"');
  if (toggles.sarif) lines.push('    sarif: ".vibecode/results.sarif"');
  if (toggles.junit) lines.push('    junit: ".vibecode/junit.xml"');
  return lines.join("\n");
}

export interface RemediationStep {
  step: string;
  label: string;
  command: string;
  purpose: string;
}

export const CI_REMEDIATION_LOOP: RemediationStep[] = [
  {
    step: "01",
    label: "Compare Baseline",
    command: "vibecode-anything diff --baseline .vibecode/baseline-report.json --strict --pretty",
    purpose: "Detect newlyBroken invariants and soft perceptual regressions against main branch baseline.",
  },
  {
    step: "02",
    label: "Triage Root Cause",
    command: "vibecode-anything diagnose --brief --pretty",
    purpose: "Classify OFF_BY_ONE / SCHEMA_DRIFT / LAYOUT_SHIFT failures with 3x3 pixel-diff heatmaps.",
  },
  {
    step: "03",
    label: "Isolate Flakes",
    command: "vibecode-anything flake --target \"node ./dist/server.js\" --runs 3 --pretty",
    purpose: "Re-run uncached passes to flag timestamps, UUIDs, PIDs, or array-order nondeterminism.",
  },
  {
    step: "04",
    label: "Audit Contract Strength",
    command: "vibecode-anything lint --strength --strict --pretty",
    purpose: "Catch WEAK_INVARIANT, NO_HARD_INVARIANTS, SECRET_EXPOSED, or INLINE_HOLDOUT issues.",
  },
];

export type ApiIngestPresetId =
  | "openapi"
  | "asyncapi"
  | "proto"
  | "openrpc"
  | "graphql"
  | "collections"
  | "traces";

export interface ApiIngestPreset {
  id: ApiIngestPresetId;
  label: string;
  formatBadge: string;
  domainFlag: string;
  summary: string;
  ingestCommand: string;
  examplePath: string;
  mockDryRunJson: string;
}

export const MOCK_SDK_NOTE =
  "CLI mock binds 127.0.0.1 (--port, --dry-run, --pretty). Custom host and strictQuery are SDK-only options on startContractMockServer(contract, { host, port, strictQuery }).";

export const API_INGEST_PRESETS: ApiIngestPreset[] = [
  {
    id: "openapi",
    label: "OpenAPI 3.x / Swagger",
    formatBadge: "openapi.yaml / json",
    domainFlag: "--domain api (auto)",
    summary:
      "Ingests OpenAPI 3.x YAML/JSON paths, status codes, and response schemas into visible contract invariants plus isolated vault negative probes.",
    ingestCommand:
      "vibecode-anything ingest --source ./openapi.yaml --name orders-api --force",
    examplePath: "examples/12-mock-server-http-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 2,
  "skippedIds": [],
  "routes": [
    { "method": "GET", "path": "/orders", "status": 200, "contentType": "application/json" },
    { "method": "POST", "path": "/orders", "status": 201, "contentType": "application/json" }
  ],
  "fallback404": { "error": "not_found", "method": "<METHOD>", "path": "<PATH>" },
  "redactedHeaders": ["authorization", "cookie", "x-api-key"]
}`,
  },
  {
    id: "asyncapi",
    label: "AsyncAPI 2.x / 3.x",
    formatBadge: "asyncapi.yaml",
    domainFlag: "--domain asyncapi",
    summary:
      "Maps AsyncAPI channels and message schemas into contract invariants ready for export-docs, export-schema, and deterministic local verification.",
    ingestCommand:
      "vibecode-anything ingest --domain asyncapi --source ./asyncapi.yaml --name events-api --force",
    examplePath: "examples/17-docs-asyncapi-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 1,
  "skippedIds": ["inv-asyncapi-channel-order-created"],
  "routes": [
    { "method": "GET", "path": "/health", "status": 200, "contentType": "application/json" }
  ],
  "note": "Non-HTTP channel invariants are listed in skippedIds while HTTP routes remain mockable."
}`,
  },
  {
    id: "proto",
    label: "Protobuf (.proto)",
    formatBadge: ".proto",
    domainFlag: "--domain proto",
    summary:
      "Parses Protobuf service definitions and RPC message shapes from orders.proto into strict parity contracts and CI gates.",
    ingestCommand:
      "vibecode-anything ingest --domain proto --source ./orders.proto --name orders-grpc --force",
    examplePath: "examples/18-proto-ci-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 2,
  "skippedIds": ["inv-proto-OrdersService-GetOrder", "inv-proto-OrdersService-CreateOrder"],
  "routes": [],
  "note": "gRPC RPC invariants stay verified by proto contract checks; mock serves HTTP/web_route targets cleanly."
}`,
  },
  {
    id: "openrpc",
    label: "OpenRPC JSON-RPC",
    formatBadge: "openrpc.json",
    domainFlag: "--domain openrpc",
    summary:
      "Extracts JSON-RPC 2.0 method params, result schemas, and error codes from OpenRPC documents for schema and load exports.",
    ingestCommand:
      "vibecode-anything ingest --domain openrpc --source ./openrpc.json --name rpc-service --force",
    examplePath: "test/openrpc-ingestor.test.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 1,
  "skippedIds": [],
  "routes": [
    { "method": "POST", "path": "/rpc", "status": 200, "contentType": "application/json" }
  ],
  "scrubbedKeys": ["token", "secret", "password"]
}`,
  },
  {
    id: "graphql",
    label: "GraphQL SDL / Introspection",
    formatBadge: ".graphql / .json",
    domainFlag: "--domain graphql",
    summary:
      "Turns GraphQL SDL schemas or introspection JSON into executable query/mutation invariants without exposing holdout probes.",
    ingestCommand:
      "vibecode-anything ingest --domain graphql --source ./schema.graphql --name catalog-gql --force",
    examplePath: "examples/15-graphql-mcp-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 2,
  "skippedIds": [],
  "routes": [
    { "method": "POST", "path": "/graphql", "status": 200, "contentType": "application/json" }
  ],
  "fallback404": { "error": "not_found", "method": "<METHOD>", "path": "<PATH>" }
}`,
  },
  {
    id: "collections",
    label: "Postman / Insomnia / Bruno",
    formatBadge: "postman | insomnia | bruno",
    domainFlag: "--domain postman|insomnia|bruno",
    summary:
      "Converts Postman v2.1, Insomnia v4, and Bruno collections into deterministic HTTP parity contracts and scrubbed mock endpoints.",
    ingestCommand:
      "vibecode-anything ingest --domain postman --source ./collection.json --name billing-api --force",
    examplePath: "examples/12-mock-server-http-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 3,
  "skippedIds": [],
  "routes": [
    { "method": "GET", "path": "/v1/invoices", "status": 200, "contentType": "application/json" },
    { "method": "GET", "path": "/v1/invoices/42", "status": 200, "contentType": "application/json" }
  ],
  "supportedDomains": ["postman", "insomnia", "bruno"],
  "redactedHeaders": ["authorization", "x-api-key"]
}`,
  },
  {
    id: "traces",
    label: "cURL / .http / HAR 1.2",
    formatBadge: "curl | http-file | --from-har",
    domainFlag: "--domain curl|http-file / --from-har",
    summary:
      "Ingests cURL scripts (--domain curl), VS Code REST .http/.rest files (--domain http-file), or W3C HAR 1.2 traces (--from-har) with credential scrubbing.",
    ingestCommand:
      "vibecode-anything ingest --domain http-file --source ./probes.http --name trace-api --force",
    examplePath: "examples/12-mock-server-http-export/run.ts",
    mockDryRunJson: `{
  "ok": true,
  "dryRun": true,
  "host": "127.0.0.1",
  "port": 0,
  "excludedHoldoutCount": 2,
  "skippedIds": [],
  "routes": [
    { "method": "GET", "path": "/pets?status=sold", "status": 200, "contentType": "application/json" }
  ],
  "harCommand": "vibecode-anything ingest --from-har ./traffic.har --name har-api --force",
  "curlCommand": "vibecode-anything ingest --domain curl --source ./probes.sh --name curl-api --force"
}`,
  },
];

export type LintStrengthModeId = "weak-contract" | "hardened-contract";

export interface LintStrengthScenario {
  id: LintStrengthModeId;
  label: string;
  grade: "F" | "A";
  score: number;
  exitCode: 0 | 1;
  summary: string;
  lintOutputJson: string;
  doctorCommand: string;
  doctorOutputJson: string;
}

export const LINT_STRENGTH_SCENARIOS: LintStrengthScenario[] = [
  {
    id: "weak-contract",
    label: "Weak Contract (Grade F · Exit 1)",
    grade: "F",
    score: 20,
    exitCode: 1,
    summary:
      "Exposes SECRET_EXPOSED, INLINE_HOLDOUT, and mutation-audit risks HTTP_STATUS_ONLY (-45), HTTP_NO_SCHEMA (-15), and ZERO_HOLDOUTS (-10) under lint --strength --strict.",
    lintOutputJson: `{
  "ok": false,
  "exitCode": 1,
  "errors": [
    { "code": "SECRET_EXPOSED", "path": "invariants[0].probe.headers", "message": "Placeholder secret [REDACTED_SECRET] detected in visible contract" }
  ],
  "warnings": [
    { "code": "INLINE_HOLDOUT", "id": "inv-api-admin-check", "message": "Holdout flag found inline instead of ~/.vibecode-vault/" },
    { "code": "WEAK_INVARIANT", "id": "inv-api-orders", "message": "Status-only check misses response body mutations" }
  ],
  "strength": {
    "ok": false,
    "score": 20,
    "grade": "F",
    "minScore": 60,
    "risks": [
      { "code": "HTTP_STATUS_ONLY", "penalty": -45, "id": "inv-api-orders" },
      { "code": "HTTP_NO_SCHEMA", "penalty": -15, "id": "inv-api-orders" },
      { "code": "ZERO_HOLDOUTS", "penalty": -10 }
    ],
    "hardeningBrief": "Add JSON schema + content-type assertions and move private probes to vault."
  }
}`,
    doctorCommand: "vibecode-anything doctor --scope project --pretty",
    doctorOutputJson: `{
  "ok": true,
  "scope": "project",
  "node": { "version": ">=20.0.0", "status": "pass" },
  "checks": [
    { "id": "node", "status": "pass", "required": true },
    { "id": "playwright", "status": "optional_fallback", "fallback": "native HTTP fetch" },
    { "id": "ffmpeg", "status": "optional_fallback", "fallback": "PNG keyframe dir" },
    { "id": "sharp", "status": "optional_fallback", "fallback": "pure-Node PNG codec" },
    { "id": "rea", "status": "optional" },
    { "id": "cli-anything", "status": "optional" },
    { "id": "mcp", "status": "pass", "clientsChecked": 7, "agentClisProbed": 4 }
  ],
  "mcpClients": ["claude-code", "cursor", "antigravity", "codex", "opencode", "windsurf", "cline"],
  "agentClis": ["claude", "codex", "agy", "opencode"]
}`,
  },
  {
    id: "hardened-contract",
    label: "Hardened Contract (Grade A · Exit 0)",
    grade: "A",
    score: 95,
    exitCode: 0,
    summary:
      "Passes all 12 lint checks and mutation-audit heuristics (Grade A, 95/100) with JSON schema assertions, redacted vars, and isolated ~/.vibecode-vault/ holdouts.",
    lintOutputJson: `{
  "ok": true,
  "exitCode": 0,
  "errors": [],
  "warnings": [],
  "strength": {
    "ok": true,
    "score": 95,
    "grade": "A",
    "minScore": 60,
    "holdoutCount": 4,
    "risks": [],
    "hardeningBrief": "Contract meets strict mutation resistance with schema, content-type, and vault holdout gates."
  }
}`,
    doctorCommand: "vibecode-anything doctor --scope project --pretty",
    doctorOutputJson: `{
  "ok": true,
  "scope": "project",
  "node": { "version": ">=20.0.0", "status": "pass" },
  "checks": [
    { "id": "node", "status": "pass", "required": true },
    { "id": "playwright", "status": "optional_fallback", "fallback": "native HTTP fetch" },
    { "id": "ffmpeg", "status": "optional_fallback", "fallback": "PNG keyframe dir" },
    { "id": "sharp", "status": "optional_fallback", "fallback": "pure-Node PNG codec" },
    { "id": "rea", "status": "optional" },
    { "id": "cli-anything", "status": "optional" },
    { "id": "mcp", "status": "pass", "clientsChecked": 7, "agentClisProbed": 4 }
  ],
  "mcpClients": ["claude-code", "cursor", "antigravity", "codex", "opencode", "windsurf", "cline"],
  "agentClis": ["claude", "codex", "agy", "opencode"]
}`,
  },
];

export type SdkPluginScenarioId = "discover-lock" | "merge-diff" | "plugin-sdk";

export interface SdkPluginScenario {
  id: SdkPluginScenarioId;
  label: string;
  badge: string;
  summary: string;
  examplePath: string;
  cliCommands: Array<{ id: string; label: string; command: string }>;
  cliOutputTitle: string;
  cliOutput: string;
  sdkTitle: string;
  sdkCode: string;
}

export const SDK_PLUGIN_SCENARIOS: SdkPluginScenario[] = [
  {
    id: "discover-lock",
    label: "Discover & Refactor Lock",
    badge: "discover -> lock --check",
    summary:
      "Bounded workspace scan (6 depth, 500 files, 1 MiB) snapshots .vibecode/lock.json SHA-256 + ~/.vibecode-vault/ holdouts (with --no-spec / --no-verify flags), keeping clean source refactors exit 0 (sourceChanged: true) while catching tampering at exit 1 ([TAMPERED]).",
    examplePath: "examples/10-discover-refactor-lock/run.ts",
    cliCommands: [
      {
        id: "disc-scan",
        label: "Bounded project discovery",
        command: "vibecode-anything discover --dir . --pretty",
      },
      {
        id: "disc-lock",
        label: "Snapshot contract, SPEC.md & lock.json",
        command: "vibecode-anything lock --strict --pretty",
      },
      {
        id: "disc-check",
        label: "Verify lock integrity during refactor",
        command: "vibecode-anything lock --check --pretty",
      },
    ],
    cliOutputTitle: "lock --check --pretty (clean refactor vs tampering)",
    cliOutput: `{
  "ok": true,
  "exists": true,
  "valid": true,
  "contractTampered": false,
  "sourceChanged": true,
  "lockedContractSha256": "8f3c...a91d",
  "currentContractSha256": "8f3c...a91d",
  "note": "Clean refactors exit 0; contract tampering exits 1 ([TAMPERED]), missing lock exits 2."
}`,
    sdkTitle: "discover-and-lock.ts",
    sdkCode: `import { discoverProject, lockProject, checkLockStatus } from "vibecode-anything";

const discovery = discoverProject(process.cwd());
const lock = await lockProject({
  cwd: process.cwd(),
  source: discovery.entrypoints[0]?.command ?? "node ./bin/ledger.mjs",
  strict: true,
});
const check = checkLockStatus(process.cwd());
if (!check.valid || check.contractTampered) process.exitCode = 1;`,
  },
  {
    id: "merge-diff",
    label: "Merge, Diff & Slices",
    badge: "merge --dry-run -> --slice",
    summary:
      "Composes multi-domain contracts with merge --with --prefix --on-conflict, previews structural drift via merge --dry-run --pretty (or SDK diffContracts / renderContractDiffMarkdown), and isolates checks with verify --slice.",
    examplePath: "examples/10-export-tests-bruno-merge/run.ts",
    cliCommands: [
      {
        id: "merge-dry",
        label: "Preview structural diff without writing",
        command:
          "vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --on-conflict prefix --dry-run --pretty",
      },
      {
        id: "merge-apply",
        label: "Merge incoming contract with prefix",
        command: "vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --pretty",
      },
      {
        id: "merge-slice",
        label: "Verify a single derived contract slice",
        command: 'vibecode-anything verify --slice auth-core --target "node ./dist/app.js" --strict',
      },
    ],
    cliOutputTitle: "merge --with ./insomnia/.vibecode/contract.json --prefix insomnia --dry-run (JSON)",
    cliOutput: `{
  "ok": true,
  "command": "merge",
  "dryRun": true,
  "addedInvariants": 1,
  "skippedInvariants": 0,
  "renamedIds": [
    { "from": "inv-api-get-invoices", "to": "insomnia.inv-api-get-invoices" }
  ],
  "excludedHoldouts": 1,
  "mergedDomains": ["cli", "api"],
  "diff": {
    "breaking": false,
    "addedInvariants": ["insomnia.inv-api-get-invoices"],
    "removedInvariants": [],
    "modifiedInvariants": []
  }
}`,
    sdkTitle: "merge-and-diff.ts",
    sdkCode: `import {
  diffContracts,
  formatPrettyContractDiff,
  mergeContracts,
  readContract,
  renderContractDiffMarkdown,
} from "vibecode-anything";

const base = readContract(process.cwd());
const incoming = readContract("./services/insomnia");
const { contract: merged } = mergeContracts(base, incoming, { prefix: "insomnia", onConflict: "prefix" });
const diff = diffContracts(base, merged);
process.stdout.write(formatPrettyContractDiff(diff) + "\\n" + renderContractDiffMarkdown(diff));`,
  },
  {
    id: "plugin-sdk",
    label: "Confined --plugin & SDK",
    badge: "--plugin + --concurrency 4",
    summary:
      "Runs built-in plugin_svg_a11y, plugin_state_file, and ndjson-summary alongside workspace-confined ESM plugins (10s timeout, deterministic order across --concurrency 1..8, exit 2 CONFIG_INVALID on ../../ path escapes).",
    examplePath: "examples/plugins-parallel-gauntlet/run.ts",
    cliCommands: [
      {
        id: "plug-run",
        label: "Run confined plugin with bounded concurrency",
        command:
          'vibecode-anything verify --target "node cli.mjs" --concurrency 4 --plugin ./plugins/custom-header-check.mjs --strict --cache',
      },
      {
        id: "plug-guard",
        label: "Path-traversal plugins fail closed (exit 2)",
        command: 'vibecode-anything verify --target "node cli.mjs" --plugin ../../evil.mjs',
      },
    ],
    cliOutputTitle: "verify --concurrency 4 --plugin ... --strict",
    cliOutput: `{
  "ok": true,
  "gate": { "passed": true, "status": "pass", "exitCode": 0 },
  "concurrency": 4,
  "plugins": ["plugin_svg_a11y", "plugin_state_file", "ndjson-summary", "./plugins/custom-header-check.mjs"],
  "traversalGuard": { "path": "../../evil.mjs", "errorCode": "CONFIG_INVALID", "exitCode": 2 }
}`,
    sdkTitle: "plugin-verify.ts",
    sdkCode: `import {
  createDefaultPluginRegistry,
  loadLocalPlugins,
  readContract,
  verifyContract,
  writeHtmlReport,
} from "vibecode-anything";

const registry = createDefaultPluginRegistry();
await loadLocalPlugins(process.cwd(), ["./plugins/semver-check.mjs"], { registry });
const contract = readContract(process.cwd());
const report = await verifyContract(contract, {
  target: "node ./cli.mjs",
  cwd: process.cwd(),
  pluginRegistry: registry,
});
writeHtmlReport(process.cwd(), { contract, report });`,
  },
];

export type WatchImportScenarioId =
  | "from-tests-fs-diff"
  | "affected-smart-watch"
  | "diagnose-flake";

export interface WatchImportScenario {
  id: WatchImportScenarioId;
  label: string;
  badge: string;
  summary: string;
  examplePath: string;
  cliCommands: Array<{
    id: string;
    label: string;
    command: string;
  }>;
  cliOutputTitle: string;
  cliOutput: string;
  sdkTitle: string;
  sdkCode: string;
}

export const WATCH_IMPORT_SCENARIOS: WatchImportScenario[] = [
  {
    id: "from-tests-fs-diff",
    label: "Static --from-tests, Fixtures & --fs-diff",
    badge: "0 test exec · rollback",
    summary:
      "O(N) static tokenizer parses node-test, jest, vitest, supertest, and pytest suites (200 files, 512 KiB, 500 invariants, depth 8) with zero code execution, partitions negative probes into ~/.vibecode-vault/, scrubs secrets to [REDACTED], snapshots os.tmpdir() --fs-diff effects, and rolls back ContractFixtures (seedFiles, snapshotPaths, httpSetup/Teardown, --no-fixtures, --allow-fixture-commands).",
    examplePath: "examples/test-import-and-fixtures/run.ts",
    cliCommands: [
      {
        id: "wi-from-tests",
        label: "Static import (zero eval/spawn) + vault holdout split",
        command:
          "vibecode-anything ingest --from-tests ./tests --name brownfield-orders --pretty",
      },
      {
        id: "wi-fs-diff",
        label: "Capture sandboxed os.tmpdir() filesystem side-effects",
        command:
          'vibecode-anything ingest --domain cli --source "node ./cli.mjs" --fs-diff --force',
      },
      {
        id: "wi-fixtures-verify",
        label: "Verify with --target-map, redacted --var & guaranteed rollback",
        command:
          'vibecode-anything verify --target-map api=http://127.0.0.1:4020 --target-map cli="node ./cli.mjs" --var ADMIN_KEY=demo-key --pretty',
      },
      {
        id: "wi-allow-fixture-commands",
        label: "Opt in shell-free commandSetup / commandTeardown hooks",
        command:
          'vibecode-anything verify --target "node ./cli.mjs" --allow-fixture-commands --strict',
      },
      {
        id: "wi-no-fixtures",
        label: "Skip seeding, setup/teardown hooks & snapshots (--no-fixtures)",
        command:
          'vibecode-anything verify --target "node ./cli.mjs" --no-fixtures --strict',
      },
    ],
    cliOutputTitle: "ingest --from-tests ./tests + verify ContractFixtures rollback (JSON)",
    cliOutput: `{
  "ok": true,
  "command": "ingest",
  "domain": "api",
  "domains": ["api", "cli"],
  "invariants": 5,
  "visibleInvariants": 3,
  "holdouts": 2,
  "filesScanned": 2,
  "frameworks": ["supertest", "pytest"],
  "warnings": [],
  "fixtureSummary": {
    "applied": true,
    "rolledBack": true,
    "seededFiles": 1,
    "restoredPaths": 1,
    "removedNewPaths": 2,
    "httpSetupCount": 2,
    "httpTeardownCount": 1
  }
}`,
    sdkTitle: "test-import-and-fixtures.ts",
    sdkCode: `import {
  ingestFromTests,
  runWithFixtures,
  verifyContract,
  writeHtmlReport,
} from "vibecode-anything";

const imported = await ingestFromTests("./tests", {
  cwd: process.cwd(),
  name: "brownfield-orders",
  baseUrl: "http://127.0.0.1:4020",
});
const { result: report, fixtureSummary } = await runWithFixtures(
  imported.contract.fixtures,
  {
    cwd: process.cwd(),
    targets: { api: "http://127.0.0.1:4020", cli: "node ./cli.mjs" },
    vars: { ADMIN_KEY: process.env.ADMIN_KEY ?? "" },
    allowCommandHooks: false,
  },
  () =>
    verifyContract(imported.contract, {
      target: "http://127.0.0.1:4020",
      cwd: process.cwd(),
      targets: { api: "http://127.0.0.1:4020", cli: "node ./cli.mjs" },
    })
);
if (fixtureSummary.rolledBack) {
  writeHtmlReport(process.cwd(), { contract: imported.contract, report });
}`,
  },
  {
    id: "affected-smart-watch",
    label: "Transitive --affected & watch --smart",
    badge: "reverse import graph",
    summary:
      "Builds a bounded local reverse-import graph (1500 files, 256 KiB) to re-run only impacted invariants plus previousFailedIds, skips docs-only edits at exit 0, fails closed on global_config/shared_hub/contract_changed, and streams debounced (300ms default) watch --smart newlyFixed/newlyBroken transitions.",
    examplePath: "examples/impact-smart-watch-strength/run.ts",
    cliCommands: [
      {
        id: "wi-verify-affected",
        label: "Verify only invariants impacted by git diff",
        command:
          'vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --pretty',
      },
      {
        id: "wi-watch-smart",
        label: "Smart selective watch (--target required, 200ms debounce)",
        command:
          'vibecode-anything watch --target "node ./dist/app.js" --smart --watch-path ./src --debounce 200 --pretty',
      },
      {
        id: "wi-watch-map",
        label: "Multi-domain watch --smart via --target-map",
        command:
          'vibecode-anything watch --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --smart --strict',
      },
    ],
    cliOutputTitle: "verify --affected --pretty & watch --smart transitions",
    cliOutput: `{
  "impact": {
    "changedFiles": ["src/lib/price.mjs"],
    "transitiveFiles": ["src/routes/orders.mjs"],
    "selectedInvariantIds": ["inv-orders"],
    "skippedInvariantIds": ["inv-users", "inv-cli"],
    "fallbackToFull": false,
    "fallbackReason": "none",
    "docsOnly": false,
    "summary": { "total": 3, "selected": 1, "skipped": 2, "reductionPct": 67 }
  },
  "watchEvents": [
    "run #1 [initial] PASS 3/3 (baseline)",
    "run #2 [change: src/routes/users.mjs] FAIL 2/3 smart=1/3 -newlyBroken=inv-users",
    "run #3 [change: README.md] PASS 3/3 smart=1/3 +newlyFixed=inv-users"
  ]
}`,
    sdkTitle: "impact-and-smart-watch.ts",
    sdkCode: `import {
  analyzeImpact,
  getGitChangedFiles,
  readContract,
  startWatch,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const changed = getGitChangedFiles(process.cwd());
const impact = analyzeImpact(contract, changed, { cwd: process.cwd() });

if (!impact.docsOnly) {
  const handle = await startWatch({
    cwd: process.cwd(),
    targets: { api: "http://127.0.0.1:4030", cli: "node ./cli.mjs" },
    smart: true,
    watchPaths: ["./src"],
    debounceMs: 200,
    onRun: (ev) => {
      console.log(ev.runIndex, ev.newlyFixed, ev.newlyBroken);
    },
  });
  await handle.close();
}`,
  },
  {
    id: "diagnose-flake",
    label: "diagnose --brief & flake --runs",
    badge: "13 categories · 2..10 runs",
    summary:
      "Classifies failures across 13 FailureCategory labels (OFF_BY_ONE, MISSING_FLAG, SCHEMA_DRIFT, LAYOUT_SHIFT, etc.) into a <=2400-char zero-ANSI repairBrief with [REDACTED_HOLDOUT] vault isolation, and runs uncached flake passes (--runs 2..10, default 3) to emit expected.normalize rules.",
    examplePath: "examples/diagnose-and-flake/run.ts",
    cliCommands: [
      {
        id: "wi-diagnose-brief",
        label: "Emit compact <=2400-char Markdown repair brief",
        command: "vibecode-anything diagnose --brief --pretty",
      },
      {
        id: "wi-flake-runs",
        label: "Detect nondeterminism across 3 uncached passes",
        command: 'vibecode-anything flake --target "node flaky.mjs" --runs 3 --pretty',
      },
    ],
    cliOutputTitle: "diagnose --brief & flake --target \"node flaky.mjs\" --runs 3",
    cliOutput: `{
  "diagnosis": {
    "ok": false,
    "totalDiagnosed": 3,
    "categoryCounts": { "OFF_BY_ONE": 1, "MISSING_FLAG": 1, "BEHAVIORAL_MISMATCH": 1 },
    "redactedEvidence": "[REDACTED_HOLDOUT]",
    "repairBriefMaxChars": 2400
  },
  "flake": {
    "ok": false,
    "runs": 3,
    "flakyIntermittent": 1,
    "nondeterministicOutput": 1,
    "classifications": {
      "inv-cli-version": "flaky_intermittent",
      "inv-cli-noargs": "nondeterministic_output"
    },
    "nondeterminismKinds": ["timestamps", "uuids_or_ids"],
    "suggestedNormalizeModes": ["timestamps"]
  }
}`,
    sdkTitle: "diagnose-and-flake.ts",
    sdkCode: `import {
  analyzeFlakes,
  diagnoseReport,
  readContract,
  readLastReport,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const lastReport = readLastReport(process.cwd());
if (!lastReport) throw new Error("Run verify first");

const diagnosis = await diagnoseReport(lastReport, {
  contract,
  cwd: process.cwd(),
  maxBriefChars: 2400,
});
const flake = await analyzeFlakes(contract, {
  cwd: process.cwd(),
  target: "node flaky.mjs",
  runs: 3,
});
console.log(diagnosis.categoryCounts, flake.suggestedNormalizeModes);`,
  },
];

export type CodegenStackScenarioId =
  | "clients-har-mcp"
  | "schemas-servers"
  | "docs-load-ci";

export interface CodegenStackScenario {
  id: CodegenStackScenarioId;
  label: string;
  badge: string;
  summary: string;
  examplePath: string;
  cliCommands: Array<{
    id: string;
    label: string;
    command: string;
  }>;
  cliOutputTitle: string;
  cliOutput: string;
  sdkTitle: string;
  sdkCode: string;
}

export const CODEGEN_STACK_SCENARIOS: CodegenStackScenario[] = [
  {
    id: "clients-har-mcp",
    label: "Typed Clients, HAR, GraphQL & MCP",
    badge: "ts/py/go · HAR 1.2 · JSON-RPC",
    summary:
      "Compiles OpenAPI & merged web/CLI contracts into zero-dep ts-fetch, python, and go clients (ApiClientError on drift), lossless W3C HAR 1.2 archives (5/5 ingest roundtrip), GraphQL SDL/introspection (3 queries, 1 mutation, 8 types), and runnable stdio JSON-RPC 2.0 MCP servers (13 tools, 0 shell:true).",
    examplePath: "examples/13-client-codegen-har-replay/run.ts",
    cliCommands: [
      {
        id: "cg-client",
        label: "Emit zero-dep typed API client (ts-fetch | python | go)",
        command:
          "vibecode-anything export-client --format ts-fetch --name TaskLedgerClient --base-url http://127.0.0.1:4010 --out ./clients/task-ledger.ts --pretty",
      },
      {
        id: "cg-har",
        label: "Export W3C HAR 1.2 replay archive (no --format flag)",
        command:
          "vibecode-anything export-har --name task-ledger-har --base-url http://127.0.0.1:4010 --out ./exports/contract.har --pretty",
      },
      {
        id: "cg-graphql",
        label: "Export GraphQL SDL or Introspection JSON",
        command:
          "vibecode-anything export-graphql --format sdl --name ReleaseHub --out ./exports/schema.graphql --pretty",
      },
      {
        id: "cg-mcp",
        label: "Compile runnable stdio JSON-RPC 2.0 MCP server",
        command:
          "vibecode-anything export-mcp --format node-mjs --name release-hub-mcp --base-url http://127.0.0.1:4010 --out ./exports/mcp-server.mjs --pretty",
      },
    ],
    cliOutputTitle: "export-client + export-har + export-graphql + export-mcp (examples/13 & 15)",
    cliOutput: `{
  "exportClient": { "format": "ts-fetch", "exportedCount": 4, "skippedCount": 1, "methodNames": ["getHealth", "getV1Tasks", "getV1Tasks42", "postV1Tasks"] },
  "exportHar": { "version": "1.2", "entries": 5, "skippedCount": 0, "roundtripParity": "5/5 (100%)" },
  "exportGraphql": { "format": "sdl", "queryFields": 3, "mutationFields": 1, "typeNames": 8, "roundtrip": "4/4" },
  "exportMcp": { "format": "node-mjs", "tools": 13, "http": 4, "cli": 9, "holdoutsLeaked": 0, "secretsLeaked": 0 }
}`,
    sdkTitle: "clients-har-graphql-mcp.ts",
    sdkCode: `import {
  exportClientCode,
  exportGraphqlSchema,
  exportHarArchive,
  exportMcpServer,
  readContract,
  verifyContract,
  writeClientCode,
  writeHarArchive,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const client = exportClientCode(contract, {
  format: "ts-fetch",
  className: "TaskLedgerClient",
  baseUrl: "http://127.0.0.1:4010",
});
writeClientCode(contract, "./clients/task-ledger.ts", { format: "ts-fetch" });
const har = exportHarArchive(contract, { baseUrl: "http://127.0.0.1:4010", pretty: true });
writeHarArchive(contract, "./exports/contract.har", { baseUrl: "http://127.0.0.1:4010" });
const gql = exportGraphqlSchema(contract, { format: "sdl", title: "ReleaseHub" });
const mcp = exportMcpServer(contract, { format: "node-mjs", serverName: "release-hub-mcp" });
const report = await verifyContract(contract, { target: "http://127.0.0.1:4010", cwd: process.cwd() });
console.log(client.exportedCount, har.exportedCount, gql.typeNames.length, mcp.toolNames.length, report.hard.passed);`,
  },
  {
    id: "schemas-servers",
    label: "Zod/TS Guards & Runnable Servers",
    badge: "zod · Draft 2020-12 · node-http",
    summary:
      "Emits runtime Zod validators, Draft 2020-12 JSON Schemas, and strict TypeScript is<Name>() guards (rejecting drifted keys and own __proto__ keys), plus runnable node-http, express-ts, and python-http server scaffolds on 127.0.0.1 with holdouts stripped.",
    examplePath: "examples/16-schema-load-export/run.ts",
    cliCommands: [
      {
        id: "cg-schema-zod",
        label: "Emit strict Zod runtime validators (no --base-url)",
        command:
          "vibecode-anything export-schema --format zod --strict --out ./exports/schemas.ts --pretty",
      },
      {
        id: "cg-schema-ts",
        label: "Emit zero-dep TypeScript is<Name>() guards",
        command:
          "vibecode-anything export-schema --format typescript --strict --out ./exports/guards.ts --pretty",
      },
      {
        id: "cg-server",
        label: "Generate runnable node-http server on port 4010",
        command:
          "vibecode-anything export-server --format node-http --port 4010 --strict --out ./exports/server.mjs --pretty",
      },
    ],
    cliOutputTitle: "export-schema (zod / typescript --strict) + export-server (node-http)",
    cliOutput: `{
  "exportSchema": {
    "formats": ["zod", "json-schema", "typescript"],
    "schemaCount": 8,
    "strict": true,
    "validPayloadsPassed": 4,
    "driftedAndProtoRejected": 4
  },
  "exportServer": {
    "format": "node-http",
    "port": 4010,
    "routeCount": 4,
    "skippedInvariants": 9,
    "secretsLeaked": 0
  }
}`,
    sdkTitle: "schemas-and-servers.ts",
    sdkCode: `import {
  exportContractSchemas,
  exportServerScaffold,
  readContract,
  validateJsonSchema,
  writeContractSchemas,
  writeServerScaffold,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const tsGuards = exportContractSchemas(contract, {
  format: "typescript",
  strict: true,
});
writeContractSchemas(contract, "./exports/schemas.zod.ts", {
  format: "zod",
  strict: true,
});
const server = exportServerScaffold(contract, {
  format: "node-http",
  port: 4010,
  strict: true,
});
writeServerScaffold(contract, "./exports/server.mjs", {
  format: "node-http",
  port: 4010,
  strict: true,
});
const errors = validateJsonSchema({ ok: true }, { type: "object", required: ["ok"] });
console.log(tsGuards.schemaCount, server.routeCount, errors.length === 0);`,
  },
  {
    id: "docs-load-ci",
    label: "Load Suites, llms.txt Docs & CI",
    badge: "k6/node-bench · llms.txt · CI",
    summary:
      "Ingests OpenAPI, AsyncAPI 3.0, GraphQL, and zero-flag .proto specs, then compiles k6/Artillery/node-bench load suites (20/20 pass vs 8/8 drift failures), zero-CDN HTML & llms.txt docs (0 secrets/holdouts), and GitHub Actions, GitLab CI & TAB-indented Makefile pipelines.",
    examplePath: "examples/18-proto-ci-export/run.ts",
    cliCommands: [
      {
        id: "cg-ingest-proto",
        label: "Zero-flag .proto ingest (auto-detects domain=api)",
        command:
          "vibecode-anything ingest --source ./orders.proto --name orders-svc --force",
      },
      {
        id: "cg-load",
        label: "Export zero-dep node-bench load suite (k6 | artillery | node-bench)",
        command:
          "vibecode-anything export-load --format node-bench --base-url http://127.0.0.1:4010 --strict --out ./exports/load.mjs --pretty",
      },
      {
        id: "cg-docs",
        label: "Export llms.txt contract docs (markdown | html | llms-txt)",
        command:
          "vibecode-anything export-docs --format llms-txt --base-url http://127.0.0.1:4010 --strict --out ./exports/llms.txt --pretty",
      },
      {
        id: "cg-ci",
        label: "Export cached GitHub Actions CI parity gate",
        command:
          'vibecode-anything export-ci --format github-actions --target "node ./dist/app.js" --strict --cache --out ./.github/workflows/parity.yml --pretty',
      },
    ],
    cliOutputTitle: "export-load (node-bench) + export-docs (llms-txt) + export-ci (github-actions)",
    cliOutput: `{
  "exportLoad": { "format": "node-bench", "scenarios": 4, "honestMock": "20/20 pass (exit 0)", "driftedServer": "8/8 fail (exit 1)" },
  "exportDocs": { "format": "llms-txt", "documentedCount": 12, "httpCount": 3, "cliCount": 9, "xssEscaped": true, "holdoutsLeaked": 0 },
  "exportCi": { "format": "github-actions", "invariantCount": 12, "sliceIds": ["cli-core", "api-endpoints"], "parseYamlRoundtrip": "2/2" }
}`,
    sdkTitle: "load-docs-ci.ts",
    sdkCode: `import {
  exportCiPipeline,
  exportContractDocs,
  exportLoadSuite,
  readContract,
  writeCiPipeline,
  writeContractDocs,
  writeLoadSuite,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const load = exportLoadSuite(contract, {
  format: "node-bench",
  baseUrl: "http://127.0.0.1:4010",
  strict: true,
  vus: 4,
  iterations: 5,
});
writeLoadSuite(contract, "./exports/load-bench.mjs", { format: "node-bench", strict: true });
const docs = exportContractDocs(contract, { format: "llms-txt", strict: true });
writeContractDocs(contract, "./exports/llms.txt", { format: "llms-txt", strict: true });
const ci = exportCiPipeline(contract, {
  format: "github-actions",
  target: "node ./dist/app.js",
  strict: true,
  cache: true,
});
writeCiPipeline(contract, "./.github/workflows/parity.yml", {
  format: "github-actions",
  target: "node ./dist/app.js",
  strict: true,
  cache: true,
});
console.log(load.scenarioCount, docs.documentedCount, ci.invariantCount);`,
  },
];
