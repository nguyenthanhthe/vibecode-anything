#!/usr/bin/env python3
"""Zero-dependency Python 3 rewrite of triblondon/node-sse-pubsub demo server.

Implements multi-channel Server-Sent Events (SSE) pub/sub with sequential event
IDs, Last-Event-ID history rewind, retry headers, periodic keepalive pings,
max stream duration teardown, static index page, and 404 private/no-store errors.
"""

from __future__ import annotations

import json
import os
import queue
import random
import socket
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

INDEX_HTML = (
    b"<!doctype html>\n<html lang=\"en\">\n<head><meta charset=\"utf-8\" />"
    b"<title>SSE PubSub Demo</title></head>\n<body><main>"
    b"<h1>Server-Sent Events PubSub Demo</h1>"
    b"<p>Streams: <a href=\"/stream/ch1\">/stream/ch1</a>, "
    b"<a href=\"/stream/ch2\">/stream/ch2</a></p></main></body>\n</html>\n"
)


class SSEChannel:
    def __init__(
        self,
        *,
        ping_interval: float = 3.0,
        max_stream_duration: float = 30.0,
        client_retry_ms: int = 1000,
        start_id: int = 1,
        history_size: int = 100,
        rewind: int = 0,
        cors: bool = False,
    ) -> None:
        self.ping_interval = ping_interval
        self.max_stream_duration = max_stream_duration
        self.client_retry_ms = client_retry_ms
        self.next_id = start_id
        self.rewind = rewind
        self.cors = cors
        self.history: deque[tuple[int, str | None, bytes]] = deque(maxlen=history_size)
        self.clients: set[queue.Queue[bytes | None]] = set()
        self.lock = threading.Lock()
        self.active = True

        if self.ping_interval > 0:
            t = threading.Thread(target=self._ping_loop, daemon=True)
            t.start()

    def _ping_loop(self) -> None:
        while self.active:
            time.sleep(self.ping_interval)
            if self.active:
                self.publish(None, None)

    def publish(self, data: Any = None, event_name: str | None = None) -> int | None:
        with self.lock:
            if not self.active:
                return None
            if data is None and not event_name:
                if not self.clients:
                    return None
                payload = b"data: \n\n"
                event_id = None
            else:
                event_id = self.next_id
                self.next_id += 1
                raw = json.dumps(data, separators=(",", ":")) if isinstance(data, (dict, list)) else str(data)
                lines = [f"data: {line}" for line in raw.splitlines()] if raw else ["data: "]
                parts = [f"id: {event_id}"]
                if event_name:
                    parts.append(f"event: {event_name}")
                parts.extend(lines)
                payload = ("\n".join(parts) + "\n\n").encode("utf-8")
                self.history.append((event_id, event_name, payload))
            targets = list(self.clients)

        for q in targets:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass
        return event_id

    def subscribe(self, last_event_id: str | None) -> tuple[queue.Queue[bytes | None], bytes]:
        q: queue.Queue[bytes | None] = queue.Queue(maxsize=256)
        with self.lock:
            chunks = [f"retry: {self.client_retry_ms}\n\n".encode("utf-8")]
            rewind_count = self.rewind
            if last_event_id is not None:
                try:
                    parsed_id = int(last_event_id.strip(), 10)
                    rewind_count = (self.next_id - 1) - parsed_id
                except ValueError:
                    pass
            if rewind_count > 0:
                hist = list(self.history)
                for _, _, msg_bytes in hist[-rewind_count:]:
                    chunks.append(msg_bytes)
            self.clients.add(q)
        return q, b"".join(chunks)

    def unsubscribe(self, q: queue.Queue[bytes | None]) -> None:
        with self.lock:
            self.clients.discard(q)

    def close(self) -> None:
        with self.lock:
            self.active = False
            targets = list(self.clients)
            self.clients.clear()
        for q in targets:
            try:
                q.put_nowait(None)
            except queue.Full:
                pass


def build_channels() -> dict[str, SSEChannel]:
    return {
        "ch1": SSEChannel(),
        "ch2": SSEChannel(start_id=3456, ping_interval=5.0),
    }


def start_publisher(channels: dict[str, SSEChannel], stop_evt: threading.Event) -> threading.Thread:
    def _run() -> None:
        while not stop_evt.is_set():
            key = "ch" + str(random.randint(1, 2))
            channels[key].publish({"newVal": random.randint(0, 999)}, "myEvent")
            delay = (random.randint(150, 549)) / 1000.0
            stop_evt.wait(delay)

    t = threading.Thread(target=_run, daemon=True)
    t.start()
    return t


def make_handler(channels: dict[str, SSEChannel]) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_404(self) -> None:
            body = b"Not found"
            self.send_response(404)
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self) -> None:
            path = urlsplit(self.path).path
            if path in ("/", "/index.html"):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=UTF-8")
                self.send_header("Content-Length", str(len(INDEX_HTML)))
                self.end_headers()
                return
            self._send_404()

        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            if path in ("/", "/index.html"):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=UTF-8")
                self.send_header("Content-Length", str(len(INDEX_HTML)))
                self.end_headers()
                self.wfile.write(INDEX_HTML)
                return

            if path.startswith("/stream/"):
                ch_name = path[len("/stream/") :]
                channel = channels.get(ch_name) if "/" not in ch_name else None
                if channel is None:
                    self._send_404()
                    return

                try:
                    self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass

                s_maxage = max(0, int(channel.max_stream_duration) - 1)
                cache_ctrl = (
                    f"s-maxage={s_maxage}, max-age=0, stale-while-revalidate=0, "
                    "stale-if-error=0, no-transform"
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", cache_ctrl)
                self.send_header("Connection", "keep-alive")
                if channel.cors:
                    self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()

                q, initial = channel.subscribe(self.headers.get("Last-Event-ID"))
                deadline = time.monotonic() + channel.max_stream_duration
                try:
                    self.wfile.write(initial)
                    self.wfile.flush()
                    while True:
                        rem = deadline - time.monotonic()
                        if rem <= 0:
                            break
                        try:
                            chunk = q.get(timeout=min(rem, 0.5))
                        except queue.Empty:
                            continue
                        if chunk is None:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                finally:
                    channel.unsubscribe(q)
                    self.close_connection = True
                return

            self._send_404()

    return Handler


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "3101"))
    channels = build_channels()
    stop_evt = threading.Event()
    httpd = ThreadingHTTPServer((host, port), make_handler(channels))
    httpd.daemon_threads = True
    start_publisher(channels, stop_evt)
    print(f"Listening on port {port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_evt.set()
        for ch in channels.values():
            ch.close()
        httpd.server_close()


if __name__ == "__main__":
    main()
