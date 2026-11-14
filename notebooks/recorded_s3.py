"""Serve one hash-verified bounded Overture result through a tiny local S3 read surface.

This is a materialized query result, not a mirror of the full release. No request
is forwarded. Only its exact places prefix/object supports ListObjectsV2, HEAD
and byte ranges; all other requests fail.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from xml.sax.saxutils import escape


class RecordedS3:
    def __init__(self, directory: Path):
        manifest = json.loads((directory / "manifest.json").read_text())
        body = (directory / "places.parquet").read_bytes()
        if hashlib.sha256(body).hexdigest() != manifest["sha256"]:
            raise ValueError("Recorded places Parquet hash mismatch")
        bucket = "overturemaps-us-west-2"
        prefix = f"release/{manifest['release']}/theme=places/type=place/"
        key = prefix + "recorded.parquet"
        object_path = f"/{bucket}/{key}"
        self.requests = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_HEAD(self):
                self.respond(head=True)

            def do_GET(self):
                self.respond(head=False)

            def respond(self, head):
                parsed = urlsplit(self.path)
                path = unquote(parsed.path)
                query = parse_qs(parsed.query, keep_blank_values=True)
                audit = {"method": self.command, "path": self.path, "range": self.headers.get("Range")}
                requests.append(audit)
                if path.rstrip("/") == f"/{bucket}" and query.get("list-type") == ["2"]:
                    if query.get("prefix") != [prefix] or query.get("continuation-token"):
                        audit["status"] = 400
                        self.send_error(400, "Outside recorded places prefix; no fallback")
                        return
                    payload = (
                        '<?xml version="1.0" encoding="UTF-8"?>'
                        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                        f"<Name>{bucket}</Name><Prefix>{escape(prefix)}</Prefix>"
                        "<KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>"
                        f"<Contents><Key>{escape(key)}</Key><Size>{len(body)}</Size>"
                        f'<ETag>"{manifest["sha256"]}"</ETag><StorageClass>STANDARD</StorageClass>'
                        "</Contents></ListBucketResult>"
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/xml")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    if not head:
                        self.wfile.write(payload)
                    audit.update(status=200, bytes_sent=0 if head else len(payload), kind="listing")
                    return
                if path != object_path or parsed.query:
                    audit["status"] = 404
                    self.send_error(404, "Object outside recorded result; no fallback")
                    return
                start, end = 0, len(body) - 1
                range_header = self.headers.get("Range")
                status = 200
                if range_header:
                    match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header)
                    if not match or not any(match.groups()):
                        audit["status"] = 416
                        self.send_error(416, "Invalid byte range")
                        return
                    if match[1]:
                        start = int(match[1])
                        end = min(end, int(match[2])) if match[2] else end
                    else:
                        start = max(0, len(body) - int(match[2]))
                    if start > end or start >= len(body):
                        audit["status"] = 416
                        self.send_error(416, "Outside recorded object")
                        return
                    status = 206
                payload = body[start : end + 1]
                self.send_response(status)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("ETag", '"' + manifest["sha256"] + '"')
                if status == 206:
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
                self.end_headers()
                if not head:
                    self.wfile.write(payload)
                audit.update(status=status, bytes_sent=0 if head else len(payload), kind="object")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.endpoint = f"127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
