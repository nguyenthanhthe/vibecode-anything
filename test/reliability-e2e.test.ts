import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { encodePng } from "../dist/core/png.js";
import { assertValidContract, makeDefaultContract } from "../dist/core/schema.js";
import { resolveWorkspace } from "../dist/core/store.js";
import { ingest } from "../dist/ingestors/index.js";
import { verifyContract } from "../dist/oracles/index.js";
import type {
  ContractV02,
  FfmpegAdapter,
  FfmpegFrame,
  Invariant,
  ParityReport,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  RgbaImage
} from "../dist/core/types.js";

const CLI = path.resolve("dist/cli.js");

function quote(token: string): string {
  return `"${token}"`;
}

function runCliAsync(
  args: readonly string[],
  { cwd, env }: { cwd: string; env?: Record<string, string | undefined> }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: env ?? process.env,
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
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) results.push(fullPath);
    }
  };
  walk(dir);
  return results.sort();
}

function readVaultHoldouts(vaultDir: string): Invariant[] {
  const holdouts: Invariant[] = [];
  for (const file of listFilesRecursive(vaultDir)) {
    if (path.basename(file) !== "holdouts.json") continue;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { invariants?: Invariant[] };
    if (Array.isArray(parsed.invariants)) {
      holdouts.push(...parsed.invariants);
    }
  }
  return holdouts;
}

function assertNoHoldoutsInWorkspace(workspaceDir: string): void {
  const vibecodeDir = path.join(workspaceDir, ".vibecode");
  assert.equal(
    fs.existsSync(path.join(vibecodeDir, "holdouts.json")),
    false,
    ".vibecode/holdouts.json must not exist in workspace"
  );
  for (const file of listFilesRecursive(vibecodeDir)) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(
      /"holdout"\s*:\s*true/.test(text),
      false,
      `Workspace file ${path.relative(workspaceDir, file)} must not contain holdout invariants`
    );
  }
}

function assertNoSecrets(label: string, text: string, forbidden: readonly string[]): void {
  for (const needle of forbidden) {
    assert.equal(
      text.includes(needle),
      false,
      `${label} leaked forbidden secret/path ${JSON.stringify(needle)}`
    );
  }
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

type RgbaTuple = readonly [number, number, number, number];

function makeRgbaImage(
  width: number,
  height: number,
  paint: (x: number, y: number) => RgbaTuple
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b, a] = paint(x, y);
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

function makeDistinctVideoFrames(): Buffer[] {
  const width = 100;
  const height = 60;
  const specs: Array<(x: number, y: number) => RgbaTuple> = [
    // 0: Navy background, bright red top-left block, white horizontal stripes bottom-right
    (x, y) => {
      if (x < 36 && y < 24) return [230, 35, 35, 255];
      if (x >= 52 && y >= 32 && y % 4 < 2) return [245, 245, 245, 255];
      return [18, 30, 75, 255];
    },
    // 1: Warm cream background, bright green top-right block, dark blue vertical bars bottom-left
    (x, y) => {
      if (x >= 60 && y < 26) return [25, 195, 70, 255];
      if (x < 42 && y >= 34 && x % 4 < 2) return [20, 45, 140, 255];
      return [245, 236, 200, 255];
    },
    // 2: Dark forest background, bright blue bottom-left block, magenta diagonal stripes top-right
    (x, y) => {
      if (x < 38 && y >= 32) return [40, 120, 245, 255];
      if (x >= 50 && y < 28 && (x + y) % 6 < 3) return [230, 50, 195, 255];
      return [15, 60, 35, 255];
    },
    // 3: Deep burgundy background, bright orange bottom-right block, cyan checkerboard top-left
    (x, y) => {
      if (x >= 58 && y >= 30) return [245, 140, 20, 255];
      if (x < 44 && y < 28 && ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0)) {
        return [45, 225, 235, 255];
      }
      return [95, 20, 35, 255];
    },
    // 4: Sky blue background, centered bright yellow horizontal band, dark charcoal left rail
    (x, y) => {
      if (x < 18) return [28, 28, 36, 255];
      if (y >= 18 && y <= 41) return [245, 225, 35, 255];
      return [130, 190, 245, 255];
    },
    // 5: Dark purple background, centered cyan vertical column, amber side accents
    (x, y) => {
      if (x >= 35 && x <= 64) return [30, 235, 220, 255];
      if ((x < 12 || x >= 88) && y % 5 < 2) return [245, 175, 40, 255];
      return [65, 20, 95, 255];
    },
    // 6: Split top magenta / bottom charcoal with emerald right panel
    (x, y) => {
      if (y < 30) return x % 8 < 4 ? [220, 35, 145, 255] : [35, 15, 50, 255];
      if (x >= 54) return [35, 215, 120, 255];
      return [38, 42, 48, 255];
    },
    // 7: Split left white grid / right crimson with gold center tile
    (x, y) => {
      if (x < 48) return x % 10 === 0 || y % 10 === 0 ? [20, 20, 20, 255] : [248, 248, 248, 255];
      if (x >= 64 && x <= 86 && y >= 18 && y <= 42) return [250, 205, 30, 255];
      return [165, 20, 35, 255];
    }
  ];
  return specs.map((paint) => encodePng(makeRgbaImage(width, height, paint)));
}

test("WS-3B Test 1: video dense backfill + --crop -> live loopback HTTP URL verification", async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-e2e-video-"));
  const workspace = path.join(rootTmp, "workspace");
  const vaultDir = path.join(rootTmp, "vault-isolated");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  let server: http.Server | null = null;
  try {
    const pngFrames = makeDistinctVideoFrames();
    assert.equal(pngFrames.length, 8);

    const videoPath = path.join(rootTmp, "demo.mp4");
    fs.writeFileSync(videoPath, Buffer.from("dummy-mp4-stream"));

    let probeScenesCrop: string | undefined;
    let extractFramesCrop: string | undefined;
    let extractedTimestamps: number[] = [];

    const adapter: FfmpegAdapter = {
      ffmpeg: "mock-ffmpeg",
      ffprobe: "mock-ffprobe",
      probeDuration: () => 8000,
      probeScenes: (_src, _sceneThreshold, _maxFrames, options) => {
        probeScenesCrop = options?.crop;
        assert.equal(options?.crop, "100:60:10:10");
        return [0, 3000];
      },
      extractFrames: (_src, timestampsMs, outDir, options) => {
        extractFramesCrop = options?.crop;
        assert.equal(options?.crop, "100:60:10:10");
        assert.equal(timestampsMs.length, 8, `expected 8 backfilled timestamps, got ${timestampsMs.length}`);
        for (let i = 1; i < timestampsMs.length; i++) {
          assert.ok(
            timestampsMs[i] > timestampsMs[i - 1],
            `timestamps must be strictly sorted: ${JSON.stringify(timestampsMs)}`
          );
        }
        assert.ok(timestampsMs.includes(0), "backfill must preserve sparse cut at 0ms");
        assert.ok(timestampsMs.includes(3000), "backfill must preserve sparse cut at 3000ms");
        extractedTimestamps = [...timestampsMs];

        fs.mkdirSync(outDir, { recursive: true });
        const out: FfmpegFrame[] = [];
        for (let i = 0; i < timestampsMs.length; i++) {
          const framePath = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(framePath, pngFrames[i]);
          out.push({ path: framePath, timestampMs: timestampsMs[i] });
        }
        return out;
      }
    };

    const ingestResult = await ingest(
      {
        domain: "video",
        source: videoPath,
        cwd: workspace,
        maxFrames: 8,
        crop: "100:60:10:10"
      },
      { ffmpegAdapter: adapter, sharp: null }
    );

    assert.equal(probeScenesCrop, "100:60:10:10");
    assert.equal(extractFramesCrop, "100:60:10:10");
    assert.equal(extractedTimestamps.length, 8);
    assert.equal(ingestResult.sources[0]?.meta?.crop, "100:60:10:10");

    const timelineInv = ingestResult.invariants.find((inv) => inv.id === "inv-vid-timeline");
    assert.ok(timelineInv, "expected inv-vid-timeline invariant");
    assert.equal(timelineInv.expected.states?.length, 8);

    const contract: ContractV02 = makeDefaultContract({
      name: "video-url-e2e",
      domain: ingestResult.domain,
      source: videoPath
    });
    contract.target.domains = [ingestResult.domain];
    contract.target.sources = ingestResult.sources;
    contract.artifacts = ingestResult.artifacts;
    contract.invariants = ingestResult.invariants;
    assertValidContract(contract);

    const serverHits: string[] = [];
    server = http.createServer((req, res) => {
      const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
      serverHits.push(reqPath);
      if (reqPath === "/good" || reqPath === "/bad") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>${reqPath === "/good" ? "Good App" : "Bad App"}</title></head>` +
            `<body style="height:7200px"><main><h1>${reqPath}</h1></main></body></html>`
        );
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const recordedPaths: string[] = [];
    const scrollYs: number[] = [];

    const mockPw: PlaywrightLike = {
      chromium: {
        launch: async () => {
          const browser: PlaywrightBrowserLike = {
            newPage: async () => {
              let currentPath = "/good";
              let currentScrollY = 0;

              const evaluateImpl = async <R>(fn: unknown, arg?: unknown): Promise<R> => {
                void fn;
                if (typeof arg === "number") {
                  currentScrollY = arg;
                  scrollYs.push(arg);
                  return undefined as unknown as R;
                }
                return { scrollHeight: 7200, innerHeight: 900 } as unknown as R;
              };

              const page: PlaywrightPageLike = {
                goto: async (url: string) => {
                  const res = await fetch(url);
                  await res.text();
                  currentPath = new URL(url).pathname;
                  recordedPaths.push(currentPath);
                  currentScrollY = 0;
                  const responseLike: PlaywrightResponseLike = {
                    url: () => url,
                    status: () => res.status,
                    request: () => ({ method: () => "GET" }),
                    headers: () => ({ "content-type": res.headers.get("content-type") || "text/html" })
                  };
                  return responseLike;
                },
                title: async () => (currentPath === "/good" ? "Good App" : "Bad App"),
                $$eval: async <R>() => ([] as unknown as R),
                $eval: async <R>() => (null as unknown as R),
                screenshot: async (shotOpts?: { path?: string; fullPage?: boolean }) => {
                  const stepIdx = Math.max(0, Math.min(7, Math.round(currentScrollY / 900)));
                  const frameIdx = currentPath === "/good" ? stepIdx : 7 - stepIdx;
                  const buf = pngFrames[frameIdx];
                  if (shotOpts?.path) {
                    fs.writeFileSync(shotOpts.path, buf);
                  }
                  return buf;
                },
                close: async () => {},
                fill: async () => {},
                click: async () => {},
                press: async () => {},
                selectOption: async () => [],
                waitForTimeout: async () => {},
                waitForSelector: async () => null,
                evaluate: evaluateImpl as PlaywrightPageLike["evaluate"]
              };
              return page;
            },
            close: async () => {}
          };
          return browser;
        }
      }
    };

    const { cacheDir, artifactsDir } = resolveWorkspace(workspace);

    const goodReport = await verifyContract(
      contract,
      {
        target: `${baseUrl}/good`,
        contract,
        cwd: workspace,
        cacheDir,
        artifactsDir,
        runtimeCache: {}
      },
      { playwright: mockPw, sharp: null }
    );
    assert.equal(goodReport.gate.passed, true, `expected /good to pass: ${JSON.stringify(goodReport.gate)}`);
    assert.equal(goodReport.gate.exitCode, 0);
    const goodTimeline = goodReport.results.find((r) => r.id === "inv-vid-timeline");
    assert.equal(goodTimeline?.status, "pass");
    assert.ok(recordedPaths.includes("/good"));
    assert.ok(serverHits.includes("/good"));
    assert.ok(scrollYs.length >= 8);

    const badReport = await verifyContract(
      contract,
      {
        target: `${baseUrl}/bad`,
        contract,
        cwd: workspace,
        cacheDir,
        artifactsDir,
        runtimeCache: {}
      },
      { playwright: mockPw, sharp: null }
    );
    assert.equal(badReport.gate.passed, false);
    assert.equal(badReport.gate.exitCode, 1);
    const badTimeline = badReport.results.find((r) => r.id === "inv-vid-timeline");
    assert.equal(badTimeline?.status, "fail");
    assert.ok(recordedPaths.includes("/bad"));
    assert.ok(serverHits.includes("/bad"));
  } finally {
    if (prevVaultDir === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVaultDir;
    if (server) await closeServer(server);
    try {
      fs.rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows AV/indexer transient EPERM on os.tmpdir cleanup
    }
  }
});

test("WS-3B Test 2: file-generating CLI via real CLI --from-commands --fs-diff", async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-e2e-cli-"));
  const workspace = path.join(rootTmp, "workspace");
  const fixturesDir = path.join(rootTmp, "fixtures");
  const vaultDir = path.join(rootTmp, "isolated-vault-secret-cli");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const env: Record<string, string | undefined> = {
    ...process.env,
    VIBECODE_VAULT_DIR: vaultDir
  };

  const holdoutStdoutSecret = "SECRET_HOLDOUT_EPSILON_STDOUT";
  const holdoutFileSecret = "SECRET_HOLDOUT_EPSILON_FILE";
  const holdoutErrSecret = "SECRET_UNKNOWN_CMD_ERR";
  const forbiddenSecrets = [vaultDir, path.basename(vaultDir), holdoutStdoutSecret, holdoutFileSecret, holdoutErrSecret];

  const refCliSource = `import fs from "node:fs";
const args = process.argv.slice(2);
const cmd = args[0] || "";
if (cmd === "--help" || cmd === "-h") {
  process.stdout.write("Usage: ref-cli <command>\\n");
  process.exit(0);
}
if (cmd === "--version") {
  process.stdout.write("ref-cli 1.0.0\\n");
  process.exit(0);
}
if (cmd === "write-a") {
  fs.writeFileSync("out-a.txt", "alpha line 1\\nalpha line 2\\n", "utf8");
  process.stdout.write("WROTE_A: alpha\\n");
  process.exit(0);
}
if (cmd === "write-b") {
  fs.writeFileSync("out-b.json", JSON.stringify({ cmd: "write-b", value: 2 }) + "\\n", "utf8");
  process.stdout.write("WROTE_B: beta\\n");
  process.exit(0);
}
if (cmd === "write-c") {
  fs.writeFileSync("out-c.txt", "gamma content\\n", "utf8");
  process.stdout.write("WROTE_C: gamma\\n");
  process.exit(0);
}
if (cmd === "write-d") {
  fs.writeFileSync("out-d.txt", "delta content\\n", "utf8");
  process.stdout.write("WROTE_D: delta\\n");
  process.exit(0);
}
if (cmd === "write-e") {
  fs.writeFileSync("out-e.txt", ${JSON.stringify(holdoutFileSecret + "\n")}, "utf8");
  process.stdout.write(${JSON.stringify("WROTE_E: " + holdoutStdoutSecret + "\n")});
  process.exit(0);
}
process.stderr.write(${JSON.stringify("Error: " + holdoutErrSecret + "\n")});
process.exit(2);
`;

  const stubCliSource = `process.stdout.write("CONSTANT_STUB_OUTPUT\\n");
process.exit(0);
`;

  const mutatedCliSource = refCliSource.replace(
    'fs.writeFileSync("out-a.txt", "alpha line 1\\nalpha line 2\\n", "utf8");',
    'fs.writeFileSync("out-a.txt", "MUTATED_CONTENT\\n", "utf8");'
  );
  assert.notEqual(mutatedCliSource, refCliSource, "mutated-cli must differ on write-a file output");

  const refCli = path.join(fixturesDir, "ref-cli.mjs");
  const stubCli = path.join(fixturesDir, "stub-cli.mjs");
  const mutatedCli = path.join(fixturesDir, "mutated-cli.mjs");
  const fixedCli = path.join(fixturesDir, "fixed-cli.mjs");
  const commandsFile = path.join(fixturesDir, "commands.txt");

  fs.writeFileSync(refCli, refCliSource, "utf8");
  fs.writeFileSync(stubCli, stubCliSource, "utf8");
  fs.writeFileSync(mutatedCli, mutatedCliSource, "utf8");
  fs.writeFileSync(fixedCli, refCliSource, "utf8");
  fs.writeFileSync(commandsFile, ["write-a", "write-b", "write-c", "write-d", "write-e"].join("\n") + "\n", "utf8");

  try {
    const ingestRes = await runCliAsync(
      [
        "ingest",
        "--source",
        `${quote(process.execPath)} ${quote(refCli)}`,
        "--from-commands",
        commandsFile,
        "--fs-diff"
      ],
      { cwd: workspace, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);

    const contractPath = path.join(workspace, ".vibecode", "contract.json");
    const specPath = path.join(workspace, ".vibecode", "SPEC.md");
    assert.ok(fs.existsSync(contractPath), "contract.json must exist");
    assert.ok(fs.existsSync(specPath), "SPEC.md must exist");

    assertNoHoldoutsInWorkspace(workspace);
    const vaultHoldouts = readVaultHoldouts(vaultDir);
    assert.ok(vaultHoldouts.length >= 1, `expected >= 1 holdout in vault, got ${vaultHoldouts.length}`);

    const specText = fs.readFileSync(specPath, "utf8");
    assert.equal(specText.includes(".vibecode/holdouts.json"), false, "SPEC.md must not mention .vibecode/holdouts.json");
    assertNoSecrets("CLI SPEC.md", specText, forbiddenSecrets);
    assertNoSecrets("CLI contract.json", fs.readFileSync(contractPath, "utf8"), forbiddenSecrets);
    assertNoSecrets("CLI ingest stdout", ingestRes.stdout, forbiddenSecrets);

    // Verify stub-cli.mjs -> STUB_CONSTANT_OUTPUT anti-cheat rejection
    const stubRes = await runCliAsync(
      ["verify", "--target", `${quote(process.execPath)} ${quote(stubCli)}`],
      { cwd: workspace, env }
    );
    assert.equal(stubRes.status, 1, stubRes.stdout + stubRes.stderr);
    const stubReport = JSON.parse(stubRes.stdout) as ParityReport;
    assert.equal(stubReport.gate.passed, false);
    assert.equal(stubReport.antiCheat?.status, "suspected");
    assert.ok(
      stubReport.antiCheat?.reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")),
      `expected STUB_CONSTANT_OUTPUT in ${JSON.stringify(stubReport.antiCheat)}`
    );
    const stubHoldoutFails = stubReport.results.filter((r) => r.metrics?.redacted === true);
    assert.ok(stubHoldoutFails.length >= 1, "expected redacted holdout failures on stub-cli");
    for (const h of stubHoldoutFails) {
      assert.equal(h.repro, undefined, `redacted holdout ${h.id} must not expose repro`);
    }
    assertNoSecrets("stub verify stdout", stubRes.stdout, forbiddenSecrets);
    assertNoSecrets(
      "stub last-report.json",
      fs.readFileSync(path.join(workspace, ".vibecode", "last-report.json"), "utf8"),
      forbiddenSecrets
    );

    // Verify mutated-cli.mjs -> write-a fails with diff.fsEffects line diff + repro, holdouts stay redacted
    const mutatedRes = await runCliAsync(
      ["verify", "--target", `${quote(process.execPath)} ${quote(mutatedCli)}`],
      { cwd: workspace, env }
    );
    assert.equal(mutatedRes.status, 1, mutatedRes.stdout + mutatedRes.stderr);
    const mutatedReport = JSON.parse(mutatedRes.stdout) as ParityReport;
    assert.equal(mutatedReport.gate.passed, false);

    const writeAFail = mutatedReport.results.find((r) => r.id === "inv-cli-write-a");
    assert.ok(writeAFail, "expected inv-cli-write-a result");
    assert.equal(writeAFail.status, "fail");
    assert.notEqual(writeAFail.metrics?.redacted, true);
    assert.equal(typeof writeAFail.repro, "string");
    assert.ok(writeAFail.repro && writeAFail.repro.includes("--invariant inv-cli-write-a"));

    const fsDiffs = writeAFail.diff?.fsEffects as Array<Record<string, unknown>> | undefined;
    assert.ok(Array.isArray(fsDiffs) && fsDiffs.length >= 1, "expected diff.fsEffects array on write-a failure");
    const outADiff = fsDiffs.find((entry) => entry.path === "out-a.txt");
    assert.ok(outADiff, `expected out-a.txt diff in ${JSON.stringify(fsDiffs)}`);
    assert.equal(outADiff.kind, "content");
    assert.equal(typeof outADiff.unified, "string");
    assert.ok(String(outADiff.unified).includes("MUTATED_CONTENT"));
    assert.ok(String(outADiff.unified).includes("alpha line 1"));
    const lineDiffObj = outADiff.diff as { identical?: boolean } | undefined;
    assert.equal(lineDiffObj?.identical, false);

    for (const h of mutatedReport.results.filter((r) => r.metrics?.redacted === true)) {
      assert.equal(h.repro, undefined, `redacted holdout ${h.id} must not expose repro`);
    }
    assertNoSecrets("mutated verify stdout", mutatedRes.stdout, forbiddenSecrets);
    assertNoSecrets(
      "mutated last-report.json",
      fs.readFileSync(path.join(workspace, ".vibecode", "last-report.json"), "utf8"),
      forbiddenSecrets
    );

    // Verify fixed-cli.mjs -> passes cleanly
    const fixedRes = await runCliAsync(
      ["verify", "--target", `${quote(process.execPath)} ${quote(fixedCli)}`],
      { cwd: workspace, env }
    );
    assert.equal(fixedRes.status, 0, fixedRes.stdout + fixedRes.stderr);
    const fixedReport = JSON.parse(fixedRes.stdout) as ParityReport;
    assert.equal(fixedReport.gate.passed, true);
    assert.equal(fixedReport.antiCheat?.status, "clean");
  } finally {
    try {
      fs.rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows AV/indexer transient EPERM on os.tmpdir cleanup
    }
  }
});

async function startAuthLoopbackServer({ failItems }: { failItems: boolean }): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || "";
    const apiKeyHeader = req.headers["x-api-key"] || "";
    if (authHeader !== "Bearer super-secret-token-999" || apiKeyHeader !== "api-secret-key-888") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (reqPath === "/dashboard") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Operations Dashboard</title></head>" +
          "<body><header><nav>Main Nav</nav></header><main><h1>Dashboard Overview</h1></main></body></html>"
      );
      return;
    }
    if (reqPath === "/api/profile") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ user: "alice", role: "admin" }));
      return;
    }
    if (reqPath === "/api/items") {
      if (failItems) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "items_unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: 1, name: "widget" }], total: 1 }));
      return;
    }
    if (reqPath === "/api/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ activeUsers: 42, uptime: 99.9 }));
      return;
    }
    if (reqPath === "/api/settings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ theme: "dark", notifications: true }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, baseUrl };
}

test("WS-3B Test 3: authenticated loopback SPA/API via real CLI --from-har --header", async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-e2e-har-"));
  const workspace = path.join(rootTmp, "workspace");
  const fixturesDir = path.join(rootTmp, "fixtures");
  const vaultDir = path.join(rootTmp, "isolated-vault-secret-har");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const env: Record<string, string | undefined> = {
    ...process.env,
    VIBECODE_VAULT_DIR: vaultDir
  };

  const authTokenSecret = "super-secret-token-999";
  const cookieSecret = "cookie-secret-777";
  const apiKeySecret = "api-secret-key-888";
  const forbidden = [authTokenSecret, cookieSecret, apiKeySecret, vaultDir, path.basename(vaultDir)];

  const fixed = await startAuthLoopbackServer({ failItems: false });
  const broken = await startAuthLoopbackServer({ failItems: true });

  try {
    const authHeaders = [
      { name: "Authorization", value: `Bearer ${authTokenSecret}` },
      { name: "Cookie", value: `session=${cookieSecret}` },
      { name: "X-Api-Key", value: apiKeySecret },
      { name: "X-Client-App", value: "reliability-e2e" }
    ];

    const harPath = path.join(fixturesDir, "session.har");
    const harDoc = {
      log: {
        version: "1.2",
        entries: [
          {
            request: { method: "GET", url: `${fixed.baseUrl}/app.js`, headers: authHeaders },
            response: { status: 200, content: { mimeType: "application/javascript", text: "console.log('app');" } }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/styles.css`, headers: authHeaders },
            response: { status: 200, content: { mimeType: "text/css", text: "body { color: #111; }" } }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/logo.png`, headers: authHeaders },
            response: { status: 200, content: { mimeType: "image/png", text: "" } }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/dashboard`, headers: authHeaders },
            response: {
              status: 200,
              content: {
                mimeType: "text/html; charset=utf-8",
                text:
                  "<!doctype html><html><head><title>Operations Dashboard</title></head>" +
                  "<body><header><nav>Main Nav</nav></header><main><h1>Dashboard Overview</h1></main></body></html>"
              }
            }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/api/profile`, headers: authHeaders },
            response: {
              status: 200,
              content: { mimeType: "application/json", text: JSON.stringify({ user: "alice", role: "admin" }) }
            }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/api/items`, headers: authHeaders },
            response: {
              status: 200,
              content: {
                mimeType: "application/json",
                text: JSON.stringify({ items: [{ id: 1, name: "widget" }], total: 1 })
              }
            }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/api/stats`, headers: authHeaders },
            response: {
              status: 200,
              content: { mimeType: "application/json", text: JSON.stringify({ activeUsers: 42, uptime: 99.9 }) }
            }
          },
          {
            request: { method: "GET", url: `${fixed.baseUrl}/api/settings`, headers: authHeaders },
            response: {
              status: 200,
              content: { mimeType: "application/json", text: JSON.stringify({ theme: "dark", notifications: true }) }
            }
          }
        ]
      }
    };
    fs.writeFileSync(harPath, JSON.stringify(harDoc, null, 2), "utf8");

    const ingestRes = await runCliAsync(
      [
        "ingest",
        "--from-har",
        harPath,
        "--header",
        `Authorization: Bearer ${authTokenSecret}`,
        "--header",
        `X-Api-Key: ${apiKeySecret}`
      ],
      { cwd: workspace, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);

    const contractPath = path.join(workspace, ".vibecode", "contract.json");
    const specPath = path.join(workspace, ".vibecode", "SPEC.md");
    assert.ok(fs.existsSync(contractPath), "contract.json must exist");
    assert.ok(fs.existsSync(specPath), "SPEC.md must exist");

    assertNoHoldoutsInWorkspace(workspace);
    const vaultHoldouts = readVaultHoldouts(vaultDir);
    assert.ok(vaultHoldouts.length >= 1, "expected at least 1 holdout stored in vault");

    const contractText = fs.readFileSync(contractPath, "utf8");
    const specText = fs.readFileSync(specPath, "utf8");
    const parsedContract = JSON.parse(contractText) as ContractV02;
    assert.equal(parsedContract.invariants.length + vaultHoldouts.length, 5, "static assets must be filtered out");

    for (const staticAsset of ["/app.js", "/styles.css", "/logo.png"]) {
      assert.equal(contractText.includes(staticAsset), false, `static asset ${staticAsset} must be filtered`);
      assert.equal(specText.includes(staticAsset), false, `static asset ${staticAsset} must not appear in SPEC.md`);
      assert.equal(
        JSON.stringify(vaultHoldouts).includes(staticAsset),
        false,
        `static asset ${staticAsset} must not appear in vault holdouts`
      );
    }

    assertNoSecrets("HAR SPEC.md", specText, forbidden);
    assertNoSecrets("HAR contract.json", contractText, forbidden);
    assertNoSecrets("HAR ingest stdout", ingestRes.stdout, forbidden);

    // Verify brokenServer -> HTTP 500 on /api/items fails, no secret leakage anywhere
    const brokenRes = await runCliAsync(
      [
        "verify",
        "--target",
        broken.baseUrl,
        "--header",
        `Authorization: Bearer ${authTokenSecret}`,
        "--header",
        `X-Api-Key: ${apiKeySecret}`
      ],
      { cwd: workspace, env }
    );
    assert.equal(brokenRes.status, 1, brokenRes.stdout + brokenRes.stderr);
    const brokenReport = JSON.parse(brokenRes.stdout) as ParityReport;
    assert.equal(brokenReport.gate.passed, false);

    const itemsFail = brokenReport.results.find((r) => r.id === "inv-har-get-api-items");
    assert.ok(itemsFail, "expected /api/items invariant result");
    assert.equal(itemsFail.status, "fail");
    assert.equal(typeof itemsFail.repro, "string");
    assertNoSecrets("HAR broken stdout", brokenRes.stdout, forbidden);
    assertNoSecrets(
      "HAR broken last-report.json",
      fs.readFileSync(path.join(workspace, ".vibecode", "last-report.json"), "utf8"),
      forbidden
    );
    for (const r of brokenReport.results) {
      if (typeof r.repro === "string") {
        assertNoSecrets(`HAR repro (${r.id})`, r.repro, forbidden);
      }
    }

    // Verify fixedServer -> passes cleanly with auth headers
    const fixedRes = await runCliAsync(
      [
        "verify",
        "--target",
        fixed.baseUrl,
        "--header",
        `Authorization: Bearer ${authTokenSecret}`,
        "--header",
        `X-Api-Key: ${apiKeySecret}`
      ],
      { cwd: workspace, env }
    );
    assert.equal(fixedRes.status, 0, fixedRes.stdout + fixedRes.stderr);
    const fixedReport = JSON.parse(fixedRes.stdout) as ParityReport;
    assert.equal(fixedReport.gate.passed, true);
    assert.equal(fixedReport.antiCheat?.status, "clean");
    assertNoSecrets("HAR fixed stdout", fixedRes.stdout, forbidden);
    assertNoSecrets(
      "HAR fixed last-report.json",
      fs.readFileSync(path.join(workspace, ".vibecode", "last-report.json"), "utf8"),
      forbidden
    );
  } finally {
    await Promise.all([closeServer(fixed.server), closeServer(broken.server)]);
    try {
      fs.rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows AV/indexer transient EPERM on os.tmpdir cleanup
    }
  }
});
