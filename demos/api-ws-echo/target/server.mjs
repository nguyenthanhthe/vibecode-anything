#!/usr/bin/env node
/**
 * Zero-dependency Node.js rewrite of websockets/websocket-echo-server.
 *
 * Implements HTTP 426 Upgrade Required for plain requests and RFC 6455
 * WebSocket framing (handshake, client unmasking, 7/16/64-bit lengths,
 * message fragmentation, UTF-8 validation, text/binary echo, ping/pong
 * rate limiting, close handshake, payload limit, and heartbeat pings)
 * using only `node:http` and `node:crypto`.
 */

import crypto from "node:crypto";
import http from "node:http";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const FORBIDDEN_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);
const UTF8 = new TextDecoder("utf-8", { fatal: true });

const env = process.env;
const HIGH_WATER_MARK = Number(env.HIGH_WATER_MARK) || 16384;
const MAX_PINGS_PER_HEARTBEAT = Number(env.MAX_PINGS_PER_HEARTBEAT) || 60;
const MAX_FRAGMENTS = Number(env.MAX_FRAGMENTS) || 256;
const MAX_PAYLOAD = Number(env.MAX_MESSAGE_SIZE) || 64 * 1024;
const HEARTBEAT_INTERVAL = Number(env.HEARTBEAT_INTERVAL) || 30000;
const BIND_PORT = Number(env.BIND_PORT) || 1337;
const BIND_ADDRESS = env.BIND_ADDRESS || "::";

function isValidCloseCode(code) {
  if (FORBIDDEN_CLOSE_CODES.has(code)) return false;
  return (code >= 1000 && code <= 1014) || (code >= 3000 && code <= 4999);
}

function isValidUtf8(buf) {
  try {
    UTF8.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function encodeServerFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len > 0 ? Buffer.concat([header, payload]) : header;
}

function sendClose(client, code) {
  if (client.closed) return;
  client.closed = true;
  const payload = code !== undefined ? Buffer.allocUnsafe(2) : Buffer.alloc(0);
  if (code !== undefined) payload.writeUInt16BE(code, 0);
  try {
    client.socket.write(encodeServerFrame(OP.CLOSE, payload), () => {
      client.socket.end();
    });
  } catch {
    client.socket.destroy();
  }
}

const clients = new Set();
let heartbeatRound = 0;

function rejectUpgrade(socket, status, message) {
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || "Error"}\r\n` +
      `Connection: close\r\nContent-Type: text/plain\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`
  );
}

const server = http.createServer((_req, res) => {
  const body = http.STATUS_CODES[426] || "Upgrade Required";
  res.writeHead(426, {
    Connection: "close",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "text/plain"
  });
  res.end(body);
});

server.on("upgrade", (req, socket, head) => {
  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (req.method !== "GET" || upgrade !== "websocket" || typeof key !== "string" || !key.trim()) {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  if (version !== "13") {
    rejectUpgrade(socket, 426, "Upgrade Required");
    return;
  }

  const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.setNoDelay(true);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = {
    socket,
    closed: false,
    isAlive: true,
    heartbeatNonce: crypto.randomInt(2 ** 32),
    heartbeatRound: 0,
    pingCount: 0,
    messageCount: 0,
    paused: false,
    buffer: head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
    fragOpcode: null,
    fragChunks: [],
    fragBytes: 0
  };
  clients.add(client);

  const cleanup = () => {
    clients.delete(client);
    client.closed = true;
  };
  socket.on("close", cleanup);
  socket.on("error", cleanup);

  const echoMessage = (opcode, payload) => {
    client.messageCount++;
    socket.write(encodeServerFrame(opcode, payload), (err) => {
      if (err) return;
      if (--client.messageCount === 0 && client.paused) {
        client.paused = false;
        socket.resume();
      }
    });
    if (socket.writableLength >= HIGH_WATER_MARK && !client.paused) {
      client.paused = true;
      socket.pause();
    }
  };

  const drainBuffer = () => {
    while (!client.closed && client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0 || !masked) {
        sendClose(client, 1002);
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        sendClose(client, 1002);
        return;
      }

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        const big = client.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) {
          sendClose(client, 1009);
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD) {
        sendClose(client, 1009);
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (client.buffer.length < frameSize) return;

      const maskKey = client.buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = client.buffer[offset + 4 + i] ^ maskKey[i & 3];
      }
      client.buffer = client.buffer.subarray(frameSize);

      if (opcode === OP.PING) {
        if (client.heartbeatRound !== heartbeatRound) {
          client.heartbeatRound = heartbeatRound;
          client.pingCount = 1;
        } else if (++client.pingCount > MAX_PINGS_PER_HEARTBEAT) {
          socket.destroy();
          return;
        }
        socket.write(encodeServerFrame(OP.PONG, payload));
        continue;
      }

      if (opcode === OP.PONG) {
        if (payload.length >= 4 && payload.readUInt32BE(0) === client.heartbeatNonce) {
          client.isAlive = true;
        }
        continue;
      }

      if (opcode === OP.CLOSE) {
        if (payload.length === 1) {
          sendClose(client, 1002);
          return;
        }
        let code;
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          if (!isValidCloseCode(code)) {
            sendClose(client, 1002);
            return;
          }
          if (payload.length > 2 && !isValidUtf8(payload.subarray(2))) {
            sendClose(client, 1007);
            return;
          }
        }
        sendClose(client, code ?? 1000);
        return;
      }

      if (opcode === OP.TEXT || opcode === OP.BIN) {
        if (client.fragOpcode !== null) {
          sendClose(client, 1002);
          return;
        }
        if (fin) {
          if (opcode === OP.TEXT && !isValidUtf8(payload)) {
            sendClose(client, 1007);
            return;
          }
          echoMessage(opcode, payload);
        } else {
          client.fragOpcode = opcode;
          client.fragChunks = [payload];
          client.fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === OP.CONT) {
        if (client.fragOpcode === null) {
          sendClose(client, 1002);
          return;
        }
        client.fragChunks.push(payload);
        client.fragBytes += payload.length;
        if (client.fragChunks.length > MAX_FRAGMENTS || client.fragBytes > MAX_PAYLOAD) {
          sendClose(client, 1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(client.fragChunks, client.fragBytes);
          const msgOp = client.fragOpcode;
          client.fragOpcode = null;
          client.fragChunks = [];
          client.fragBytes = 0;
          if (msgOp === OP.TEXT && !isValidUtf8(full)) {
            sendClose(client, 1007);
            return;
          }
          echoMessage(msgOp, full);
        }
        continue;
      }

      sendClose(client, 1002);
      return;
    }
  };

  socket.on("data", (chunk) => {
    client.buffer = client.buffer.length > 0 ? Buffer.concat([client.buffer, chunk]) : chunk;
    drainBuffer();
  });

  if (client.buffer.length > 0) drainBuffer();
});

setInterval(() => {
  heartbeatRound++;
  for (const client of clients) {
    if (!client.isAlive) {
      client.socket.destroy();
      continue;
    }
    const nonce = crypto.randomInt(2 ** 32);
    const buf = Buffer.allocUnsafe(4);
    buf.writeUInt32BE(nonce, 0);
    client.isAlive = false;
    client.heartbeatNonce = nonce;
    try {
      client.socket.write(encodeServerFrame(OP.PING, buf));
    } catch {
      client.socket.destroy();
    }
  }
}, HEARTBEAT_INTERVAL).unref();

server.listen(BIND_PORT, BIND_ADDRESS, () => {
  const addr = server.address();
  if (addr && typeof addr === "object") {
    const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
    console.log("Server listening on %s:%d", host, addr.port);
  }
});
