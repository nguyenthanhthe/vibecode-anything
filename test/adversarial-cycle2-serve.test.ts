import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadProjectConfig } from "../dist/core/config.js";
import { VibecodeError } from "../dist/core/errors.js";
import {
  DEFAULT_SERVE_TIMEOUT_MS,
  MAX_SERVE_TIMEOUT_MS,
  MIN_SERVE_TIMEOUT_MS,
  isLoopbackIp,
  normalizeServeTimeoutMs,
  parseWaitOnTargetSyntax,
  startManagedServe,
  validateServeCommand,
  validateWaitOnTarget,
  withManagedServe
} from "../dist/core/serve.js";
import { createMcpServer } from "../dist/mcp/server.js";
import type { AdbExecFn } from "../dist/core/types.js";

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

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(isPidAlive(pid), false, `Expected PID ${pid} to be terminated, but it is still alive`);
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

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close();
        reject(new Error("Failed to get free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function mcpCallTool(
  server: ReturnType<typeof createMcpServer>,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string; parsed: Record<string, unknown> | null }> {
  const resp = (await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args }
  })) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text: string }> };
    error?: { code: number; message: string };
  };
  if (resp?.error) {
    return {
      isError: true,
      text: resp.error.message,
      parsed: null
    };
  }
  const text = resp?.result?.content?.[0]?.text ?? "";
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return {
    isError: resp?.result?.isError === true,
    text,
    parsed
  };
}

// ============================================================================
// 1. Command Injection & Shell-Free Spawn Hardening
// ============================================================================

test("adversarial serve: validateServeCommand rejects unquoted shell operators, control chars, and malformed specs", () => {
  const injectionVectors = [
    "node server.js && calc.exe",
    "node server.js || echo pwned",
    "node server.js & echo pwned",
    "node server.js ; rm -rf /",
    "node server.js | cat /etc/passwd",
    "node `whoami`.js",
    "node $(id).js",
    "node server.js < /etc/passwd",
    "node server.js > /tmp/out",
    "node server.js\0--evil",
    "node server.js\rcalc",
    "node server.js\ncalc",
    "node server.js\x1b[31m",
    "node server.js\x7f",
    "node server.js\u202eevil"
  ];

  for (const vec of injectionVectors) {
    assert.throws(
      () => validateServeCommand(vec),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for command string: ${JSON.stringify(vec)}`
    );
  }

  const badSpecs: unknown[] = [
    "",
    "   ",
    [],
    [""],
    ["   "],
    ["node", 123],
    ["node", "arg\0bad"],
    ["node", "arg\nbad"],
    ["node", "arg\rbad"],
    null,
    123,
    {}
  ];
  for (const spec of badSpecs) {
    assert.throws(
      () => validateServeCommand(spec as never),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for spec: ${JSON.stringify(spec)}`
    );
  }

  // Sparse array
  const sparse: string[] = [];
  sparse[1] = "server.js";
  assert.throws(
    () => validateServeCommand(sparse),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );

  // Valid quoted JS payloads MUST be allowed
  const ok1 = validateServeCommand('node -e "console.log(1);"');
  assert.deepEqual(ok1.slice(1), ["-e", "console.log(1);"]);
  const ok2 = validateServeCommand("node -e 'console.log(\"a&&b|c;d&e\");'");
  assert.deepEqual(ok2.slice(1), ["-e", 'console.log("a&&b|c;d&e");']);
  const ok3 = validateServeCommand(["node", "-e", "console.log(1);"]);
  assert.deepEqual(ok3, ["node", "-e", "console.log(1);"]);
});

test("adversarial serve: Windows .cmd/.bat shim unsafe metacharacters and bare command PATH/PATHEXT resolution", async () => {
  await withTempDir("vc-c2-winshim-", (dir) => {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, "mydev.cmd");
    fs.writeFileSync(shimPath, "@echo off\r\necho ok\r\n", "utf8");
    const batPath = path.join(binDir, "mybat.bat");
    fs.writeFileSync(batPath, "@echo off\r\necho ok\r\n", "utf8");

    const winEnv = { PATH: binDir, PATHEXT: ".CMD;.BAT;.EXE" };

    // Bare command resolves to .cmd via PATH/PATHEXT
    const resolved = validateServeCommand('mydev --port 3000 --msg "hello world"', {
      platform: "win32",
      env: winEnv
    });
    assert.equal(resolved[0].toLowerCase(), shimPath.toLowerCase());
    assert.deepEqual(resolved.slice(1), ["--port", "3000", "--msg", "hello world"]);

    // Unsafe cmd.exe metacharacters even inside quotes must be rejected when resolved to .cmd/.bat
    const unsafeArgs = ["%TEMP%", "!VAR!", "a^b", "a&b", "a|b", "a<b", "a>b", "a\rb", "a\nb"];
    for (const badArg of unsafeArgs) {
      assert.throws(
        () => validateServeCommand(["mydev", badArg], { platform: "win32", env: winEnv }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for bare .cmd shim arg: ${JSON.stringify(badArg)}`
      );
      assert.throws(
        () => validateServeCommand([batPath, badArg], { platform: "win32", env: winEnv }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for explicit .bat shim arg: ${JSON.stringify(badArg)}`
      );
    }
  });
});

// ============================================================================
// 2. SSRF & DNS-Rebinding TOCTOU on --wait-on
// ============================================================================

test("adversarial serve: validateWaitOnTarget blocks disallowed schemes, userinfo, metadata, RFC1918, CGNAT, IPv4-mapped IPv6, and non-canonical numeric IPv4", async () => {
  const blockedUrls = [
    // Disallowed schemes
    "file:///etc/passwd",
    "ws://127.0.0.1:8080",
    "wss://127.0.0.1:8080",
    "ftp://127.0.0.1:21",
    "javascript:alert(1)",
    "data:text/plain,hello",
    "127.0.0.1:8080",
    "",
    "   ",
    "http://127.0.0.1:8080\r\nHost: evil",
    "http://127.0.0.1:8080\0",
    // Userinfo / leading slashes / backslashes
    "http://user:pass@127.0.0.1:8080/health",
    "http://user@127.0.0.1:8080/",
    "tcp://user:pass@127.0.0.1:8080",
    "//127.0.0.1:8080",
    "\\\\127.0.0.1:8080",
    "http:///127.0.0.1:8080",
    "http://127.0.0.1\\evil:8080",
    // Cloud metadata
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://sub.metadata.google.internal/",
    "http://metadata/",
    "http://metadata.goog/",
    "http://instance-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://100.100.100.200/latest/meta-data/",
    "tcp://169.254.169.254:80",
    "tcp://[fd00:ec2::254]:80",
    // Private RFC1918 / link-local / ULA / CGNAT
    "http://10.0.0.1:8080/",
    "http://172.16.0.1:8080/",
    "http://192.168.1.1:8080/",
    "http://100.64.0.1:8080/",
    "http://[fe80::1]:8080/",
    "http://[fc00::1]:8080/",
    "tcp://10.0.0.1:8080",
    "tcp://172.16.0.1:8080",
    "tcp://192.168.1.1:8080",
    "tcp://100.64.0.1:8080",
    // IPv4-mapped IPv6
    "http://[::ffff:169.254.169.254]:80",
    "http://[::ffff:10.0.0.1]:80",
    "http://[::ffff:192.168.1.1]:80",
    "http://[::ffff:100.64.0.1]:80",
    "http://[::ffff:0.0.0.0]:80",
    "tcp://[::ffff:169.254.169.254]:80",
    "tcp://[::ffff:10.0.0.1]:80",
    // Non-canonical numeric IPv4 on tcp:// and http://
    "tcp://2852039166:80",
    "tcp://0x7f000001:80",
    "tcp://0177.0.0.1:80",
    "tcp://127.1:80",
    "tcp://127.0.0.1.:80",
    "http://2852039166:80/",
    // tcp:// structural violations
    "tcp://127.0.0.1:80/path",
    "tcp://127.0.0.1:80?q=1",
    "tcp://127.0.0.1:80#hash",
    "tcp://127.0.0.1",
    "tcp://127.0.0.1:0",
    "tcp://127.0.0.1:65536",
    // Zone ID rejection
    "http://[::1%25eth0]:8080/",
    "tcp://[::1%25eth0]:8080"
  ];

  for (const url of blockedUrls) {
    await assert.rejects(
      () => validateWaitOnTarget(url),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `Expected CONFIG_INVALID for waitOn URL: ${url}`
    );
  }

  // Valid bracketed IPv6 and 0.0.0.0 normalization
  const v6Http = parseWaitOnTargetSyntax("http://[::1]:8080/health");
  assert.equal(v6Http.kind, "http");
  assert.equal(v6Http.host, "::1");
  assert.equal(v6Http.port, 8080);

  const v6AnyHttp = parseWaitOnTargetSyntax("http://[::]:8080/");
  assert.equal(v6AnyHttp.host, "::1");
  assert.equal(v6AnyHttp.normalized, "http://[::1]:8080/");

  const v6Tcp = parseWaitOnTargetSyntax("tcp://[::1]:9000");
  assert.equal(v6Tcp.kind, "tcp");
  assert.equal(v6Tcp.host, "::1");
  assert.equal(v6Tcp.port, 9000);
  assert.equal(v6Tcp.normalized, "tcp://[::1]:9000");

  const v4AnyHttp = parseWaitOnTargetSyntax("http://0.0.0.0:8080/ready");
  assert.equal(v4AnyHttp.host, "127.0.0.1");
  assert.equal(v4AnyHttp.normalized, "http://127.0.0.1:8080/ready");

  const v4AnyTcp = parseWaitOnTargetSyntax("tcp://0.0.0.0:9000");
  assert.equal(v4AnyTcp.host, "127.0.0.1");
  assert.equal(v4AnyTcp.normalized, "tcp://127.0.0.1:9000");

  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackIp("169.254.169.254"), false);
  assert.equal(isLoopbackIp("::ffff:169.254.169.254"), false);
  assert.equal(isLoopbackIp("10.0.0.1"), false);
});

test("adversarial serve: HTTP 3xx redirect to metadata IP is NOT followed during waitOn probe", async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
    res.end("redirecting");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const handle = await startManagedServe({
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      waitOn: `http://127.0.0.1:${addr.port}/health`,
      timeoutMs: 3000,
      pollIntervalMs: 30
    });
    try {
      assert.ok(handle.readyDurationMs >= 0);
    } finally {
      await handle.stop();
    }
  } finally {
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
});

test("adversarial serve: DNS-rebinding TOCTOU blocked both at validateWaitOnTarget and during live polling", async () => {
  const origPromisesLookup = dns.promises.lookup;
  const origLookup = dns.lookup;
  try {
    // 1. Mixed loopback + private IP rejected at validateWaitOnTarget
    (dns.promises as unknown as { lookup: unknown }).lookup = async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.1", family: 4 }
    ];
    await assert.rejects(
      () => validateWaitOnTarget("http://dual-rebind.example.test:8080/health"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // 2. TOCTOU: initial lookup returns 127.0.0.1, polling lookup rebinds to 169.254.169.254
    (dns.promises as unknown as { lookup: unknown }).lookup = async () => [
      { address: "127.0.0.1", family: 4 }
    ];
    const port = await getFreePort();
    let rebindCalls = 0;
    (dns as unknown as { lookup: unknown }).lookup = (
      _hostname: string,
      optsOrCb: unknown,
      maybeCb?: unknown
    ) => {
      rebindCalls += 1;
      const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (
        err: NodeJS.ErrnoException | null,
        address: unknown,
        family?: number
      ) => void;
      const opts = typeof optsOrCb === "object" && optsOrCb !== null ? (optsOrCb as dns.LookupOptions) : {};
      if (opts.all) {
        cb(null, [{ address: "169.254.169.254", family: 4 }]);
      } else {
        cb(null, "169.254.169.254", 4);
      }
    };

    await assert.rejects(
      () =>
        startManagedServe({
          command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          waitOn: `http://toctou-rebind.example.test:${port}/health`,
          timeoutMs: 350,
          pollIntervalMs: 40
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "SERVE_TIMEOUT"
    );
    assert.ok(rebindCalls >= 1, "Expected createLoopbackOnlyLookup to intercept at least one polling DNS lookup");
  } finally {
    (dns.promises as unknown as { lookup: unknown }).lookup = origPromisesLookup;
    (dns as unknown as { lookup: unknown }).lookup = origLookup;
  }
});

// ============================================================================
// 3. Process Lifecycle, Orphan Prevention, Races & Secret Redaction
// ============================================================================

test("adversarial serve: premature crash (SERVE_EXITED), startup timeout tree kill (SERVE_TIMEOUT), and withManagedServe throw cleanup", async () => {
  await withTempDir("vc-c2-lifecycle-", async (dir) => {
    const freePort = await getFreePort();

    // A. Premature crash before ready with waitOn
    await assert.rejects(
      () =>
        startManagedServe({
          command: [process.execPath, "-e", "process.stderr.write('boom-early'); process.exit(7);"],
          waitOn: `http://127.0.0.1:${freePort}/health`,
          timeoutMs: 3000,
          cwd: dir
        }),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "SERVE_EXITED" &&
        err.message.includes("boom-early") &&
        (err.details as Record<string, unknown>)?.exitCode === 7
    );

    // B. Premature crash without waitOn
    await assert.rejects(
      () =>
        startManagedServe({
          command: [process.execPath, "-e", "process.exit(3);"],
          timeoutMs: 3000,
          stabilityWindowMs: 2000,
          cwd: dir
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "SERVE_EXITED"
    );

    // C. ENOENT / child.pid === undefined handling
    await assert.rejects(
      () =>
        startManagedServe({
          command: ["vibecode-nonexistent-serve-binary-xyz-99999"],
          waitOn: `http://127.0.0.1:${freePort}/health`,
          timeoutMs: 1000,
          cwd: dir
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "SERVE_EXITED"
    );

    // D. Startup timeout kills child AND spawned grandchild process cleanly
    const parentPidFile = path.join(dir, "parent.pid");
    const childPidFile = path.join(dir, "grandchild.pid");
    const spawnerScript = [
      `const fs = require("node:fs");`,
      `const { spawn } = require("node:child_process");`,
      `fs.writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid));`,
      `const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sub.pid));`,
      `setInterval(() => {}, 1000);`
    ].join(" ");
    await assert.rejects(
      () =>
        startManagedServe({
          command: [process.execPath, "-e", spawnerScript],
          waitOn: `tcp://127.0.0.1:${freePort}`,
          timeoutMs: 450,
          pollIntervalMs: 40,
          cwd: dir
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "SERVE_TIMEOUT"
    );
    if (fs.existsSync(parentPidFile)) {
      const pPid = Number.parseInt(fs.readFileSync(parentPidFile, "utf8").trim(), 10);
      await waitForPidDead(pPid);
    }
    if (fs.existsSync(childPidFile)) {
      const cPid = Number.parseInt(fs.readFileSync(childPidFile, "utf8").trim(), 10);
      await waitForPidDead(cPid);
    }

    // E. withManagedServe kills child when fn throws + concurrent stop() deduplication
    const fnPidFile = path.join(dir, "fn-child.pid");
    const writePidScript = `require("node:fs").writeFileSync(${JSON.stringify(fnPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    let capturedHandlePid: number | undefined;
    await assert.rejects(
      () =>
        withManagedServe(
          {
            command: [process.execPath, "-e", writePidScript],
            timeoutMs: 2000,
            cwd: dir
          },
          async (handle) => {
            capturedHandlePid = handle.pid;
            await waitForFileContent(fnPidFile);
            throw new Error("boom inside fn");
          }
        ),
      /boom inside fn/
    );
    assert.ok(capturedHandlePid && capturedHandlePid > 0);
    await waitForPidDead(capturedHandlePid);

    // Concurrent stop() deduplication
    const handle = await startManagedServe({
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 2000,
      cwd: dir
    });
    const p1 = handle.stop();
    const p2 = handle.stop();
    const p3 = handle.stop();
    assert.equal(p1, p2);
    assert.equal(p2, p3);
    await Promise.all([p1, p2, p3]);
    if (handle.pid) await waitForPidDead(handle.pid);

    // F. startManagedServe rejects VIBECODE_VAULT_DIR override in env and cwd inside vault
    const vaultDir = path.join(dir, "vault-cwd-check");
    fs.mkdirSync(vaultDir, { recursive: true });
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      await assert.rejects(
        () =>
          startManagedServe({
            command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            env: { VIBECODE_VAULT_DIR: dir }
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
      await assert.rejects(
        () =>
          startManagedServe({
            command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            cwd: vaultDir
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // G. Live tcp:// readiness probe succeeds and stops cleanly
    const tcpPort = await getFreePort();
    const tcpServerScript = `require("node:net").createServer().listen(${tcpPort}, "127.0.0.1");`;
    await withManagedServe(
      {
        command: [process.execPath, "-e", tcpServerScript],
        waitOn: `tcp://127.0.0.1:${tcpPort}`,
        timeoutMs: 4000,
        pollIntervalMs: 30,
        cwd: dir
      },
      async (tcpHandle) => {
        assert.ok(tcpHandle.pid && tcpHandle.pid > 0);
        assert.equal(tcpHandle.waitOn, `tcp://127.0.0.1:${tcpPort}`);
      }
    );
  });
});

test("adversarial serve: SIGINT/SIGTERM listener counts do not leak across repeated withManagedServe calls", async () => {
  const beforeInt = process.listenerCount("SIGINT");
  const beforeTerm = process.listenerCount("SIGTERM");

  for (let i = 0; i < 4; i++) {
    await withManagedServe(
      {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        timeoutMs: 1000
      },
      async () => "ok"
    );
  }
  await assert.rejects(
    () =>
      withManagedServe(
        {
          command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          timeoutMs: 1000
        },
        async () => {
          throw new Error("intentional");
        }
      ),
    /intentional/
  );

  assert.equal(process.listenerCount("SIGINT"), beforeInt, "SIGINT listeners must not leak");
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm, "SIGTERM listeners must not leak");
});

test("adversarial serve: redacts secrets, --var values, query tokens, and VIBECODE_VAULT_DIR in SERVE_EXITED and SERVE_TIMEOUT", async () => {
  await withTempDir("vc-c2-redact-", async (dir) => {
    const vaultDir = path.join(dir, "holdout-vault-xyz");
    fs.mkdirSync(vaultDir, { recursive: true });
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      const freePort = await getFreePort();
      const varSecret = "super_secret_runtime_var_987654";
      const bearerTok = "sk-proj-secretTokenValue99887766";
      const querySecret = "query_secret_token_445566";
      const vars = { API_SECRET: varSecret };

      // 1. SERVE_EXITED redaction
      let exitedErr: VibecodeError | null = null;
      try {
        await startManagedServe({
          command: [
            process.execPath,
            "-e",
            `console.log("OUT var=${varSecret} vault=${vaultDir}"); console.error("Authorization: Bearer ${bearerTok}"); process.exit(2);`
          ],
          waitOn: `http://127.0.0.1:${freePort}/health?token=${querySecret}`,
          timeoutMs: 3000,
          cwd: dir,
          vars
        });
      } catch (err: unknown) {
        exitedErr = err as VibecodeError;
      }
      assert.ok(exitedErr instanceof VibecodeError && exitedErr.code === "SERVE_EXITED");
      const exitedJson = JSON.stringify({ message: exitedErr.message, details: exitedErr.details });
      assert.equal(exitedJson.includes(varSecret), false, "SERVE_EXITED leaked --var secret");
      assert.equal(exitedJson.includes(bearerTok), false, "SERVE_EXITED leaked Bearer token");
      assert.equal(exitedJson.includes(querySecret), false, "SERVE_EXITED leaked waitOn query token");
      assert.equal(exitedJson.includes(vaultDir), false, "SERVE_EXITED leaked vaultDir");

      // 2. SERVE_TIMEOUT redaction
      let timeoutErr: VibecodeError | null = null;
      try {
        await startManagedServe({
          command: [
            process.execPath,
            "-e",
            `console.error("ERR var=${varSecret} token=${bearerTok} path=${vaultDir}"); setInterval(() => {}, 1000);`
          ],
          waitOn: `http://127.0.0.1:${freePort}/ready?token=${querySecret}`,
          timeoutMs: 350,
          pollIntervalMs: 40,
          cwd: dir,
          vars
        });
      } catch (err: unknown) {
        timeoutErr = err as VibecodeError;
      }
      assert.ok(timeoutErr instanceof VibecodeError && timeoutErr.code === "SERVE_TIMEOUT");
      const timeoutJson = JSON.stringify({ message: timeoutErr.message, details: timeoutErr.details });
      assert.equal(timeoutJson.includes(varSecret), false, "SERVE_TIMEOUT leaked --var secret");
      assert.equal(timeoutJson.includes(bearerTok), false, "SERVE_TIMEOUT leaked Bearer token");
      assert.equal(timeoutJson.includes(querySecret), false, "SERVE_TIMEOUT leaked waitOn query token");
      assert.equal(timeoutJson.includes(vaultDir), false, "SERVE_TIMEOUT leaked vaultDir");
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }
  });
});

// ============================================================================
// 4. Config & CLI Pre-Flight Edge Cases
// ============================================================================

test("adversarial config: prototype pollution in .vibecode/config.json top-level, serve, and env is rejected cleanly", async () => {
  await withTempDir("vc-c2-cfgproto-", (dir) => {
    const cfgDir = path.join(dir, ".vibecode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "config.json");

    const payloads = [
      '{"__proto__": {"polluted": true}, "serve": "node srv.js"}',
      '{"constructor": {"prototype": {"pwned": true}}, "serve": "node srv.js"}',
      '{"prototype": {"pwned": true}, "serve": "node srv.js"}',
      '{"env": {"__proto__": "x"}, "serve": "node srv.js"}',
      '{"env": {"constructor": "x"}, "serve": "node srv.js"}',
      '{"serve": {"__proto__": {"polluted": true}}}'
    ];

    for (const raw of payloads) {
      fs.writeFileSync(cfgPath, raw, "utf8");
      assert.throws(
        () => loadProjectConfig(dir),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for config payload: ${raw}`
      );
      assertObjectPrototypeClean(raw);
    }

    // Also test normalizeServeTimeoutMs bounds
    assert.equal(normalizeServeTimeoutMs(undefined), DEFAULT_SERVE_TIMEOUT_MS);
    assert.equal(normalizeServeTimeoutMs(MIN_SERVE_TIMEOUT_MS), MIN_SERVE_TIMEOUT_MS);
    assert.equal(normalizeServeTimeoutMs(MAX_SERVE_TIMEOUT_MS), MAX_SERVE_TIMEOUT_MS);
    for (const bad of [99, 120001, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      assert.throws(
        () => normalizeServeTimeoutMs(bad),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    }
  });
});

test("adversarial CLI: invalid serve flags exit 2 and dry-run/check/0-impact-affected/overwrite never spawn --serve", async () => {
  await withTempDir("vc-c2-clipreflight-", async (dir) => {
    const markerFile = path.join(dir, "serve-was-spawned.marker");
    const spawnMarkerCmd = `${process.execPath} -e "require('node:fs').writeFileSync('${markerFile.replace(/\\/g, "\\\\")}', 'spawned'); setInterval(() => {}, 1000)"`;
    const freePort = await getFreePort();

    // Duplicate flags
    const dupServe = await runCli(
      ["verify", "--target", "http://127.0.0.1:1", "--serve", "node a.js", "--serve", "node b.js"],
      { cwd: dir }
    );
    assert.equal(dupServe.exitCode, 2);

    const dupWaitOn = await runCli(
      [
        "verify",
        "--target",
        "http://127.0.0.1:1",
        "--serve",
        "node a.js",
        "--wait-on",
        "http://127.0.0.1:1",
        "--wait-on",
        "http://127.0.0.1:2"
      ],
      { cwd: dir }
    );
    assert.equal(dupWaitOn.exitCode, 2);

    const dupTimeout = await runCli(
      [
        "verify",
        "--target",
        "http://127.0.0.1:1",
        "--serve",
        "node a.js",
        "--serve-timeout",
        "1000",
        "--serve-timeout",
        "2000"
      ],
      { cwd: dir }
    );
    assert.equal(dupTimeout.exitCode, 2);

    // Invalid --serve-timeout values
    for (const badTimeout of ["99", "120001", "100.5", "100ms", "0", "-5"]) {
      const r = await runCli(
        ["verify", "--target", "http://127.0.0.1:1", "--serve", "node a.js", "--serve-timeout", badTimeout],
        { cwd: dir }
      );
      assert.equal(r.exitCode, 2, `Expected exit 2 for --serve-timeout ${badTimeout}`);
    }

    // --wait-on / --serve-timeout without --serve
    const waitNoServe = await runCli(
      ["verify", "--target", "http://127.0.0.1:1", "--wait-on", "http://127.0.0.1:1"],
      { cwd: dir }
    );
    assert.equal(waitNoServe.exitCode, 2);

    const timeoutNoServe = await runCli(
      ["verify", "--target", "http://127.0.0.1:1", "--serve-timeout", "1000"],
      { cwd: dir }
    );
    assert.equal(timeoutNoServe.exitCode, 2);

    // Create minimal contract for run --dry-run, verify --affected, ingest overwrite, lock overwrite, lock --check
    const vcDir = path.join(dir, ".vibecode");
    fs.mkdirSync(vcDir, { recursive: true });
    fs.writeFileSync(
      path.join(vcDir, "contract.json"),
      JSON.stringify({
        schemaVersion: "0.2",
        target: { name: "preflight-app", domains: ["cli"], sources: {} },
        thresholds: { hard: 1.0, soft: 0.85 },
        artifacts: {},
        invariants: [
          {
            id: "inv-cli-ok",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "ok",
            input: { args: ["--help"] },
            expected: { exitCode: 0 }
          }
        ]
      }),
      "utf8"
    );

    // 1. run --dry-run must NOT spawn --serve
    const runDry = await runCli(
      ["run", "--dry-run", "--target", "node -v", "--serve", spawnMarkerCmd],
      { cwd: dir }
    );
    assert.equal(runDry.exitCode, 0, `run --dry-run failed: ${runDry.stderr}`);
    assert.equal(fs.existsSync(markerFile), false, "run --dry-run spawned --serve");

    // 2. record --dry-run must NOT spawn --serve
    const recDry = await runCli(
      ["record", "--dry-run", "--upstream", `http://127.0.0.1:${freePort}`, "--serve", spawnMarkerCmd],
      { cwd: dir }
    );
    assert.equal(recDry.exitCode, 0, `record --dry-run failed: ${recDry.stderr}`);
    assert.equal(fs.existsSync(markerFile), false, "record --dry-run spawned --serve");

    // 3. lock --check must NOT spawn --serve (returns 2 since no lock.json exists)
    const lockCheck = await runCli(["lock", "--check", "--serve", spawnMarkerCmd], { cwd: dir });
    assert.equal(lockCheck.exitCode, 2);
    assert.equal(fs.existsSync(markerFile), false, "lock --check spawned --serve");

    // 4. invalid --serve-timeout on --dry-run / --check still exits 2
    const badDry = await runCli(
      ["run", "--dry-run", "--target", "node -v", "--serve", "node a.js", "--serve-timeout", "99"],
      { cwd: dir }
    );
    assert.equal(badDry.exitCode, 2);

    // 5. ingest without --force when contract exists exits 2 WITHOUT spawning --serve
    const ingestNoForce = await runCli(
      ["ingest", "--domain", "cli", "--source", "node -v", "--serve", spawnMarkerCmd],
      { cwd: dir }
    );
    assert.equal(ingestNoForce.exitCode, 2);
    assert.equal(fs.existsSync(markerFile), false, "ingest overwrite-without-force spawned --serve");

    // 6. lock without --force when contract exists exits 1 WITHOUT spawning --serve
    const lockNoForce = await runCli(
      ["lock", "--domain", "cli", "--source", "node -v", "--target", "node -v", "--serve", spawnMarkerCmd],
      { cwd: dir }
    );
    assert.equal(lockNoForce.exitCode, 1);
    assert.equal(fs.existsSync(markerFile), false, "lock overwrite-without-force spawned --serve");

    // 7. verify --affected with 0 impacted invariants (docs-only git diff) exits 0 WITHOUT spawning --serve
    fs.writeFileSync(path.join(dir, "README.md"), "# initial\n", "utf8");
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# docs updated\n", "utf8");

    const verifyAffected = await runCli(
      ["verify", "--affected", "--target", "node -v", "--serve", spawnMarkerCmd],
      { cwd: dir }
    );
    assert.equal(verifyAffected.exitCode, 0, `verify --affected failed: ${verifyAffected.stdout} ${verifyAffected.stderr}`);
    assert.equal(fs.existsSync(markerFile), false, "verify --affected 0-impact spawned --serve");
  });
});

// ============================================================================
// 5. MCP test / android / device / noDefaultProbes Red-Team
// ============================================================================

test("adversarial MCP: tools/list schema and red-team validation for test, android, device, and noDefaultProbes", async () => {
  await withTempDir("vc-c2-mcp-", async (dir) => {
    const workDir = path.join(dir, "workspace");
    const vaultDir = path.join(dir, "vault");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "sample.apk"), "PK\x03\x04", "binary");

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      const adbCalls: string[][] = [];
      const mockAdbExec: AdbExecFn = async (args) => {
        adbCalls.push(args);
        if (args[0] === "devices") {
          return { exitCode: 0, stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "", timedOut: false, error: null };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false, error: null };
      };

      const server = createMcpServer({
        cwd: workDir,
        deps: {
          ingestDeps: { adbExec: mockAdbExec },
          verifyDeps: { adbExec: mockAdbExec }
        }
      });

      // Verify tools/list schema parity
      const listResp = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {}
      })) as { result?: { tools?: Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }> } };
      const tools = listResp.result?.tools ?? [];
      const ingestTool = tools.find((t) => t.name === "vibecode_ingest");
      const lockTool = tools.find((t) => t.name === "vibecode_lock");
      assert.ok(ingestTool && lockTool);
      assert.ok(ingestTool.inputSchema.properties.domain?.enum?.includes("test"));
      assert.ok(ingestTool.inputSchema.properties.domain?.enum?.includes("android"));
      assert.ok("noDefaultProbes" in ingestTool.inputSchema.properties);
      assert.ok("device" in ingestTool.inputSchema.properties);
      assert.ok(lockTool.inputSchema.properties.domain?.enum?.includes("test"));
      assert.ok(lockTool.inputSchema.properties.domain?.enum?.includes("android"));
      assert.ok("noDefaultProbes" in lockTool.inputSchema.properties);
      assert.ok("device" in lockTool.inputSchema.properties);

      // Device flag injection & shell chars rejected on BOTH vibecode_ingest and vibecode_lock
      const badDevices = ["-s", "--all", "emu;id", "emu&&id", "emu\nid", "   ", ""];
      for (const badDev of badDevices) {
        const rIngest = await mcpCallTool(server, "vibecode_ingest", {
          domain: "android",
          source: "com.example.app/.MainActivity",
          device: badDev
        });
        assert.equal(rIngest.isError, true, `ingest should reject device ${JSON.stringify(badDev)}`);

        const rLock = await mcpCallTool(server, "vibecode_lock", {
          domain: "android",
          source: "com.example.app/.MainActivity",
          device: badDev,
          noVerify: true
        });
        assert.equal(rLock.isError, true, `lock should reject device ${JSON.stringify(badDev)}`);
      }

      // Invalid Android package/activity & .apk path traversal rejected
      const badAndroidSpecs = [
        "..",
        "com..foo",
        "pkg;id",
        "app",
        "com.example.app/..Evil",
        "com.example.app/",
        "::com.example.app",
        "sample.apk::",
        "../outside.apk",
        "../outside.apk::com.example.app/.MainActivity",
        "/tmp/outside.apk",
        `${vaultDir}/secret.apk`,
        "com.example.app\ncalc"
      ];
      for (const badSpec of badAndroidSpecs) {
        const rIngest = await mcpCallTool(server, "vibecode_ingest", {
          domain: "android",
          source: badSpec,
          device: "emulator-5554"
        });
        assert.equal(rIngest.isError, true, `ingest should reject android source ${JSON.stringify(badSpec)}`);

        const rLock = await mcpCallTool(server, "vibecode_lock", {
          domain: "android",
          source: badSpec,
          device: "emulator-5554",
          noVerify: true
        });
        assert.equal(rLock.isError, true, `lock should reject android source ${JSON.stringify(badSpec)}`);
      }

      // test domain vault / traversal / disallowed scheme escapes rejected
      const badTestCmds = [
        "../outside-test.sh",
        `cat ${path.join(vaultDir, "holdouts.json")}`,
        "file:///etc/passwd",
        "npm test\ncalc"
      ];
      for (const badCmd of badTestCmds) {
        const rIngest = await mcpCallTool(server, "vibecode_ingest", {
          domain: "test",
          source: badCmd
        });
        assert.equal(rIngest.isError, true, `ingest should reject test source ${JSON.stringify(badCmd)}`);
      }

      // Valid device formats & Android specs accepted + noDefaultProbes forwarded
      const cliFixture = path.join(workDir, "cli.mjs");
      fs.writeFileSync(
        cliFixture,
        `if (process.argv.includes("--help") || process.argv.includes("--version")) process.exit(2);\nconsole.log("ok");\n`,
        "utf8"
      );
      const rNoDef = await mcpCallTool(server, "vibecode_ingest", {
        domain: "cli",
        source: `${process.execPath} ${cliFixture}`,
        noDefaultProbes: true,
        probes: [""]
      });
      assert.equal(rNoDef.isError, false, `noDefaultProbes ingest failed: ${rNoDef.text}`);

      // Valid test domain ingest via MCP
      const rTest = await mcpCallTool(server, "vibecode_ingest", {
        domain: "test",
        source: `${process.execPath} -e "console.log('tests passed')"`,
        force: true
      });
      assert.equal(rTest.isError, false, `test domain ingest failed: ${rTest.text}`);
      assert.equal(rTest.parsed?.domain, "test");

      // Valid android package/activity + emulator-5554 and 192.168.1.188:5555 serials pass validation
      // (Mock adbExec may fail screencap PNG decoding later, so we verify validation does NOT fail with CONTRACT_INVALID)
      for (const [serial, spec] of [
        ["emulator-5554", "com.example.app/.MainActivity"],
        ["192.168.1.188:5555", "sample.apk::com.example.app/.MainActivity"]
      ] as const) {
        adbCalls.length = 0;
        const rAndroid = await mcpCallTool(server, "vibecode_ingest", {
          domain: "android",
          source: spec,
          device: serial,
          force: true
        });
        // Validation passed and reached adbExec with `-s <serial>`
        assert.ok(
          adbCalls.some((c) => c[0] === "-s" && c[1] === serial),
          `Expected adbExec to be invoked with -s ${serial} for ${spec}; resp=${rAndroid.text}`
        );
      }
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }
  });
});
