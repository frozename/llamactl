"""Serve verified immutable model shard ranges from an optional disk cache."""

import argparse
import fcntl
import hashlib
import hmac
import http.client
import json
import os
import re
import socket
import stat
import struct
import sys
import threading
import uuid
from collections import Counter
from contextlib import closing, suppress
from dataclasses import dataclass
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer
from urllib.parse import urlsplit


BLOCK_ALIGNMENT = 4096
MAX_BLOCK_BYTES = 64 * 1024 * 1024
MAX_CONCURRENT_REQUESTS = 4
ARTIFACT_PATH = re.compile(r"/(?:[a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+")
DIGEST = re.compile(r"[a-f0-9]{64}")
RANGE = re.compile(r"bytes=([0-9]{0,20})-([0-9]{0,20})")
CONTROL_ID = re.compile(r"[a-f0-9]{32}")
CONTROL_TOKEN = re.compile(r"[a-zA-Z0-9_-]{20,128}")
CONTROL_PATH = "/__llamactl_fast_load"
MOUNT_IDENTITY = "/llamactl-fast-load-identity.json"


def block_size(value):
    if type(value) is not int or not BLOCK_ALIGNMENT <= value <= MAX_BLOCK_BYTES or value % BLOCK_ALIGNMENT:
        raise ValueError("blockBytes must be a multiple of 4096 between 4096 and 67108864")
    return value


def artifact_path(value):
    if not isinstance(value, str) or not ARTIFACT_PATH.fullmatch(value) or set(value.split("/")) & {".", ".."}:
        raise ValueError("invalid artifact path")
    return value


@dataclass(frozen=True)
class Artifact:
    size: int
    blocks: tuple[bytes, ...]


@dataclass(frozen=True)
class Manifest:
    block_bytes: int
    artifacts: dict[str, Artifact]
    sha256: str


def load_manifest(path):
    raw = path.read_bytes()
    config = json.loads(raw)
    if not isinstance(config, dict) or config.get("version") != 1:
        raise ValueError("expected an artifact manifest at version 1")
    size = block_size(config.get("blockBytes"))
    entries = config.get("artifacts")
    if not isinstance(entries, list) or not entries:
        raise ValueError("a manifest must contain at least one artifact")
    artifacts = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("invalid artifact entry")
        identity = artifact_path(entry.get("path"))
        length, blocks = entry.get("size"), entry.get("blocks")
        if type(length) is not int or length <= 0 or not isinstance(blocks, list):
            raise ValueError("invalid artifact size or block list")
        if len(blocks) != (length + size - 1) // size:
            raise ValueError("artifact block count does not match its size")
        if any(not isinstance(digest, str) or not DIGEST.fullmatch(digest) for digest in blocks):
            raise ValueError("each block requires a SHA-256 digest")
        if identity in artifacts or identity == MOUNT_IDENTITY or identity.startswith(CONTROL_PATH + "/"):
            raise ValueError("duplicate or reserved artifact path")
        artifacts[identity] = Artifact(length, tuple(bytes.fromhex(digest) for digest in blocks))
    return Manifest(size, artifacts, hashlib.sha256(raw).hexdigest())


class BlockArena:
    """One exclusive owner and one fixed-size file for an immutable block set."""

    HEADER = struct.Struct(">8sQQ")
    MAGIC = b"LLMRNG01"
    EMPTY = bytes(32)

    def __init__(self, path, block_bytes, max_bytes):
        self.path = path
        self.block_bytes = block_size(block_bytes)
        self.stride = self.block_bytes + BLOCK_ALIGNMENT
        if type(max_bytes) is not int or max_bytes < 0:
            raise ValueError("max-bytes must be a nonnegative integer")
        self.slots = (max_bytes - BLOCK_ALIGNMENT) // self.stride if max_bytes else 0
        if max_bytes and self.slots < 1:
            raise ValueError("max-bytes cannot hold one block and its headers")
        self.capacity = BLOCK_ALIGNMENT + self.slots * self.stride if self.slots else 0
        self.fd = None
        self.index = {}
        self.free = []
        self._pending = {}
        self._changed = threading.Condition()

    @property
    def available(self):
        with self._changed:
            return bool(self.free)

    @property
    def stored_blocks(self):
        with self._changed:
            return len(self.index)

    def __enter__(self):
        if not self.slots:
            return self
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            current = os.fstat(self.fd)
            if not stat.S_ISREG(current.st_mode):
                raise ValueError("arena must be a regular file")
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise OSError("arena is already in use") from error
            current_size = os.fstat(self.fd).st_size
            header = self.HEADER.pack(self.MAGIC, self.block_bytes, self.slots)
            if current_size == 0:
                os.ftruncate(self.fd, self.capacity)
                self.write(header, 0)
            elif current_size != self.capacity or os.pread(self.fd, len(header), 0) != header:
                raise ValueError("arena geometry does not match this cache configuration")
            for slot in reversed(range(self.slots)):
                key = os.pread(self.fd, len(self.EMPTY), self.offset(slot))
                if key == self.EMPTY or key in self.index:
                    self.free.append(slot)
                else:
                    self.index[key] = slot
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
        self.index.clear()
        self.free.clear()

    def offset(self, slot):
        return BLOCK_ALIGNMENT + self.stride * slot

    def write(self, data, offset):
        if os.pwrite(self.fd, data, offset) != len(data):
            raise OSError("short cache write")

    def _get(self, key, length):
        slot = self.index.get(key)
        if slot is None:
            return None
        offset = self.offset(slot)
        try:
            body = os.pread(self.fd, length, offset + BLOCK_ALIGNMENT)
            if len(body) == length and hashlib.sha256(body).digest() == key:
                return body
            self.write(self.EMPTY, offset)
            self.free.append(slot)
        except OSError:
            # A bad local slot is expendable. Verify and serve the upstream
            # block without taking another disk reservation for the failed slot.
            pass
        del self.index[key]
        return None

    def claim(self, key, length, timeout):
        with self._changed:
            if not self._changed.wait_for(lambda: key not in self._pending, timeout):
                raise OriginError("concurrent block fill timed out")
            cached = self._get(key, length)
            if cached is not None or not self.free:
                return cached, False
            self._pending[key] = self.free.pop()
            return None, True

    def _write_block(self, key, body, offset):
        # Publish the digest only after writing its payload. Recovery always
        # verifies the payload against that digest, including after a crash.
        self.write(body, offset + BLOCK_ALIGNMENT)
        self.write(key, offset)

    def finish(self, key, body):
        with self._changed:
            slot = self._pending.pop(key)
            try:
                if body is None:
                    self.free.append(slot)
                    return False
                offset = self.offset(slot)
                try:
                    self._write_block(key, body, offset)
                except OSError:
                    # A failed digest write could have partially published a
                    # key. Reuse the slot only after clearing its header.
                    with suppress(OSError):
                        self.write(self.EMPTY, offset)
                        self.free.append(slot)
                    return False
                self.index[key] = slot
                return True
            finally:
                self._changed.notify_all()


class OriginError(Exception):
    """An upstream range did not prove that it was the pinned artifact."""


class CacheWriteError(Exception):
    """A verified block could not be committed to the SSD arena."""


class ArtifactReader:
    def __init__(self, manifest, origin, arena, timeout=30):
        if manifest.block_bytes != arena.block_bytes:
            raise ValueError("manifest and arena must use the same block size")
        parts = urlsplit(origin)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
            or parts.path not in {"", "/"}
            or parts.query
            or parts.fragment
        ):
            raise ValueError("origin must be a fixed HTTP(S) authority")
        self.manifest, self.arena = manifest, arena
        self.connection_type = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        self.host, self.port, self.timeout = parts.hostname, parts.port, timeout
        self._stats = Counter()
        self._stats_lock = threading.Lock()

    @property
    def stats(self):
        with self._stats_lock:
            return self._stats.copy()

    def record_stats(self, **delta):
        with self._stats_lock:
            self._stats.update(delta)

    def connection(self, timeout=None):
        return self.connection_type(self.host, self.port, timeout=self.timeout if timeout is None else timeout)

    def origin_block(self, conn, name, start, stop, size, key):
        self.record_stats(origin_requests=1)
        try:
            conn.request(
                "GET",
                name,
                headers={"Range": f"bytes={start}-{stop - 1}", "Accept-Encoding": "identity"},
            )
            with conn.getresponse() as reply:
                expected = f"bytes {start}-{stop - 1}/{size}"
                if (
                    reply.status != 206
                    or reply.headers.get_all("Content-Range") != [expected]
                    or reply.headers.get_all("Content-Length") != [str(stop - start)]
                    or reply.getheader("Transfer-Encoding") is not None
                    or reply.getheader("Content-Encoding") not in {None, "identity"}
                ):
                    raise OriginError("origin did not return the requested range")
                body = reply.read(stop - start)
                self.record_stats(origin_bytes=len(body))
        except (OSError, http.client.HTTPException) as error:
            raise OriginError("origin transport failed") from error
        if len(body) != stop - start or hashlib.sha256(body).digest() != key:
            raise OriginError("origin block did not match the manifest digest")
        return body

    def block(self, conn, name, index, *, cache_only=False):
        entry = self.manifest.artifacts[name]
        start = index * self.manifest.block_bytes
        stop = min(start + self.manifest.block_bytes, entry.size)
        key = entry.blocks[index]
        cached, reserved = self.arena.claim(key, stop - start, conn.timeout)
        if cached is not None:
            if not cache_only:
                self.record_stats(cache_hits=1, cache_hit_bytes=len(cached))
            return cached, "cached", 0
        if cache_only and not reserved:
            return b"", "budget_full", 0

        body = None
        try:
            body = self.origin_block(conn, name, start, stop, entry.size, key)
        finally:
            stored = reserved and self.arena.finish(key, body)
        if stored:
            self.record_stats(cache_stored_blocks=1)
        elif cache_only:
            raise CacheWriteError("artifact prefetch cache write failed")
        return body, "stored" if stored else "uncached", len(body)

    def prefetch(self, name, start, count):
        entry = self.manifest.artifacts[name]
        if start < 0 or count <= 0 or start + count > len(entry.blocks):
            raise ValueError("prefetch block interval lies outside the artifact")
        stored = 0
        with closing(self.connection()) as conn:
            for index in range(start, start + count):
                if not self.arena.available:
                    break
                _, outcome, _ = self.block(conn, name, index)
                stored += outcome == "stored"
        return stored

    def prefetch_controlled_block(self, name, index):
        with closing(self.connection(timeout=min(5, self.timeout))) as conn:
            _, outcome, origin_bytes = self.block(conn, name, index, cache_only=True)
        return outcome, origin_bytes

    def read(self, name, start, stop):
        size = self.manifest.block_bytes
        with closing(self.connection()) as conn:
            for index in range(start // size, (stop - 1) // size + 1):
                body, _, _ = self.block(conn, name, index)
                base = index * size
                yield body[max(0, start - base) : stop - base]


def interval(raw_range, size):
    if raw_range is None:
        return 0, size
    found = RANGE.fullmatch(raw_range)
    if not found:
        raise ValueError("expected a single byte range")
    first, last = found.groups()
    if first:
        start = int(first)
        stop = min(size, int(last) + 1) if last else size
    elif last:
        start, stop = max(0, size - int(last)), size
    else:
        raise ValueError("empty range")
    if start >= stop:
        raise ValueError("range outside the artifact")
    return start, stop


class BoundedRangeServer(ThreadingHTTPServer):
    # Workers must release their arena reservations before the arena closes.
    daemon_threads = False
    request_queue_size = MAX_CONCURRENT_REQUESTS

    def __init__(self, address, handler):
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        self._active = set()
        self._active_lock = threading.Lock()
        super().__init__(address, handler)

    def server_bind(self):
        # HTTPServer's reverse lookup can stall startup of a numeric loopback listener.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            try:
                request.setblocking(False)
                request.send(b"HTTP/1.0 503 Service Unavailable\r\n"
                             b"Retry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        with self._active_lock:
            self._active.add(request)
        try:
            super().process_request(request, client_address)
        except Exception:
            self._release_slot(request)
            raise

    def _release_slot(self, request):
        with self._active_lock:
            self._active.remove(request)
        self._slots.release()

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._release_slot(request)

    def server_close(self):
        with self._active_lock:
            active = tuple(self._active)
        for request in active:
            with suppress(OSError):
                request.shutdown(socket.SHUT_RDWR)
        super().server_close()


def range_server(reader, port=0, control_token=None):
    identity = {"manifestSha256": reader.manifest.sha256, "mountId": uuid.uuid4().hex}
    authorization = None
    if control_token is not None:
        if not CONTROL_TOKEN.fullmatch(control_token):
            raise ValueError("control token must contain 20–128 base64url characters")
        authorization = f"Bearer {control_token}".encode()
    links = []
    paths = set(reader.manifest.artifacts)
    if authorization is not None:
        paths.add(MOUNT_IDENTITY)
    for path in sorted(paths):
        name = escape(path[1:], quote=True)
        links.append(f'<li><a href="{name}">{name}</a></li>')
    listing = ("<!doctype html><ul>" + "".join(links) + "</ul>").encode()

    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

        def reply_json(self, value, send_body=True):
            body = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if send_body:
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True

        def control_authorized(self):
            if authorization is None:
                self.send_error(404)
                return False
            credentials = self.headers.get_all("Authorization", [])
            if len(credentials) != 1 or not hmac.compare_digest(credentials[0].encode(), authorization):
                self.send_error(401)
                return False
            return True

        def do_HEAD(self):
            self.reply_to_artifact(send_body=False)

        def do_GET(self):
            if self.path == CONTROL_PATH + "/status":
                if self.control_authorized():
                    self.reply_json({
                        **identity,
                        "blockBytes": reader.manifest.block_bytes,
                        "artifacts": {
                            name: {"blocks": len(entry.blocks), "size": entry.size}
                            for name, entry in reader.manifest.artifacts.items()
                        },
                        "arenaBytes": reader.arena.capacity,
                        "storedBlocks": reader.arena.stored_blocks,
                        "stats": dict(reader.stats),
                    })
                return
            self.reply_to_artifact(send_body=True)

        def do_POST(self):
            if self.path != CONTROL_PATH + "/prefetch-block":
                self.send_error(404)
                return
            if not self.control_authorized():
                return
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers["Transfer-Encoding"] is not None or len(lengths) != 1 or not re.fullmatch(r"[1-9][0-9]{0,3}", lengths[0]) or int(lengths[0]) > 2048:
                self.send_error(400, "invalid prefetch request length")
                return
            try:
                request = json.loads(self.rfile.read(int(lengths[0])))
                if not isinstance(request, dict) or set(request) != {*identity, "activationId", "path", "index"}:
                    raise ValueError("invalid prefetch request fields")
                activation = request["activationId"]
                path, index = artifact_path(request["path"]), request["index"]
                entry = reader.manifest.artifacts.get(path)
                if not isinstance(activation, str) or not CONTROL_ID.fullmatch(activation) or entry is None or type(index) is not int or not 0 <= index < len(entry.blocks):
                    raise ValueError("invalid prefetch block")
            except (UnicodeDecodeError, ValueError):
                self.send_error(400, "invalid prefetch block request")
                return
            if any(request[key] != value for key, value in identity.items()):
                self.send_error(409, "prefetch identity changed")
                return
            try:
                outcome, origin_bytes = reader.prefetch_controlled_block(path, index)
            except OriginError:
                reader.record_stats(origin_errors=1)
                self.send_error(502, "artifact prefetch verification failed")
                return
            except CacheWriteError:
                reader.record_stats(cache_write_errors=1)
                self.send_error(507, "artifact cache write failed")
                return
            self.reply_json({**request, "outcome": outcome, "originBytes": origin_bytes})

        def reply_to_artifact(self, send_body):
            if self.path == MOUNT_IDENTITY and authorization is not None:
                body = json.dumps(identity).encode()
                ranges = self.headers.get_all("Range", [])
                try:
                    if len(ranges) > 1:
                        raise ValueError("one range is supported")
                    start, stop = interval(ranges[0] if ranges else None, len(body))
                except ValueError:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{len(body)}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(206 if ranges else 200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(stop - start))
                if ranges:
                    self.send_header("Content-Range", f"bytes {start}-{stop - 1}/{len(body)}")
                self.end_headers()
                if send_body:
                    self.wfile.write(body[start:stop])
                return
            if self.path == "/":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(listing)))
                self.end_headers()
                if send_body:
                    self.wfile.write(listing)
                return
            entry = reader.manifest.artifacts.get(self.path)
            if entry is None:
                self.send_error(404)
                return
            ranges = self.headers.get_all("Range", [])
            try:
                if len(ranges) > 1:
                    raise ValueError("one range is supported")
                start, stop = interval(ranges[0] if ranges else None, entry.size)
            except ValueError:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{entry.size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            with closing(reader.read(self.path, start, stop)) as stream:
                try:
                    first = next(stream) if send_body else b""
                except OriginError:
                    reader.record_stats(origin_errors=1)
                    self.send_error(502, "artifact range verification failed")
                    return
                self.send_response(206 if ranges else 200)
                if ranges:
                    self.send_header("Content-Range", f"bytes {start}-{stop - 1}/{entry.size}")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(stop - start))
                self.end_headers()
                if not send_body:
                    return
                try:
                    self.wfile.write(first)
                    for data in stream:
                        self.wfile.write(data)
                except OriginError:
                    reader.record_stats(origin_errors=1)
                    self.close_connection = True
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True

        def log_message(self, *_):
            pass

    return BoundedRangeServer(("127.0.0.1", port), Handler)


def create_manifest(block_bytes, files):
    artifacts = []
    for path in files:
        name = artifact_path("/" + path.name)
        with path.open("rb") as source:
            blocks = []
            size = 0
            while data := source.read(block_bytes):
                blocks.append(hashlib.sha256(data).hexdigest())
                size += len(data)
        if size <= 0 or any(a["path"] == name for a in artifacts):
            raise ValueError("manifest artifacts must be nonempty with unique basenames")
        artifacts.append({"path": name, "size": size, "blocks": blocks})
    return {"version": 1, "blockBytes": block_bytes, "artifacts": artifacts}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="action", required=True)
    manifest = subcommands.add_parser("manifest", help="hash trusted local shards")
    manifest.add_argument("--block-bytes", type=int, default=4 * 1024 * 1024)
    manifest.add_argument("files", type=Path, nargs="+")
    for name in ("serve", "prefetch"):
        command = subcommands.add_parser(name)
        command.add_argument("--manifest", type=Path, required=True)
        command.add_argument("--origin", required=True)
        command.add_argument("--arena", type=Path, required=True)
        command.add_argument("--max-bytes", type=int, required=True)
        if name == "serve":
            command.add_argument("--port", type=int, default=0)
            command.add_argument("--control-token-file", type=Path)
        else:
            command.add_argument("--blocks", action="append", nargs=3, required=True, metavar=("PATH", "FIRST", "COUNT"))
    args = parser.parse_args(argv)
    if args.action == "manifest":
        print(json.dumps(create_manifest(block_size(args.block_bytes), args.files)))
        return 0
    pinned = load_manifest(args.manifest)
    with BlockArena(args.arena, pinned.block_bytes, args.max_bytes) as arena:
        reader = ArtifactReader(pinned, args.origin, arena)
        try:
            if args.action == "prefetch":
                for path, first, count in args.blocks:
                    reader.prefetch(path, int(first), int(count))
            else:
                token = args.control_token_file.read_text().strip() if args.control_token_file else None
                with range_server(reader, args.port, control_token=token) as server:
                    print(json.dumps({"listen": f"http://127.0.0.1:{server.server_port}"}), flush=True)
                    server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            print(json.dumps(dict(reader.stats), sort_keys=True), file=sys.stderr)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, OriginError) as error:
        print(f"artifact cache: {error}", file=sys.stderr)
        sys.exit(1)
