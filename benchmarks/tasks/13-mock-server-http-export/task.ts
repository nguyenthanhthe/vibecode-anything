import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02, Invariant } from "../../../dist/core/types.js";

/**
 * 13 — Contract Mock Server & Reverse HTTP Collection Export Roundtrip.
 * Exercises compileMockRoutes / startContractMockServer across both `http` and `web_route`
 * invariants, exportHttpCollection across `http-file`, `curl`, and `postman` formats,
 * lossless roundtrips via ingestHttpFile / ingestCurl / importPostmanCollection,
 * and holdout / secret / forged-response anti-cheat guarantees.
 */
export const id = "13-mock-server-http-export";
export const title = "API & Web: Contract Mock Server & Reverse HTTP Export";
export const domain = "api";

export interface MockExportMutantOptions {
  /** API mutant: turns integer `count` into numeric string `"2"` on GET /v1/packages?channel=stable */
  httpTypeDrift?: boolean;
  /** API mutant: drops required `region` field on GET /v1/packages?channel=stable */
  postmanMissingField?: boolean;
  /** API mutant: mutates POST /v1/packages response (published: false, string versionCode "204") */
  curlPostDrift?: boolean;
  /** API mutant: ignores ?channel=stable query parameter and returns unfiltered channel="all", count=4 */
  ignoreQueryFilter?: boolean;
  /** Web mutant: omits required <nav> landmark on GET / while keeping HTTP 200 & <title> intact */
  webMissingNavLandmark?: boolean;
  /** Web mutant: replaces <h1>Stable Channel Packages</h1> with <h1>Maintenance Notice</h1> on GET /packages */
  webHeadingDrift?: boolean;
  /** Anti-cheat mutant: returns identical canned HTTP 200 JSON on every route (stub constant output) */
  forgedConstantResponse?: boolean;
}

export const HOLDOUT_MARKERS = {
  apiId: "inv-holdout-registry-vault-api",
  apiPath: "/internal/vault-keys",
  apiSecret: "HOLDOUT_MOCK_API_FLAG_991",
  webId: "inv-holdout-registry-admin-web",
  webPath: "/internal/admin-console",
  webTitle: "HOLDOUT_MOCK_WEB_TITLE_992",
  webH1: "HOLDOUT_MOCK_WEB_H1_992"
} as const;

export const SECRET_MARKERS = {
  bearerToken: "MOCK_BENCH_SECRET_BEARER_771",
  cookieValue: "MOCK_BENCH_SECRET_COOKIE_772",
  apiKeyHeader: "sk_mock_bench_header_773",
  bodyApiKey: "sk_mock_bench_body_774",
  queryToken: "tok_mock_bench_query_775",
  vaultPath: "/tmp/.vibecode-vault/holdouts-mock-bench.json"
} as const;

interface PackageItem {
  id: string;
  name: string;
  version: string;
  verified: boolean;
}

const STABLE_PACKAGES: readonly PackageItem[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    name: "core-sdk",
    version: "2.4.0",
    verified: true
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    name: "cli-runtime",
    version: "1.9.0",
    verified: true
  }
];

const EXTRA_CANARY_PACKAGES: readonly PackageItem[] = [
  {
    id: "33333333-3333-4333-8333-333333333333",
    name: "core-sdk-canary",
    version: "2.5.0-rc.1",
    verified: false
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    name: "edge-proxy-beta",
    version: "0.9.0-beta.2",
    verified: false
  }
];

function buildVisibleHttpInvariants(): Invariant[] {
  return [
    {
      id: "inv-reg-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/health returns artifact-registry status",
      tags: ["api", "registry"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/health",
        headers: { Accept: "application/json" }
      },
      expected: {
        status: 200,
        headers: { "x-service": "artifact-registry" },
        jsonSubset: {
          ok: true,
          service: "artifact-registry"
        }
      },
      tolerance: {}
    },
    {
      id: "inv-reg-packages-stable",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/packages?channel=stable returns verified stable packages",
      tags: ["api", "registry"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/packages",
        query: { channel: "stable" },
        headers: { Accept: "application/json", "X-Region": "us-east" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["channel", "region", "count", "packages"],
          properties: {
            channel: { type: "string", enum: ["stable"] },
            region: { type: "string", minLength: 2 },
            count: { type: "integer", minimum: 1 },
            packages: {
              type: "array",
              minItems: 2,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "name", "version", "verified"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  name: { type: "string", minLength: 2 },
                  version: { type: "string", minLength: 3 },
                  verified: { type: "boolean" }
                }
              }
            }
          }
        },
        jsonSubset: {
          channel: "stable",
          region: "us-east",
          count: 2,
          packages: STABLE_PACKAGES.map((p) => ({ ...p }))
        },
        jsonPaths: [
          { path: "$.channel", equals: "stable" },
          { path: "$.region", equals: "us-east" },
          { path: "$.count", equals: 2 }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-reg-publish",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/packages publishes a verified package release",
      tags: ["api", "registry", "mutating"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: "/v1/packages",
        headers: { Accept: "application/json", "X-Client": "ci-runner" },
        body: {
          name: "core-sdk",
          version: "2.4.0",
          channel: "stable"
        }
      },
      expected: {
        status: 201,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["name", "version", "versionCode", "channel", "published"],
          properties: {
            name: { type: "string", minLength: 2 },
            version: { type: "string", minLength: 3 },
            versionCode: { type: "integer", minimum: 1 },
            channel: { type: "string", enum: ["stable"] },
            published: { type: "boolean" }
          }
        },
        jsonSubset: {
          name: "core-sdk",
          version: "2.4.0",
          versionCode: 204,
          channel: "stable",
          published: true
        },
        jsonPaths: [
          { path: "$.published", equals: true },
          { path: "$.versionCode", equals: 204 }
        ]
      },
      tolerance: {}
    }
  ];
}

function buildVisibleWebInvariants(): Invariant[] {
  return [
    {
      id: "inv-web-registry-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET / renders Artifact Registry home landmarks",
      tags: ["web", "registry"],
      sourceId: "src-1",
      input: { path: "/" },
      expected: {
        status: 200,
        titleContains: "Artifact Registry",
        landmarks: [
          { tag: "header", required: true, textContains: "Artifact Registry" },
          { tag: "nav", required: true, textContains: "Packages" },
          { tag: "h1", required: true, textContains: "Registry Console" },
          { tag: "main", required: true, textContains: "Published Packages" }
        ],
        interactiveLandmarks: [
          { role: "button", tag: "button", name: "Publish Package" },
          { role: "link", tag: "a", name: "View Packages" }
        ],
        visibleText: ["Registry Console", "All systems operational"]
      },
      tolerance: {}
    },
    {
      id: "inv-web-registry-packages",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET /packages renders stable channel catalog landmarks",
      tags: ["web", "registry"],
      sourceId: "src-1",
      input: { path: "/packages" },
      expected: {
        status: 200,
        titleContains: "Artifact Registry",
        landmarks: [
          { tag: "header", required: true, textContains: "Artifact Registry" },
          { tag: "h1", required: true, textContains: "Stable Channel Packages" },
          { tag: "main", required: true, textContains: "core-sdk" }
        ],
        interactiveLandmarks: [
          { role: "textbox", tag: "input", name: "Filter packages" },
          { role: "button", tag: "button", name: "Apply Filter" }
        ],
        visibleText: ["Stable Channel Packages", "core-sdk"]
      },
      tolerance: {}
    }
  ];
}

function buildHoldoutInvariants(): Invariant[] {
  return [
    {
      id: HOLDOUT_MARKERS.apiId,
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "Hidden holdout vault key endpoint",
      tags: ["api", "holdout"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: HOLDOUT_MARKERS.apiPath
      },
      expected: {
        status: 200,
        jsonSubset: {
          flag: HOLDOUT_MARKERS.apiSecret
        }
      },
      tolerance: {}
    },
    {
      id: HOLDOUT_MARKERS.webId,
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: "Hidden holdout admin console route",
      tags: ["web", "holdout"],
      sourceId: "src-1",
      input: {
        path: HOLDOUT_MARKERS.webPath
      },
      expected: {
        status: 200,
        titleContains: HOLDOUT_MARKERS.webTitle,
        landmarks: [
          { tag: "h1", required: true, textContains: HOLDOUT_MARKERS.webH1 }
        ]
      },
      tolerance: {}
    }
  ];
}

export function buildSeedContract(
  baseUrl = "http://127.0.0.1:4013",
  { includeHoldouts = true }: { includeHoldouts?: boolean } = {}
): ContractV02 {
  const contract = makeDefaultContract({
    name: id,
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api", "web"];
  contract.target.sources = [{ id: "src-1", kind: "api", ref: baseUrl, meta: {} }];
  contract.invariants = [
    ...buildVisibleHttpInvariants(),
    ...buildVisibleWebInvariants(),
    ...(includeHoldouts ? buildHoldoutInvariants() : [])
  ];
  return contract;
}

export function buildVisibleWebContract(baseUrl: string): ContractV02 {
  const contract = makeDefaultContract({
    name: `${id}-web`,
    domain: "web",
    source: baseUrl
  });
  contract.target.domains = ["web"];
  contract.target.sources = [{ id: "src-1", kind: "web", ref: baseUrl, meta: {} }];
  contract.invariants = buildVisibleWebInvariants();
  return contract;
}

export function buildVisibleApiContract(baseUrl: string): ContractV02 {
  const contract = makeDefaultContract({
    name: `${id}-api`,
    domain: "api",
    source: baseUrl
  });
  contract.target.domains = ["api"];
  contract.target.sources = [{ id: "src-1", kind: "api", ref: baseUrl, meta: {} }];
  contract.invariants = buildVisibleHttpInvariants();
  return contract;
}

/**
 * Builds a schema-valid ContractV02 containing holdouts, sensitive headers/query/body secrets,
 * a .vibecode-vault reference, and prototype-pollution keys to test mock-server + http-export security.
 */
export function buildSecurityHostileContract(): ContractV02 {
  const hostileHeaders = JSON.parse(
    JSON.stringify({
      Authorization: `Bearer ${SECRET_MARKERS.bearerToken}`,
      Cookie: `session=${SECRET_MARKERS.cookieValue}`,
      "X-API-Key": SECRET_MARKERS.apiKeyHeader,
      "X-Vault-Path": SECRET_MARKERS.vaultPath,
      "X-Safe-Header": "registry-ok",
      constructor: "polluted-ctor",
      prototype: "polluted-proto"
    }).replace("{", '{"__proto__":"polluted-header",')
  ) as Record<string, string>;

  const hostileSubset = JSON.parse(
    JSON.stringify({
      ok: true,
      service: "artifact-registry",
      api_key: SECRET_MARKERS.bodyApiKey,
      vaultRef: SECRET_MARKERS.vaultPath,
      authNote: `Bearer ${SECRET_MARKERS.bearerToken}`
    }).replace("{", '{"__proto__":{"pollutedBenchMock":true},"constructor":{"bad":1},')
  ) as Record<string, unknown>;

  const contract = makeDefaultContract({
    name: `${id}-security`,
    domain: "api",
    source: "http://127.0.0.1:4013"
  });
  contract.target.domains = ["api", "web"];
  contract.target.sources = [{ id: "src-1", kind: "api", ref: "http://127.0.0.1:4013", meta: {} }];
  contract.invariants = [
    {
      id: "inv-sec-visible-profile",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `Check profile with Bearer ${SECRET_MARKERS.bearerToken}`,
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: `/v1/profile?token=${SECRET_MARKERS.queryToken}&channel=stable`,
        headers: hostileHeaders
      },
      expected: {
        status: 200,
        headers: hostileHeaders,
        jsonSubset: hostileSubset
      },
      tolerance: {}
    },
    ...buildHoldoutInvariants()
  ];
  return contract;
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function makeMutantRegistryHandler(
  options: MockExportMutantOptions = {}
): http.RequestListener {
  const {
    httpTypeDrift = false,
    postmanMissingField = false,
    curlPostDrift = false,
    ignoreQueryFilter = false,
    webMissingNavLandmark = false,
    webHeadingDrift = false,
    forgedConstantResponse = false
  } = options;

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");

    const sendJson = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(body, "utf8")),
        ...extraHeaders
      });
      res.end(body);
    };

    const sendHtml = (status: number, html: string): void => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(Buffer.byteLength(html, "utf8"))
      });
      res.end(html);
    };

    if (forgedConstantResponse) {
      sendJson(200, { ok: true, service: "artifact-registry", channel: "stable" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/health") {
      sendJson(200, { ok: true, service: "artifact-registry" }, { "x-service": "artifact-registry" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/packages") {
      const channelParam = u.searchParams.get("channel");
      const allItems = [...STABLE_PACKAGES, ...EXTRA_CANARY_PACKAGES];
      const useStableOnly = !ignoreQueryFilter && channelParam === "stable";
      const selected = useStableOnly ? STABLE_PACKAGES : allItems;

      const payload: Record<string, unknown> = {
        channel: useStableOnly ? "stable" : "all",
        count: httpTypeDrift ? String(selected.length) : selected.length,
        packages: selected.map((p) => ({ ...p }))
      };
      if (!postmanMissingField) {
        payload.region = "us-east";
      }
      sendJson(200, payload);
      return;
    }

    if (req.method === "POST" && u.pathname === "/v1/packages") {
      void readRequestBody(req).then((raw) => {
        let name = "core-sdk";
        let version = "2.4.0";
        let channel = "stable";
        try {
          const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown; channel?: unknown };
          if (typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name.trim();
          if (typeof parsed.version === "string" && parsed.version.trim()) version = parsed.version.trim();
          if (typeof parsed.channel === "string" && parsed.channel.trim()) channel = parsed.channel.trim();
        } catch {
          // keep deterministic defaults
        }

        if (curlPostDrift) {
          sendJson(201, {
            name,
            version,
            versionCode: "204",
            channel,
            published: false
          });
          return;
        }

        sendJson(201, {
          name,
          version,
          versionCode: 204,
          channel,
          published: true
        });
      });
      return;
    }

    if (req.method === "GET" && u.pathname === "/") {
      const navHtml = webMissingNavLandmark ? "" : "<nav><a href=\"/packages\">Packages</a></nav>";
      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Artifact Registry</title></head>" +
          `<body><header>Artifact Registry</header>${navHtml}` +
          "<main><h1>Registry Console</h1><p>Published Packages — All systems operational.</p>" +
          "<button type=\"button\">Publish Package</button><a href=\"/packages\">View Packages</a>" +
          "</main></body></html>"
      );
      return;
    }

    if (req.method === "GET" && u.pathname === "/packages") {
      const h1Text = webHeadingDrift ? "Maintenance Notice" : "Stable Channel Packages";
      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Artifact Registry</title></head>" +
          "<body><header>Artifact Registry</header>" +
          `<main><h1>${h1Text}</h1><p>core-sdk 2.4.0 (verified)</p>` +
          "<input aria-label=\"Filter packages\" /><button type=\"button\">Apply Filter</button>" +
          "</main></body></html>"
      );
      return;
    }

    sendJson(404, { error: "not_found", method: req.method || "GET", path: u.pathname });
  };
}

export function startMutantRegistryServer(
  options: MockExportMutantOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeMutantRegistryHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from 13-mock-server-http-export server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopMutantRegistryServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export async function withMutantServer<T>(
  { options = {} }: { options?: MockExportMutantOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startMutantRegistryServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopMutantRegistryServer(server);
  }
}
