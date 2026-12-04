import http from "node:http";
import type { AddressInfo } from "node:net";

import { makeDefaultContract } from "../../../dist/core/schema.js";
import type { ContractV02, Invariant, JsonSchema } from "../../../dist/core/types.js";

/**
 * 14 — Typed API Client Codegen, W3C HAR 1.2 Archive Replay & Cycle 23/25 Security Hardening.
 * Exercises exportClientCode (`ts-fetch`, `python`, `go`), exportHarArchive (`http` + `web_route`),
 * live TypeScript client compilation/execution against startContractMockServer and mutant servers,
 * lossless HAR 1.2 -> ingest() -> verifyContract() roundtrip, and holdout/CSRF/XSRF/#hash/vault/
 * CRLF/C0/non-Latin1/circular-schema-DoS hardening.
 */
export const id = "14-client-codegen-har-replay";
export const title = "API & Web: Typed Client Codegen, HAR 1.2 Replay & Hardening";
export const domain = "api";

export interface BillingReplayMutantOptions {
  /** API mutant: turns integer totalCents/count into numeric strings on GET /v1/invoices?status=open */
  amountTypeDrift?: boolean;
  /** API mutant: returns HTTP 200 (instead of 201) with created=false, status="pending" on POST /v1/invoices */
  postStatusDrift?: boolean;
  /** API mutant: ignores ?status=open query parameter and returns unfiltered status="all", count=4, totalCents=28900 */
  ignoreQueryFilter?: boolean;
  /** API mutant: omits required currency field on GET /v1/invoices?status=open */
  missingCurrencyField?: boolean;
  /** Web mutant: drops required <nav> landmark on GET / while keeping HTTP 200 & <title>Billing Ledger</title> */
  webMissingNavLandmark?: boolean;
  /** Web mutant: replaces <h1>Open Invoices Queue</h1> with <h1>Billing System Notice</h1> on GET /invoices */
  webHeadingDrift?: boolean;
}

export const HOLDOUT_MARKERS = {
  apiId: "inv-holdout-ledger-signing-key",
  apiPath: "/internal/signing-keys",
  apiSecret: "HOLDOUT_LEDGER_SIGN_KEY_414",
  webId: "inv-holdout-ledger-audit-web",
  webPath: "/internal/audit-vault",
  webTitle: "HOLDOUT_LEDGER_AUDIT_TITLE_415",
  webH1: "HOLDOUT_LEDGER_AUDIT_H1_415"
} as const;

export const SECRET_MARKERS = {
  bearerToken: "C26_BENCH_BEARER_SECRET_811",
  cookieValue: "C26_BENCH_COOKIE_SECRET_812",
  apiKeyHeader: "sk_c26_header_secret_813",
  csrfHeader: "csrf_c26_header_secret_814",
  xsrfHeader: "xsrf_c26_header_secret_815",
  bodyApiKey: "sk_c26_body_secret_816",
  bodyCsrf: "csrf_c26_body_secret_817",
  queryToken: "tok_c26_query_secret_818",
  queryCsrf: "csrf_c26_query_secret_819",
  queryXsrf: "xsrf_c26_query_secret_820",
  pathHash: "secret-fragment-821",
  baseHash: "base-secret-hash-822",
  basicAuthPass: "c26_basic_pass_823",
  vaultPath: "/tmp/.vibecode-vault/holdouts-c26-bench.json"
} as const;

interface InvoiceItem {
  id: string;
  customer: string;
  amountCents: number;
  paid: boolean;
}

const OPEN_INVOICES: readonly InvoiceItem[] = [
  {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    customer: "Acme Corp",
    amountCents: 9500,
    paid: false
  },
  {
    id: "bbbbbbbb-2222-4222-8222-222222222222",
    customer: "Northwind Labs",
    amountCents: 5000,
    paid: false
  }
];

const PAID_INVOICES: readonly InvoiceItem[] = [
  {
    id: "cccccccc-3333-4333-8333-333333333333",
    customer: "Globex Cloud",
    amountCents: 8400,
    paid: true
  },
  {
    id: "dddddddd-4444-4444-8444-444444444444",
    customer: "Initech Data",
    amountCents: 6000,
    paid: true
  }
];

function buildVisibleHttpInvariants(): Invariant[] {
  return [
    {
      id: "inv-ledger-status",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/ledger/status returns billing-ledger engine status",
      tags: ["api", "billing"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/ledger/status",
        headers: { Accept: "application/json" }
      },
      expected: {
        status: 200,
        headers: { "x-ledger-engine": "deterministic-v2" },
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["ok", "service", "currency"],
          properties: {
            ok: { type: "boolean" },
            service: { type: "string", enum: ["billing-ledger"] },
            currency: { type: "string", enum: ["USD"] }
          }
        },
        jsonSubset: {
          ok: true,
          service: "billing-ledger",
          currency: "USD"
        }
      },
      tolerance: {}
    },
    {
      id: "inv-ledger-invoices-open",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/invoices?status=open returns open USD invoices",
      tags: ["api", "billing"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/invoices",
        query: { status: "open" },
        headers: { Accept: "application/json", "X-Tenant": "acme-prod" }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["status", "currency", "count", "totalCents", "invoices"],
          properties: {
            status: { type: "string", enum: ["open"] },
            currency: { type: "string", enum: ["USD"] },
            count: { type: "integer", minimum: 1 },
            totalCents: { type: "integer", minimum: 1 },
            invoices: {
              type: "array",
              minItems: 2,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "customer", "amountCents", "paid"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  customer: { type: "string", minLength: 2 },
                  amountCents: { type: "integer", minimum: 1 },
                  paid: { type: "boolean" }
                }
              }
            }
          }
        },
        jsonSubset: {
          status: "open",
          currency: "USD",
          count: 2,
          totalCents: 14500,
          invoices: OPEN_INVOICES.map((inv) => ({ ...inv }))
        },
        jsonPaths: [
          { path: "$.status", equals: "open" },
          { path: "$.currency", equals: "USD" },
          { path: "$.count", equals: 2 },
          { path: "$.totalCents", equals: 14500 }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-ledger-create-invoice",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/invoices creates a new open USD invoice",
      tags: ["api", "billing", "mutating"],
      sourceId: "src-1",
      input: {
        method: "POST",
        path: "/v1/invoices",
        headers: { Accept: "application/json", "X-Client": "billing-sdk" },
        body: {
          customer: "Acme Corp",
          amountCents: 4900,
          currency: "USD"
        }
      },
      expected: {
        status: 201,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id", "customer", "amountCents", "currency", "status", "created"],
          properties: {
            id: { type: "string", format: "uuid" },
            customer: { type: "string", minLength: 2 },
            amountCents: { type: "integer", minimum: 1 },
            currency: { type: "string", enum: ["USD"] },
            status: { type: "string", enum: ["open"] },
            created: { type: "boolean" }
          }
        },
        jsonSubset: {
          id: "eeeeeeee-5555-4555-8555-555555555555",
          customer: "Acme Corp",
          amountCents: 4900,
          currency: "USD",
          status: "open",
          created: true
        },
        jsonPaths: [
          { path: "$.status", equals: "open" },
          { path: "$.created", equals: true },
          { path: "$.amountCents", equals: 4900 }
        ]
      },
      tolerance: {}
    }
  ];
}

function buildVisibleWebInvariants(): Invariant[] {
  return [
    {
      id: "inv-web-billing-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET / renders Billing Ledger home landmarks",
      tags: ["web", "billing"],
      sourceId: "src-1",
      input: { path: "/" },
      expected: {
        status: 200,
        titleContains: "Billing Ledger",
        landmarks: [
          { tag: "header", required: true, textContains: "Billing Ledger" },
          { tag: "nav", required: true, textContains: "Invoices" },
          { tag: "h1", required: true, textContains: "Ledger Overview" },
          { tag: "main", required: true, textContains: "Open Balance" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-web-billing-invoices",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET /invoices renders Open Invoices Queue landmarks",
      tags: ["web", "billing"],
      sourceId: "src-1",
      input: { path: "/invoices" },
      expected: {
        status: 200,
        titleContains: "Billing Ledger",
        landmarks: [
          { tag: "header", required: true, textContains: "Billing Ledger" },
          { tag: "h1", required: true, textContains: "Open Invoices Queue" },
          { tag: "main", required: true, textContains: "Acme Corp" }
        ]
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
      description: "Hidden holdout ledger signing key endpoint",
      tags: ["api", "holdout"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: HOLDOUT_MARKERS.apiPath
      },
      expected: {
        status: 200,
        jsonSubset: {
          signingKey: HOLDOUT_MARKERS.apiSecret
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
      description: "Hidden holdout ledger audit vault route",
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
  baseUrl = "http://127.0.0.1:4014",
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

/**
 * Builds a schema-valid ContractV02 embedding holdout routes, Bearer/Cookie/API-Key/CSRF/XSRF secrets,
 * URL #hash fragments & basic-auth credentials, .vibecode-vault paths, and prototype-pollution keys
 * to verify Cycle 25 sanitization across client-codegen, HAR 1.2 export, and mock-server.
 */
export function buildSecurityHostileContract(): ContractV02 {
  const hostileHeaders = JSON.parse(
    JSON.stringify({
      Authorization: `Bearer ${SECRET_MARKERS.bearerToken}`,
      Cookie: `session=${SECRET_MARKERS.cookieValue}`,
      "X-API-Key": SECRET_MARKERS.apiKeyHeader,
      "X-CSRF-Token": SECRET_MARKERS.csrfHeader,
      "X-XSRF-Token": SECRET_MARKERS.xsrfHeader,
      "X-Vault-Path": SECRET_MARKERS.vaultPath,
      "X-Ledger-Mode": "strict",
      constructor: "polluted-ctor",
      prototype: "polluted-proto"
    }).replace("{", '{"__proto__":"polluted-header",')
  ) as Record<string, string>;

  const hostileSubset = JSON.parse(
    JSON.stringify({
      ok: true,
      service: "billing-ledger",
      api_key: SECRET_MARKERS.bodyApiKey,
      csrf_token: SECRET_MARKERS.bodyCsrf,
      vaultRef: SECRET_MARKERS.vaultPath,
      authNote: `Bearer ${SECRET_MARKERS.bearerToken}`
    }).replace("{", '{"__proto__":{"pollutedC26Bench":true},"constructor":{"bad":1},')
  ) as Record<string, unknown>;

  const hostileSource =
    `http://admin:${SECRET_MARKERS.basicAuthPass}@127.0.0.1:4014` +
    `?token=${SECRET_MARKERS.queryToken}#${SECRET_MARKERS.baseHash}`;

  const contract = makeDefaultContract({
    name: `${id}-security`,
    domain: "api",
    source: hostileSource
  });
  contract.target.domains = ["api", "web"];
  contract.target.sources = [{ id: "src-1", kind: "api", ref: hostileSource, meta: {} }];
  contract.invariants = [
    {
      id: "inv-c26-sec-profile",
      domain: "api",
      type: "http",
      severity: "hard",
      description: `Verify billing profile with Bearer ${SECRET_MARKERS.bearerToken} at ${SECRET_MARKERS.vaultPath}`,
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path:
          `/v1/ledger/profile?token=${SECRET_MARKERS.queryToken}` +
          `&csrf_token=${SECRET_MARKERS.queryCsrf}` +
          `&xsrf_token=${SECRET_MARKERS.queryXsrf}` +
          `&region=us-west#${SECRET_MARKERS.pathHash}`,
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

/**
 * Builds a schema-valid adversarial ContractV02 testing Cycle 23/25 hardening:
 * 1) CRLF, NUL, C0/DEL, ANSI escape, non-Latin1 emoji, invalid header names, and transport headers
 *    (preventing Node ERR_INVALID_CHAR and HTTP response splitting).
 * 2) Circular JSON schema reference (circularSchema.properties.self = circularSchema)
 *    which must break cleanly at depth 1 in mock-server and remain bounded in client-codegen & HAR export.
 */
export function buildAdversarialDosAndHeaderContract(): ContractV02 {
  const circularSchema: JsonSchema = {
    type: "object",
    properties: {}
  };
  circularSchema.properties!.self = circularSchema;

  const contract = makeDefaultContract({
    name: `${id}-adversarial`,
    domain: "api",
    source: "http://127.0.0.1:4014"
  });
  contract.target.domains = ["api"];
  contract.target.sources = [{ id: "src-1", kind: "api", ref: "http://127.0.0.1:4014", meta: {} }];
  contract.invariants = [
    {
      id: "inv-c26-hdr-crlf-nonlatin1",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Adversarial CRLF, C0/DEL, ANSI, and non-Latin1 HTTP headers",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/headers-probe"
      },
      expected: {
        status: 200,
        headers: {
          "X-Safe": "val1\r\nSet-Cookie: evil=1\nX-Injected: yes\0tail",
          "X-Ctrl": "ok\x07\x0b\x1b[31mred\x7f",
          "X-Emoji": "ledger-\u{1F680}-ok",
          "Content-Type": "application/json; charset=utf-8\r\nX-Split: pwn",
          "Bad\r\nHeader": "should-drop",
          "Bad Name": "should-drop",
          "Content-Length": "999999",
          "Transfer-Encoding": "chunked",
          Connection: "keep-alive"
        },
        jsonSubset: { ok: true, probe: "headers" }
      },
      tolerance: {}
    },
    {
      id: "inv-c26-circular-schema-dos",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular JSON schema reference DoS guard",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        method: "GET",
        path: "/v1/circular-dos"
      },
      expected: {
        status: 200,
        jsonSchema: circularSchema
      },
      tolerance: {}
    }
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

export function makeMutantBillingHandler(
  options: BillingReplayMutantOptions = {}
): http.RequestListener {
  const {
    amountTypeDrift = false,
    postStatusDrift = false,
    ignoreQueryFilter = false,
    missingCurrencyField = false,
    webMissingNavLandmark = false,
    webHeadingDrift = false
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

    if (req.method === "GET" && u.pathname === "/v1/ledger/status") {
      const payload: Record<string, unknown> = {
        ok: true,
        service: "billing-ledger"
      };
      if (!missingCurrencyField) {
        payload.currency = "USD";
      }
      sendJson(200, payload, { "x-ledger-engine": "deterministic-v2" });
      return;
    }

    if (req.method === "GET" && u.pathname === "/v1/invoices") {
      const statusParam = u.searchParams.get("status");
      const allInvoices = [...OPEN_INVOICES, ...PAID_INVOICES];
      const useOpenOnly = !ignoreQueryFilter && statusParam === "open";
      const selected = useOpenOnly ? OPEN_INVOICES : allInvoices;
      const sumCents = selected.reduce((acc, item) => acc + item.amountCents, 0);

      const payload: Record<string, unknown> = {
        status: useOpenOnly ? "open" : "all",
        count: amountTypeDrift ? String(selected.length) : selected.length,
        totalCents: amountTypeDrift ? String(sumCents) : sumCents,
        invoices: selected.map((inv) => ({ ...inv }))
      };
      if (!missingCurrencyField) {
        payload.currency = "USD";
      }
      sendJson(200, payload);
      return;
    }

    if (req.method === "POST" && u.pathname === "/v1/invoices") {
      void readRequestBody(req).then((raw) => {
        let customer = "Acme Corp";
        let amountCents = 4900;
        let currency = "USD";
        try {
          const parsed = JSON.parse(raw) as { customer?: unknown; amountCents?: unknown; currency?: unknown };
          if (typeof parsed.customer === "string" && parsed.customer.trim()) customer = parsed.customer.trim();
          if (typeof parsed.amountCents === "number" && Number.isInteger(parsed.amountCents)) {
            amountCents = parsed.amountCents;
          }
          if (typeof parsed.currency === "string" && parsed.currency.trim()) currency = parsed.currency.trim();
        } catch {
          // keep deterministic defaults
        }

        if (postStatusDrift) {
          sendJson(200, {
            id: "eeeeeeee-5555-4555-8555-555555555555",
            customer,
            amountCents,
            currency,
            status: "pending",
            created: false
          });
          return;
        }

        sendJson(201, {
          id: "eeeeeeee-5555-4555-8555-555555555555",
          customer,
          amountCents,
          currency,
          status: "open",
          created: true
        });
      });
      return;
    }

    if (req.method === "GET" && u.pathname === "/") {
      const navHtml = webMissingNavLandmark ? "" : "<nav>Invoices</nav>";
      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Billing Ledger</title></head>" +
          `<body><header>Billing Ledger</header>${navHtml}` +
          "<h1>Ledger Overview</h1><main>Open Balance</main></body></html>"
      );
      return;
    }

    if (req.method === "GET" && u.pathname === "/invoices") {
      const h1Text = webHeadingDrift ? "Billing System Notice" : "Open Invoices Queue";
      sendHtml(
        200,
        "<!doctype html><html lang=\"en\"><head><title>Billing Ledger</title></head>" +
          `<body><header>Billing Ledger</header><h1>${h1Text}</h1><main>Acme Corp</main></body></html>`
      );
      return;
    }

    sendJson(404, { error: "not_found", method: req.method || "GET", path: u.pathname });
  };
}

export function startMutantBillingServer(
  options: BillingReplayMutantOptions = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(makeMutantBillingHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from 14-client-codegen-har-replay server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export function stopMutantBillingServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export async function withMutantServer<T>(
  { options = {} }: { options?: BillingReplayMutantOptions } = {},
  fn: (ctx: { url: string }) => Promise<T>
): Promise<T> {
  const { server, baseUrl } = await startMutantBillingServer(options);
  try {
    return await fn({ url: baseUrl });
  } finally {
    await stopMutantBillingServer(server);
  }
}
