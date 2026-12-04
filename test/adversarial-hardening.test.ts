import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { PNG_SIG, crc32, decodePng, encodePng, readImageDimensions } from "../dist/core/png.js";
import { decodeImage } from "../dist/core/visual.js";
import {
  resolveCommandForSandbox,
  runSandboxedCommand,
  takeFsSnapshot
} from "../dist/core/fs-snapshot.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "../dist/core/exec.js";
import { ingestFromCommands, ingestFromHar, isSensitiveQueryParam } from "../dist/ingestors/trace.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { readContract, readRawContract, writeContract } from "../dist/core/store.js";
import { writeSpecFile } from "../dist/core/spec-writer.js";
import { buildHtmlReport } from "../dist/core/html-report.js";
import type { RunHistoryEntry } from "../dist/core/html-report.js";
import { scoreReport } from "../dist/core/parity.js";
import { createMcpServer } from "../dist/mcp/server.js";
import type { ContractV02, Invariant, InvariantResult, SharpLike } from "../dist/core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function u32be(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function makeChunk(type: string, data: Buffer, overrideCrc?: number, overrideLen?: number): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = u32be(overrideLen ?? data.length);
  const crc = overrideCrc ?? crc32(Buffer.concat([typeBuf, data]));
  return Buffer.concat([lenBuf, typeBuf, data, u32be(crc)]);
}

function makeIhdr(
  width: number,
  height: number,
  bitDepth = 8,
  colorType = 6,
  compression = 0,
  filterMethod = 0,
  interlace = 0
): Buffer {
  const buf = Buffer.alloc(13);
  buf.writeUInt32BE(width >>> 0, 0);
  buf.writeUInt32BE(height >>> 0, 4);
  buf[8] = bitDepth;
  buf[9] = colorType;
  buf[10] = compression;
  buf[11] = filterMethod;
  buf[12] = interlace;
  return buf;
}

function assertVibecodeFormatError(fn: () => unknown, label: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT",
    `Expected VibecodeError(UNSUPPORTED_FORMAT) for ${label}`
  );
}

// ============================================================================
// 1. PNG & Visual Adversarial Fuzzing
// ============================================================================

test("adversarial PNG: truncated headers, zero dimensions, huge chunks/dims, corrupt CRC/zlib, and bombs throw clean VibecodeError", async () => {
  const tmpDir = makeTempDir("vibecode-fuzz-png-");
  try {
    // 1a. Truncated headers & empty buffer
    const truncatedSamples: Array<[string, Buffer]> = [
      ["empty", Buffer.alloc(0)],
      ["partial-sig-4b", PNG_SIG.subarray(0, 4)],
      ["sig-only-8b", Buffer.from(PNG_SIG)],
      ["sig-plus-partial-chunk-12b", Buffer.concat([PNG_SIG, Buffer.from([0, 0, 0, 13])])],
      ["truncated-ihdr-20b", Buffer.concat([PNG_SIG, u32be(13), Buffer.from("IHDR"), Buffer.alloc(4)])],
      ["short-ihdr-chunk-5b", Buffer.concat([PNG_SIG, makeChunk("IHDR", Buffer.alloc(5)), makeChunk("IEND", Buffer.alloc(0))])]
    ];

    for (const [label, buf] of truncatedSamples) {
      assert.equal(readImageDimensions(buf), null, `readImageDimensions should be null for ${label}`);
      assertVibecodeFormatError(() => decodePng(buf), label);
      const file = path.join(tmpDir, `${label}.png`);
      fs.writeFileSync(file, buf);
      await assert.rejects(
        () => decodeImage(file, { sharp: null }),
        (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT",
        `decodeImage should reject with UNSUPPORTED_FORMAT for ${label}`
      );
    }

    // 1b. Zero-width / zero-height IHDR (valid CRCs)
    const zeroDimSamples: Array<[string, Buffer]> = [
      ["zero-width", Buffer.concat([PNG_SIG, makeChunk("IHDR", makeIhdr(0, 16)), makeChunk("IDAT", zlib.deflateSync(Buffer.alloc(1))), makeChunk("IEND", Buffer.alloc(0))])],
      ["zero-height", Buffer.concat([PNG_SIG, makeChunk("IHDR", makeIhdr(16, 0)), makeChunk("IDAT", zlib.deflateSync(Buffer.alloc(1))), makeChunk("IEND", Buffer.alloc(0))])],
      ["zero-both", Buffer.concat([PNG_SIG, makeChunk("IHDR", makeIhdr(0, 0)), makeChunk("IEND", Buffer.alloc(0))])]
    ];
    for (const [label, buf] of zeroDimSamples) {
      assert.equal(readImageDimensions(buf), null, `readImageDimensions should reject zero dim for ${label}`);
      assertVibecodeFormatError(() => decodePng(buf), label);
    }

    // 1c. Absurdly huge chunk lengths (must not allocate or hang)
    const hugeChunkSamples: Array<[string, Buffer]> = [
      ["chunk-len-0xffffffff", Buffer.concat([PNG_SIG, u32be(0xffffffff), Buffer.from("IHDR"), Buffer.alloc(17)])],
      ["chunk-len-0x7fffffff", Buffer.concat([PNG_SIG, u32be(0x7fffffff), Buffer.from("IHDR"), Buffer.alloc(17)])],
      ["chunk-len-16mb-truncated", Buffer.concat([PNG_SIG, u32be(16 * 1024 * 1024), Buffer.from("IDAT"), Buffer.alloc(32)])]
    ];
    for (const [label, buf] of hugeChunkSamples) {
      assertVibecodeFormatError(() => decodePng(buf), label);
    }

    // 1d. Absurdly huge IHDR dimensions (must reject before inflate/allocation)
    const hugeDimPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", makeIhdr(100_000, 100_000)),
      makeChunk("IDAT", zlib.deflateSync(Buffer.alloc(16))),
      makeChunk("IEND", Buffer.alloc(0))
    ]);
    assertVibecodeFormatError(() => decodePng(hugeDimPng), "huge-ihdr-dimensions");

    // 1e. Zlib decompression bomb (1x1 PNG claiming 5 bytes raw, IDAT inflates to 4 MB of zeros)
    const bombDeflated = zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024), { level: 9 });
    const zlibBombPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", makeIhdr(1, 1)),
      makeChunk("IDAT", bombDeflated),
      makeChunk("IEND", Buffer.alloc(0))
    ]);
    assertVibecodeFormatError(() => decodePng(zlibBombPng), "zlib-decompression-bomb");

    // 1f. Corrupt CRC (single bit flip in IHDR CRC and IDAT CRC of a valid PNG)
    const validPng = encodePng({ width: 2, height: 2, data: new Uint8Array(2 * 2 * 4).fill(128) });
    const badIhdrCrc = Buffer.from(validPng);
    // IHDR starts at 8: 4(len) + 4(type) + 13(data) = 21 -> CRC at bytes 29..32
    badIhdrCrc[32] ^= 0x01;
    assertVibecodeFormatError(() => decodePng(badIhdrCrc), "corrupt-ihdr-crc");

    const badIdatCrc = Buffer.from(validPng);
    const idatLen = badIdatCrc.readUInt32BE(33);
    const idatCrcOff = 33 + 8 + idatLen;
    badIdatCrc[idatCrcOff] ^= 0xff;
    assertVibecodeFormatError(() => decodePng(badIdatCrc), "corrupt-idat-crc");

    // 1g. Corrupt zlib stream inside valid-CRC IDAT chunk
    const corruptZlibPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", makeIhdr(2, 2)),
      makeChunk("IDAT", Buffer.from([0x78, 0x9c, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])),
      makeChunk("IEND", Buffer.alloc(0))
    ]);
    assertVibecodeFormatError(() => decodePng(corruptZlibPng), "corrupt-zlib-stream");

    // 1h. Missing IDAT & unsupported filter byte
    const missingIdatPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", makeIhdr(2, 2)),
      makeChunk("IEND", Buffer.alloc(0))
    ]);
    assertVibecodeFormatError(() => decodePng(missingIdatPng), "missing-idat");

    const badFilterRaw = Buffer.alloc((2 * 4 + 1) * 2);
    badFilterRaw[0] = 99;
    const badFilterPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", makeIhdr(2, 2)),
      makeChunk("IDAT", zlib.deflateSync(badFilterRaw)),
      makeChunk("IEND", Buffer.alloc(0))
    ]);
    assertVibecodeFormatError(() => decodePng(badFilterPng), "unsupported-filter-type");

    // 1i. Non-PNG bytes disguised as .png (both sharp: null and throwing sharp mock)
    const disguisedSamples: Array<[string, Buffer]> = [
      ["plain-text", Buffer.from("<html><body>not a png</body></html>", "utf8")],
      ["random-bytes", Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99])],
      ["corrupt-jpeg-as-png", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02])]
    ];
    const throwingSharp = ((_buf: Buffer) => ({
      ensureAlpha() {
        return {
          raw() {
            return {
              async toBuffer() {
                throw new Error("Input buffer contains unsupported image format");
              }
            };
          }
        };
      }
    })) as unknown as SharpLike;

    for (const [label, buf] of disguisedSamples) {
      assertVibecodeFormatError(() => decodePng(buf), `disguised-${label}`);
      const fakePngPath = path.join(tmpDir, `${label}.png`);
      fs.writeFileSync(fakePngPath, buf);
      await assert.rejects(
        () => decodeImage(fakePngPath, { sharp: null }),
        (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT",
        `decodeImage(sharp: null) should reject disguised ${label}`
      );
      await assert.rejects(
        () => decodeImage(fakePngPath, { sharp: throwingSharp }),
        (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT",
        `decodeImage(sharp) should wrap native sharp error into VibecodeError for ${label}`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. HAR & Trace Adversarial Fuzzing (Malformed + Massive + Zero Secret Leaks)
// ============================================================================

test("adversarial HAR & trace: malformed JSON, missing fields, massive payloads, and zero secret leaks in contract & SPEC.md", async () => {
  const tmpDir = makeTempDir("vibecode-fuzz-har-");
  const vaultDir = makeTempDir("vibecode-fuzz-vault-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    // 2a. Malformed JSON / bad shapes
    const malformedCases: Array<[string, string]> = [
      ["truncated.har", '{"log":{"entries":[{'],
      ["not-json.har", "this is not json at all"],
      ["null.har", "null"],
      ["array.har", "[]"],
      ["no-log.har", JSON.stringify({ version: "1.2" })],
      ["bad-entries.har", JSON.stringify({ log: { entries: "not-an-array" } })]
    ];
    for (const [name, content] of malformedCases) {
      fs.writeFileSync(path.join(tmpDir, name), content, "utf8");
      await assert.rejects(
        () => ingestFromHar({ fromHar: name, cwd: tmpDir }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `Expected CONTRACT_INVALID for ${name}`
      );
    }

    // Also test fromCommands edge cases (empty / comment-only / directory)
    fs.writeFileSync(path.join(tmpDir, "empty-cmds.txt"), "# only comments\n   \n# nothing\n", "utf8");
    await assert.rejects(
      () => ingestFromCommands({ fromCommands: "empty-cmds.txt", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestFromCommands({ fromCommands: ".", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // 2b. Missing request/response, invalid URLs, massive payloads, deep JSON, and secret headers + query tokens
    const secrets = [
      "SECRET_BEARER_HEADER_9911",
      "SECRET_COOKIE_VAL_9912",
      "SECRET_SET_COOKIE_9913",
      "SECRET_X_API_KEY_9914",
      "SECRET_X_AUTH_TOKEN_9915",
      "SECRET_PROXY_AUTH_9916",
      "SECRET_QUERY_TOKEN_9917",
      "SECRET_ACCESS_TOKEN_9918",
      "SECRET_REFRESH_TOKEN_9919",
      "SECRET_API_KEY_PARAM_9920",
      "SECRET_PASSWORD_PARAM_9921",
      "SECRET_JWT_PARAM_9922",
      "SECRET_SESSION_ID_9923",
      "SECRET_BASIC_AUTH_PASS_9924",
      "SECRET_QUERYSTRING_FALLBACK_9925"
    ];

    // Deeply nested JSON (depth 40) + wide object (300 keys)
    let deepObj: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 40; i++) deepObj = { nested: deepObj };
    const wideObj: Record<string, number> = {};
    for (let i = 0; i < 300; i++) wideObj[`k${i}`] = i;

    const massiveBody = JSON.stringify({ blob: "A".repeat(250_000) });
    const massiveHtml = `<html><head><title>Big Page</title></head><body><h1>Hero</h1><p>${"X".repeat(250_000)}</p></body></html>`;

    const hostileHar = {
      log: {
        version: "1.2",
        entries: [
          null,
          42,
          "bad-entry",
          {},
          { request: null },
          { request: { method: "GET", url: "not-a-valid-url" } },
          { request: { method: "GET", url: "javascript:alert(1)" } },
          { request: { method: "GET", url: "file:///etc/passwd" } },
          // Entry without response object at all (must default cleanly to status 200)
          {
            request: {
              method: "GET",
              url: `https://admin:${secrets[13]}@api.example.com/no-response?token=${secrets[6]}&page=2`
            }
          },
          // HTML web_route with ALL secret headers + query tokens + safe param tab=overview
          {
            request: {
              method: "GET",
              url: `https://app.example.com/profile?token=${secrets[6]}&access_token=${secrets[7]}&refresh_token=${secrets[8]}&tab=overview`,
              headers: [
                { name: "Authorization", value: `Bearer ${secrets[0]}` },
                { name: "COOKIE", value: `sid=${secrets[1]}` },
                { name: "Set-Cookie", value: `sid=${secrets[2]}` },
                { name: "x-api-key", value: secrets[3] },
                { name: "X-Auth-Token", value: secrets[4] },
                { name: "Proxy-Authorization", value: `Basic ${secrets[5]}` },
                { name: "X-Safe-Header", value: "keep-me" }
              ]
            },
            response: {
              status: 200,
              headers: [{ name: "Set-Cookie", value: `resp=${secrets[2]}` }],
              content: {
                mimeType: "text/html; charset=utf-8",
                text: "<html><head><title>Profile</title></head><body><main><h1>User</h1></main></body></html>"
              }
            }
          },
          // API endpoint with query tokens + queryString fallback + deep/wide response
          {
            request: {
              method: "POST",
              url: `https://app.example.com/api/search?api_key=${secrets[9]}&password=${secrets[10]}&jwt=${secrets[11]}&session_id=${secrets[12]}&limit=25`,
              headers: [
                { name: "AUTHORIZATION", value: `Bearer ${secrets[0]}` },
                { name: "X-Api-Key", value: secrets[3] }
              ],
              postData: { text: JSON.stringify({ q: "hello" }) }
            },
            response: {
              status: 200,
              content: {
                mimeType: "application/json",
                text: JSON.stringify({ deep: deepObj, wide: wideObj })
              }
            }
          },
          // Entry using HAR queryString array (no URL search) with sensitive param
          {
            request: {
              method: "GET",
              url: "https://app.example.com/api/qs-fallback",
              queryString: [
                { name: "access_token", value: secrets[14] },
                { name: "sort", value: "asc" }
              ]
            },
            response: {
              status: 200,
              content: { mimeType: "application/json", text: JSON.stringify({ ok: true }) }
            }
          },
          // Entry with massive request & massive response JSON payloads
          {
            request: {
              method: "PUT",
              url: "https://app.example.com/api/upload",
              postData: { text: massiveBody }
            },
            response: {
              status: 202,
              content: { mimeType: "application/json", text: massiveBody }
            }
          },
          // Entry with massive HTML response
          {
            request: {
              method: "GET",
              url: "https://app.example.com/big-page"
            },
            response: {
              status: 200,
              content: { mimeType: "text/html", text: massiveHtml }
            }
          }
        ]
      }
    };

    const harPath = path.join(tmpDir, "hostile.har");
    fs.writeFileSync(harPath, JSON.stringify(hostileHar), "utf8");

    const ing = await ingestFromHar({ fromHar: "hostile.har", cwd: tmpDir });
    assert.ok(ing.invariants.length >= 5, `expected >= 5 invariants, got ${ing.invariants.length}`);
    assert.ok(
      ing.warnings.some((w) => /oversized HAR/i.test(w.message)),
      "expected warning about oversized HAR payload"
    );

    // Non-sensitive query params must be preserved
    const profileInv = ing.invariants.find((i) => i.type === "web_route" && String(i.input.path).startsWith("/profile"));
    assert.ok(profileInv, "expected /profile web_route invariant");
    assert.equal(profileInv.input.path, "/profile?tab=overview");
    assert.deepEqual(profileInv.input.headers, { "X-Safe-Header": "keep-me" });

    const searchInv = ing.invariants.find((i) => i.input.path === "/api/search");
    assert.ok(searchInv, "expected /api/search invariant");
    assert.deepEqual(searchInv.input.query, { limit: "25" });

    const qsInv = ing.invariants.find((i) => i.input.path === "/api/qs-fallback");
    assert.ok(qsInv, "expected /api/qs-fallback invariant");
    assert.deepEqual(qsInv.input.query, { sort: "asc" });

    // Oversized upload body omitted cleanly
    const uploadInv = ing.invariants.find((i) => i.input.path === "/api/upload");
    assert.ok(uploadInv, "expected /api/upload invariant");
    assert.equal(uploadInv.input.body, undefined);
    assert.equal(uploadInv.expected.jsonSubset, undefined);
    assert.equal(uploadInv.expected.status, 202);

    // Build full contract, write to disk, and generate SPEC.md
    const contract: ContractV02 = makeDefaultContract({
      name: "har-fuzz-target",
      domain: ing.domain,
      source: String(ing.sources[0]?.ref || "https://app.example.com")
    });
    contract.target.domains = [...new Set(ing.invariants.map((i) => i.domain))];
    contract.target.sources = ing.sources;
    contract.invariants = ing.invariants;

    const validation = validateContract(contract);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));

    writeContract(contract, tmpDir);
    const publicContract = readContract(tmpDir);
    const rawContract = readRawContract(tmpDir);
    const specOut = writeSpecFile(tmpDir, { contract: publicContract });
    const specText = fs.readFileSync(specOut, "utf8");

    const serializedTargets: Array<[string, string]> = [
      ["ingestResult", JSON.stringify(ing)],
      ["publicContract", JSON.stringify(publicContract)],
      ["rawContract", JSON.stringify(rawContract)],
      ["SPEC.md", specText]
    ];

    for (const [targetName, haystack] of serializedTargets) {
      for (const secret of secrets) {
        assert.equal(
          haystack.includes(secret),
          false,
          `Secret "${secret}" leaked in ${targetName}!`
        );
      }
    }

    // Verify helper directly
    assert.equal(isSensitiveQueryParam("token"), true);
    assert.equal(isSensitiveQueryParam("access_token"), true);
    assert.equal(isSensitiveQueryParam("X-Api-Key"), true);
    assert.equal(isSensitiveQueryParam("page"), false);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Sandbox, Windows DEP0190, Unicode/Spaces/ANSI/CRLF, and NUL-byte Fuzzing
// ============================================================================

test("adversarial sandbox: .cmd shim has zero DEP0190 under --throw-deprecation, handles spaces, Unicode, ANSI, CRLF, and NUL bytes", async () => {
  const baseDir = makeTempDir("vibecode-fuzz-sbx-");
  const spacedDir = path.join(baseDir, "dir with spaces 🚀");
  fs.mkdirSync(spacedDir, { recursive: true });
  try {
    // 3a. Cross-platform check of buildWindowsCmdSpawn & isWindowsCmdShim
    assert.equal(isWindowsCmdShim("C:\\tools\\my tool.cmd", "win32"), true);
    assert.equal(isWindowsCmdShim("C:\\tools\\script.BAT", "win32"), true);
    assert.equal(isWindowsCmdShim("script.cmd", "linux"), false);
    const spec = buildWindowsCmdSpawn("C:\\dir with spaces\\shim.cmd", ["hello world", "a&b"], "cmd.exe");
    assert.equal(spec.command, "cmd.exe");
    assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(spec.windowsVerbatimArguments, true);

    // 3b. Windows .cmd shim via runSandboxedCommand (both direct & in a --throw-deprecation child Node process)
    if (process.platform === "win32") {
      const shimPath = path.join(spacedDir, "echo shim.cmd");
      fs.writeFileSync(
        shimPath,
        "@echo off\r\necho ARG1=%~1\r\necho ARG2=%~2\r\n",
        "utf8"
      );

      const directRes = await runSandboxedCommand(shimPath, ["hello world", "safe_token"], {
        cwd: spacedDir,
        timeoutMs: 10000
      });
      assert.equal(directRes.error, null, `direct .cmd spawn failed: ${directRes.stderr}`);
      assert.equal(directRes.exitCode, 0, directRes.stderr);
      assert.match(directRes.stdout, /ARG1=hello world/);
      assert.match(directRes.stdout, /ARG2=safe_token/);

      // Run in a dedicated Node subprocess with --throw-deprecation to guarantee zero DEP0190
      const fsSnapshotUrl = new URL("../dist/core/fs-snapshot.js", import.meta.url).href;
      const probeScript = [
        `import { runSandboxedCommand } from ${JSON.stringify(fsSnapshotUrl)};`,
        `const res = await runSandboxedCommand(${JSON.stringify(shimPath)}, ["arg one", "arg two"], { cwd: ${JSON.stringify(spacedDir)} });`,
        `if (res.exitCode !== 0 || res.error) { console.error(res); process.exit(1); }`,
        `console.log(res.stdout.trim());`
      ].join("\n");
      const sub = spawnSync(process.execPath, ["--throw-deprecation", "--input-type=module", "-e", probeScript], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000
      });
      assert.equal(sub.status, 0, `Subprocess with --throw-deprecation failed:\nstdout: ${sub.stdout}\nstderr: ${sub.stderr}`);
      assert.equal(sub.stderr.includes("DEP0190"), false, `Unexpected DEP0190 in stderr: ${sub.stderr}`);
      assert.match(sub.stdout, /ARG1=arg one/);
    }

    // 3c. Unicode, emoji, ANSI escape codes, and CRLF stdout/stderr preservation
    const unicodePayload = "Hello 🚀 日本語 العربية — \x1b[31mRED\x1b[0m\r\nLine2\r\n";
    const uniScript = path.join(spacedDir, "unicode-out.mjs");
    fs.writeFileSync(
      uniScript,
      `process.stdout.write(${JSON.stringify(unicodePayload)});\nprocess.stderr.write("ERR\\x1b[33mWARN\\x1b[0m\\r\\n");\n`,
      "utf8"
    );
    const uniRes = await runSandboxedCommand(process.execPath, [uniScript], {
      cwd: spacedDir,
      timeoutMs: 10000
    });
    assert.equal(uniRes.exitCode, 0, uniRes.stderr);
    assert.equal(uniRes.stdout, unicodePayload);
    assert.equal(uniRes.stderr, "ERR\x1b[33mWARN\x1b[0m\r\n");

    // 3d. Null-byte handling (must never throw uncaught exceptions)
    const nulTargetRes = await runSandboxedCommand("node\0evil", ["--version"], { cwd: spacedDir });
    assert.equal(nulTargetRes.exitCode, null);
    assert.ok(nulTargetRes.error instanceof Error, "expected Error object for NUL byte in target");

    const nulArgRes = await runSandboxedCommand(process.execPath, ["-e", "console.log(1)\0"], { cwd: spacedDir });
    assert.equal(nulArgRes.exitCode, null);
    assert.ok(nulArgRes.error instanceof Error, "expected Error object for NUL byte in arg");

    const nulCwdRes = await runSandboxedCommand(process.execPath, ["--version"], { cwd: `${spacedDir}\0bad` });
    assert.equal(nulCwdRes.exitCode, null);
    assert.ok(nulCwdRes.error instanceof Error, "expected Error object for NUL byte in cwd");

    assert.doesNotThrow(() => resolveCommandForSandbox(["./foo\0bar", "arg\0baz"], spacedDir));
    const nulSnap = takeFsSnapshot(`${spacedDir}\0bad`);
    assert.equal(nulSnap.size, 0);

    // 3e. takeFsSnapshot handles Unicode filenames and binary files with NUL bytes safely
    const binFile = path.join(spacedDir, "binary-日本語.bin");
    const txtFile = path.join(spacedDir, "text-🚀.txt");
    fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0xff]));
    fs.writeFileSync(txtFile, "hello 🚀\r\n", "utf8");
    const snap = takeFsSnapshot(spacedDir);
    const binEntry = snap.get("binary-日本語.bin");
    const txtEntry = snap.get("text-🚀.txt");
    assert.ok(binEntry, "expected Unicode binary file in snapshot");
    assert.equal(binEntry.preview, undefined, "binary file with NUL bytes must omit text preview");
    assert.equal(binEntry.size, 4);
    assert.ok(txtEntry, "expected Unicode text file in snapshot");
    assert.equal(txtEntry.preview, "hello 🚀\r\n");
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. HTML Report XSS & Script-Breakout Adversarial Fuzzing
// ============================================================================

test("adversarial HTML report: XSS payloads and U+2028/U+2029 are strictly escaped across every interpolated field", () => {
  const xssScript = "</script><script>alert(1)</script>";
  const xssImg = `<img src=x onerror=alert(1)>`;
  const xssAttr = `"><svg/onload=alert(2)>'`;
  const xssLineSep = "before\u2028middle\u2029after";
  const combined = `${xssScript} ${xssImg} ${xssAttr} ${xssLineSep}`;

  const inv: Invariant = {
    id: `inv-${xssScript}-${xssImg}`,
    domain: "cli",
    type: "command",
    severity: "hard",
    description: `Desc ${combined}`,
    tags: ["cli", "hard"],
    sourceId: "src-1",
    input: {
      args: ["--test"],
      headers: {
        "X-Custom": combined,
        Authorization: "Bearer SHOULD_BE_REDACTED_999"
      }
    },
    expected: { exitCode: 0 },
    tolerance: {}
  };

  const contract: ContractV02 = makeDefaultContract({
    name: `Target ${combined}`,
    domain: "cli",
    source: `node ./app.js ${xssImg}`
  });
  contract.invariants = [inv];
  contract.slices = [
    {
      id: `slice-${xssAttr}`,
      title: `Slice ${combined}`,
      invariantIds: [inv.id],
      status: "failed",
      lastScore: 0
    }
  ];

  const results: InvariantResult[] = [
    {
      id: inv.id,
      type: "command",
      severity: "hard",
      status: "fail",
      score: 0,
      durationMs: 25,
      failures: [`Failure ${combined}`],
      reason: `Reason ${combined}`,
      diagnostic: {
        code: "ASSERTION_FAILED",
        message: `Diag ${combined}`
      },
      metrics: {
        [`metric_${xssImg}`]: `val ${combined}`
      },
      diff: {
        goldenStdout: {
          unified: `--- expected\n+++ actual\n-safe\n+${combined}`
        },
        extra: { payload: combined }
      },
      repro: `node ./app.js ${combined}`
    }
  ];

  const report = scoreReport(contract, results, { strict: false });
  report.gate.reasons = [`Gate reason ${combined}`];

  const history: RunHistoryEntry[] = [
    {
      iteration: 1,
      timestamp: "2026-01-01T00:00:00Z",
      durationMs: 100,
      parity: 0,
      compositeScore: 0,
      hardPassed: 0,
      hardTotal: 1,
      gateStatus: `fail ${xssImg}`,
      failingInvariantIds: [inv.id]
    },
    {
      iteration: 2,
      timestamp: "2026-01-01T00:01:00Z",
      durationMs: 100,
      parity: 0.5,
      compositeScore: 0.5,
      hardPassed: 0,
      hardTotal: 1,
      gateStatus: `fail ${xssScript}`,
      failingInvariantIds: [inv.id]
    }
  ];

  const html = buildHtmlReport({ contract, report, history });

  // Exactly 2 legitimate <script tags exist: the JSON metadata tag and the inline report UI script.
  const scriptTagMatches = html.match(/<script\b/gi) || [];
  assert.equal(scriptTagMatches.length, 2, `Expected exactly 2 <script> tags, found ${scriptTagMatches.length}`);

  // Zero raw injected HTML/XSS tags anywhere in the document
  assert.equal(html.includes("<script>alert(1)</script>"), false, "Raw <script>alert(1)</script> found!");
  assert.equal(html.includes("</script><script>"), false, "Raw </script><script> breakout found!");
  assert.equal(html.includes("<img src=x onerror=alert(1)>"), false, "Raw <img> XSS tag found!");
  assert.equal(html.includes("<svg/onload=alert(2)>"), false, "Raw <svg> XSS tag found!");
  assert.equal(html.includes("SHOULD_BE_REDACTED_999"), false, "Secret header leaked in HTML report!");

  // Verify escaped entities are present
  assert.ok(html.includes("&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;"), "Expected HTML-escaped script payload");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "Expected HTML-escaped img payload");

  // Verify embedded JSON script block escapes <, >, &, U+2028, U+2029 and parses cleanly
  const metaMatch = /<script id="vibecode-report-meta" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(metaMatch, "Expected vibecode-report-meta script tag");
  const metaRaw = metaMatch[1];
  assert.equal(metaRaw.includes("<"), false, "Unescaped '<' inside JSON script tag");
  assert.equal(metaRaw.includes(">"), false, "Unescaped '>' inside JSON script tag");
  assert.equal(metaRaw.includes("\u2028"), false, "Raw U+2028 inside JSON script tag");
  assert.equal(metaRaw.includes("\u2029"), false, "Raw U+2029 inside JSON script tag");
  const parsedMeta = JSON.parse(metaRaw) as { target: string };
  assert.ok(parsedMeta.target.includes(xssScript), "JSON.parse should safely round-trip escaped target string");
});

// ============================================================================
// 5. MCP Stdio Adversarial Fuzzing
// ============================================================================

test("adversarial MCP stdio: malformed JSON, empty batch, batched/concurrent requests, and non-object params return clean JSON-RPC with zero stdout corruption", async () => {
  const tmpDir = makeTempDir("vibecode-fuzz-mcp-");
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    let stdoutText = "";
    stdout.on("data", (chunk: Buffer | string) => {
      stdoutText += String(chunk);
    });

    const server = createMcpServer({
      cwd: tmpDir,
      stdin,
      stdout,
      stderr,
      deps: {
        probeAdapters: async () => ({
          playwright: { available: false, installHint: "npm install playwright" },
          sharp: { available: false, installHint: "npm install sharp" },
          ffmpeg: { available: false, installHint: "install ffmpeg" },
          ffprobe: { available: false, installHint: "install ffprobe" }
        })
      }
    });
    server.start();

    const waitForLines = async (expectedCount: number, timeoutMs = 5000): Promise<unknown[]> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const lines = stdoutText.split("\n").filter((l) => l.length > 0);
        if (lines.length >= expectedCount) {
          return lines.map((line, idx) => {
            try {
              return JSON.parse(line);
            } catch (err: unknown) {
              throw new Error(`Corrupt stdout JSON on line ${idx + 1}: ${line} (${String(err)})`);
            }
          });
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for ${expectedCount} stdout JSON lines; got:\n${stdoutText}`);
    };

    // 1) Malformed JSON lines (3 errors: -32700)
    stdin.write("{broken json\n");
    stdin.write("not-json-at-all\r\n");
    stdin.write('{"jsonrpc":"2.0",}\n');

    // 2) Empty batch [] (-32600) + invalid primitive requests (-32600) + wrong jsonrpc version (-32600)
    stdin.write("[]\n");
    stdin.write("null\n");
    stdin.write("42\n");
    stdin.write('{"jsonrpc":"1.0","id":"v1","method":"ping"}\n');

    // 3) Batched request containing 2 requests + 1 notification -> 1 array response with 2 entries
    stdin.write(
      JSON.stringify([
        { jsonrpc: "2.0", id: "batch-1", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "batch-2", method: "tools/list" }
      ]) + "\n"
    );

    // 4) Notification-only batch -> produces 0 lines
    stdin.write(JSON.stringify([{ jsonrpc: "2.0", method: "notifications/cancelled" }]) + "\n");

    // 5) Non-object params & non-object arguments -> -32602 INVALID_PARAMS
    const badParamRequests = [
      { jsonrpc: "2.0", id: "p1", method: "tools/call", params: "string-params" },
      { jsonrpc: "2.0", id: "p2", method: "tools/call", params: ["array-params"] },
      { jsonrpc: "2.0", id: "p3", method: "tools/call", params: null },
      { jsonrpc: "2.0", id: "p4", method: "tools/call", params: 12345 },
      { jsonrpc: "2.0", id: "p5", method: "tools/call", params: { name: "vibecode_status", arguments: "not-obj" } },
      { jsonrpc: "2.0", id: "p6", method: "tools/call", params: { name: "vibecode_status", arguments: [1, 2] } },
      { jsonrpc: "2.0", id: "p7", method: "resources/read", params: "not-obj" },
      { jsonrpc: "2.0", id: "p8", method: "resources/read", params: ["not-obj"] }
    ];
    for (const req of badParamRequests) {
      stdin.write(JSON.stringify(req) + "\n");
    }

    // 6) Concurrent pipelined burst in a single chunk + split chunk boundary across writes
    const burst = [
      JSON.stringify({ jsonrpc: "2.0", id: "c1", method: "tools/call", params: { name: "vibecode_status", arguments: {} } }),
      "",
      "   ",
      JSON.stringify({ jsonrpc: "2.0", id: "c2", method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: "c3", method: "unknown/method" }),
      JSON.stringify({ jsonrpc: "2.0", id: "c4", method: "resources/list" })
    ].join("\r\n");
    // Split mid-JSON across two writes to test buffering
    const splitAt = Math.floor(burst.length / 2);
    stdin.write(burst.slice(0, splitAt));
    stdin.write(burst.slice(splitAt) + "\n");

    // Expected total stdout lines: 3 (parse) + 4 (invalid req) + 1 (batch array) + 8 (invalid params) + 4 (burst) = 20
    const responses = await waitForLines(20);
    assert.equal(responses.length, 20);

    type RpcMsg = { jsonrpc: string; id: string | number | null; result?: Record<string, unknown>; error?: { code: number; message: string } };

    // Verify 3 parse errors (-32700)
    for (let i = 0; i < 3; i++) {
      const r = responses[i] as RpcMsg;
      assert.equal(r.jsonrpc, "2.0");
      assert.equal(r.id, null);
      assert.equal(r.error?.code, -32700);
    }

    // Verify empty batch + primitives + bad jsonrpc (-32600)
    for (let i = 3; i < 7; i++) {
      const r = responses[i] as RpcMsg;
      assert.equal(r.jsonrpc, "2.0");
      assert.equal(r.error?.code, -32600);
    }
    assert.equal((responses[6] as RpcMsg).id, "v1");

    // Verify batch array response
    assert.ok(Array.isArray(responses[7]), "expected batched response array");
    const batchArr = responses[7] as RpcMsg[];
    assert.equal(batchArr.length, 2);
    assert.equal(batchArr[0].id, "batch-1");
    assert.deepEqual(batchArr[0].result, {});
    assert.equal(batchArr[1].id, "batch-2");
    assert.ok(Array.isArray(batchArr[1].result?.tools));

    // Verify 8 non-object params errors (-32602)
    for (let i = 0; i < 8; i++) {
      const r = responses[8 + i] as RpcMsg;
      assert.equal(r.id, `p${i + 1}`);
      assert.equal(r.error?.code, -32602, `expected -32602 for p${i + 1}, got ${JSON.stringify(r)}`);
    }

    // Verify 4 concurrent pipelined responses arrived cleanly in order
    const c1 = responses[16] as RpcMsg;
    const c2 = responses[17] as RpcMsg;
    const c3 = responses[18] as RpcMsg;
    const c4 = responses[19] as RpcMsg;
    assert.equal(c1.id, "c1");
    assert.equal((c1.result?.structuredContent as { ok?: boolean })?.ok, true);
    assert.equal(c2.id, "c2");
    assert.deepEqual(c2.result, {});
    assert.equal(c3.id, "c3");
    assert.equal(c3.error?.code, -32601);
    assert.equal(c4.id, "c4");
    assert.ok(Array.isArray(c4.result?.resources));

    stdin.end();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
