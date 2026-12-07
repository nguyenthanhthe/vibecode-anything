import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VALID_COMPARE_NORMALIZE_MODES,
  applyNormalizeModesToInvariants,
  compareLiveTargets,
  formatPrettyCompare,
  parseNormalizeModes
} from "../dist/index.js";
import { VibecodeError } from "../dist/core/errors.js";
import { encodePng } from "../dist/core/png.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { readContract, readHoldouts, writeContract } from "../dist/core/store.js";
import type {
  AdbExecFn,
  FfmpegAdapter,
  Invariant,
  OracleContext,
  PlaywrightLike,
  RgbaImage
} from "../dist/core/types.js";
import { createMcpServer } from "../dist/mcp/server.js";
import { verifyInvariant as verifyAndroidOracle } from "../dist/oracles/android.js";
import { verifyInvariant as verifyImageOracle } from "../dist/oracles/image.js";
import { verifyInvariant as verifyVideoOracle } from "../dist/oracles/video.js";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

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

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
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

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number], accent?: [number, number, number, number]): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const c = accent && x < Math.floor(width / 2) && y < Math.floor(height / 2) ? accent : rgba;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = c[3];
    }
  }
  const img: RgbaImage = { width, height, data };
  return encodePng(img);
}

async function startHttpServer(
  handler: http.RequestListener
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      })
  };
}

function runCli(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out (${args.join(" ")}): stderr=${stderr}`));
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

// ============================================================================
// 1. SSRF & Disallowed Schemes (CLI + MCP)
// ============================================================================

const SSRF_AND_SCHEME_VECTORS = [
  "http://169.254.169.254/latest/meta-data",
  "http://100.100.100.200/latest/meta-data",
  "http://metadata.google.internal/computeMetadata/v1/",
  "http://[fe80::1]/",
  "http://[::ffff:169.254.169.254]/",
  "http://[64:ff9b::169.254.169.254]/",
  "http://0xa9fea9fe/latest/meta-data",
  "file:///etc/passwd",
  "javascript:alert(1)"
];

test("cycle4 redteam 1a: CLI compare rejects SSRF & disallowed schemes on --ref and --target", async () => {
  await withTempDir("vc-c4-ssrf-cli-", async (dir) => {
    for (const badUrl of SSRF_AND_SCHEME_VECTORS) {
      const refRes = await runCli(
        ["compare", "--ref", badUrl, "--target", "node -e 1"],
        { cwd: dir }
      );
      assert.equal(refRes.exitCode, 2, `Expected exit 2 for --ref ${badUrl}, got ${refRes.exitCode}: ${refRes.stderr}`);

      const targetRes = await runCli(
        ["compare", "--ref", "node -e 1", "--target", badUrl],
        { cwd: dir }
      );
      assert.equal(targetRes.exitCode, 2, `Expected exit 2 for --target ${badUrl}, got ${targetRes.exitCode}: ${targetRes.stderr}`);

      const webTargetRes = await runCli(
        ["compare", "--domain", "web", "--ref", "http://127.0.0.1:41234", "--target", badUrl],
        { cwd: dir }
      );
      assert.equal(webTargetRes.exitCode, 2, `Expected exit 2 for web --target ${badUrl}`);

      const curlTargetRes = await runCli(
        ["compare", "--domain", "curl", "--ref", "curl http://127.0.0.1:41234", "--target", badUrl],
        { cwd: dir }
      );
      assert.equal(curlTargetRes.exitCode, 2, `Expected exit 2 for curl --target ${badUrl}`);
    }
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "SSRF rejections must leave zero .vibecode/");
  });
});

test("cycle4 redteam 1b: CLI --wait-on rejects non-canonical loopback 0x7f000001 BEFORE spawning --serve", async () => {
  await withTempDir("vc-c4-waiton-ssrf-", async (dir) => {
    const markerFile = path.join(dir, "serve-spawned.marker");
    const serveScript = path.join(dir, "serve-marker.mjs");
    fs.writeFileSync(
      serveScript,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerFile)}, "spawned");\nsetInterval(() => {}, 1000);\n`,
      "utf8"
    );

    for (const badWaitOn of [
      "http://169.254.169.254/latest/meta-data",
      "file:///etc/passwd",
      "http://0x7f000001:3000/health"
    ]) {
      const res = await runCli(
        [
          "compare",
          "--ref",
          "node -e 1",
          "--target",
          "node -e 1",
          "--serve",
          `node ${path.basename(serveScript)}`,
          "--wait-on",
          badWaitOn,
          "--serve-timeout",
          "1500"
        ],
        { cwd: dir }
      );
      assert.equal(res.exitCode, 2, `Expected exit 2 for --wait-on ${badWaitOn}, stderr=${res.stderr}`);
      assert.equal(fs.existsSync(markerFile), false, `--serve must NOT spawn when --wait-on=${badWaitOn} is invalid`);
    }
  });
});

test("cycle4 redteam 1c: MCP vibecode_compare blocks SSRF, disallowed schemes, and curl/graphql/postman HTTP metadata target", async () => {
  await withTempDir("vc-c4-ssrf-mcp-", async (dir) => {
    fs.writeFileSync(path.join(dir, "schema.graphql"), "type Query { ping: String }\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "postman.json"),
      JSON.stringify({
        info: { name: "Test", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        item: [{ name: "Ping", request: { method: "GET", url: "http://127.0.0.1:41234/ping" } }]
      }),
      "utf8"
    );

    const server = createMcpServer({ cwd: dir });

    for (const badUrl of SSRF_AND_SCHEME_VECTORS) {
      const refResp = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "vibecode_compare",
          arguments: { ref: badUrl, target: "node -e 1" }
        }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(refResp.error || refResp.result?.isError === true, `MCP must reject ref=${badUrl}`);

      const tgtResp = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "vibecode_compare",
          arguments: { ref: "node -e 1", target: badUrl }
        }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(tgtResp.error || tgtResp.result?.isError === true, `MCP must reject target=${badUrl}`);

      const targetsResp = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "vibecode_compare",
          arguments: { ref: "node -e 1", targets: { web: badUrl } }
        }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(targetsResp.error || targetsResp.result?.isError === true, `MCP must reject targets.web=${badUrl}`);
    }

    // API sub-domains (curl, graphql, postman) with HTTP metadata target MUST be rejected
    const subDomainCases = [
      { domain: "curl", ref: "curl http://127.0.0.1:41234/ping", target: "http://169.254.169.254/latest/meta-data" },
      { domain: "curl", ref: "curl http://169.254.169.254/latest/meta-data", target: "http://127.0.0.1:41234" },
      { domain: "graphql", ref: "schema.graphql", target: "http://169.254.169.254/latest/meta-data" },
      { domain: "postman", ref: "postman.json", target: "http://169.254.169.254/latest/meta-data" }
    ];
    for (const tc of subDomainCases) {
      const resp = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "vibecode_compare", arguments: tc }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(
        resp.error || resp.result?.isError === true,
        `MCP must reject ${tc.domain} metadata SSRF: ${JSON.stringify(tc)}`
      );
    }
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false);
  });
});

// ============================================================================
// 2. Secret & Vault Path Leaks (CLI JSON, --pretty, repro, --save, MCP)
// ============================================================================

test("cycle4 redteam 2a: secret scrubbing across CLI JSON, --pretty, repro, --save (contract.json + SPEC.md), and MCP", async () => {
  const varSecret = "secret123_var_tok";
  const bearerSecret = "tok123_bearer_hdr";
  const apiKeySecret = "key123_xapikey_hdr";
  const querySecret = "qsec_query_9876";

  const refSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        status: "ref",
        echoVar: varSecret,
        echoAuth: req.headers.authorization ?? "",
        echoKey: req.headers["x-api-key"] ?? ""
      })
    );
  });
  const candSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        status: "cand-mismatch",
        echoVar: varSecret,
        echoAuth: req.headers.authorization ?? "",
        echoKey: req.headers["x-api-key"] ?? ""
      })
    );
  });

  try {
    await withTempDir("vc-c4-secrets-cli-", async (dir) => {
      const vaultDir = path.join(dir, "custom-vault-loc");
      const refUrl = `${refSrv.url}/status?token=${querySecret}`;
      const candUrl = `${candSrv.url}/status?token=${querySecret}`;

      await withVaultEnv(vaultDir, async () => {
        // 1. Ephemeral JSON
        const jsonRes = await runCli(
          [
            "compare",
            "--domain",
            "api",
            "--ref",
            refUrl,
            "--target",
            candUrl,
            "--var",
            `API_TOKEN=${varSecret}`,
            "--header",
            `Authorization: Bearer ${bearerSecret}`,
            "--header",
            `x-api-key: ${apiKeySecret}`
          ],
          { cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } }
        );
        assert.equal(jsonRes.exitCode, 1, `Expected parity fail (exit 1), stderr=${jsonRes.stderr}`);
        for (const secret of [varSecret, bearerSecret, apiKeySecret, querySecret, "custom-vault-loc"]) {
          assert.equal(jsonRes.stdout.includes(secret), false, `CLI JSON leaked ${secret}`);
          assert.equal(jsonRes.stderr.includes(secret), false, `CLI stderr leaked ${secret}`);
        }
        const parsedJson = JSON.parse(jsonRes.stdout) as { results: Array<{ repro?: string; status: string }> };
        const failing = parsedJson.results.find((r) => r.status === "fail");
        assert.ok(failing?.repro, "Failing visible invariant should include repro");
        assert.match(
          failing!.repro!,
          /--var API_TOKEN=(?:<REDACTED>|\[REDACTED\])/,
          `repro missing redacted var flag: ${failing!.repro}`
        );
        for (const secret of [varSecret, bearerSecret, apiKeySecret, querySecret]) {
          assert.equal(failing!.repro!.includes(secret), false, `repro leaked ${secret}`);
        }

        // 2. Ephemeral --pretty
        const prettyRes = await runCli(
          [
            "compare",
            "--domain",
            "api",
            "--ref",
            refUrl,
            "--target",
            candUrl,
            "--var",
            `API_TOKEN=${varSecret}`,
            "--header",
            `Authorization: Bearer ${bearerSecret}`,
            "--header",
            `x-api-key: ${apiKeySecret}`,
            "--pretty"
          ],
          { cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } }
        );
        assert.equal(prettyRes.exitCode, 1);
        for (const secret of [varSecret, bearerSecret, apiKeySecret, querySecret, "custom-vault-loc"]) {
          assert.equal(prettyRes.stdout.includes(secret), false, `CLI --pretty leaked ${secret}`);
          assert.equal(prettyRes.stderr.includes(secret), false, `CLI --pretty stderr leaked ${secret}`);
        }

        // 3. --save persistence (.vibecode/contract.json + .vibecode/SPEC.md + report)
        const saveRes = await runCli(
          [
            "compare",
            "--domain",
            "api",
            "--ref",
            refUrl,
            "--target",
            candUrl,
            "--var",
            `API_TOKEN=${varSecret}`,
            "--header",
            `Authorization: Bearer ${bearerSecret}`,
            "--header",
            `x-api-key: ${apiKeySecret}`,
            "--save"
          ],
          { cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } }
        );
        assert.equal(saveRes.exitCode, 1, `saveRes stderr=${saveRes.stderr}`);
        const persistedFiles = [
          path.join(dir, ".vibecode", "contract.json"),
          path.join(dir, ".vibecode", "SPEC.md"),
          path.join(dir, ".vibecode", "last-report.json"),
          path.join(dir, ".vibecode", "report.html")
        ];
        for (const file of persistedFiles) {
          assert.ok(fs.existsSync(file), `Expected saved file ${file}`);
          const content = fs.readFileSync(file, "utf8");
          for (const secret of [varSecret, bearerSecret, apiKeySecret, querySecret, "custom-vault-loc"]) {
            assert.equal(content.includes(secret), false, `${path.basename(file)} leaked ${secret}`);
          }
        }

        // 4. MCP vibecode_compare
        const mcpServer = createMcpServer({ cwd: dir });
        const mcpResp = (await mcpServer.handleMessage({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "vibecode_compare",
            arguments: {
              domain: "api",
              ref: refUrl,
              target: candUrl,
              vars: { API_TOKEN: varSecret },
              headers: {
                Authorization: `Bearer ${bearerSecret}`,
                "x-api-key": apiKeySecret
              }
            }
          }
        })) as { result?: { content?: Array<{ text: string }> }; error?: unknown };
        assert.ok(mcpResp.result?.content?.[0]?.text);
        const mcpText = mcpResp.result!.content![0].text;
        for (const secret of [varSecret, bearerSecret, apiKeySecret, querySecret, "custom-vault-loc"]) {
          assert.equal(mcpText.includes(secret), false, `MCP response leaked ${secret}`);
        }
      });
    });
  } finally {
    await refSrv.close();
    await candSrv.close();
  }
});

test("cycle4 redteam 2b: URL userinfo pw redacted & MCP thrown-error vars + VIBECODE_VAULT_DIR rejection", async () => {
  await withTempDir("vc-c4-userinfo-", async (dir) => {
    const pwSecret = "pw_super_userinfo_8899";
    const userinfoUrl = `http://admin:${pwSecret}@127.0.0.1:41234/api`;

    const cliRef = await runCli(["compare", "--ref", userinfoUrl, "--target", "http://127.0.0.1:41234/api"], { cwd: dir });
    assert.equal(cliRef.exitCode, 2);
    assert.equal(cliRef.stderr.includes(pwSecret), false, "CLI stderr must redact userinfo pw on --ref");
    assert.equal(cliRef.stdout.includes(pwSecret), false);

    const cliTgt = await runCli(["compare", "--ref", "http://127.0.0.1:41234/api", "--target", userinfoUrl], { cwd: dir });
    assert.equal(cliTgt.exitCode, 2);
    assert.equal(cliTgt.stderr.includes(pwSecret), false, "CLI stderr must redact userinfo pw on --target");
    assert.equal(cliTgt.stdout.includes(pwSecret), false);

    const server = createMcpServer({ cwd: dir });

    // Userinfo rejected with password redacted
    const mcpUserinfo = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "vibecode_compare",
        arguments: { ref: userinfoUrl, target: "http://127.0.0.1:41234/api" }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } };
    assert.ok(mcpUserinfo.error || mcpUserinfo.result?.isError === true);
    assert.equal(JSON.stringify(mcpUserinfo).includes(pwSecret), false, "MCP must redact userinfo pw");

    // Thrown-error vars redaction in MCP vibecode_compare
    const varSecret = "secret123_thrown_err_val";
    const mcpThrown = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "vibecode_compare",
        arguments: {
          domain: "image",
          ref: `missing-${varSecret}.png`,
          target: "cand.png",
          vars: { API_TOKEN: varSecret }
        }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } };
    assert.ok(mcpThrown.error || mcpThrown.result?.isError === true);
    assert.equal(JSON.stringify(mcpThrown).includes(varSecret), false, "MCP thrown error must redact vars");

    // VIBECODE_VAULT_DIR in vars rejected
    const mcpVaultVar = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "vibecode_compare",
        arguments: {
          ref: "node -e 1",
          target: "node -e 1",
          vars: { VIBECODE_VAULT_DIR: "/tmp/evil-vault" }
        }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } };
    assert.ok(mcpVaultVar.error || mcpVaultVar.result?.isError === true);
    assert.match(JSON.stringify(mcpVaultVar), /VIBECODE_VAULT_DIR/);
  });
});

// ============================================================================
// 3. Vault & .vibecode/ Ephemeral Isolation
// ============================================================================

test("cycle4 redteam 3a: ephemeral compare leaves zero .vibecode/ and zero .vibecode/cache/ across cli, api, web, image, video, android", async () => {
  // 1. CLI (pass & fail)
  await withTempDir("vc-c4-iso-cli-", async (dir) => {
    const okRes = await compareLiveTargets({
      domain: "cli",
      ref: 'node -e "console.log(\'ok\')"',
      target: 'node -e "console.log(\'ok\')"',
      noDefaultProbes: true,
      probes: ["run"],
      cwd: dir
    });
    assert.equal(okRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "CLI pass left .vibecode/");

    const failRes = await compareLiveTargets({
      domain: "cli",
      ref: 'node -e "console.log(\'a\')"',
      target: 'node -e "console.log(\'b\')"',
      noDefaultProbes: true,
      probes: ["run"],
      cwd: dir
    });
    assert.equal(failRes.ok, false);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "CLI fail left .vibecode/");
  });

  // 2. API + Web (HTTP fallback)
  const webApiSrv = await startHttpServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><head><title>App</title></head><body><main><h1>Hello</h1></main></body></html>");
  });
  try {
    await withTempDir("vc-c4-iso-api-web-", async (dir) => {
      const apiRes = await compareLiveTargets({
        domain: "api",
        ref: `${webApiSrv.url}/api/health`,
        target: `${webApiSrv.url}/api/health`,
        endpoints: ["GET /api/health"],
        cwd: dir
      });
      assert.equal(apiRes.ok, true);
      assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "API left .vibecode/");

      const webRes = await compareLiveTargets(
        {
          domain: "web",
          ref: webApiSrv.url,
          target: webApiSrv.url,
          routes: ["/"],
          cwd: dir
        },
        {
          ingestDeps: { playwright: null },
          verifyDeps: { playwright: null }
        }
      );
      assert.equal(webRes.ok, true);
      assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Web left .vibecode/");
    });
  } finally {
    await webApiSrv.close();
  }

  // 3. Image (PNG fixtures — matching AND mismatching to exercise diffDir/cacheDir)
  await withTempDir("vc-c4-iso-img-", async (dir) => {
    const refPng = path.join(dir, "ref.png");
    const diffPng = path.join(dir, "diff.png");
    fs.writeFileSync(refPng, makeSolidPng(16, 16, [20, 40, 200, 255], [220, 220, 20, 255]));
    fs.writeFileSync(diffPng, makeSolidPng(16, 16, [200, 20, 20, 255]));

    const imgPass = await compareLiveTargets({
      domain: "image",
      ref: "ref.png",
      target: "ref.png",
      cwd: dir
    });
    assert.equal(imgPass.ok, true);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Image pass left .vibecode/");

    const imgFail = await compareLiveTargets({
      domain: "image",
      ref: "ref.png",
      target: "diff.png",
      strict: true,
      cwd: dir
    });
    assert.equal(imgFail.ok, false);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Image fail left .vibecode/");
    assert.equal(fs.existsSync(path.join(dir, ".vibecode", "cache")), false, "Image fail left .vibecode/cache/");
  });

  // 4. Video (mocked ffmpegAdapter + mocked Playwright URL capture)
  await withTempDir("vc-c4-iso-vid-", async (dir) => {
    const framePng = makeSolidPng(16, 16, [10, 180, 90, 255], [240, 240, 240, 255]);
    const fakeVideoRef = path.join(dir, "ref.mp4");
    const fakeVideoCand = path.join(dir, "cand.mp4");
    fs.writeFileSync(fakeVideoRef, "fake-mp4-bytes");
    fs.writeFileSync(fakeVideoCand, "fake-mp4-bytes");

    const mockFfmpeg: FfmpegAdapter = {
      ffmpeg: "mock-ffmpeg",
      ffprobe: "mock-ffprobe",
      probeDuration: () => 2000,
      probeScenes: () => [0, 1000],
      extractFrames: (_src, timestampsMs, outDir) => {
        fs.mkdirSync(outDir, { recursive: true });
        return timestampsMs.map((ts, idx) => {
          const p = path.join(outDir, `frame-${String(idx).padStart(3, "0")}.png`);
          fs.writeFileSync(p, framePng);
          return { path: p, timestampMs: ts };
        });
      }
    };

    const vidRes = await compareLiveTargets(
      {
        domain: "video",
        ref: "ref.mp4",
        target: "cand.mp4",
        cwd: dir
      },
      {
        ingestDeps: { ffmpegAdapter: mockFfmpeg },
        verifyDeps: { ffmpegAdapter: mockFfmpeg }
      }
    );
    assert.equal(vidRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Video mp4 left .vibecode/");
    assert.equal(fs.existsSync(path.join(dir, ".vibecode", "cache")), false, "Video mp4 left .vibecode/cache/");

    // Video against URL target with mocked Playwright (exercises resolveSafeCacheDir in captureUrlCandidateFrames)
    const mockPlaywright = {
      chromium: {
        launch: async () => ({
          newPage: async () => ({
            goto: async () => undefined,
            evaluate: async () => ({ scrollHeight: 900, innerHeight: 900 }),
            waitForTimeout: async () => undefined,
            screenshot: async (opts?: { path?: string }) => {
              if (opts?.path) fs.writeFileSync(opts.path, framePng);
              return framePng;
            },
            close: async () => undefined
          }),
          close: async () => undefined
        })
      }
    } as unknown as PlaywrightLike;

    const vidUrlRes = await compareLiveTargets(
      {
        domain: "video",
        ref: "ref.mp4",
        target: "http://127.0.0.1:41234/demo",
        cwd: dir
      },
      {
        ingestDeps: { ffmpegAdapter: mockFfmpeg },
        verifyDeps: { playwright: mockPlaywright }
      }
    );
    assert.equal(vidUrlRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Video URL left .vibecode/");
  });

  // 5. Android (mocked adbExec) + direct vault-rejection check on resolveSafeArtifactsDir/resolveSafeCacheDir
  await withTempDir("vc-c4-iso-android-", async (dir) => {
    const screenPng = makeSolidPng(16, 16, [50, 120, 210, 255]);
    const uiXml =
      '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">' +
      '<node index="0" text="Welcome" resource-id="com.demo:id/title" class="android.widget.TextView" package="com.demo" bounds="[0,0][100,40]" />' +
      "</hierarchy>";

    const mockAdb: AdbExecFn = async (args) => {
      const joined = args.join(" ");
      if (joined === "devices") {
        return { exitCode: 0, stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "", timedOut: false };
      }
      if (joined.includes("pm path")) {
        return { exitCode: 0, stdout: "package:/data/app/com.demo/base.apk\n", stderr: "", timedOut: false };
      }
      if (joined.includes("pidof")) {
        return { exitCode: 0, stdout: "12345\n", stderr: "", timedOut: false };
      }
      if (joined.includes("logcat -d")) {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (joined.includes("uiautomator dump")) {
        return { exitCode: 0, stdout: "UI hierchary dumped to: /sdcard/.vc_ui.xml\n", stderr: "", timedOut: false };
      }
      if (joined.includes("exec-out cat") || joined.includes("cat /sdcard/.vc_ui.xml")) {
        return { exitCode: 0, stdout: uiXml, stderr: "", timedOut: false };
      }
      if (joined.includes("pull")) {
        const dest = args[args.length - 1];
        if (dest.endsWith(".png")) {
          fs.writeFileSync(dest, screenPng);
        } else {
          fs.writeFileSync(dest, uiXml, "utf8");
        }
        return { exitCode: 0, stdout: "1 file pulled", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "Status: ok\n", stderr: "", timedOut: false };
    };

    const androidRes = await compareLiveTargets(
      {
        domain: "android",
        ref: "com.demo/.MainActivity",
        target: "com.demo/.MainActivity",
        cwd: dir
      },
      {
        ingestDeps: { adbExec: mockAdb },
        verifyDeps: { adbExec: mockAdb }
      }
    );
    assert.equal(androidRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false, "Android compare left .vibecode/");

    // Direct vault-dir rejection checks for image, video, android oracles
    const vaultArtDir = path.join(dir, ".vibecode-vault", "artifacts");
    const vaultCacheDir = path.join(dir, ".vibecode-vault", "cache");
    const dummyContract = makeDefaultContract({ name: "v", domain: "image", source: "ref.png" });
    dummyContract.artifacts = { root: ".vibecode/artifacts", files: { ref: "ref.png", frame0: "frame0.png", android_reference: "a.png" } };

    const imgInv: Invariant = {
      id: "img-v",
      domain: "image",
      type: "image_layout",
      severity: "hard",
      description: "d",
      tags: [],
      input: { referenceArtifact: "ref" },
      expected: { dimensions: { width: 16, height: 16 } },
      tolerance: {}
    };
    await assert.rejects(
      () =>
        verifyImageOracle(imgInv, {
          target: path.join(dir, "nonexistent.png"),
          cwd: dir,
          contract: dummyContract,
          artifactsDir: vaultArtDir,
          cacheDir: vaultCacheDir
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    const vidInv: Invariant = {
      id: "vid-v",
      domain: "video",
      type: "video_timeline",
      severity: "hard",
      description: "d",
      tags: [],
      input: {},
      expected: { states: [{ id: "s0", timestampMs: 0, keyframeArtifact: "frame0", dHash: "0000" }] },
      tolerance: {}
    };
    const vidDir = path.join(dir, "frames");
    fs.mkdirSync(vidDir);
    fs.writeFileSync(path.join(vidDir, "0.png"), screenPng);
    await assert.rejects(
      () =>
        verifyVideoOracle(vidInv, {
          target: vidDir,
          cwd: dir,
          contract: dummyContract,
          artifactsDir: vaultArtDir,
          cacheDir: vaultCacheDir
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    const andInv: Invariant = {
      id: "and-v",
      domain: "android",
      type: "android_visual",
      severity: "soft",
      description: "d",
      tags: [],
      input: { packageName: "com.demo", referenceArtifact: "android_reference" },
      expected: {},
      tolerance: {}
    };
    await assert.rejects(
      () =>
        verifyAndroidOracle(
          andInv,
          {
            target: "com.demo",
            cwd: dir,
            contract: dummyContract,
            artifactsDir: vaultArtDir
          } as OracleContext,
          { adbExec: mockAdb }
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
});

test("cycle4 redteam 3b: ephemeral compare ignores/preserves pre-existing .vibecode/contract.json + vault holdouts and keeps synthesized holdouts redacted", async () => {
  await withTempDir("vc-c4-existing-vault-", async (dir) => {
    const vaultDir = path.join(dir, "vault-store");
    const canaryMarker = path.join(dir, "vault-canary-executed.txt");
    const existingContract = makeDefaultContract({
      name: "existing-app",
      domain: "cli",
      source: "node -e 1"
    });
    existingContract.invariants = [
      {
        id: "existing-vis-1",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "vis",
        tags: [],
        input: { args: [] },
        expected: { exitCode: 0 },
        tolerance: {}
      },
      {
        id: "canary-vault-holdout-999",
        domain: "cli",
        type: "command",
        severity: "hard",
        holdout: true,
        description: "canary holdout must never execute or leak during compare",
        tags: ["holdout"],
        input: {
          args: [
            "-e",
            `require('node:fs').writeFileSync(${JSON.stringify(canaryMarker)}, 'executed')`
          ]
        },
        expected: { exitCode: 0 },
        tolerance: {}
      }
    ];

    await withVaultEnv(vaultDir, async () => {
      writeContract(existingContract, dir, { force: true, replaceHoldouts: true });
      const contractPath = path.join(dir, ".vibecode", "contract.json");
      const beforeContractRaw = fs.readFileSync(contractPath, "utf8");
      const beforeHoldouts = readHoldouts(dir);
      assert.equal(beforeHoldouts.length, 1);

      // Run ephemeral CLI compare (web/cli) in this workspace
      const srv = await startHttpServer((req, res) => {
        if (req.url === "/__vibecode_not_found_probe__") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><head><title>App</title></head><body><main><h1>Live</h1></main></body></html>");
      });
      const candSrv = await startHttpServer((_req, res) => {
        // Returns 200 on 404 probe so synthesized holdout fails
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><head><title>App</title></head><body><main><h1>Live</h1></main></body></html>");
      });

      try {
        const cliRes = await runCli(
          ["compare", "--domain", "web", "--ref", srv.url, "--target", candSrv.url],
          { cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } }
        );
        assert.equal(cliRes.exitCode, 1);
        assert.equal(fs.existsSync(canaryMarker), false, "Pre-existing vault holdout must NEVER execute during compare");
        assert.equal(fs.readFileSync(contractPath, "utf8"), beforeContractRaw, "Existing contract.json must stay untouched");
        assert.equal(cliRes.stdout.includes("canary-vault-holdout-999"), false, "Pre-existing holdout ID leaked in CLI");
        assert.equal(cliRes.stdout.includes("vault-store"), false, "Vault path leaked in CLI");
        assert.equal(cliRes.stdout.includes("__vibecode_not_found_probe__"), false, "Synthesized holdout route leaked in CLI");

        const parsedCli = JSON.parse(cliRes.stdout) as {
          summary: { holdouts: number };
          results: Array<{ id: string; metrics?: { redacted?: boolean }; repro?: string; expected?: unknown }>;
        };
        assert.ok(parsedCli.summary.holdouts >= 1, "Synthesized holdout should be evaluated");
        const redactedCliItems = parsedCli.results.filter((r) => r.metrics?.redacted === true);
        assert.ok(redactedCliItems.length >= 1, "Synthesized holdout result must be redacted by default in CLI");
        for (const item of redactedCliItems) {
          assert.equal(item.repro, undefined, "Redacted holdout must not expose repro");
          assert.equal(item.expected, undefined, "Redacted holdout must not expose expected");
        }

        // Also via MCP
        const server = createMcpServer({ cwd: dir });
        const mcpRes = (await server.handleMessage({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "vibecode_compare",
            arguments: { domain: "web", ref: srv.url, target: candSrv.url }
          }
        })) as { result?: { content?: Array<{ text: string }> } };
        const mcpText = mcpRes.result?.content?.[0]?.text ?? "";
        assert.equal(fs.existsSync(canaryMarker), false, "Pre-existing vault holdout executed during MCP compare");
        assert.equal(mcpText.includes("canary-vault-holdout-999"), false, "Pre-existing holdout ID leaked in MCP");
        assert.equal(mcpText.includes("vault-store"), false, "Vault path leaked in MCP");
        assert.equal(mcpText.includes("__vibecode_not_found_probe__"), false, "Synthesized holdout route leaked in MCP");
        assert.equal(readContract(dir).invariants.length, 1);

        // MCP rejects revealHoldouts, plugin, plugins, pluginRegistry, allowFixtureCommands, allowCommandHooks
        const forbiddenMcpArgs: Array<Record<string, unknown>> = [
          { ref: "node -e 1", target: "node -e 1", revealHoldouts: true },
          { ref: "node -e 1", target: "node -e 1", plugin: "./p.mjs" },
          { ref: "node -e 1", target: "node -e 1", plugins: ["./p.mjs"] },
          { ref: "node -e 1", target: "node -e 1", pluginRegistry: {} },
          { ref: "node -e 1", target: "node -e 1", allowFixtureCommands: true },
          { ref: "node -e 1", target: "node -e 1", allowCommandHooks: true }
        ];
        for (const badArgs of forbiddenMcpArgs) {
          const resp = (await server.handleMessage({
            jsonrpc: "2.0",
            id: 21,
            method: "tools/call",
            params: { name: "vibecode_compare", arguments: badArgs }
          })) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
          assert.ok(resp.error || resp.result?.isError === true, `MCP must reject ${JSON.stringify(badArgs)}`);
          assert.match(JSON.stringify(resp), /CONFIG_INVALID/);
        }
      } finally {
        await srv.close();
        await candSrv.close();
      }
    });
  });
});

// ============================================================================
// 4. Prototype Pollution & Malformed Inputs
// ============================================================================

test("cycle4 redteam 4a: prototype pollution in MCP args, --probes/--endpoints/--flow, and applyNormalizeModesToInvariants", async () => {
  await withTempDir("vc-c4-proto-", async (dir) => {
    const server = createMcpServer({ cwd: dir });
    const protoPayloads = [
      '{"ref":"node -e 1","target":"node -e 1","__proto__":{"polluted":true}}',
      '{"ref":"node -e 1","target":"node -e 1","constructor":{"prototype":{"polluted":true}}}',
      '{"ref":"node -e 1","target":"node -e 1","prototype":{"polluted":true}}',
      '{"ref":"node -e 1","target":"node -e 1","probes":[{"args":["--help"],"__proto__":{"polluted":true}}]}',
      '{"ref":"http://127.0.0.1:41234","target":"http://127.0.0.1:41234","endpoints":[{"path":"/ok","__proto__":{"polluted":true}}]}',
      '{"ref":"node -e 1","target":"node -e 1","headers":{"__proto__":"pwned"}}',
      '{"ref":"node -e 1","target":"node -e 1","vars":{"constructor":"pwned"}}',
      '{"ref":"node -e 1","target":"node -e 1","targets":{"__proto__":"http://127.0.0.1:41234"}}'
    ];
    for (const rawArgs of protoPayloads) {
      const msg = JSON.parse(
        `{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"vibecode_compare","arguments":${rawArgs}}}`
      ) as Record<string, unknown>;
      const resp = (await server.handleMessage(msg)) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(resp.error || resp.result?.isError === true, `MCP must reject prototype payload ${rawArgs}`);
      assertObjectPrototypeClean(`MCP ${rawArgs}`);
    }

    // CLI --probes, --endpoints, --flow with __proto__/constructor/prototype
    const probesProto = path.join(dir, "probes-proto.json");
    fs.writeFileSync(probesProto, '[{"args":["--help"],"__proto__":{"polluted":true}}]', "utf8");
    const endpointsProto = path.join(dir, "endpoints-proto.json");
    fs.writeFileSync(endpointsProto, '[{"path":"/health","constructor":{"prototype":{"polluted":true}}}]', "utf8");
    const flowProto = path.join(dir, "flow-proto.json");
    fs.writeFileSync(flowProto, '{"name":"f","steps":[],"prototype":{"polluted":true}}', "utf8");

    for (const [flag, file] of [
      ["--probes", probesProto],
      ["--endpoints", endpointsProto],
      ["--flow", flowProto]
    ] as const) {
      const res = await runCli(["compare", "--ref", "node -e 1", "--target", "node -e 1", flag, file], { cwd: dir });
      assert.equal(res.exitCode, 2, `CLI must exit 2 for ${flag} prototype pollution, stderr=${res.stderr}`);
      assertObjectPrototypeClean(`CLI ${flag}`);
    }

    // applyNormalizeModesToInvariants jsonSubset timestamp pruning + array-of-objects + prototype pollution
    const dirtyJsonSubset = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"id":1,"createdAt":"2026-12-06T10:00:00.123Z","epochNum":1733479200000,"epochStr":"1733479200000","tags":["a","2026-12-06T10:00:00Z"],"items":[{"name":"x","updatedAt":"2026-12-06 10:00:00+00:00"},{"name":"y","ts":1733479200123}]}'
    ) as Record<string, unknown>;
    const inputInv: Invariant = {
      id: "http-ts",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "ts prune",
      tags: [],
      input: { method: "GET", path: "/items" },
      expected: { status: 200, jsonSubset: dirtyJsonSubset },
      tolerance: {}
    };
    const originalSnapshot = JSON.stringify(inputInv);
    const normalized = applyNormalizeModesToInvariants([inputInv], ["timestamps"]);
    assertObjectPrototypeClean("applyNormalizeModesToInvariants");
    assert.equal(JSON.stringify(inputInv), originalSnapshot, "Input invariant must not be mutated");

    const exp = normalized[0].expected!;
    assert.ok(exp.jsonSchema, "Minimal jsonSchema should be synthesized before pruning");
    assert.ok(Array.isArray(exp.jsonSchema?.required) && exp.jsonSchema!.required.includes("createdAt"));
    const prunedSubset = exp.jsonSubset as Record<string, unknown>;
    assert.ok(prunedSubset && typeof prunedSubset === "object");
    assert.equal(prunedSubset.id, 1);
    assert.equal("createdAt" in prunedSubset, false);
    assert.equal("epochNum" in prunedSubset, false);
    assert.equal("epochStr" in prunedSubset, false);
    assert.deepEqual(prunedSubset.tags, ["a", "2026-12-06T10:00:00Z"], "Primitive array elements remain intact");
    assert.deepEqual(prunedSubset.items, [{ name: "x" }, { name: "y" }], "Array-of-objects timestamp fields pruned");

    // All-timestamp jsonSubset gets deleted
    const allTsInv: Invariant = {
      id: "http-all-ts",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "all ts",
      tags: [],
      input: { method: "GET", path: "/ts" },
      expected: { status: 200, jsonSubset: { createdAt: "2026-12-06T10:00:00Z", ts: 1733479200000 } },
      tolerance: {}
    };
    const prunedAll = applyNormalizeModesToInvariants([allTsInv], ["timestamps"]);
    assert.equal("jsonSubset" in (prunedAll[0].expected ?? {}), false, "Empty pruned jsonSubset must be deleted");
    assert.ok(prunedAll[0].expected?.jsonSchema?.required?.includes("createdAt"));
  });
});

test("cycle4 redteam 4b: malformed flags, missing files, empty targets, and --save conflict before --serve", async () => {
  assert.equal(VALID_COMPARE_NORMALIZE_MODES.size, 5);

  for (const badNorm of ["", "   ", "bogus", "crlf,", ",ansi", "crlf,bogus"]) {
    assert.throws(
      () => parseNormalizeModes(badNorm),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `parseNormalizeModes must reject ${JSON.stringify(badNorm)}`
    );
  }

  // SDK empty targets / missing ref / missing target
  await assert.rejects(
    () => compareLiveTargets({ ref: "node -e 1", targets: {} }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
  await assert.rejects(
    () => compareLiveTargets({ target: "node -e 1" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
  await assert.rejects(
    () => compareLiveTargets({ ref: "node -e 1" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );

  await withTempDir("vc-c4-malformed-cli-", async (dir) => {
    const server = createMcpServer({ cwd: dir });
    const mcpEmptyTargets = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "vibecode_compare", arguments: { ref: "node -e 1", targets: {} } }
    })) as { result?: { isError?: boolean }; error?: unknown };
    assert.ok(mcpEmptyTargets.error || mcpEmptyTargets.result?.isError === true);

    // Invalid --normalize in CLI -> exit 2
    for (const badNorm of ["", "bogus", "crlf,"]) {
      const res = await runCli(
        ["compare", "--ref", "node -e 1", "--target", "node -e 1", "--normalize", badNorm],
        { cwd: dir }
      );
      assert.equal(res.exitCode, 2, `CLI --normalize=${JSON.stringify(badNorm)} must exit 2`);
    }

    // Missing --ref / missing --target -> exit 2
    assert.equal((await runCli(["compare", "--target", "node -e 1"], { cwd: dir })).exitCode, 2);
    assert.equal((await runCli(["compare", "--ref", "node -e 1"], { cwd: dir })).exitCode, 2);

    // Duplicate single-value flags -> exit 2
    const dupCases: string[][] = [
      ["--ref", "node -e 1", "--ref", "node -e 2", "--target", "node -e 1"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--target", "node -e 2"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--domain", "cli", "--domain", "api"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--mode", "exact", "--mode", "structural"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--concurrency", "1", "--concurrency", "2"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--serve", "node a.js", "--serve", "node b.js"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--serve", "node a.js", "--wait-on", "http://127.0.0.1:1", "--wait-on", "http://127.0.0.1:2"],
      ["--ref", "node -e 1", "--target", "node -e 1", "--serve", "node a.js", "--serve-timeout", "1000", "--serve-timeout", "2000"]
    ];
    for (const args of dupCases) {
      const res = await runCli(["compare", ...args], { cwd: dir });
      assert.equal(res.exitCode, 2, `Duplicate flag case must exit 2: ${args.join(" ")}`);
    }

    // Missing --probes / --flow / --endpoints files -> exit 2
    for (const flag of ["--probes", "--flow", "--endpoints"]) {
      const res = await runCli(
        ["compare", "--ref", "node -e 1", "--target", "node -e 1", flag, "does-not-exist.json"],
        { cwd: dir }
      );
      assert.equal(res.exitCode, 2, `Missing ${flag} file must exit 2`);
    }

    // --save conflict without --force exits 2 BEFORE spawning --serve
    writeContract(makeDefaultContract({ name: "pre", domain: "cli", source: "node -e 1" }), dir, { force: true });
    const beforeContract = fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8");
    const markerFile = path.join(dir, "should-not-spawn.marker");
    const serveScript = path.join(dir, "serve-marker.mjs");
    fs.writeFileSync(
      serveScript,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerFile)}, "spawned");\nsetInterval(() => {}, 1000);\n`,
      "utf8"
    );

    const conflictRes = await runCli(
      [
        "compare",
        "--ref",
        "node -e 1",
        "--target",
        "node -e 1",
        "--serve",
        `node ${path.basename(serveScript)}`,
        "--save"
      ],
      { cwd: dir }
    );
    assert.equal(conflictRes.exitCode, 2, `--save conflict must exit 2, stderr=${conflictRes.stderr}`);
    assert.equal(fs.existsSync(markerFile), false, "--serve MUST NOT spawn on --save conflict without --force");
    assert.equal(fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8"), beforeContract);
  });
});

// ============================================================================
// 5. Process-Tree Cleanup & Terminal Safety
// ============================================================================

test("cycle4 redteam 5a: --serve tears down cleanly with zero orphan processes when --ref fails or --target fails", async () => {
  await withTempDir("vc-c4-serve-cleanup-", async (dir) => {
    const pidFile = path.join(dir, "serve.pid");
    const serveScript = path.join(dir, "long-server.mjs");
    fs.writeFileSync(
      serveScript,
      `import fs from "node:fs";\nimport http from "node:http";\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconst srv = http.createServer((_req, res) => { res.writeHead(200); res.end("ok"); });\nsrv.listen(0, "127.0.0.1", () => {});\n`,
      "utf8"
    );

    // Case 1: --ref fails (unreachable URL -> compare throws -> finally must stop --serve)
    const refFailRes = await runCli(
      [
        "compare",
        "--domain",
        "api",
        "--ref",
        "http://127.0.0.1:1/unreachable",
        "--target",
        "http://127.0.0.1:1/unreachable",
        "--serve",
        `node ${path.basename(serveScript)}`,
        "--serve-timeout",
        "3000"
      ],
      { cwd: dir }
    );
    assert.notEqual(refFailRes.exitCode, 0);
    assert.ok(fs.existsSync(pidFile), "Serve script should have started and written PID");
    const pid1 = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    assert.equal(await waitForPidExit(pid1), true, `Orphan --serve process ${pid1} remained alive after --ref failure`);

    // Case 2: --ref succeeds, --target fails parity -> --serve must still exit cleanly
    fs.rmSync(pidFile, { force: true });
    const refScript = path.join(dir, "ref.mjs");
    const targetScript = path.join(dir, "target.mjs");
    fs.writeFileSync(refScript, 'console.log("expected-out");\n', "utf8");
    fs.writeFileSync(targetScript, 'console.log("wrong-out");\n', "utf8");
    const targetFailRes = await runCli(
      [
        "compare",
        "--domain",
        "cli",
        "--ref",
        `node ${path.basename(refScript)}`,
        "--target",
        `node ${path.basename(targetScript)}`,
        "--no-default-probes",
        "--probe",
        "run",
        "--serve",
        `node ${path.basename(serveScript)}`,
        "--serve-timeout",
        "3000"
      ],
      { cwd: dir, timeoutMs: 30_000 }
    );
    assert.equal(targetFailRes.exitCode, 1);
    assert.ok(fs.existsSync(pidFile));
    const pid2 = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    assert.equal(await waitForPidExit(pid2), true, `Orphan --serve process ${pid2} remained alive after --target failure`);
  });
});

test("cycle4 redteam 5b: ANSI/control-char injection stripped in formatPrettyCompare and non-TTY --pretty emits zero raw ANSI escapes", async () => {
  await withTempDir("vc-c4-terminal-ansi-", async (dir) => {
    const refScript = path.join(dir, "ref.mjs");
    const targetScript = path.join(dir, "target.mjs");
    fs.writeFileSync(refScript, 'console.log("clean-baseline");\n', "utf8");
    fs.writeFileSync(
      targetScript,
      'process.stdout.write("\\x1b[31mINJECTED\\x1b[0m\\x1b]0;pwned-title\\x07\\x1b[2J\\u0007\\n");\n',
      "utf8"
    );

    const prettyRes = await runCli(
      [
        "compare",
        "--domain",
        "cli",
        "--ref",
        `node ${path.basename(refScript)}`,
        "--target",
        `node ${path.basename(targetScript)}`,
        "--no-default-probes",
        "--probe",
        "--version",
        "--pretty"
      ],
      { cwd: dir }
    );
    assert.equal(prettyRes.exitCode, 1);
    assert.equal(/[\x1b\x07\x9b]/.test(prettyRes.stdout), false, `Non-TTY --pretty emitted raw ANSI/control escapes: ${JSON.stringify(prettyRes.stdout)}`);
    assert.equal(prettyRes.stdout.includes("pwned-title"), false, "OSC title injection payload should be stripped");

    // Also verify formatPrettyCompare directly with color: true strips injected ANSI/control chars from target diff
    const rawResult = await compareLiveTargets({
      domain: "cli",
      ref: `node ${path.basename(refScript)}`,
      target: `node ${path.basename(targetScript)}`,
      noDefaultProbes: true,
      probes: ["--version"],
      cwd: dir
    });
    const coloredPretty = formatPrettyCompare(rawResult, { color: true });
    assert.equal(coloredPretty.includes("pwned-title"), false, "formatPrettyCompare(color:true) must strip OSC payload");
    assert.equal(coloredPretty.includes("\x1b[2J"), false, "formatPrettyCompare(color:true) must strip CSI clear-screen");
    assert.equal(coloredPretty.includes("\x07"), false, "formatPrettyCompare(color:true) must strip BEL");
    const noColorPretty = formatPrettyCompare(rawResult, { color: false });
    assert.equal(/[\x1b\x07\x9b]/.test(noColorPretty), false, "formatPrettyCompare(color:false) must emit zero ANSI/control chars");
  });
});
