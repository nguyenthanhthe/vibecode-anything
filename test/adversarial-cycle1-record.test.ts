import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { VibecodeError } from "../dist/core/errors.js";
import {
  DEFAULT_RECORD_OUT_PATH,
  MAX_RECORD_REQUESTS,
  RECORD_LOOP_GUARD_HEADER,
  buildHarFromRecorded,
  createRecordingProxy,
  formatPrettyRecordProxy,
  isBlockedUpstreamIp,
  normalizeRoutePrefixes,
  resolveSafeRecordOutPath,
  startRecordingProxy,
  validateUpstreamUrl,
  type RecordedExchange
} from "../dist/core/record-proxy.js";
import { readContract, readHoldouts } from "../dist/core/store.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";

const CLI_PATH = path.resolve(process.cwd(), "dist", "cli.js");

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

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function assertNoUnsafeOwnKeys(value: unknown, context: string, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoUnsafeOwnKeys(value[i], `${context}[${i}]`, seen);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    assert.notEqual(key, "__proto__", `unsafe own key __proto__ at ${context}`);
    assert.notEqual(key, "constructor", `unsafe own key constructor at ${context}`);
    assert.notEqual(key, "prototype", `unsafe own key prototype at ${context}`);
    assertNoUnsafeOwnKeys(obj[key], `${context}.${key}`, seen);
  }
}

async function startUpstreamServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}

interface HttpResponseSnapshot {
  status: number;
  statusMessage: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function httpRequest(
  targetUrl: string,
  options: {
    method?: string;
    headers?: http.OutgoingHttpHeaders;
    body?: string | Buffer;
  } = {}
): Promise<HttpResponseSnapshot> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? "",
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function runCliRecord(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, "record", ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out after ${options.timeoutMs ?? 15_000}ms. stderr=${stderr}`));
    }, options.timeoutMs ?? 15_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function runCliRecordLive(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number },
  onReady: (listenUrl: string) => Promise<void>
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, "record", ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let readyTriggered = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!readyTriggered) {
        const m = stderr.match(/\[RECORD PROXY\] listening on (http:\/\/[^\s]+)/);
        if (m) {
          readyTriggered = true;
          void onReady(m[1]).catch((err) => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            reject(err);
          });
        }
      }
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`Live CLI timed out. stdout=${stdout} stderr=${stderr}`));
    }, options.timeoutMs ?? 15_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ============================================================================
// 1. SSRF & DNS Rebinding
// ============================================================================

test("SSRF: validateUpstreamUrl rejects dangerous protocols, metadata hosts/IPs, encodings, credentials, control chars, and backslashes", () => {
  const blockedUrls = [
    "",
    "   ",
    "file:///etc/passwd",
    "ftp://127.0.0.1/pub",
    "javascript:alert(1)",
    "//127.0.0.1:8080",
    "\\127.0.0.1:8080",
    "http:\\\\127.0.0.1:8080",
    "https:///",
    "http://127.0.0.1:8080\\@169.254.169.254",
    "http://127.0.0.1\n:8080",
    "http://127.0.0.1\r:8080",
    "http://127.0.0.1\x00:8080",
    "http://169.254.169.254/latest/meta-data",
    "http://169.254.170.2/v2/credentials",
    "http://100.100.100.200/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://sub.metadata.google.internal/",
    "http://metadata.google.internal./",
    "http://METADATA/",
    "http://metadata.goog/",
    "http://instance-data/",
    "http://0xa9fea9fe/latest/meta-data",
    "http://2852039166/latest/meta-data",
    "http://0251.0376.0251.0376/latest/meta-data",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data",
    "http://[::ffff:6464:64c8]/latest/meta-data",
    "http://[fd00:ec2::254]/latest/meta-data",
    "http://[fe80::1]/",
    "http://[fe80::1%25eth0]/",
    "http://user:pass@127.0.0.1:8080",
    "http://user@127.0.0.1:8080",
    "http://:pass@127.0.0.1:8080"
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => validateUpstreamUrl(url),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for ${JSON.stringify(url)}`
    );
  }

  // Explicitly allows local dev loopbacks and strips query/fragment.
  const local = validateUpstreamUrl("http://127.0.0.1:8080/v1?token=super_secret_tok#frag123");
  assert.equal(local.href, "http://127.0.0.1:8080/v1");
  assert.equal(local.search, "");
  assert.equal(local.hash, "");

  assert.equal(validateUpstreamUrl("http://localhost:3000").hostname, "localhost");
  assert.equal(validateUpstreamUrl("http://[::1]:3000").hostname, "[::1]");
});

test("SSRF: isBlockedUpstreamIp covers IPv4/IPv6 obfuscations while allowing loopbacks", () => {
  const blocked = [
    "169.254.169.254",
    "169.254.170.2",
    "169.254.0.1",
    "100.100.100.200",
    "0xa9fea9fe",
    "2852039166",
    "0251.0376.0251.0376",
    "0x64.0x64.0x64.0xc8",
    "1684301000",
    "::ffff:169.254.169.254",
    "[::ffff:169.254.169.254]",
    "::ffff:a9fe:a9fe",
    "::ffff:6464:64c8",
    "0:0:0:0:0:ffff:169.254.169.254",
    "::ffff:0:169.254.169.254",
    "::169.254.169.254",
    "fd00:ec2::254",
    "[fd00:ec2::254]",
    "fe80::1",
    "FE80::1",
    "febf:ffff::1",
    "fe80::1%eth0",
    "[fe80::1%25eth0]",
    "169.254.169.254."
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedUpstreamIp(ip), true, `Expected blocked for ${ip}`);
  }

  const allowed = ["127.0.0.1", "127.0.1.1", "::1", "[::1]", "93.184.216.34", "2001:4860:4860::8888"];
  for (const ip of allowed) {
    assert.equal(isBlockedUpstreamIp(ip), false, `Expected allowed for ${ip}`);
  }
});

test("SSRF DNS rebinding: createSafeDnsLookup blocks single-address and { all: true } multi-address rebinding to metadata/link-local IPs", async () => {
  await withTempDir("adv-rec-dns-", async (cwd) => {
    const origLookup = dns.lookup;
    let mode: "single-v4" | "all-mixed-v6" | "all-alibaba" = "single-v4";

    (dns as unknown as { lookup: typeof dns.lookup }).lookup = ((
      hostname: string,
      options: unknown,
      callback?: (...cbArgs: unknown[]) => void
    ) => {
      const cb = typeof options === "function" ? options : callback;
      const opts = typeof options === "object" && options !== null ? (options as dns.LookupOptions) : {};
      if (hostname === "rebind.test.invalid" && cb) {
        if (opts.all) {
          if (mode === "all-mixed-v6") {
            cb(null, [
              { address: "127.0.0.1", family: 4 },
              { address: "fe80::1", family: 6 }
            ]);
          } else {
            cb(null, [
              { address: "127.0.0.1", family: 4 },
              { address: "::ffff:6464:64c8", family: 6 }
            ]);
          }
        } else {
          cb(null, "169.254.169.254", 4);
        }
        return;
      }
      return (origLookup as (...args: unknown[]) => unknown)(hostname, options, callback);
    }) as typeof dns.lookup;

    const proxy = await startRecordingProxy({
      upstream: "http://rebind.test.invalid:8080",
      cwd,
      port: 0
    });
    try {
      for (const m of ["single-v4", "all-mixed-v6", "all-alibaba"] as const) {
        mode = m;
        const res = await httpRequest(`${proxy.url}/latest/meta-data`);
        assert.equal(res.status, 502, `Expected 502 Bad Gateway on DNS rebinding (${m})`);
        const body = JSON.parse(res.body.toString("utf8")) as { error: { code: string; message: string } };
        assert.equal(body.error.code, "UPSTREAM_ERROR");
        assert.match(body.error.message, /blocked metadata or link-local/i);
      }
    } finally {
      (dns as unknown as { lookup: typeof dns.lookup }).lookup = origLookup;
      await proxy.close();
    }
  });
});

test("Upstream query/fragment secret stripping: --upstream ?token=...#frag never leaks into summary, HAR, contract, SPEC, stdout, or stderr", async () => {
  await withTempDir("adv-rec-upstream-q-", async (cwd) => {
    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const secretToken = "upstr_tok_987654321";
      const secretFrag = "upstr_frag_abc";
      const result = await runCliRecordLive(
        [
          "--upstream",
          `${upstream.url}/v1?token=${secretToken}#${secretFrag}`,
          "--port",
          "0",
          "--max-requests",
          "1"
        ],
        { cwd },
        async (listenUrl) => {
          const res = await httpRequest(`${listenUrl}/items`);
          assert.equal(res.status, 200);
        }
      );

      assert.equal(result.code, 0, `stderr=${result.stderr}`);
      assert.equal(result.stdout.includes(secretToken), false);
      assert.equal(result.stdout.includes(secretFrag), false);
      assert.equal(result.stderr.includes(secretToken), false);
      assert.equal(result.stderr.includes(secretFrag), false);

      const harText = fs.readFileSync(path.join(cwd, DEFAULT_RECORD_OUT_PATH), "utf8");
      const contractText = fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8");
      const specText = fs.readFileSync(path.join(cwd, ".vibecode", "SPEC.md"), "utf8");
      for (const artifact of [harText, contractText, specText]) {
        assert.equal(artifact.includes(secretToken), false);
        assert.equal(artifact.includes(secretFrag), false);
      }
    } finally {
      await upstream.close();
    }
  });
});

// ============================================================================
// 2. Path / Symlink / Vault / State-File Escapes on --out
// ============================================================================

test("Path security: resolveSafeRecordOutPath blocks escapes, vault dirs, secrets, protected .vibecode state, ADS, reserved names, trailing dots, and symlinks", async () => {
  await withTempDir("adv-rec-paths-", async (root) => {
    const cwd = path.join(root, "ws");
    const outsideDir = path.join(root, "outside");
    const customVault = path.join(cwd, "custom-vault");
    fs.mkdirSync(path.join(cwd, ".vibecode"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(customVault, { recursive: true });
    fs.mkdirSync(path.join(cwd, "existing-dir"), { recursive: true });

    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = customVault;
    try {
      const unsafePaths = [
        "",
        "   ",
        ".",
        "./",
        "../escape.har",
        "..\\escape.har",
        path.join(outsideDir, "escape.har"),
        "~/.vibecode-vault/x.har",
        ".vibecode-vault/x.har",
        "custom-vault/x.har",
        path.join(customVault, "x.har"),
        ".env",
        ".env.local",
        "secrets.json",
        "key.pem",
        ".vibecode/contract.json",
        ".vibecode/SPEC.md",
        ".vibecode/lock.json",
        ".vibecode/last-report.json",
        ".vibecode/history.json",
        ".vibecode/trends.ndjson",
        ".vibecode/report.html",
        ".vibecode/holdouts.json",
        "CON",
        "NUL",
        "con.har",
        "aux.har",
        "com1.har",
        "foo.har:stream",
        "foo.har.",
        "sub./foo.har",
        "sub /foo.har",
        "existing-dir",
        "bad\x00.har",
        "bad\n.har"
      ];
      if (process.platform === "win32") {
        unsafePaths.push("C:rel.har", "\\\\server\\share\\x.har", ".VIBECODE\\CONTRACT.JSON");
      }

      for (const candidate of unsafePaths) {
        assert.throws(
          () => resolveSafeRecordOutPath(candidate, cwd),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
          `Expected CONTRACT_INVALID for outPath=${JSON.stringify(candidate)}`
        );
      }

      // Symlink tests (skip gracefully only if OS denies symlink creation without privilege)
      const outsideTarget = path.join(outsideDir, "real.har");
      const insideTarget = path.join(cwd, "real-inside.har");
      fs.writeFileSync(outsideTarget, "{}\n", "utf8");
      fs.writeFileSync(insideTarget, "{}\n", "utf8");

      let symlinksSupported = true;
      const symlinkDirPath = path.join(cwd, "linked-out");
      const symlinkFilePath = path.join(cwd, "linked-file.har");
      try {
        fs.symlinkSync(outsideDir, symlinkDirPath, "dir");
        fs.symlinkSync(insideTarget, symlinkFilePath, "file");
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EPERM" || code === "EACCES") {
          symlinksSupported = false;
        } else {
          throw err;
        }
      }

      if (symlinksSupported) {
        assert.throws(
          () => resolveSafeRecordOutPath("linked-out/escape.har", cwd),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
        assert.throws(
          () => resolveSafeRecordOutPath("linked-file.har", cwd),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
      }

      // Valid relative path inside cwd succeeds
      const okPath = resolveSafeRecordOutPath("captures/api.har", cwd);
      assert.equal(okPath, path.join(cwd, "captures", "api.har"));
    } finally {
      if (prevVaultEnv === undefined) {
        delete process.env.VIBECODE_VAULT_DIR;
      } else {
        process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
      }
    }
  });
});

// ============================================================================
// 3. Secret / Header / Query Redaction & Leakage
// ============================================================================

test("Redaction: live upstream/downstream receive real secrets & multi-value Set-Cookie, while exchange/HAR/contract/SPEC/stdout/stderr redact everything", async () => {
  await withTempDir("adv-rec-redact-", async (cwd) => {
    const varSecret = "supersecretval_XYZ_991";
    const authHeader = "Bearer live-auth-secret-777";
    const cookieHeader = "session=live-cookie-secret-888";
    const apiKeyHeader = "live-apikey-secret-555";
    const customHeaderVal = "live-custom-redact-444";
    const queryTok = "qtok_secret_111";
    const queryApiKey = "qkey_secret_222";
    const queryPass = "qpass_secret_333";

    let upstreamSawHeaders: http.IncomingHttpHeaders = {};
    let upstreamSawUrl = "";
    let upstreamSawBody = "";

    const upstream = await startUpstreamServer((req, res) => {
      upstreamSawHeaders = req.headers;
      upstreamSawUrl = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        upstreamSawBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": ["sid=server-cookie-1; HttpOnly", "csrf=server-cookie-2; Path=/"],
          "X-Custom-Debug": `debug-${varSecret}`
        });
        res.end(JSON.stringify({ ok: true, echoed: varSecret, normal: "public-value" }));
      });
    });

    try {
      let clientSetCookies: string[] | string | undefined;
      let clientBody = "";

      const cliRes = await runCliRecordLive(
        [
          "--upstream",
          upstream.url,
          "--port",
          "0",
          "--max-requests",
          "1",
          "--redact-header",
          "X-Custom-Secret",
          "--var",
          `SECRET=${varSecret}`
        ],
        { cwd },
        async (listenUrl) => {
          const res = await httpRequest(
            `${listenUrl}/v1/login?token=${queryTok}&api_key=${queryApiKey}&password=${queryPass}&page=2`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: authHeader,
                Cookie: cookieHeader,
                "X-API-Key": apiKeyHeader,
                "X-Custom-Secret": customHeaderVal
              },
              body: JSON.stringify({ secret: varSecret, user: "alice" })
            }
          );
          assert.equal(res.status, 200);
          clientSetCookies = res.headers["set-cookie"];
          clientBody = res.body.toString("utf8");
        }
      );

      assert.equal(cliRes.code, 0, `stderr=${cliRes.stderr}`);

      // Upstream received real headers, query params, and --var secret
      assert.equal(upstreamSawHeaders.authorization, authHeader);
      assert.equal(upstreamSawHeaders.cookie, cookieHeader);
      assert.equal(upstreamSawHeaders["x-api-key"], apiKeyHeader);
      assert.equal(upstreamSawHeaders["x-custom-secret"], customHeaderVal);
      assert.ok(upstreamSawUrl.includes(`token=${queryTok}`));
      assert.ok(upstreamSawUrl.includes(`api_key=${queryApiKey}`));
      assert.ok(upstreamSawUrl.includes(`password=${queryPass}`));
      assert.ok(upstreamSawBody.includes(varSecret));

      // Downstream client received full multi-value Set-Cookie and unredacted response body
      assert.deepEqual(clientSetCookies, [
        "sid=server-cookie-1; HttpOnly",
        "csrf=server-cookie-2; Path=/"
      ]);
      assert.ok(clientBody.includes(varSecret));

      // HAR strips sensitive headers & query params and scrubs --var
      const harPath = path.join(cwd, DEFAULT_RECORD_OUT_PATH);
      const harText = fs.readFileSync(harPath, "utf8");
      const contractText = fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8");
      const specText = fs.readFileSync(path.join(cwd, ".vibecode", "SPEC.md"), "utf8");

      const forbiddenSecrets = [
        varSecret,
        authHeader,
        cookieHeader,
        apiKeyHeader,
        customHeaderVal,
        queryTok,
        queryApiKey,
        queryPass,
        "server-cookie-1",
        "server-cookie-2"
      ];
      for (const secret of forbiddenSecrets) {
        assert.equal(harText.includes(secret), false, `HAR leaked ${secret}`);
        assert.equal(contractText.includes(secret), false, `contract.json leaked ${secret}`);
        assert.equal(specText.includes(secret), false, `SPEC.md leaked ${secret}`);
        assert.equal(cliRes.stdout.includes(secret), false, `stdout leaked ${secret}`);
        assert.equal(cliRes.stderr.includes(secret), false, `stderr leaked ${secret}`);
      }

      const harJson = JSON.parse(harText) as {
        log: {
          entries: Array<{
            request: {
              url: string;
              headers: Array<{ name: string; value: string }>;
              queryString: Array<{ name: string; value: string }>;
            };
            response: {
              headers: Array<{ name: string; value: string }>;
            };
          }>;
        };
      };
      const entry = harJson.log.entries[0];
      assert.equal(entry.request.url.endsWith("/v1/login?page=2"), true);
      assert.deepEqual(entry.request.queryString, [{ name: "page", value: "2" }]);
      const reqHeaderNames = new Set(entry.request.headers.map((h) => h.name.toLowerCase()));
      assert.equal(reqHeaderNames.has("authorization"), false);
      assert.equal(reqHeaderNames.has("cookie"), false);
      assert.equal(reqHeaderNames.has("x-api-key"), false);
      assert.equal(reqHeaderNames.has("x-custom-secret"), false);
      const respHeaderNames = new Set(entry.response.headers.map((h) => h.name.toLowerCase()));
      assert.equal(respHeaderNames.has("set-cookie"), false);
    } finally {
      await upstream.close();
    }
  });
});

test("Redaction: --pretty stdout scrubs --var secrets and single-line escapes output", async () => {
  await withTempDir("adv-rec-pretty-", async (cwd) => {
    const varSecret = "pretty_secret_val_4242";
    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ secret: varSecret }));
    });
    try {
      const cliRes = await runCliRecordLive(
        [
          "--upstream",
          upstream.url,
          "--port",
          "0",
          "--max-requests",
          "1",
          "--var",
          `TOKEN=${varSecret}`,
          "--pretty"
        ],
        { cwd },
        async (listenUrl) => {
          const res = await httpRequest(`${listenUrl}/check?q=${varSecret}`);
          assert.equal(res.status, 200);
        }
      );
      assert.equal(cliRes.code, 0, `stderr=${cliRes.stderr}`);
      assert.match(cliRes.stdout, /\[RECORD PROXY\]/);
      assert.equal(cliRes.stdout.includes(varSecret), false);
      assert.equal(cliRes.stderr.includes(varSecret), false);
    } finally {
      await upstream.close();
    }
  });
});

// ============================================================================
// 4. Protocol & Injection Hardening
// ============================================================================

test("Protocol hardening: strips hop-by-hop headers, rewrites Host, and blocks x-vibecode-record-hop loops with 508", async () => {
  await withTempDir("adv-rec-proto-", async (cwd) => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let upstreamHitCount = 0;

    const upstream = await startUpstreamServer((req, res) => {
      upstreamHitCount += 1;
      seenHeaders = req.headers;
      res.writeHead(200, {
        "Content-Type": "application/json",
        Connection: "x-upstream-hop",
        "x-upstream-hop": "should-not-pass-downstream",
        "x-keep-me": "ok"
      });
      res.end(JSON.stringify({ ok: true }));
    });

    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0
    });
    try {
      // 1. Loop detection returns 508 without hitting upstream or recording
      const loopRes = await httpRequest(`${proxy.url}/api/ping`, {
        headers: { [RECORD_LOOP_GUARD_HEADER]: "1" }
      });
      assert.equal(loopRes.status, 508);
      assert.equal(upstreamHitCount, 0);
      assert.equal(proxy.getExchanges().length, 0);

      // 2. Normal request strips hop-by-hop headers and rewrites Host
      const okRes = await httpRequest(`${proxy.url}/api/ping`, {
        headers: {
          Host: "spoofed.evil.test:9999",
          Connection: "x-custom-hop, keep-alive",
          "x-custom-hop": "hop-secret",
          "Proxy-Authorization": "Basic dXNlcjpwYXNz",
          TE: "trailers",
          "Keep-Alive": "timeout=5",
          Upgrade: "websocket",
          "X-App-Client": "mobile"
        }
      });
      assert.equal(okRes.status, 200);
      assert.equal(upstreamHitCount, 1);
      assert.equal(seenHeaders.host, `127.0.0.1:${upstream.port}`);
      assert.equal(seenHeaders["x-custom-hop"], undefined);
      assert.equal(seenHeaders["proxy-authorization"], undefined);
      assert.equal(seenHeaders.te, undefined);
      assert.equal(seenHeaders["keep-alive"], undefined);
      assert.equal(seenHeaders.upgrade, undefined);
      assert.equal(seenHeaders[RECORD_LOOP_GUARD_HEADER], "1");
      assert.equal(seenHeaders["accept-encoding"], "identity");
      assert.equal(seenHeaders["x-app-client"], "mobile");

      // Downstream response stripped upstream hop-by-hop header
      assert.equal(okRes.headers["x-upstream-hop"], undefined);
      assert.equal(okRes.headers["x-keep-me"], "ok");

      const summary = await proxy.close();
      assert.equal(summary.exchanges.length, 1);
      const ex = summary.exchanges[0];
      assert.equal(ex.requestHeaders[RECORD_LOOP_GUARD_HEADER], undefined);
      assert.equal(ex.requestHeaders["x-custom-hop"], undefined);
      assert.equal(ex.responseHeaders["x-upstream-hop"], undefined);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

test("Injection hardening: rejects CRLF/control-char --route and --redact-header, and blocks prototype pollution across query, headers, and JSON bodies", async () => {
  const badRoutes = [
    [""],
    ["/api?x=1"],
    ["/api#frag"],
    ["http://127.0.0.1/api"],
    ["/api\\admin"],
    ["//evil.test"],
    ["/api\r\nInjected: 1"],
    ["/api\x00"]
  ];
  for (const routes of badRoutes) {
    assert.throws(
      () => normalizeRoutePrefixes(routes),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  await withTempDir("adv-rec-pp-", async (cwd) => {
    for (const badHeader of ["Bad Header", "X-Evil\r\nInjected: 1", "X-Bad\x00", ""]) {
      await assert.rejects(
        () =>
          startRecordingProxy({
            upstream: "http://127.0.0.1:65500",
            cwd,
            dryRun: true,
            redactHeaders: [badHeader]
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }

    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"ok":true}');
    });

    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0
    });
    try {
      const res = await httpRequest(
        `${proxy.url}/pp?__proto__=polluted&constructor=evil&prototype=bad&safe=1`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Safe": "yes"
          },
          body: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"name":"ok"}'
        }
      );
      assert.equal(res.status, 200);
      const summary = await proxy.close();
      assert.equal(summary.exchanges.length, 1);

      const ex = summary.exchanges[0];
      assert.equal(Object.prototype.hasOwnProperty.call(ex.query, "__proto__"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(ex.query, "constructor"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(ex.query, "prototype"), false);
      assert.equal(ex.query.safe, "1");

      assertObjectPrototypeClean("after proxy capture");
      assertNoUnsafeOwnKeys(ex.query, "exchange.query");
      assertNoUnsafeOwnKeys(ex.requestHeaders, "exchange.requestHeaders");
      assertNoUnsafeOwnKeys(ex.responseHeaders, "exchange.responseHeaders");

      // Also probe buildHarFromRecorded directly with crafted prototype-polluting exchange keys
      const craftedExchange = JSON.parse(
        JSON.stringify({
          id: "ex-craft",
          startedDateTime: new Date().toISOString(),
          durationMs: 1,
          method: "GET",
          url: `${upstream.url}/craft`,
          pathname: "/craft",
          query: { safe: "1" },
          requestHeaders: { "x-ok": "1" },
          responseHeaders: { "content-type": "application/json" },
          requestBodySize: 0,
          status: 200,
          statusText: "OK",
          responseBody: '{"ok":true}',
          responseBodySize: 11,
          mimeType: "application/json"
        })
      ) as RecordedExchange;
      Object.defineProperty(craftedExchange.query, "__proto__", {
        value: "evil",
        enumerable: true,
        configurable: true
      });
      Object.defineProperty(craftedExchange.requestHeaders, "constructor", {
        value: "evil",
        enumerable: true,
        configurable: true
      });
      const harRes = buildHarFromRecorded([craftedExchange], { upstream: upstream.url });
      assert.equal(harRes.entryCount, 1);
      assertObjectPrototypeClean("after buildHarFromRecorded");
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

// ============================================================================
// 5. Resource Bounds, Compression, Binary & Concurrency/Timer Races
// ============================================================================

test("Resource bounds: oversized request/response bodies set truncation flags, stream full payload, and keep CLI stdout JSON compact", async () => {
  await withTempDir("adv-rec-bounds-", async (cwd) => {
    const bigReqPayload = "A".repeat(4096);
    const bigResPayload = "B".repeat(8192);
    let upstreamSawLen = 0;

    const upstream = await startUpstreamServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        upstreamSawLen = Buffer.concat(chunks).length;
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(bigResPayload);
      });
    });

    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0,
      maxBodyBytes: 128
    });
    try {
      const res = await httpRequest(`${proxy.url}/upload`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: bigReqPayload
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString("utf8"), bigResPayload);
      assert.equal(upstreamSawLen, bigReqPayload.length);

      const summary = await proxy.close();
      const ex = summary.exchanges[0];
      assert.equal(ex.requestBodyTruncated, true);
      assert.equal(ex.requestBodySize, bigReqPayload.length);
      assert.equal(ex.requestBody?.length, 128);
      assert.equal(ex.responseBodyTruncated, true);
      assert.equal(ex.responseBodySize, bigResPayload.length);
      assert.equal(ex.responseBody.length, 128);
    } finally {
      await proxy.close();
      await upstream.close();
    }

    // CLI stdout JSON compact check on 256 KiB payload
    const largeUpstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ blob: "Z".repeat(256 * 1024) }));
    });
    try {
      const cliRes = await runCliRecordLive(
        ["--upstream", largeUpstream.url, "--port", "0", "--max-requests", "1"],
        { cwd },
        async (listenUrl) => {
          const r = await httpRequest(`${listenUrl}/big`);
          assert.equal(r.status, 200);
        }
      );
      assert.equal(cliRes.code, 0, `stderr=${cliRes.stderr}`);
      assert.ok(cliRes.stdout.length < 16_384, `Expected compact stdout JSON, got ${cliRes.stdout.length} chars`);
      const parsed = JSON.parse(cliRes.stdout) as {
        exchanges: Array<Record<string, unknown>>;
      };
      assert.equal("responseBody" in parsed.exchanges[0], false);
      assert.equal("requestBody" in parsed.exchanges[0], false);
      assert.ok(typeof parsed.exchanges[0].responseBytes === "number");
    } finally {
      await largeUpstream.close();
    }
  });
});

test("Compression & binary payloads: supports gzip/deflate/br decompression, corrupt gzip fallback, and base64 binary capture", async () => {
  await withTempDir("adv-rec-codec-", async (cwd) => {
    const jsonPayload = JSON.stringify({ codec: "ok", items: [1, 2, 3] });
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);

    const upstream = await startUpstreamServer((req, res) => {
      if (req.url === "/gzip") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(zlib.gzipSync(Buffer.from(jsonPayload, "utf8")));
      } else if (req.url === "/deflate") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "deflate" });
        res.end(zlib.deflateSync(Buffer.from(jsonPayload, "utf8")));
      } else if (req.url === "/br") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "br" });
        res.end(zlib.brotliCompressSync(Buffer.from(jsonPayload, "utf8")));
      } else if (req.url === "/corrupt-gzip") {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip" });
        res.end(Buffer.from([0x1f, 0x8b, 0x00, 0xde, 0xad, 0xbe, 0xef]));
      } else {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(binaryPayload);
      }
    });

    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0
    });
    try {
      for (const p of ["/gzip", "/deflate", "/br", "/corrupt-gzip", "/binary.png"]) {
        const res = await httpRequest(`${proxy.url}${p}`);
        assert.equal(res.status, 200);
      }
      const summary = await proxy.close();
      assert.equal(summary.exchanges.length, 5);
      assert.equal(summary.exchanges[0].responseBody, jsonPayload);
      assert.equal(summary.exchanges[1].responseBody, jsonPayload);
      assert.equal(summary.exchanges[2].responseBody, jsonPayload);
      assert.equal(summary.exchanges[3].responseBodyEncoding, "base64");
      assert.equal(summary.exchanges[4].responseBodyEncoding, "base64");
      assert.equal(summary.exchanges[4].responseBody, binaryPayload.toString("base64"));

      const harDoc = JSON.parse(fs.readFileSync(summary.outPath, "utf8")) as {
        log: { entries: Array<{ response: { content: { text: string; encoding?: string } } }> };
      };
      assert.equal(harDoc.log.entries[4].response.content.encoding, "base64");
      assert.equal(harDoc.log.entries[4].response.content.text, binaryPayload.toString("base64"));
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  // Decompression expansion truncation when gzip expands past maxBodyBytes
  await withTempDir("adv-rec-gzip-expand-", async (cwd) => {
    const repetitive = "X".repeat(2048);
    const gz = zlib.gzipSync(Buffer.from(repetitive, "utf8"));
    assert.ok(gz.length < 128, `Expected gzipped size < 128, got ${gz.length}`);
    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" });
      res.end(gz);
    });
    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0,
      maxBodyBytes: 128
    });
    try {
      const res = await httpRequest(`${proxy.url}/expand`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, gz);
      const summary = await proxy.close();
      assert.equal(summary.exchanges[0].responseBodyTruncated, true);
      assert.equal(summary.exchanges[0].responseBody.length, 128);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

test("Error handling: upstream timeout -> 504, unreachable upstream -> 502, malformed raw TCP HTTP -> 400", async () => {
  await withTempDir("adv-rec-errs-", async (cwd) => {
    const socketsToDestroy: net.Socket[] = [];
    const slowUpstream = await startUpstreamServer((req, res) => {
      if (req.url === "/hang") {
        socketsToDestroy.push(res.socket!);
        // Intentionally never respond
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    // Reserve an unused ephemeral port then close it to get an unreachable upstream.
    const unusedServer = net.createServer();
    await new Promise<void>((resolve) => unusedServer.listen(0, "127.0.0.1", () => resolve()));
    const unusedPort = (unusedServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => unusedServer.close(() => resolve()));

    const slowProxy = await startRecordingProxy({
      upstream: slowUpstream.url,
      cwd,
      port: 0,
      upstreamTimeoutMs: 120
    });
    const deadProxy = await startRecordingProxy({
      upstream: `http://127.0.0.1:${unusedPort}`,
      cwd,
      port: 0,
      outPath: ".vibecode/dead.har"
    });

    try {
      // 1. Upstream timeout -> 504
      const timeoutRes = await httpRequest(`${slowProxy.url}/hang`);
      assert.equal(timeoutRes.status, 504);

      // 2. Unreachable upstream -> 502
      const deadRes = await httpRequest(`${deadProxy.url}/ping`);
      assert.equal(deadRes.status, 502);

      // 3. Malformed raw TCP request triggers clientError -> 400 Bad Request
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(deadProxy.port, "127.0.0.1", () => {
          sock.write("GARBAGE NOT HTTP\r\n\r\n");
        });
        let buf = "";
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string) => {
          buf += chunk;
        });
        sock.on("end", () => resolve(buf));
        sock.on("close", () => resolve(buf));
        sock.on("error", reject);
      });
      assert.match(rawResponse, /400 Bad Request/);
    } finally {
      for (const s of socketsToDestroy) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      await slowProxy.close();
      await deadProxy.close();
      await slowUpstream.close();
    }
  });
});

test("Concurrency & timer races: concurrent requests exceeding maxRequests + concurrent close() remain idempotent and bounded with zero hanging handles", async () => {
  await withTempDir("adv-rec-race-", async (cwd) => {
    const upstream = await startUpstreamServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ path: req.url }));
      }, 10);
    });

    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0,
      maxRequests: 3,
      maxMinutes: 0.05
    });

    try {
      const burst = Array.from({ length: 10 }, (_, idx) =>
        httpRequest(`${proxy.url}/burst/${idx}`).catch(() => null)
      );
      const [s1, s2, s3] = await Promise.all([
        proxy.finished,
        proxy.close("closed"),
        proxy.close("signal"),
        ...burst
      ]);
      assert.equal(s1, s2);
      assert.equal(s2, s3);
      assert.ok(s1.recordedCount <= 3, `Expected <= 3 recorded exchanges, got ${s1.recordedCount}`);
      assert.equal(s1.harWritten, true);
      assert.equal(proxy.server.listening, false);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  // Also verify maxMinutes auto-stop fires promptly and cleans up
  await withTempDir("adv-rec-timer-", async (cwd) => {
    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    const proxy = await startRecordingProxy({
      upstream: upstream.url,
      cwd,
      port: 0,
      maxMinutes: 0.002
    });
    try {
      const summary = await proxy.finished;
      assert.equal(summary.stoppedReason, "max_minutes");
      assert.equal(proxy.server.listening, false);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

// ============================================================================
// 6. CLI Exit Codes & --route / --strict / HAR Auto-Ingest Integration
// ============================================================================

test("CLI exit codes: 0 clean, 1 on --strict 0-requests and --strict static-only, 2 on bad flags / CONFIG_INVALID / SSRF / unsafe --out", async () => {
  await withTempDir("adv-rec-cli-codes-", async (cwd) => {
    const upstream = await startUpstreamServer((req, res) => {
      if (req.url === "/style.css") {
        res.writeHead(200, { "Content-Type": "text/css" });
        res.end("body { color: #000; }");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    try {
      // Exit 0: --dry-run
      const dryRunRes = await runCliRecord(["--upstream", upstream.url, "--dry-run"], { cwd });
      assert.equal(dryRunRes.code, 0, `stderr=${dryRunRes.stderr}`);
      const dryParsed = JSON.parse(dryRunRes.stdout) as { ok: boolean; dryRun: boolean; stoppedReason: string };
      assert.equal(dryParsed.ok, true);
      assert.equal(dryParsed.dryRun, true);
      assert.equal(dryParsed.stoppedReason, "dry_run");

      // Exit 1: --strict with 0 recorded requests (via short max-minutes)
      const strictZeroRes = await runCliRecord(
        ["--upstream", upstream.url, "--port", "0", "--max-minutes", "0.002", "--strict"],
        { cwd }
      );
      assert.equal(strictZeroRes.code, 1, `Expected exit 1 for strict 0-req; stderr=${strictZeroRes.stderr}`);
      const strictZeroJson = JSON.parse(strictZeroRes.stdout) as { ok: boolean; recordedCount: number };
      assert.equal(strictZeroJson.ok, false);
      assert.equal(strictZeroJson.recordedCount, 0);
      assert.equal(fs.existsSync(path.join(cwd, ".vibecode", "contract.json")), false);

      // Exit 1: --strict with static-only capture (no non-static invariants)
      const strictStaticRes = await runCliRecordLive(
        ["--upstream", upstream.url, "--port", "0", "--max-requests", "1", "--strict"],
        { cwd },
        async (listenUrl) => {
          const r = await httpRequest(`${listenUrl}/style.css`);
          assert.equal(r.status, 200);
        }
      );
      assert.equal(strictStaticRes.code, 1, `Expected exit 1 for strict static-only; stderr=${strictStaticRes.stderr}`);
      const strictStaticJson = JSON.parse(strictStaticRes.stdout) as {
        ok: boolean;
        invariantsCount: number;
        warnings: string[];
      };
      assert.equal(strictStaticJson.ok, false);
      assert.equal(strictStaticJson.invariantsCount, 0);
      assert.ok(strictStaticJson.warnings.some((w) => w.includes("ADAPTER_DEGRADED")));
      assert.equal(fs.existsSync(path.join(cwd, ".vibecode", "contract.json")), false);

      // Exit 2 cases
      const exit2Cases: string[][] = [
        [], // missing --upstream
        ["--upstream"], // boolean true on value flag
        ["--upstream", "--port", "0"], // --upstream consumed "--port"
        ["--upstream", upstream.url, "--upstream", upstream.url], // repeated scalar
        ["--upstream", upstream.url, "--port", "0", "--port", "1"],
        ["--upstream", upstream.url, "--port", "70000"],
        ["--upstream", upstream.url, "--port"],
        ["--upstream", upstream.url, "--out", "a.har", "--out", "b.har"],
        ["--upstream", upstream.url, "--out"],
        ["--upstream", upstream.url, "--max-requests", "1", "--max-requests", "2"],
        ["--upstream", upstream.url, "--max-requests", "0"],
        ["--upstream", upstream.url, "--max-requests", String(MAX_RECORD_REQUESTS + 1)],
        ["--upstream", upstream.url, "--max-minutes", "1", "--max-minutes", "2"],
        ["--upstream", upstream.url, "--max-minutes", "0"],
        ["--upstream", upstream.url, "--max-minutes", "1441"],
        ["--upstream", upstream.url, "--name", "a", "--name", "b"],
        ["--upstream", upstream.url, "--name"],
        ["--upstream", upstream.url, "--var", "BADFORMAT"], // CONFIG_INVALID -> exit 2
        ["--upstream", upstream.url, "--var", "__proto__=evil"],
        ["--upstream", upstream.url, "--var"],
        ["--upstream", upstream.url, "--route", "/api?q=1"],
        ["--upstream", upstream.url, "--route"],
        ["--upstream", upstream.url, "--redact-header", "Bad Header"],
        ["--upstream", upstream.url, "--redact-header"],
        ["--upstream", "http://169.254.169.254/latest/meta-data"],
        ["--upstream", "file:///etc/passwd"],
        ["--upstream", upstream.url, "--out", "../escape.har"],
        ["--upstream", upstream.url, "--out", ".vibecode/contract.json"],
        ["--upstream", upstream.url, "--out", ".env"]
      ];

      for (const args of exit2Cases) {
        const res = await runCliRecord(args, { cwd });
        assert.equal(res.code, 2, `Expected exit 2 for args=${JSON.stringify(args)}, got ${res.code}; stderr=${res.stderr}`);
      }
    } finally {
      await upstream.close();
    }
  });
});

test("Route filtering, base-path joining, pretty formatting, and HAR ingest compatibility", async () => {
  await withTempDir("adv-rec-routes-", async (cwd) => {
    const upstream = await startUpstreamServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ seenPath: req.url }));
    });

    const proxy = await startRecordingProxy({
      upstream: `${upstream.url}/v1`,
      cwd,
      port: 0,
      routePrefixes: ["api/"],
      name: "Route Test"
    });
    try {
      const skipped = await httpRequest(`${proxy.url}/health`);
      assert.equal(skipped.status, 200);
      assert.equal(JSON.parse(skipped.body.toString("utf8")).seenPath, "/v1/health");

      const recorded = await httpRequest(`${proxy.url}/api/users`);
      assert.equal(recorded.status, 200);
      assert.equal(JSON.parse(recorded.body.toString("utf8")).seenPath, "/v1/api/users");

      const summary = await proxy.close();
      assert.equal(summary.proxiedCount, 2);
      assert.equal(summary.recordedCount, 1);
      assert.equal(summary.exchanges[0].pathname, "/v1/api/users");
      assert.ok(summary.invariantsCount >= 1);

      const contract = readContract(cwd);
      assert.ok(contract.target.domains.includes("api"));
      assert.ok(readHoldouts(cwd).length >= 0);

      const ingested = await ingestFromHar({ fromHar: summary.outPath, cwd });
      assert.ok(ingested.invariants.length >= 1);

      const pretty = formatPrettyRecordProxy(summary, { color: false });
      assert.match(pretty, /\/v1\/api\/users/);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

test("CreatedRecordingProxy direct export works for custom server wiring", () => {
  const created = createRecordingProxy({ upstream: "http://127.0.0.1:4000" });
  assert.equal(created.upstreamUrl.origin, "http://127.0.0.1:4000");
  assert.deepEqual(created.getExchanges(), []);
  assert.equal(created.getProxiedCount(), 0);
});

test("Validation bounds & non-overwrite: rejects invalid host/port/maxBodyBytes/upstreamTimeoutMs and preserves existing .vibecode/contract.json on 0-req or static-only capture", async () => {
  await withTempDir("adv-rec-preserve-", async (cwd) => {
    for (const badOpts of [
      { upstream: "http://127.0.0.1:4000", host: "" },
      { upstream: "http://127.0.0.1:4000", host: "bad host" },
      { upstream: "http://127.0.0.1:4000", port: -1 },
      { upstream: "http://127.0.0.1:4000", port: 65536 },
      { upstream: "http://127.0.0.1:4000", port: 1.5 },
      { upstream: "http://127.0.0.1:4000", maxBodyBytes: -1 },
      { upstream: "http://127.0.0.1:4000", upstreamTimeoutMs: 0 }
    ]) {
      assert.throws(
        () => createRecordingProxy(badOpts),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }

    const sentinelContract = '{"sentinel":"keep-me"}\n';
    fs.mkdirSync(path.join(cwd, ".vibecode"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".vibecode", "contract.json"), sentinelContract, "utf8");

    const upstream = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end("console.log('static');");
    });
    try {
      const zeroProxy = await startRecordingProxy({ upstream: upstream.url, cwd, port: 0, strict: true });
      const zeroSummary = await zeroProxy.close();
      assert.equal(zeroSummary.ok, false);
      assert.equal(fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8"), sentinelContract);

      const staticProxy = await startRecordingProxy({ upstream: upstream.url, cwd, port: 0, strict: true });
      const staticRes = await httpRequest(`${staticProxy.url}/bundle.js`);
      assert.equal(staticRes.status, 200);
      const staticSummary = await staticProxy.close();
      assert.equal(staticSummary.ok, false);
      assert.equal(staticSummary.invariantsCount, 0);
      assert.equal(fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8"), sentinelContract);
    } finally {
      await upstream.close();
    }
  });
});

test("[REGRESSION] finalize() failure via max_requests / max_minutes produces zero UnhandledPromiseRejection in SDK and CLI", async () => {
  const upstream = await startUpstreamServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"ok":true}');
  });

  try {
    // 1. SDK max_requests failure
    await withTempDir("adv-rec-unhandled-req-", async (cwd) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const proxy = await startRecordingProxy({
          upstream: upstream.url,
          cwd,
          port: 0,
          outPath: "sub/out.har",
          maxRequests: 1
        });
        // Create regular file at "sub" so mkdirSync(parentDir) fails inside writeHarAtomically()
        fs.writeFileSync(path.join(cwd, "sub"), "blocker", "utf8");

        const res = await httpRequest(`${proxy.url}/boom`);
        assert.equal(res.status, 200);

        await assert.rejects(() => proxy.finished);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(unhandled.length, 0, `Unexpected unhandledRejection(s): ${String(unhandled)}`);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    // 2. SDK max_minutes failure
    await withTempDir("adv-rec-unhandled-min-", async (cwd) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const proxy = await startRecordingProxy({
          upstream: upstream.url,
          cwd,
          port: 0,
          outPath: "sub/out.har",
          maxMinutes: 0.001
        });
        fs.writeFileSync(path.join(cwd, "sub"), "blocker", "utf8");

        await assert.rejects(() => proxy.finished);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(unhandled.length, 0, `Unexpected unhandledRejection(s): ${String(unhandled)}`);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    // 3. CLI max_requests failure exits non-zero cleanly without UnhandledPromiseRejection crash
    await withTempDir("adv-rec-unhandled-cli-", async (cwd) => {
      const cliRes = await runCliRecordLive(
        ["--upstream", upstream.url, "--port", "0", "--out", "sub/out.har", "--max-requests", "1"],
        { cwd },
        async (listenUrl) => {
          fs.writeFileSync(path.join(cwd, "sub"), "blocker", "utf8");
          const res = await httpRequest(`${listenUrl}/boom`);
          assert.equal(res.status, 200);
        }
      );
      assert.notEqual(cliRes.code, 0);
      assert.equal(/UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/i.test(cliRes.stderr), false, cliRes.stderr);
    });
  } finally {
    await upstream.close();
  }
});

test("[REGRESSION] --var secret in --upstream path or --name is scrubbed from handles, summary, HAR, contract, SPEC.md, stdout, and stderr while live forwarding works", async () => {
  const pathSecret = "PathVarSecret_777";
  const seenPaths: string[] = [];

  const upstream = await startUpstreamServer((req, res) => {
    seenPaths.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, items: [1, 2] }));
  });

  try {
    // 1. SDK check
    await withTempDir("adv-rec-var-path-sdk-", async (cwd) => {
      const proxy = await startRecordingProxy({
        upstream: `${upstream.url}/${pathSecret}`,
        cwd,
        port: 0,
        maxRequests: 1,
        vars: { PSEC: pathSecret },
        name: `svc-${pathSecret}`
      });

      assert.equal(proxy.upstream.includes(pathSecret), false, `handle.upstream leaked secret: ${proxy.upstream}`);

      const res = await httpRequest(`${proxy.url}/items`);
      assert.equal(res.status, 200);
      assert.equal(seenPaths.at(-1), `/${pathSecret}/items`);

      const summary = await proxy.finished;
      assert.equal(summary.upstream.includes(pathSecret), false, `summary.upstream leaked secret: ${summary.upstream}`);

      const harText = fs.readFileSync(path.join(cwd, DEFAULT_RECORD_OUT_PATH), "utf8");
      const contractText = fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8");
      const specText = fs.readFileSync(path.join(cwd, ".vibecode", "SPEC.md"), "utf8");

      assert.equal(harText.includes(pathSecret), false, "HAR leaked --var from upstream path / name");
      assert.equal(contractText.includes(pathSecret), false, "contract.json leaked --var from upstream path / name");
      assert.equal(specText.includes(pathSecret), false, "SPEC.md leaked --var from upstream path / name");
    });

    // 2. CLI check
    await withTempDir("adv-rec-var-path-cli-", async (cwd) => {
      const cliRes = await runCliRecordLive(
        [
          "--upstream",
          `${upstream.url}/${pathSecret}`,
          "--port",
          "0",
          "--max-requests",
          "1",
          "--var",
          `PSEC=${pathSecret}`,
          "--name",
          `svc-${pathSecret}`
        ],
        { cwd },
        async (listenUrl) => {
          const res = await httpRequest(`${listenUrl}/items`);
          assert.equal(res.status, 200);
        }
      );

      assert.equal(cliRes.code, 0, `stderr=${cliRes.stderr}`);
      assert.equal(seenPaths.at(-1), `/${pathSecret}/items`);
      assert.equal(cliRes.stdout.includes(pathSecret), false, "CLI stdout leaked --var");
      assert.equal(cliRes.stderr.includes(pathSecret), false, "CLI stderr leaked --var");

      const harText = fs.readFileSync(path.join(cwd, DEFAULT_RECORD_OUT_PATH), "utf8");
      const contractText = fs.readFileSync(path.join(cwd, ".vibecode", "contract.json"), "utf8");
      const specText = fs.readFileSync(path.join(cwd, ".vibecode", "SPEC.md"), "utf8");

      assert.equal(harText.includes(pathSecret), false, "CLI HAR leaked --var");
      assert.equal(contractText.includes(pathSecret), false, "CLI contract.json leaked --var");
      assert.equal(specText.includes(pathSecret), false, "CLI SPEC.md leaked --var");
    });
  } finally {
    await upstream.close();
  }
});
