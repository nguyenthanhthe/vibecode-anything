import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportContractDocs,
  writeContractDocs,
  formatPrettyDocsExport,
  type DocsExportFormat
} from "../dist/core/docs-export.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-api",
    input: { method: "GET", path: "/v1/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeCliInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `CLI ${overrides.id}`,
    tags: ["cli"],
    sourceId: "src-cli",
    input: { args: ["--version"] },
    expected: { exitCode: 0 },
    tolerance: {},
    ...overrides
  };
}

function makeWebInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: `Web ${overrides.id}`,
    tags: ["web"],
    sourceId: "src-web",
    input: { path: "/" },
    expected: { titleContains: "Portal" },
    tolerance: {},
    ...overrides
  };
}

function makeMixedContract(): ContractV02 {
  const base = makeDefaultContract({
    name: "Acme Platform",
    domain: "api",
    source: "https://api.acme.test"
  });
  return {
    ...base,
    target: {
      name: "Acme Platform",
      domains: ["api", "cli", "web"],
      sources: [
        { id: "src-api", kind: "api", ref: "https://api.acme.test", meta: { baseUrl: "https://api.acme.test" } },
        { id: "src-cli", kind: "cli", ref: "acme-cli", meta: { command: "acme-cli" } },
        { id: "src-web", kind: "web", ref: "https://app.acme.test", meta: {} }
      ]
    },
    invariants: [
      makeHttpInvariant({
        id: "inv-http-list",
        description: "List workspace widgets with pagination",
        input: {
          method: "GET",
          path: "/v1/workspaces/{workspaceId}/widgets?limit=25",
          query: { sort: "created_at" },
          headers: { Accept: "application/json", "X-Client": "web-ui" }
        },
        expected: {
          status: 200,
          maxLatencyMs: 350,
          jsonSchema: {
            type: "object",
            required: ["items", "total"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "name"],
                  properties: {
                    id: { type: "string", format: "uuid" },
                    name: { type: "string", minLength: 1 }
                  }
                }
              },
              total: { type: "integer", minimum: 0 }
            }
          },
          jsonPaths: [{ path: "$.total", equals: 2 }]
        }
      }),
      makeHttpInvariant({
        id: "inv-http-create",
        description: "Create a new widget",
        input: {
          method: "POST",
          path: "/v1/workspaces/{workspaceId}/widgets",
          body: { name: "Thermostat", enabled: true, tags: ["iot"] }
        },
        expected: {
          status: [201, 200],
          jsonSubset: { id: "w-1", name: "Thermostat", enabled: true }
        }
      }),
      makeCliInvariant({
        id: "inv-cli-export",
        description: "Export widget inventory as JSON",
        input: {
          args: ["widgets", "export", "--format", "json"],
          stdin: '{"workspace":"default"}',
          env: { ACME_ENV: "staging" }
        },
        expected: {
          exitCode: 0,
          stdoutContains: ["widgets"],
          jsonSubset: { ok: true, count: 3 }
        }
      }),
      makeWebInvariant({
        id: "inv-web-dashboard",
        type: "web_route",
        description: "Render main dashboard route",
        input: { path: "/dashboard", viewport: { width: 1280, height: 800 } },
        expected: {
          titleContains: "Acme Dashboard",
          landmarks: [{ tag: "main", required: true, textContains: "Widgets" }],
          interactiveLandmarks: [{ role: "button", tag: "button", name: "Create Widget" }],
          noConsoleErrors: true
        }
      }),
      makeWebInvariant({
        id: "inv-web-create-flow",
        type: "web_flow",
        description: "Submit create widget form",
        input: {
          startPath: "/dashboard",
          steps: [
            { action: "click", selector: "#new-widget" },
            { action: "fill", selector: "#widget-name", value: "Sensor A" },
            { action: "click", selector: "button[type=submit]" }
          ]
        },
        expected: {
          finalUrlIncludes: "/dashboard",
          networkCalls: [{ method: "POST", path: "/v1/workspaces/default/widgets", status: 201 }]
        }
      }),
      {
        id: "inv-img-hero",
        domain: "image",
        type: "image_perceptual",
        severity: "soft",
        description: "Visual screenshot check (skipped)",
        tags: ["visual"],
        input: { referenceArtifact: "hero.png" },
        expected: { nonBlank: true },
        tolerance: {}
      },
      makeHttpInvariant({
        id: "inv-http-bad-method",
        description: "Unsupported TRACE method",
        input: { method: "TRACE", path: "/v1/debug" },
        expected: { status: 200 }
      })
    ]
  };
}

test("exportContractDocs exports mixed HTTP + CLI + Web contracts across markdown, html, and llms-txt with accurate counts", () => {
  const contract = makeMixedContract();
  const cases: Array<{ format: DocsExportFormat; ext: string }> = [
    { format: "markdown", ext: ".md" },
    { format: "html", ext: ".html" },
    { format: "llms-txt", ext: ".txt" }
  ];

  for (const { format, ext } of cases) {
    const res = exportContractDocs(contract, { format, title: "Acme Reference" });
    assert.equal(res.format, format);
    assert.equal(res.fileExtension, ext);
    assert.equal(res.httpCount, 2);
    assert.equal(res.cliCount, 1);
    assert.equal(res.webCount, 2);
    assert.equal(res.documentedCount, 5);
    assert.equal(res.skippedInvariants.length, 2);
    assert.ok(res.skippedInvariants.some((s) => s.id === "inv-img-hero"));
    assert.ok(res.skippedInvariants.some((s) => s.id === "inv-http-bad-method"));

    assert.ok(res.content.includes("Acme Reference"));
    assert.ok(res.content.includes("/v1/workspaces/{workspaceId}/widgets"));
    assert.ok(res.content.includes("acme-cli widgets export --format json"));
    assert.ok(res.content.includes("/dashboard"));
    if (format === "llms-txt") {
      assert.ok(res.content.includes("name:string"));
    } else {
      assert.ok(res.content.includes("Thermostat"));
    }
  }

  // Markdown-specific tables and code fences
  const md = exportContractDocs(contract, { format: "markdown" });
  assert.ok(md.content.includes("## HTTP API Reference"));
  assert.ok(md.content.includes("## CLI Reference"));
  assert.ok(md.content.includes("## Web Routes & Flows"));
  assert.ok(md.content.includes("| Method | Path | Expected Status | Severity | Description |"));
  assert.ok(md.content.includes("```bash"));
  assert.ok(md.content.includes("curl -X POST"));
  assert.ok(md.content.includes("## Skipped Invariants"));
});

test("HTML portal has zero external asset URLs and includes interactive search, filter, theme toggle, and copy buttons", () => {
  const contract = makeMixedContract();
  const res = exportContractDocs(contract, { format: "html", title: "Acme Portal" });
  const html = res.content;

  assert.ok(html.startsWith("<!DOCTYPE html>"));
  assert.ok(html.includes("<style>"));
  assert.ok(html.includes("<script>"));
  assert.ok(html.includes('id="docs-search"'));
  assert.ok(html.includes('data-filter="http"'));
  assert.ok(html.includes('data-filter="cli"'));
  assert.ok(html.includes('data-filter="web"'));
  assert.ok(html.includes("data-copy-btn"));
  assert.ok(html.includes('id="theme-toggle"'));
  assert.ok(html.includes("prefers-color-scheme: light"));

  // Zero external asset URLs (no CDN scripts, stylesheets, @import, fonts, images, or iframes)
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=/i);
  assert.doesNotMatch(html, /<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /@import\b/i);
  assert.doesNotMatch(html, /url\(\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /<(?:img|iframe|audio|video|source)\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i);
});

test("HTML and Markdown strictly neutralize XSS payloads, javascript: URLs, and script/template breakouts", () => {
  const xssTitle = 'Portal <script>alert("t")</script> `${process.exit(1)}`';
  const xssDesc = '</script><script>alert(1)</script><img src=x onerror=alert(2)>';
  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "XSS Target", domain: "api", source: "https://safe.example.com" }),
    invariants: [
      makeHttpInvariant({
        id: "inv-xss-http",
        description: xssDesc,
        input: {
          method: "POST",
          path: "javascript:alert(3)",
          body: { note: '<svg onload=alert(4)>', tpl: "${globalThis.pwned}" }
        },
        expected: {
          status: 200,
          jsonSubset: { reply: "</script><script>alert(5)</script>" }
        }
      }),
      makeWebInvariant({
        id: "inv-xss-web",
        description: 'Click <a href="javascript:alert(6)">here</a>',
        input: { path: "javascript:alert(7)" },
        expected: { titleContains: "<script>alert(8)</script>" }
      })
    ]
  };

  const htmlRes = exportContractDocs(contract, {
    format: "html",
    title: xssTitle,
    baseUrl: "javascript:alert(9)"
  });
  const html = htmlRes.content;

  // Exactly one legitimate closing </script> tag (the portal's own inline script)
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 1);
  // Zero unescaped injected tags or event-handler attributes
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<svg onload='));
  assert.doesNotMatch(html, /href\s*=\s*["']?\s*javascript:/i);
  assert.doesNotMatch(html, /<[a-z][^>]*\son(?:error|load|click)\s*=/i);
  // Escaped forms are safely rendered as text
  assert.ok(html.includes("&lt;script&gt;alert"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(2)&gt;"));

  // Markdown also neutralizes raw HTML tags outside code spans/fences
  const mdRes = exportContractDocs(contract, { format: "markdown", title: xssTitle });
  const mdWithoutCode = mdRes.content
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`]*`/g, "");
  assert.ok(!mdWithoutCode.includes("<script>alert"));
  assert.ok(!mdWithoutCode.includes("<img src=x"));
  assert.ok(mdRes.content.includes("&lt;script&gt;"));
  assert.ok(mdRes.content.includes("&lt;img src=x"));
});

test("llms-txt output conforms to llmstxt.org structure and honors strict & includeSkippedComments options", () => {
  const contract = makeMixedContract();
  const res = exportContractDocs(contract, {
    format: "llms-txt",
    title: "Acme Agent Reference",
    strict: true,
    includeSkippedComments: false
  });

  const lines = res.content.split("\n");
  assert.equal(lines[0], "# Acme Agent Reference");
  assert.ok(lines[2]?.startsWith("> "), "Expected blockquote summary after H1");
  assert.ok(res.content.includes("Strict schema validation enabled"));
  assert.ok(res.content.includes("## HTTP Endpoints"));
  assert.ok(res.content.includes("## CLI Commands"));
  assert.ok(res.content.includes("## Web Routes & Flows"));
  assert.ok(res.content.includes("- `GET /v1/workspaces/{workspaceId}/widgets` [status: 200]"));
  assert.ok(res.content.includes("Response schema: {"));
  assert.ok(!res.content.includes("## Optional"));
  assert.ok(!res.content.includes("inv-img-hero"));
});

test("100% holdout invisibility across markdown, html, llms-txt, warnings, skippedInvariants, and formatPrettyDocsExport", () => {
  const contract = makeMixedContract();
  contract.invariants.push(
    makeHttpInvariant({
      id: "inv-holdout-secret-api",
      holdout: true,
      holdoutHint: "HOLDOUT_HINT_NEVER_SHOW",
      description: "Secret holdout billing endpoint",
      input: { method: "DELETE", path: "/v1/internal/holdout-nuke" },
      expected: { status: 204 }
    }),
    makeHttpInvariant({
      id: "inv-holdout-bad-method",
      holdout: true,
      description: "Holdout invalid method must not warn",
      input: { method: "CONNECT", path: "/v1/holdout-trace" },
      expected: { status: 200 }
    }),
    makeCliInvariant({
      id: "inv-holdout-cli",
      holdout: true,
      description: "Hidden holdout CLI subcommand",
      input: { args: ["--holdout-secret-flag", "override"] },
      expected: { exitCode: 0 }
    }),
    makeWebInvariant({
      id: "inv-holdout-web",
      holdout: true,
      description: "Hidden holdout admin page",
      input: { path: "/holdout-admin-only" },
      expected: { titleContains: "Holdout Admin" }
    })
  );

  const forbiddenTokens = [
    "inv-holdout-secret-api",
    "inv-holdout-bad-method",
    "inv-holdout-cli",
    "inv-holdout-web",
    "HOLDOUT_HINT_NEVER_SHOW",
    "holdout-nuke",
    "holdout-trace",
    "--holdout-secret-flag",
    "holdout-admin-only",
    "Holdout Admin"
  ];

  const formats: DocsExportFormat[] = ["markdown", "html", "llms-txt"];
  for (const format of formats) {
    const res = exportContractDocs(contract, { format, includeSkippedComments: true });
    assert.equal(res.documentedCount, 5);
    assert.equal(res.httpCount, 2);
    assert.equal(res.cliCount, 1);
    assert.equal(res.webCount, 2);
    assert.equal(res.skippedInvariants.length, 2);

    const pretty = formatPrettyDocsExport(res, "/tmp/out" + res.fileExtension, false);
    const combined = [
      res.content,
      pretty,
      JSON.stringify(res.skippedInvariants),
      JSON.stringify(res.warnings)
    ].join("\n");

    for (const token of forbiddenTokens) {
      assert.ok(!combined.includes(token), `Holdout token "${token}" leaked in ${format} output`);
    }
  }
});

test("Day-1 security scrubbing strips Bearer, Basic, Token, ApiKey, RFC 7616 Digest, multi-pair Cookie, env vars, multi-@ URLs, malformed URLs, and vault paths", () => {
  const contract: ContractV02 = {
    ...makeDefaultContract({
      name: "Security Test",
      domain: "api",
      source: "https://svc:p@ss@w0rd@api.secure.test/root?api_key=sk_url_leak"
    }),
    invariants: [
      makeHttpInvariant({
        id: "inv-sec-http",
        description: [
          "Auth: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecret",
          "Basic: basic dXNlcjpwYXNzd29yZA==",
          "Tok: token tok_live_987654",
          "Key: apikey ak_prod_55555",
          'Digest: Authorization: Digest username="Mufasa", realm="testrealm", nonce="dcd98b7102dd2f0e", response="6629fae49393a053"',
          "Cookie: a=1; session=sess_secret_xyz; csrf=csrf_secret_999",
          "Set-Cookie: sid=sid_leak_777; Path=/; HttpOnly; Secure",
          "Env: AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          "MultiAt: https://alice:p@ss@w0rd@db.internal.test/items?token=q_tok_123&page=2",
          "Malformed: https://bob:s@cr@t@bad.host.test:99999/v1?api_key=malformed_secret_888&sort=asc",
          "EncodedQuery: https://api.secure.test/v1?note=use+Bearer+url_val_bearer_secret&info=password%3Durl_val_pw_secret&ok=1",
          'EmbeddedJson: {"password":"embedded_json_pw_secret","user":"ok"}',
          "Vault: /home/dev/.vibecode-vault/prod.key"
        ].join(" | "),
        input: {
          method: "POST",
          path: "https://u:p@ss@api.secure.test/v1/orders?access_token=inline_tok_555&status=open",
          query: { client_secret: "qs_secret_444", limit: 10 },
          headers: {
            Authorization: "Bearer header_bearer_secret",
            Cookie: "a=1; session=hdr_cookie_secret",
            "X-API-Key": "hdr_apikey_secret",
            "X-Safe-Header": "visible-ok"
          },
          body: {
            orderId: "ord-42",
            password: "body_password_secret",
            apiKey: "body_apikey_secret",
            note: "Bearer body_note_bearer_secret"
          }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": "sid=resp_cookie_secret; HttpOnly",
            "X-Request-Id": "req-123"
          },
          jsonSubset: {
            ok: true,
            accessToken: "resp_access_token_secret",
            author: "Ada Lovelace"
          }
        }
      }),
      makeCliInvariant({
        id: "inv-sec-cli",
        description: "CLI with sensitive flags and env",
        input: {
          args: [
            "deploy",
            "--token",
            "cli_flag_token_secret",
            "--api-key=cli_eq_key_secret",
            "-H",
            "Authorization: Bearer cli_hdr_bearer_secret",
            "--env",
            "production"
          ],
          env: {
            AWS_SECRET_ACCESS_KEY: "env_aws_secret",
            SAFE_FLAG: "1"
          }
        },
        expected: { exitCode: 0 }
      }),
      makeWebInvariant({
        id: "inv-sec-web",
        type: "web_flow",
        description: "Login flow with password field",
        input: {
          startPath: "/login?token=web_url_secret",
          steps: [
            { action: "fill", selector: "input[name=password]", value: "SuperSecretPassword123!" },
            { action: "fill", selector: "input[name=username]", value: "alice" }
          ]
        },
        expected: { titleContains: "Sign In" }
      })
    ]
  };

  const leakedSecrets = [
    "eyJhbGciOiJIUzI1NiJ9.supersecret",
    "dXNlcjpwYXNzd29yZA==",
    "tok_live_987654",
    "ak_prod_55555",
    "Mufasa",
    "dcd98b7102dd2f0e",
    "6629fae49393a053",
    "sess_secret_xyz",
    "csrf_secret_999",
    "sid_leak_777",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "p@ss@w0rd",
    "q_tok_123",
    "s@cr@t",
    "malformed_secret_888",
    "url_val_bearer_secret",
    "url_val_pw_secret",
    "embedded_json_pw_secret",
    ".vibecode-vault",
    "sk_url_leak",
    "inline_tok_555",
    "qs_secret_444",
    "header_bearer_secret",
    "hdr_cookie_secret",
    "hdr_apikey_secret",
    "body_password_secret",
    "body_apikey_secret",
    "body_note_bearer_secret",
    "resp_cookie_secret",
    "resp_access_token_secret",
    "cli_flag_token_secret",
    "cli_eq_key_secret",
    "cli_hdr_bearer_secret",
    "env_aws_secret",
    "web_url_secret",
    "SuperSecretPassword123!"
  ];

  for (const format of ["markdown", "html", "llms-txt"] as DocsExportFormat[]) {
    const res = exportContractDocs(contract, { format });
    for (const secret of leakedSecrets) {
      assert.ok(!res.content.includes(secret), `Secret "${secret}" leaked in ${format} output`);
    }
    // Safe non-secret data must still be preserved (including domain word `author`)
    assert.ok(res.content.includes("visible-ok"));
    assert.ok(res.content.includes("--env production"));
    assert.ok(res.content.includes("status=open") || res.content.includes("status"));
    if (format === "llms-txt") {
      assert.ok(res.content.includes("orderId:string"));
      assert.ok(res.content.includes("author:string"));
    } else {
      assert.ok(res.content.includes("ord-42"));
      assert.ok(res.content.includes("Ada Lovelace"));
    }
  }
});

test("Schema & payload hardening drops $defs secrets, filters __proto__ keys, and guards circular & deep (>12) graphs", () => {
  // Build circular body
  const circularBody: Record<string, unknown> = { name: "cycle-root" };
  circularBody.self = circularBody;

  // Build deep (>12) nested schema
  let deepSchema: JsonSchema = { type: "string" };
  for (let i = 0; i < 18; i++) {
    deepSchema = { type: "object", properties: { [`lvl${i}`]: deepSchema } };
  }

  // Build circular schema
  const circularSchema: JsonSchema = { type: "object", properties: {} };
  (circularSchema.properties as Record<string, JsonSchema>).loop = circularSchema;

  // Build prototype-pollution payload via JSON.parse so "__proto__" is an own property
  const protoPayload = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safeField":"hello"}'
  ) as Record<string, unknown>;

  const defsSchema: JsonSchema = {
    type: "object",
    properties: {
      profile: { $ref: "#/$defs/UserProfile" },
      creds: { $ref: "#/$defs/SecretCredentials" }
    },
    $defs: {
      UserProfile: {
        type: "object",
        required: ["displayName", "passwordHash"],
        properties: {
          displayName: { type: "string" },
          passwordHash: { type: "string", const: "hash_secret_123" },
          apiToken: { type: "string" }
        }
      },
      SecretCredentials: {
        type: "object",
        properties: {
          masterSecret: { type: "string" }
        }
      }
    }
  };

  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "Hardening Test", domain: "api", source: "https://api.hard.test" }),
    invariants: [
      makeHttpInvariant({
        id: "inv-defs",
        description: "Schema with $defs secrets",
        input: { method: "POST", path: "/v1/users", body: protoPayload },
        expected: { status: 200, jsonSchema: defsSchema }
      }),
      makeHttpInvariant({
        id: "inv-circular-deep",
        description: "Circular body and deep/circular schemas",
        input: { method: "POST", path: "/v1/graph", body: circularBody, jsonSchema: circularSchema },
        expected: { status: 200, jsonSchema: deepSchema }
      })
    ]
  };

  const res = exportContractDocs(contract, { format: "markdown" });
  assert.equal(res.httpCount, 2);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // $defs secret properties and definitions must be completely absent
  assert.ok(res.content.includes("displayName"));
  assert.ok(!res.content.includes("passwordHash"));
  assert.ok(!res.content.includes("hash_secret_123"));
  assert.ok(!res.content.includes("apiToken"));
  assert.ok(!res.content.includes("SecretCredentials"));
  assert.ok(!res.content.includes("masterSecret"));

  // Prototype-pollution keys filtered
  assert.ok(res.content.includes("safeField"));
  assert.ok(!res.content.includes("__proto__"));
  assert.ok(!res.content.includes('"polluted"'));

  // Circular & depth warnings emitted without throwing
  assert.ok(res.warnings.some((w) => /circular/i.test(w)));
  assert.ok(res.warnings.some((w) => /maximum depth/i.test(w)));
});

test("writeContractDocs writes atomically and rejects empty, whitespace, NUL, and directory outPath upfront with CONTRACT_INVALID", async () => {
  const contract = makeMixedContract();

  // Upfront outPath rejections
  for (const badPath of ["", "   ", "bad\0path.md"]) {
    assert.throws(
      () => writeContractDocs(contract, badPath, { format: "markdown" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  await withTempDir("vibecode-docs-export-", (dir) => {
    // Existing directory rejected upfront with CONTRACT_INVALID
    assert.throws(
      () => writeContractDocs(contract, dir, { format: "html" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // Atomic write into nested non-existent parent directory
    const targetFile = path.join(dir, "nested", "portal.html");
    const written = writeContractDocs(contract, targetFile, {
      format: "html",
      title: "Written Portal"
    });
    assert.equal(written.outPath, path.resolve(targetFile));
    assert.ok(fs.existsSync(targetFile));
    assert.equal(fs.readFileSync(targetFile, "utf8"), written.content);

    // Ensure no leftover .tmp files remain
    const siblings = fs.readdirSync(path.dirname(targetFile));
    assert.deepEqual(siblings, ["portal.html"]);
  });
});

test("Empty contract handling, invalid inputs, and formatPrettyDocsExport formatting", () => {
  // Invalid contract rejected
  assert.throws(
    () => exportContractDocs(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  // Unsupported format rejected
  const emptyContract: ContractV02 = {
    ...makeDefaultContract({ name: "Empty App", domain: "api", source: "https://empty.test" }),
    invariants: []
  };
  assert.throws(
    () => exportContractDocs(emptyContract, { format: "pdf" as unknown as DocsExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  // Empty contract succeeds cleanly with warning across all 3 formats
  for (const format of ["markdown", "html", "llms-txt"] as DocsExportFormat[]) {
    const res = exportContractDocs(emptyContract, { format });
    assert.equal(res.documentedCount, 0);
    assert.equal(res.httpCount, 0);
    assert.equal(res.cliCount, 0);
    assert.equal(res.webCount, 0);
    assert.ok(res.warnings.some((w) => /No visible HTTP, CLI, or Web invariants/i.test(w)));
  }

  // formatPrettyDocsExport plain & ANSI modes
  const populated = exportContractDocs(makeMixedContract(), { format: "html" });
  const plain = formatPrettyDocsExport(populated, "/tmp/docs/portal.html", false);
  assert.ok(plain.includes("[DOCS EXPORT]"));
  assert.ok(plain.includes("HTML Portal (.html)"));
  assert.ok(plain.includes("5 contracts, 2 HTTP, 1 CLI, 2 Web"));
  assert.ok(plain.includes("2 skipped"));
  assert.ok(plain.includes("/tmp/docs/portal.html"));
  assert.ok(!ANSI_RE.test(plain));

  const colored = formatPrettyDocsExport(populated, "/tmp/docs/portal.html", true);
  assert.ok(colored.includes("[DOCS EXPORT]"));
  assert.ok(ANSI_RE.test(colored));
});
