#!/usr/bin/env python3
"""Zero-dependency Python 3 rewrite of typicode/json-server (v1.0.0-beta.15).

Supports collection & singular REST CRUD, query operator filtering, _where JSON
(including `or`), _sort, _page/_per_page pagination, _embed relation lookup,
_dependent cascade deletes, CORS headers, weak ETags, and atomic JSON persistence.
"""

from __future__ import annotations

import base64
import hashlib
import html
import json
import math
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit

DEFAULT_SCHEMA = "./node_modules/json-server/schema.json"
RESERVED_KEYS = frozenset({"_sort", "_page", "_per_page", "_embed", "_where"})
WHERE_OPS = ("lt", "lte", "gt", "gte", "eq", "ne", "in", "contains", "startsWith", "endsWith")
WHERE_OP_SET = frozenset(WHERE_OPS)
UNDERSCORE_OP_RE = re.compile(r"^(.*)_([a-z]+)$")


def random_id() -> str:
    return base64.urlsafe_b64encode(os.urandom(8)).rstrip(b"=").decode("ascii")


def singularize(word: str) -> str:
    # Minimal English singularization matching typical REST collection names.
    if word.endswith("ies") and len(word) > 3:
        return word[:-3] + "y"
    if word.endswith(("ses", "xes", "zes", "ches", "shes")) and len(word) > 3:
        return word[:-2]
    if word.endswith("s") and not word.endswith("ss") and len(word) > 1:
        return word[:-1]
    return word


def pluralize(word: str) -> str:
    if word.endswith("y") and len(word) > 1 and word[-2] not in "aeiou":
        return word[:-1] + "ies"
    if word.endswith(("s", "x", "z", "ch", "sh")):
        return word + "es"
    return word + "s"


def is_item(val: Any) -> bool:
    return isinstance(val, dict)


def coerce_value(raw: str) -> Any:
    if raw == "true":
        return True
    if raw == "false":
        return False
    if raw == "null":
        return None
    if raw.strip() == "":
        return raw
    try:
        num = float(raw)
        if math.isfinite(num):
            return int(num) if num.is_integer() and "." not in raw and "e" not in raw.lower() else num
    except ValueError:
        pass
    return raw


def split_where_key(key: str) -> tuple[str, str | None]:
    idx = key.rfind(":")
    if idx != -1:
        p, op = key[:idx], key[idx + 1 :]
        if not op:
            return key, "eq"
        return (p, op) if op in WHERE_OP_SET else (p, None)
    m = UNDERSCORE_OP_RE.match(key)
    if m and m.group(1) and m.group(2) in WHERE_OP_SET:
        return m.group(1), m.group(2)
    return key, "eq"


def set_dotted(root: dict[str, Any], dotted: str, value: Any) -> None:
    parts = dotted.split(".")
    cur: dict[str, Any] = root
    for part in parts[:-1]:
        nxt = cur.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[part] = nxt
        cur = nxt
    cur[parts[-1]] = value


def parse_where(pairs: list[tuple[str, str]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for raw_k, raw_v in pairs:
        p, op = split_where_key(raw_k)
        if op is None:
            continue
        val = [coerce_value(x.strip()) for x in raw_v.split(",")] if op == "in" else coerce_value(raw_v)
        set_dotted(out, f"{p}.{op}", val)
    return out


def js_eq(a: Any, b: Any) -> bool:
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    return type(a) is type(b) and a == b


def js_cmp(a: Any, b: Any, op: str) -> bool:
    try:
        if type(a) is bool or type(b) is bool:
            return False
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            pass
        elif isinstance(a, str) and isinstance(b, str):
            pass
        else:
            return False
        if op == "lt":
            return a < b
        if op == "lte":
            return a <= b
        if op == "gt":
            return a > b
        if op == "gte":
            return a >= b
    except TypeError:
        return False
    return False


def matches_where(obj: dict[str, Any], where: dict[str, Any]) -> bool:
    for key, val in where.items():
        if key == "or":
            if not isinstance(val, list) or not val:
                return False
            if not any(isinstance(sub, dict) and matches_where(obj, sub) for sub in val):
                return False
            continue
        has_field = key in obj
        field = obj.get(key)
        if isinstance(val, dict):
            ops = [op for op in WHERE_OPS if op in val]
            if ops:
                if not has_field:
                    return False
                for op in ops:
                    target = val[op]
                    if op in ("lt", "lte", "gt", "gte") and not js_cmp(field, target, op):
                        return False
                    if op == "eq" and not js_eq(field, target):
                        return False
                    if op == "ne" and js_eq(field, target):
                        return False
                    if op == "in":
                        in_vals = target if isinstance(target, list) else [target]
                        if not any(js_eq(field, v) for v in in_vals):
                            return False
                    if op == "contains":
                        if not isinstance(field, str) or str(target).lower() not in field.lower():
                            return False
                    if op == "startsWith":
                        if not isinstance(field, str) or not field.lower().startswith(str(target).lower()):
                            return False
                    if op == "endsWith":
                        if not isinstance(field, str) or not field.lower().endswith(str(target).lower()):
                            return False
                continue
            if isinstance(field, dict) and not matches_where(field, val):
                return False
            continue
        return False
    return True


def get_dotted(obj: dict[str, Any], dotted: str) -> Any:
    cur: Any = obj
    for part in dotted.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def sort_items(items: list[dict[str, Any]], sort_spec: str) -> list[dict[str, Any]]:
    result = list(items)
    for raw_key in reversed(sort_spec.split(",")):
        key = raw_key.strip()
        if not key:
            continue
        desc = key.startswith("-")
        prop = key[1:] if desc else key

        def key_fn(item: dict[str, Any], p: str = prop) -> tuple[int, Any]:
            v = get_dotted(item, p)
            if v is None:
                return (2, "")
            if isinstance(v, bool):
                return (0, int(v))
            if isinstance(v, (int, float)):
                return (0, float(v))
            return (1, str(v))

        result.sort(key=key_fn, reverse=desc)
    return result


def paginate(items: list[dict[str, Any]], page: int, per_page: int) -> dict[str, Any]:
    total = len(items)
    safe_per = per_page if per_page > 0 else 1
    pages = max(1, math.ceil(total / safe_per))
    cur = max(1, min(page, pages))
    start = (cur - 1) * safe_per
    return {
        "first": 1,
        "prev": cur - 1 if cur > 1 else None,
        "next": cur + 1 if cur < pages else None,
        "last": pages,
        "pages": pages,
        "items": total,
        "data": items[start : start + safe_per],
    }


def weak_etag(payload: bytes) -> str:
    digest = base64.b64encode(hashlib.sha1(payload).digest()).decode("ascii")[:27]
    return f'W/"{len(payload):x}-{digest}"'


class JsonStore:
    def __init__(self, file_path: str) -> None:
        self.file_path = file_path
        self.lock = threading.Lock()
        self.data: dict[str, Any] = {}
        self.load()

    def load(self) -> None:
        with open(self.file_path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        if not isinstance(raw, dict):
            raw = {}
        raw.pop("$schema", None)
        for val in raw.values():
            if isinstance(val, list):
                for item in val:
                    if isinstance(item, dict):
                        if isinstance(item.get("id"), (int, float)) and not isinstance(item.get("id"), bool):
                            iv = item["id"]
                            item["id"] = str(int(iv)) if isinstance(iv, float) and iv.is_integer() else str(iv)
                        elif "id" not in item or item["id"] is None:
                            item["id"] = random_id()
        self.data = raw

    def save(self) -> None:
        payload = dict(self.data)
        payload["$schema"] = DEFAULT_SCHEMA
        tmp = f"{self.file_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, self.file_path)

    def _embed(self, name: str, item: dict[str, Any], related: str) -> dict[str, Any]:
        if singularize(related) == related:
            rel_list = self.data.get(pluralize(related))
            if not isinstance(rel_list, list):
                return item
            fk = f"{related}Id"
            found = next((r for r in rel_list if isinstance(r, dict) and r.get("id") == item.get(fk)), None)
            out = dict(item)
            if found is not None:
                out[related] = found
            return out
        rel_list = self.data.get(related)
        if not isinstance(rel_list, list):
            return item
        fk = f"{singularize(name)}Id"
        matched = [r for r in rel_list if isinstance(r, dict) and r.get(fk) == item.get("id")]
        out = dict(item)
        out[related] = matched
        return out

    def find(
        self,
        name: str,
        where: dict[str, Any],
        sort: str | None,
        page: int | None,
        per_page: int | None,
        embeds: list[str],
    ) -> Any:
        with self.lock:
            items = self.data.get(name)
            if items is None or not isinstance(items, list):
                return items
            results = list(items)
            for rel in embeds:
                results = [self._embed(name, it, rel) for it in results]
            results = [it for it in results if matches_where(it, where)]
            if sort:
                results = sort_items(results, sort)
            if page is not None:
                return paginate(results, page, per_page if per_page is not None else 10)
            return results

    def find_by_id(self, name: str, item_id: str, embeds: list[str]) -> Any:
        with self.lock:
            items = self.data.get(name)
            if not isinstance(items, list):
                return None
            item = next((it for it in items if isinstance(it, dict) and it.get("id") == item_id), None)
            if item is None:
                return None
            for rel in embeds:
                item = self._embed(name, item, rel)
            return item

    def create(self, name: str, body: dict[str, Any]) -> Any:
        with self.lock:
            items = self.data.get(name)
            if not isinstance(items, list):
                return None
            item = dict(body)
            item["id"] = random_id()
            items.append(item)
            self.save()
            return item

    def update_or_patch(self, name: str, body: dict[str, Any], is_patch: bool) -> Any:
        with self.lock:
            item = self.data.get(name)
            if item is None or isinstance(item, list):
                return None
            nxt = {**item, **body} if is_patch else dict(body)
            self.data[name] = nxt
            self.save()
            return nxt

    def update_or_patch_by_id(self, name: str, item_id: str, body: dict[str, Any], is_patch: bool) -> Any:
        with self.lock:
            items = self.data.get(name)
            if not isinstance(items, list):
                return None
            for i, it in enumerate(items):
                if isinstance(it, dict) and it.get("id") == item_id:
                    nxt = {**it, **body, "id": item_id} if is_patch else {**body, "id": item_id}
                    items[i] = nxt
                    self.save()
                    return nxt
            return None

    def destroy_by_id(self, name: str, item_id: str, dependents: list[str]) -> Any:
        with self.lock:
            items = self.data.get(name)
            if not isinstance(items, list):
                return None
            for i, it in enumerate(items):
                if isinstance(it, dict) and it.get("id") == item_id:
                    removed = items.pop(i)
                    fk = f"{singularize(name)}Id"
                    for k, col in list(self.data.items()):
                        if k == name or not isinstance(col, list):
                            continue
                        for row in col:
                            if isinstance(row, dict) and row.get(fk) == item_id:
                                row[fk] = None
                        if k in dependents:
                            self.data[k] = [r for r in col if not (isinstance(r, dict) and r.get(fk) is None)]
                    self.save()
                    return removed
            return None

    def render_index_html(self) -> str:
        with self.lock:
            links = []
            for k, v in self.data.items():
                esc = html.escape(k)
                count = f"{len(v)}x" if isinstance(v, list) else "object"
                links.append(f'<li><a href="/{esc}">/{esc}</a> <sup>{count}</sup></li>')
            return (
                "<!doctype html>\n<html lang=\"en\">\n<head><meta charset=\"UTF-8\" />"
                "<title>json-server</title></head>\n<body><main><h1>JSON Server</h1>"
                f"<ul>{''.join(links)}</ul></main></body>\n</html>\n"
            )


def make_handler(store: JsonStore) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            req_hdrs = self.headers.get("Access-Control-Request-Headers")
            if req_hdrs:
                self.send_header("Access-Control-Allow-Headers", req_hdrs)
            self.send_header("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE")

        def _send_bytes(self, status: int, body: bytes, content_type: str) -> None:
            self.send_response(status)
            self._send_cors()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", weak_etag(body))
            self.send_header("Vary", "Accept-Encoding")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _send_json(self, status: int, data: Any) -> None:
            raw = json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8")
            self._send_bytes(status, raw, "application/json")

        def _read_json_body(self) -> Any:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return None
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return None

        def _route(self) -> tuple[list[str], list[tuple[str, str]]]:
            parsed = urlsplit(self.path)
            segs = [unquote(s) for s in parsed.path.split("/") if s != ""]
            qpairs = parse_qsl(parsed.query, keep_blank_values=True)
            return segs, qpairs

        def _parse_int(self, val: str | None) -> int | None:
            if val is None:
                return None
            try:
                return int(val.strip(), 10)
            except ValueError:
                return None

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_HEAD(self) -> None:
            self.do_GET()

        def do_GET(self) -> None:
            segs, qpairs = self._route()
            if len(segs) == 0:
                self._send_bytes(200, store.render_index_html().encode("utf-8"), "text/html; charset=utf-8")
                return
            embeds = [v for k, v in qpairs if k == "_embed" and v]
            if len(segs) == 1:
                filter_pairs = [(k, v) for k, v in qpairs if k not in RESERVED_KEYS]
                where = parse_where(filter_pairs)
                raw_where = next((v for k, v in qpairs if k == "_where"), None)
                if raw_where is not None:
                    try:
                        parsed_w = json.loads(raw_where)
                        if isinstance(parsed_w, dict):
                            where = parsed_w
                    except json.JSONDecodeError:
                        pass
                sort_spec = next((v for k, v in qpairs if k == "_sort"), None)
                page = self._parse_int(next((v for k, v in qpairs if k == "_page"), None))
                per_page = self._parse_int(next((v for k, v in qpairs if k == "_per_page"), None))
                data = store.find(segs[0], where, sort_spec, page, per_page, embeds)
                if data is None:
                    self._send_json(404, {"error": "Not Found"})
                else:
                    self._send_json(200, data)
                return
            if len(segs) == 2:
                data = store.find_by_id(segs[0], segs[1], embeds)
                if data is None:
                    self._send_json(404, {"error": "Not Found"})
                else:
                    self._send_json(200, data)
                return
            self._send_json(404, {"error": "Not Found"})

        def do_POST(self) -> None:
            segs, _ = self._route()
            if len(segs) != 1:
                self._send_json(404, {"error": "Not Found"})
                return
            body = self._read_json_body()
            if not is_item(body):
                self._send_json(400, {"error": "Body must be a JSON object"})
                return
            created = store.create(segs[0], body)
            if created is None:
                self._send_json(404, {"error": "Not Found"})
            else:
                self._send_json(201, created)

        def _handle_put_patch(self, is_patch: bool) -> None:
            segs, _ = self._route()
            if len(segs) not in (1, 2):
                self._send_json(404, {"error": "Not Found"})
                return
            body = self._read_json_body()
            if not is_item(body):
                self._send_json(400, {"error": "Body must be a JSON object"})
                return
            data = (
                store.update_or_patch(segs[0], body, is_patch)
                if len(segs) == 1
                else store.update_or_patch_by_id(segs[0], segs[1], body, is_patch)
            )
            if data is None:
                self._send_json(404, {"error": "Not Found"})
            else:
                self._send_json(200, data)

        def do_PUT(self) -> None:
            self._handle_put_patch(False)

        def do_PATCH(self) -> None:
            self._handle_put_patch(True)

        def do_DELETE(self) -> None:
            segs, qpairs = self._route()
            if len(segs) != 2:
                self._send_json(404, {"error": "Not Found"})
                return
            deps = [v for k, v in qpairs if k == "_dependent" and v]
            deleted = store.destroy_by_id(segs[0], segs[1], deps)
            if deleted is None:
                self._send_json(404, {"error": "Not Found"})
            else:
                self._send_json(200, deleted)

    return Handler


def parse_args(argv: list[str]) -> tuple[str, str, int]:
    host = os.environ.get("HOST", "localhost")
    port = int(os.environ.get("PORT", "3000"))
    db_file = ""
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("-p", "--port") and i + 1 < len(argv):
            port = int(argv[i + 1])
            i += 2
        elif a in ("-h", "--host") and i + 1 < len(argv):
            host = argv[i + 1]
            i += 2
        elif a == "--version":
            print("1.0.0-beta.15")
            sys.exit(0)
        elif not a.startswith("-") and not db_file:
            db_file = a
            i += 1
        else:
            i += 1
    if not db_file:
        print("Usage: server.py <db.json> [--host HOST] [--port PORT]", file=sys.stderr)
        sys.exit(1)
    return db_file, host, port


def main() -> None:
    db_file, host, port = parse_args(sys.argv[1:])
    store = JsonStore(db_file)
    httpd = ThreadingHTTPServer((host, port), make_handler(store))
    httpd.daemon_threads = True
    print(f"JSON Server (zero-dep Python) listening on http://{host}:{port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
