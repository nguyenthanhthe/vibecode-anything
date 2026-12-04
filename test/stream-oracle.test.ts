import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type net from "node:net";
import test from "node:test";

import {
  decodeWsFrames,
  encodeWsClientFrame,
  parseNdjsonText,
  parseSseText,
  verifyHttpStream,
  verifyInvariant,
  verifyWsProtocol
} from "../dist/oracles/stream.js";
import type { Invariant } from "../dist/core/types.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function makeInvariant(type: string, input: Record<string, unknown>, expected: Record<string, unknown> = {}): Invariant {
  return {
    id: `inv-${type}`,
    domain: "api",
    type: type as Invariant["type"],
    severity: "hard",
    description: `test ${type}`,
    tags: [],
    input,
    expected,
    tolerance: {}
  };
}

/** Encodes an unmasked server-to-client RFC 6455 frame for test servers. */
function encodeWsServerFrame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = data.length;
  let hdr: Buffer;
  if (len < 126) {
    hdr = Buffer.from([b0, len]);
  } else if (len <= 0xffff) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, data]);
}

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
  onUpgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(handler);
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  if (onUpgrade) server.on("upgrade", onUpgrade);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("parseSseText handles CRLF/CR/LF, BOM, comments, multi-line data, optional single space, id/retry, and EOF truncation", () => {
  const raw =
    "\uFEFF: heartbeat comment\r\n" +
    "event: delta\r\n" +
    "id: evt-1\r\n" +
    "retry: 2500\r\n" +
    "data: line 1\r\n" +
    "data:  line 2\r\n" +
    "\r\n" +
    "id: bad\0id\n" +
    "retry: nope\n" +
    "data:{\"ok\":true,\"n\":0}\n" +
    "\n" +
    "event: cr-only\rdata: null\r\r" +
    "event: partial\ndata: {\"cut\":1";

  const events = parseSseText(raw);
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], {
    event: "delta",
    data: "line 1\n line 2",
    id: "evt-1",
    retry: 2500
  });
  assert.deepEqual(events[1], {
    event: "message",
    data: '{"ok":true,"n":0}',
    json: { ok: true, n: 0 }
  });
  assert.deepEqual(events[2], {
    event: "cr-only",
    data: "null",
    json: null
  });
  assert.deepEqual(events[3], {
    event: "partial",
    data: '{"cut":1',
    truncated: true
  });

  // Single trailing newline without blank line is also detected as truncated
  const singleLf = parseSseText("data: hi\n");
  assert.equal(singleLf.length, 1);
  assert.equal(singleLf[0].truncated, true);
  assert.deepEqual(parseSseText(": only comments\n\n"), []);
});

test("parseNdjsonText parses CRLF/LF lines, skips blank lines, and tracks exact 1-based malformed line numbers", () => {
  const raw =
    '\uFEFF{"a":1}\r\n' +
    "\r\n" +
    "{broken_json_line_3}\n" +
    '{"a":2}\n' +
    '   \n' +
    '{"secret":"sk_live_ndjsonSecret123456"';

  const parsed = parseNdjsonText(raw);
  assert.deepEqual(parsed.items, [{ a: 1 }, { a: 2 }]);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.errors[0].line, 3);
  assert.equal(parsed.errors[1].line, 6);
  assert.ok(!parsed.errors[1].message.includes("sk_live_ndjsonSecret123456"));
});

test("encodeWsClientFrame and decodeWsFrames handle 7/16/64-bit lengths, masking, coalesced/partial buffers, and protocol guards", () => {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  // 7-bit text frame
  const f7 = encodeWsClientFrame(0x1, "hello", mask);
  assert.equal(f7[0], 0x81);
  assert.equal(f7[1], 0x85); // MASK=1, len=5
  // 16-bit frame (300 bytes)
  const payload16 = "A".repeat(300);
  const f16 = encodeWsClientFrame(0x1, payload16, mask);
  assert.equal(f16[1], 0x80 | 126);
  // 64-bit frame (70000 bytes)
  const payload64 = Buffer.alloc(70_000, 0x42);
  const f64 = encodeWsClientFrame(0x2, payload64, mask);
  assert.equal(f64[1], 0x80 | 127);

  // Coalesced + partial frame split across boundary
  const combined = Buffer.concat([f7, f16, f64.subarray(0, 100)]);
  const dec1 = decodeWsFrames(combined, 100_000);
  assert.equal(dec1.frames.length, 2);
  assert.equal(dec1.frames[0].payload.toString("utf8"), "hello");
  assert.equal(dec1.frames[0].masked, true);
  assert.equal(dec1.frames[1].payload.toString("utf8"), payload16);
  assert.equal(dec1.remainder.length, 100);

  const dec2 = decodeWsFrames(Buffer.concat([dec1.remainder, f64.subarray(100)]), 100_000);
  assert.equal(dec2.frames.length, 1);
  assert.equal(dec2.frames[0].payload.length, 70_000);
  assert.equal(dec2.remainder.length, 0);

  // Exceeds maxMessageBytes
  assert.throws(() => decodeWsFrames(f16, 128), /exceeds maxMessageBytes/);
  // Non-zero RSV bits rejected
  assert.throws(() => decodeWsFrames(Buffer.from([0xc1, 0x00])), /non-zero RSV/);
  // Fragmented control frame rejected
  assert.throws(() => decodeWsFrames(Buffer.from([0x09, 0x00])), /invalid control frame/);
});

test("verifyHttpStream SSE: full chunked parity passes; truncated terminal, incomplete EOF, and schema/order drift fail", async () => {
  await withHttpServer(
    (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/sse/ok") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Stream-Mode": "chunked" });
        const chunks = [
          ": server keepalive\r\n",
          "event: delta\r\nid: 1\r\ndata: {\"index\":0,",
          "\"text\":\"hel\"}\r\n\r\n",
          "event: delta\ndata: lineA\ndata: lineB\n\n",
          "event: done\ndata: [DONE]\n\n"
        ];
        let idx = 0;
        const sendNext = (): void => {
          if (idx >= chunks.length) { res.end(); return; }
          res.write(chunks[idx++]);
          setTimeout(sendNext, 10);
        };
        sendNext();
        return;
      }
      if (reqUrl.pathname === "/sse/truncated") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: delta\ndata: {"index":0,"text":"hel"}\n\n');
        res.end(); // drops final event: done [DONE]
        return;
      }
      if (reqUrl.pathname === "/sse/incomplete-eof") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: delta\ndata: {"index":0}\n\nevent: delta\ndata: {"index":1');
        res.end();
        return;
      }
      if (reqUrl.pathname === "/sse/drift") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: delta\ndata: {"index":"wrong-type","text":"oops"}\n\n');
        res.write("event: wrong_done\ndata: [DONE]\n\n");
        res.end();
        return;
      }
      if (reqUrl.pathname === "/sse/infinite") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        let n = 0;
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(iv); return; }
          res.write(`event: tick\ndata: {"n":${n++}}\n\n`);
        }, 10);
        res.on("close", () => clearInterval(iv));
        return;
      }
      if (reqUrl.pathname === "/sse/stall") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: delta\ndata: {"n":0}\n\n');
        // Intentionally never end to exercise AbortController timeout
        return;
      }
      if (reqUrl.pathname === "/sse/bom-split") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("\uFEFFda");
        setTimeout(() => {
          res.write('ta: {"ok":true}\n\n');
          res.end();
        }, 10);
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      // 1. Full parity pass
      const passRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse/ok", format: "auto", timeoutMs: 3000 },
          {
            status: 200,
            headers: { "content-type": "text/event-stream", "x-stream-mode": "chunked" },
            minEvents: 3,
            maxEvents: 3,
            maxDurationMs: 3000,
            orderedEvents: [
              {
                event: "delta",
                jsonSchema: {
                  type: "object",
                  required: ["index", "text"],
                  properties: { index: { type: "integer" }, text: { type: "string" } }
                },
                jsonSubset: { index: 0 },
                jsonPaths: [{ path: "$.text", equals: "hel" }]
              },
              { event: "delta", dataExact: "lineA\nlineB", dataContains: "lineB" },
              { event: "done", dataExact: "[DONE]" }
            ],
            terminalEvent: { event: "done", dataExact: "[DONE]" }
          }
        ),
        { target: baseUrl }
      );
      assert.equal(passRes.status, "pass", JSON.stringify(passRes));
      assert.equal(passRes.score, 1);
      assert.equal(passRes.metrics?.format, "sse");
      assert.equal(passRes.metrics?.eventCount, 3);
      assert.equal(typeof passRes.metrics?.candidateOutputHash, "string");

      // 2. Truncated SSE (drops final [DONE])
      const truncRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse/truncated", format: "sse" },
          {
            orderedEvents: [{ event: "delta" }, { event: "done", dataExact: "[DONE]" }],
            terminalEvent: { event: "done", dataExact: "[DONE]" }
          }
        ),
        { target: baseUrl }
      );
      assert.equal(truncRes.status, "fail");
      assert.ok(truncRes.failures?.some((f) => f.includes("stream truncated: missing expected terminal event")));
      assert.ok(truncRes.failures?.some((f) => f.includes("stream truncated: expected event[1]")));

      // 3. Incomplete EOF event without blank line
      const eofRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/sse/incomplete-eof", format: "sse" }, { forbidMalformedEvents: true }),
        { target: baseUrl }
      );
      assert.equal(eofRes.status, "fail");
      assert.ok(eofRes.failures?.some((f) => f.includes("stream truncated")));

      // 4. Schema and event-order drift
      const driftRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse/drift", format: "sse" },
          {
            orderedEvents: [
              { event: "delta", jsonSchema: { type: "object", properties: { index: { type: "integer" } } } },
              { event: "done", dataExact: "[DONE]" }
            ]
          }
        ),
        { target: baseUrl }
      );
      assert.equal(driftRes.status, "fail");
      assert.ok(driftRes.failures?.some((f) => f.includes("event[0].jsonSchema")));
      assert.ok(driftRes.failures?.some((f) => f.includes("event[1].event")));

      // 5. Infinite SSE stream capped cleanly by input.maxEvents (zero hang!)
      const capRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse/infinite", format: "sse", maxEvents: 2, timeoutMs: 2000 },
          {
            minEvents: 2,
            maxEvents: 2,
            orderedEvents: [{ event: "tick", jsonSubset: { n: 0 } }, { event: "tick", jsonSubset: { n: 1 } }]
          }
        ),
        { target: baseUrl }
      );
      assert.equal(capRes.status, "pass", JSON.stringify(capRes));
      assert.equal(capRes.metrics?.eventCount, 2);

      // 6. maxBytes enforcement on infinite stream
      const byteCapRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/sse/infinite", format: "sse", maxBytes: 40, timeoutMs: 2000 }, {}),
        { target: baseUrl }
      );
      assert.equal(byteCapRes.status, "fail");
      assert.ok(byteCapRes.failures?.some((f) => f.includes("maxBytes")));

      // 7. Stalled stream aborts cleanly on timeoutMs (zero hang!)
      const stallRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/sse/stall", format: "sse", timeoutMs: 80 }, {}),
        { target: baseUrl }
      );
      assert.equal(stallRes.status, "fail");
      assert.ok(stallRes.failures?.some((f) => f.includes("timed out")));

      // 8. Auto-format detection with BOM + split prefix across TCP chunks
      const bomRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse/bom-split", format: "auto", timeoutMs: 2000 },
          { orderedEvents: [{ event: "message", jsonSubset: { ok: true } }] }
        ),
        { target: baseUrl }
      );
      assert.equal(bomRes.status, "pass", JSON.stringify(bomRes));
      assert.equal(bomRes.metrics?.format, "sse");
    }
  );
});

test("verifyHttpStream NDJSON: split chunks pass; malformed line reports exact line number; minEvents violation fails", async () => {
  await withHttpServer(
    (req, res) => {
      if (req.url === "/ndjson/ok") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write('{"seq":1,"msg":"hel');
        setTimeout(() => {
          res.write('lo"}\r\n\r\n{"seq":2,"done":true}\n');
          res.end();
        }, 15);
        return;
      }
      if (req.url === "/ndjson/bad") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write('{"seq":1}\n\n{not-json}\n{"seq":3}\n');
        res.end();
        return;
      }
      if (req.url === "/ndjson/short") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end('{"seq":1}\n');
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      // 1. Split mid-JSON line across TCP writes passes
      const okRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/ndjson/ok", format: "auto" },
          {
            status: 200,
            minEvents: 2,
            orderedEvents: [
              { jsonSubset: { seq: 1, msg: "hello" } },
              {
                jsonSchema: { type: "object", required: ["seq", "done"], properties: { done: { type: "boolean" } } },
                jsonPaths: [{ path: "$.done", equals: true }]
              }
            ],
            terminalEvent: { jsonSubset: { seq: 2, done: true } }
          }
        ),
        { target: baseUrl }
      );
      assert.equal(okRes.status, "pass", JSON.stringify(okRes));
      assert.equal(okRes.metrics?.format, "ndjson");
      assert.equal(okRes.metrics?.eventCount, 2);

      // 2. Malformed line reports exact 1-based line number (line 3)
      const badRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/ndjson/bad", format: "ndjson" }, { forbidMalformedEvents: true }),
        { target: baseUrl }
      );
      assert.equal(badRes.status, "fail");
      assert.ok(badRes.failures?.some((f) => f.includes("malformed ndjson line 3")));

      // 2b. forbidMalformedEvents: false allows malformed lines while asserting valid items
      const lenientRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/ndjson/bad", format: "ndjson" },
          { forbidMalformedEvents: false, minEvents: 2, orderedEvents: [{ jsonSubset: { seq: 1 } }, { jsonSubset: { seq: 3 } }] }
        ),
        { target: baseUrl }
      );
      assert.equal(lenientRes.status, "pass", JSON.stringify(lenientRes));

      // 3. minEvents violation
      const shortRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/ndjson/short", format: "auto" }, { minEvents: 3 }),
        { target: baseUrl }
      );
      assert.equal(shortRes.status, "fail");
      assert.ok(shortRes.failures?.some((f) => f.includes("event count 1 < minEvents 3")));
    }
  );
});

test("verifyWsProtocol: RFC 6455 send/expect, fragmented frames, auto-pong on server ping, clean 1000 close, timeout & drift failures", async () => {
  let receivedPongPayload = "";
  let clientFramesWereMasked = true;

  await withHttpServer(
    (_req, res) => { res.writeHead(426); res.end("Upgrade Required"); },
    async (baseUrl) => {
      const wsBase = baseUrl.replace(/^http:/, "ws:");

      // 1. Full protocol parity: send -> ping/auto-pong + JSON expect -> fragmented expect -> clean 1000 close
      const okRes = await verifyWsProtocol(
        makeInvariant(
          "ws_protocol",
          {
            path: "/ws/chat",
            timeoutMs: 3000,
            steps: [
              { action: "send", json: { op: "greet", name: "world" } },
              {
                action: "expect",
                textContains: "world",
                jsonSchema: {
                  type: "object",
                  required: ["ok", "reply", "seq"],
                  properties: { ok: { type: "boolean" }, reply: { type: "string" }, seq: { type: "integer" } }
                },
                jsonSubset: { ok: true },
                jsonPaths: [{ path: "$.reply", matches: "^hello world$" }]
              },
              { action: "send", text: "frag" },
              { action: "expect", textExact: "part-1+part-2" },
              { action: "close", code: 1000 }
            ]
          },
          { closeCode: 1000, maxDurationMs: 3000 }
        ),
        { target: wsBase }
      );
      assert.equal(okRes.status, "pass", JSON.stringify(okRes));
      assert.equal(okRes.score, 1);
      assert.equal(okRes.metrics?.closeCode, 1000);
      assert.equal(okRes.metrics?.pongsSent, 2);
      assert.equal(receivedPongPayload, "mid-frag");
      assert.equal(clientFramesWereMasked, true);

      // 2. Stalled server -> expect timeout failure (clean immediate teardown)
      const timeoutRes = await verifyWsProtocol(
        makeInvariant(
          "ws_protocol",
          {
            path: "/ws/stall",
            timeoutMs: 1500,
            steps: [
              { action: "send", text: "hello" },
              { action: "expect", timeoutMs: 80, textContains: "never" }
            ]
          },
          {}
        ),
        { target: wsBase }
      );
      assert.equal(timeoutRes.status, "fail");
      assert.ok(timeoutRes.failures?.some((f) => f.includes("timed out")));

      // 3. Unexpected message / assertion failure + closeCode mismatch
      const driftRes = await verifyWsProtocol(
        makeInvariant(
          "ws_protocol",
          {
            path: "/ws/chat",
            timeoutMs: 2000,
            steps: [
              { action: "send", json: { op: "greet", name: "alice" } },
              { action: "expect", jsonSubset: { reply: "hello bob" } },
              { action: "close", code: 1000 }
            ]
          },
          { closeCode: 1001 }
        ),
        { target: wsBase }
      );
      assert.equal(driftRes.status, "fail");
      assert.ok(driftRes.failures?.some((f) => f.includes("step[1].jsonSubset")));
      assert.ok(driftRes.failures?.some((f) => f.includes("closeCode expected 1001, got 1000")));

      // 4. Bad handshake (invalid Sec-WebSocket-Accept)
      const badHsRes = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws/bad-accept", timeoutMs: 2000, steps: [] }, {}),
        { target: wsBase }
      );
      assert.equal(badHsRes.status, "fail");
      assert.ok(badHsRes.failures?.some((f) => f.includes("Sec-WebSocket-Accept mismatch")));

      // 5. Oversized server frame exceeding maxMessageBytes fails cleanly
      const bigRes = await verifyWsProtocol(
        makeInvariant(
          "ws_protocol",
          {
            path: "/ws/chat",
            maxMessageBytes: 64,
            timeoutMs: 2000,
            steps: [
              { action: "send", text: "oversized" },
              { action: "expect", timeoutMs: 500 }
            ]
          },
          {}
        ),
        { target: wsBase }
      );
      assert.equal(bigRes.status, "fail");
      assert.ok(bigRes.failures?.some((f) => f.includes("exceeds maxMessageBytes")));

      // 6. CRLF header injection is rejected before writing socket
      const injectRes = await verifyWsProtocol(
        makeInvariant(
          "ws_protocol",
          { path: "/ws/chat", headers: { "X-Custom": "ok\r\nX-Evil: 1" }, steps: [] },
          {}
        ),
        { target: wsBase }
      );
      assert.equal(injectRes.status, "fail");
      assert.ok(injectRes.failures?.some((f) => f.includes("Invalid WebSocket header")));
    },
    (req, socket, head) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const wsKey = req.headers["sec-websocket-key"];
      if (typeof wsKey !== "string") { socket.destroy(); return; }
      const accept = reqUrl.pathname === "/ws/bad-accept"
        ? "INVALID_ACCEPT_DIGEST=="
        : crypto.createHash("sha1").update(wsKey + WS_GUID, "ascii").digest("base64");

      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      if (reqUrl.pathname === "/ws/bad-accept") return;

      let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
      const handleBuf = (): void => {
        const dec = decodeWsFrames(buf, 1024 * 1024);
        buf = dec.remainder;
        for (const f of dec.frames) {
          if (!f.masked) clientFramesWereMasked = false;
          if (f.opcode === 0xa) {
            receivedPongPayload = f.payload.toString("utf8");
          } else if (f.opcode === 0x8) {
            const codeBuf = f.payload.length >= 2 ? f.payload.subarray(0, 2) : Buffer.from([0x03, 0xe8]);
            socket.write(encodeWsServerFrame(0x8, codeBuf));
            socket.end();
          } else if (f.opcode === 0x1) {
            if (reqUrl.pathname === "/ws/stall") continue;
            const txt = f.payload.toString("utf8");
            if (txt === "frag") {
              // Send a 2-frame fragmented message with a server PING interleaved between fragments (RFC 6455 §5.4)
              socket.write(encodeWsServerFrame(0x1, "part-1", false));
              socket.write(encodeWsServerFrame(0x9, "mid-frag"));
              socket.write(encodeWsServerFrame(0x0, "+part-2", true));
            } else if (txt === "oversized") {
              socket.write(encodeWsServerFrame(0x1, "X".repeat(256)));
            } else {
              const parsed = JSON.parse(txt) as { name?: string };
              // Send server PING first, then JSON response
              socket.write(encodeWsServerFrame(0x9, "hb-42"));
              socket.write(encodeWsServerFrame(0x1, JSON.stringify({ ok: true, reply: `hello ${parsed.name}`, seq: 1 })));
            }
          }
        }
      };
      if (buf.length) handleBuf();
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        handleBuf();
      });
    }
  );
});

test("zero secret leakage across http_stream and ws_protocol outcomes + verifyInvariant dispatcher", async () => {
  const secrets = [
    "alice_stream:superSecretPass99",
    "sk_live_streamQuerySecret12345",
    "bearer_header_secret_777",
    "x_api_key_secret_888",
    "cookie_secret_999",
    "sk_live_payloadSecret123456",
    "tok_secret_field_val_444",
    "ws_query_token_secret_555"
  ];

  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-Api-Key": "x_api_key_secret_888",
        "Set-Cookie": "sid=cookie_secret_999; HttpOnly"
      });
      res.end('event: delta\ndata: {"token":"tok_secret_field_val_444","leak":"sk_live_payloadSecret123456"}\n\n');
    },
    async (baseUrl) => {
      const hostPort = baseUrl.replace(/^http:\/\//, "");
      const httpOut = await verifyInvariant(
        makeInvariant(
          "http_stream",
          {
            path: "/stream",
            query: { api_key: "sk_live_streamQuerySecret12345" },
            headers: {
              Authorization: "Bearer bearer_header_secret_777",
              Cookie: "sid=cookie_secret_999"
            }
          },
          {
            headers: { "x-api-key": "expected_other_key" },
            orderedEvents: [
              {
                event: "delta",
                dataExact: "Authorization: Bearer bearer_header_secret_777",
                jsonSubset: { token: "other_tok" },
                jsonPaths: [{ path: "$.token", equals: "other_tok" }]
              }
            ],
            terminalEvent: { event: "done", dataExact: "[DONE]" }
          }
        ),
        { target: `http://alice_stream:superSecretPass99@${hostPort}` }
      );
      assert.equal(httpOut.status, "fail");
      const httpSerialized = JSON.stringify(httpOut);
      for (const secret of secrets) {
        assert.ok(!httpSerialized.includes(secret), `http_stream leaked secret: ${secret}\n${httpSerialized}`);
      }

      const wsOut = await verifyInvariant(
        makeInvariant(
          "ws_protocol",
          {
            path: "/ws?token=ws_query_token_secret_555",
            headers: { Authorization: "Bearer bearer_header_secret_777" },
            steps: [
              { action: "send", text: "go" },
              {
                action: "expect",
                textExact: "expected_other",
                jsonSubset: { token: "other_tok" },
                jsonPaths: [{ path: "$.token", equals: "other_tok" }]
              }
            ]
          },
          {}
        ),
        { target: `ws://alice_stream:superSecretPass99@${hostPort}` }
      );
      assert.equal(wsOut.status, "fail");
      const wsSerialized = JSON.stringify(wsOut);
      for (const secret of secrets) {
        assert.ok(!wsSerialized.includes(secret), `ws_protocol leaked secret: ${secret}\n${wsSerialized}`);
      }

      await assert.rejects(
        () => verifyInvariant(makeInvariant("unknown_stream", {}, {}), { target: baseUrl }),
        /Unsupported stream invariant type/
      );
      await assert.rejects(
        () => verifyHttpStream(makeInvariant("http_stream", {}, {}), { target: "" }),
        /Missing --target/
      );
      await assert.rejects(
        () => verifyWsProtocol(makeInvariant("ws_protocol", {}, {}), { target: "" }),
        /Missing --target/
      );
    },
    (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] || "");
      const accept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.write(
        encodeWsServerFrame(
          0x1,
          JSON.stringify({ token: "tok_secret_field_val_444", raw: "sk_live_payloadSecret123456" })
        )
      );
      socket.write(encodeWsServerFrame(0x8, Buffer.from([0x03, 0xe8])));
      socket.end();
    }
  );
});
