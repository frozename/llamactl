"""Hermetic tests for the bounded artifact range cache."""

import hashlib
import http.client
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from model_range_cache import (
    BLOCK_ALIGNMENT,
    MAX_CONCURRENT_REQUESTS,
    ArtifactReader,
    BlockArena,
    load_manifest,
    range_server,
)


@contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join(timeout=2)


def exchange(origin, path, *, method="GET", byte_range=None, body=None, token=None):
    conn = http.client.HTTPConnection(origin.removeprefix("http://"), timeout=2)
    try:
        headers = {"Range": byte_range} if byte_range else {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        conn.close()


class RangeCacheTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.a = "/model-00001-of-00002.gguf"
        self.b = "/model-00002-of-00002.gguf"
        self.block = 2 * 4096
        self.payloads = {
            self.a: b"a" * self.block + b"b" * self.block + b"c" * 300,
            self.b: b"d" * self.block + b"e" * self.block + b"f" * 500,
        }
        self.origin_ranges = []
        self.origin_ports = []
        self.origin_mode = "normal"
        self.cache = self.directory / "weights.cache"
        self.cap = BLOCK_ALIGNMENT + 2 * (self.block + BLOCK_ALIGNMENT)
        manifest = {
            "version": 1,
            "blockBytes": self.block,
            "artifacts": [
                {
                    "path": name,
                    "size": len(body),
                    "blocks": [
                        hashlib.sha256(body[i : i + self.block]).hexdigest()
                        for i in range(0, len(body), self.block)
                    ],
                }
                for name, body in self.payloads.items()
            ],
        }
        self.manifest_path = self.directory / "manifest.json"
        self.manifest_path.write_text(json.dumps(manifest))
        self.manifest = load_manifest(self.manifest_path)

    def test_loopback_bind_preserves_authenticated_prefetch_and_mount_witness(self):
        token = "isolated-fixture-secret"
        status_path = "/__llamactl_fast_load/status"
        prefetch_path = "/__llamactl_fast_load/prefetch-block"
        witness = "/llamactl-fast-load-identity.json"
        with serving(self.make_origin()) as origin:
            with BlockArena(self.cache, self.block, self.cap) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                with patch(
                    "socket.gethostbyaddr", side_effect=AssertionError("unexpected reverse lookup")
                ) as resolve:
                    server = range_server(reader, control_token=token)
                with serving(server) as address:
                    resolve.assert_not_called()
                    self.assertEqual(server.server_address[0], "127.0.0.1")
                    self.assertEqual(exchange(address, status_path)[0], 401)
                    self.assertNotIn("secret", exchange(address, status_path, token="wrong")[2].decode())
                    status = json.loads(exchange(address, status_path, token=token)[2])
                    identity = json.loads(exchange(address, witness)[2])
                    marker = exchange(address, witness)[2]
                    self.assertEqual(exchange(address, witness, method="HEAD")[1]["Content-Length"], str(len(marker)))
                    self.assertEqual(exchange(address, witness, byte_range="bytes=0-19")[::2], (206, marker[:20]))
                    self.assertEqual(identity["manifestSha256"], self.manifest.sha256)
                    self.assertEqual(identity["mountId"], status["mountId"])
                    self.assertIn(witness[1:].encode(), exchange(address, "/")[2])
                    event = {"activationId": "1" * 32, "manifestSha256": "0" * 64,
                             "mountId": identity["mountId"], "path": self.a, "index": 0}

                    def prefetch(**values):
                        payload = json.dumps({**event, **values})
                        return exchange(address, prefetch_path, method="POST", body=payload, token=token)

                    self.assertEqual(prefetch()[0], 409)
                    self.assertEqual(prefetch(manifestSha256=self.manifest.sha256, mountId="2" * 32)[0], 409)
                    event["manifestSha256"] = self.manifest.sha256
                    self.assertEqual(prefetch(index=999)[0], 400)
                    self.assertEqual(self.origin_ranges, [])
                    with patch.object(arena, "_write_block", side_effect=OSError("fixture cache write failure")):
                        self.assertEqual(prefetch()[0], 507)
                    self.assertEqual(json.loads(prefetch()[2])["originBytes"], self.block)
                    self.assertEqual(json.loads(prefetch()[2])["outcome"], "cached")
                    self.assertEqual(json.loads(prefetch(path=self.b)[2])["outcome"], "stored")
                    self.assertEqual(json.loads(prefetch(index=1)[2])["outcome"], "budget_full")
                    self.assertEqual(exchange(address, self.a, byte_range=f"bytes=0-{self.block - 1}")[::2],
                                     (206, self.payloads[self.a][:self.block]))
                    self.assertEqual(len(self.origin_ranges), 3)
                    self.assertEqual(json.loads(exchange(address, status_path, token=token)[2])["storedBlocks"], 2)

    def make_origin(self, before_body=None):
        test = self

        class Origin(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            timeout = 5

            def log_message(self, *_):
                pass

            def do_GET(self):
                first, last = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", self.headers["Range"]).groups())
                full = test.payloads[self.path]
                body = full[first : last + 1]
                test.origin_ranges.append((self.path, first, last, len(body)))
                test.origin_ports.append(self.client_address[1])
                self.send_response(206)
                suffix = len(full) + (1 if test.origin_mode == "wrong-range" else 0)
                self.send_header("Content-Range", f"bytes {first}-{last}/{suffix}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if test.origin_mode == "wrong-range":
                    self.close_connection = True
                if test.origin_mode == "bad-digest" or (test.origin_mode == "later-bad-digest" and first > 0):
                    body = bytes([body[0] ^ 1]) + body[1:]
                if before_body is not None:
                    before_body(self.path, first)
                self.wfile.write(body)

        return ThreadingHTTPServer(("127.0.0.1", 0), Origin)

    def test_paused_body_does_not_block_another_head_or_range(self):
        paused = threading.Event()
        release = threading.Event()

        def before_body(name, start):
            if name == self.a and start == self.block:
                paused.set()
                release.wait(5)

        with serving(self.make_origin(before_body)) as origin:
            with BlockArena(self.cache, self.block, 0) as arena:
                with serving(range_server(ArtifactReader(self.manifest, origin, arena))) as proxy:
                    conn = http.client.HTTPConnection(proxy.removeprefix("http://"), timeout=2)
                    try:
                        conn.request("GET", self.a)
                        response = conn.getresponse()
                        whole = self.payloads[self.a]
                        self.assertEqual(response.read(self.block), whole[:self.block])
                        self.assertTrue(paused.wait(2))
                        try:
                            head = exchange(proxy, self.b, method="HEAD")
                            separate = exchange(proxy, self.b, byte_range="bytes=1-32")
                        except TimeoutError:
                            self.fail("an independent HEAD or GET blocked behind the paused body")
                        self.assertEqual((head[0], int(head[1]["Content-Length"]), head[2]),
                                         (200, len(self.payloads[self.b]), b""))
                        self.assertEqual(separate[::2], (206, self.payloads[self.b][1:33]))
                        release.set()
                        self.assertEqual(response.read(), whole[self.block:])
                    finally:
                        release.set()
                        conn.close()

    def test_overlapping_prefetch_reserves_the_last_slot_and_reports_own_bytes(self):
        paused = threading.Event()
        release = threading.Event()
        token = "isolated-fixture-secret"

        def before_body(name, _):
            if name == self.a:
                paused.set()
                release.wait(5)

        with serving(self.make_origin(before_body)) as origin:
            cap = BLOCK_ALIGNMENT + self.block + BLOCK_ALIGNMENT
            with BlockArena(self.cache, self.block, cap) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                with serving(range_server(reader, control_token=token)) as proxy:
                    status_path = "/__llamactl_fast_load/status"
                    status = json.loads(exchange(proxy, status_path, token=token)[2])

                    def prefetch(name, activation_id):
                        payload = json.dumps({
                            "manifestSha256": status["manifestSha256"], "mountId": status["mountId"],
                            "activationId": activation_id, "path": name, "index": 0,
                        })
                        return exchange(proxy, "/__llamactl_fast_load/prefetch-block",
                                        method="POST", body=payload, token=token)

                    with ThreadPoolExecutor(max_workers=1) as executor:
                        first = executor.submit(prefetch, self.a, "1" * 32)
                        try:
                            self.assertTrue(paused.wait(2))
                            code, _, body = prefetch(self.b, "2" * 32)
                            self.assertEqual(code, 200)
                            self.assertEqual((json.loads(body)["outcome"], json.loads(body)["originBytes"]),
                                             ("budget_full", 0))
                            self.assertEqual([row[0] for row in self.origin_ranges], [self.a])
                        finally:
                            release.set()
                        code, _, body = first.result(timeout=2)
                    self.assertEqual(code, 200)
                    self.assertEqual((json.loads(body)["outcome"], json.loads(body)["originBytes"]),
                                     ("stored", self.block))
                    self.assertEqual(reader.stats["cache_stored_blocks"], 1)
                    self.assertEqual(reader.stats["origin_bytes"], self.block)
                    self.assertEqual(self.cache.stat().st_size, cap)

    def test_saturated_server_refuses_extra_work_and_recovers(self):
        ready = threading.Event()
        release = threading.Event()
        arrivals = []
        arrivals_lock = threading.Lock()

        def before_body(name, start):
            with arrivals_lock:
                arrivals.append((name, start))
                if len(arrivals) == MAX_CONCURRENT_REQUESTS:
                    ready.set()
            release.wait(5)

        requests = [(name, offset) for name in self.payloads for offset in (0, self.block)]
        self.assertEqual(len(requests), MAX_CONCURRENT_REQUESTS)
        with serving(self.make_origin(before_body)) as origin:
            with BlockArena(self.cache, self.block, 0) as arena:
                with serving(range_server(ArtifactReader(self.manifest, origin, arena))) as proxy:
                    with ThreadPoolExecutor(max_workers=MAX_CONCURRENT_REQUESTS) as executor:
                        pending = [
                            executor.submit(exchange, proxy, name, byte_range=f"bytes={offset}-{offset}")
                            for name, offset in requests
                        ]
                        try:
                            self.assertTrue(ready.wait(2), "independent ranges did not fill the worker cap")
                            status, headers, body = exchange(proxy, self.b, method="HEAD")
                            self.assertEqual((status, headers.get("Retry-After"), body), (503, "1", b""))
                            self.assertCountEqual(arrivals, requests)
                        finally:
                            release.set()
                        for (name, offset), future in zip(requests, pending):
                            self.assertEqual(future.result(timeout=2)[::2],
                                             (206, self.payloads[name][offset:offset + 1]))
                    self.assertEqual(exchange(proxy, self.b, method="HEAD")[0], 200)

    def test_idle_client_socket_times_out_and_releases_its_worker(self):
        with BlockArena(self.cache, self.block, 0) as arena:
            reader = ArtifactReader(self.manifest, "http://127.0.0.1:1", arena)
            server = range_server(reader)
            with patch.object(server.RequestHandlerClass, "timeout", 0.1):
                with serving(server) as proxy:
                    with socket.create_connection(("127.0.0.1", server.server_port), timeout=2) as idle:
                        idle.sendall(b"HEAD / HTTP/1.0\r\nHost:")
                        self.assertEqual(idle.recv(1), b"")
                    self.assertEqual(exchange(proxy, self.a, method="HEAD")[0], 200)
                    self.assertEqual(reader.stats["origin_requests"], 0)

    def test_overlapping_same_block_prefetch_reuses_verified_bytes(self):
        paused = threading.Event()
        release = threading.Event()
        waiting = threading.Event()

        def before_body(name, _):
            if name == self.a:
                paused.set()
                release.wait(5)

        with serving(self.make_origin(before_body)) as origin:
            with BlockArena(self.cache, self.block, self.cap) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                wait_for = arena._changed.wait_for

                def observe_wait(predicate, timeout):
                    if not predicate():
                        waiting.set()
                    return wait_for(predicate, timeout)

                with patch.object(arena._changed, "wait_for", side_effect=observe_wait):
                    with ThreadPoolExecutor(max_workers=2) as executor:
                        first = executor.submit(reader.prefetch_controlled_block, self.a, 0)
                        try:
                            self.assertTrue(paused.wait(2))
                            second = executor.submit(reader.prefetch_controlled_block, self.a, 0)
                            self.assertTrue(waiting.wait(2))
                            self.assertEqual(len(self.origin_ranges), 1)
                        finally:
                            release.set()
                        self.assertEqual(first.result(timeout=2), ("stored", self.block))
                        self.assertEqual(second.result(timeout=2), ("cached", 0))
                self.assertEqual(len(self.origin_ranges), 1)
                self.assertEqual(reader.stats["origin_bytes"], self.block)
                self.assertEqual(arena.stored_blocks, 1)

    def test_warm_scan_reuses_prefetched_fragments_even_after_larger_scans_and_restart(self):
        with serving(self.make_origin()) as origin:
            with BlockArena(self.cache, self.block, 0) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                with serving(range_server(reader)) as proxy:
                    for name, data in self.payloads.items():
                        self.assertEqual(exchange(proxy, name)[2], data)
                baseline = sum(row[3] for row in self.origin_ranges)
                self.assertEqual(baseline, sum(map(len, self.payloads.values())))
            self.assertFalse(self.cache.exists())

            with BlockArena(self.cache, self.block, self.cap) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                self.assertEqual(reader.prefetch(self.a, 0, 1), 1)
                self.assertEqual(reader.prefetch(self.b, 0, 1), 1)
                self.assertEqual(reader.prefetch(self.b, 1, 1), 0)
                self.assertEqual(self.cache.stat().st_size, self.cap)
                self.assertEqual(reader.stats["origin_bytes"], 2 * self.block)

            for _ in range(2):
                self.origin_ranges.clear()
                with BlockArena(self.cache, self.block, self.cap) as arena:
                    reader = ArtifactReader(self.manifest, origin, arena)
                    with serving(range_server(reader)) as proxy:
                        for name, data in self.payloads.items():
                            self.assertEqual(exchange(proxy, name)[2], data)
                    warm = sum(row[3] for row in self.origin_ranges)
                    self.assertEqual(warm, baseline - 2 * self.block)
                    self.assertEqual(reader.stats["cache_hits"], 2)
                    self.assertEqual(reader.stats["origin_bytes"], warm)
                    self.assertEqual(self.cache.stat().st_size, self.cap)
                    self.assertEqual({p.name for p in self.directory.iterdir()}, {"weights.cache", "manifest.json"})

            if os.environ.get("LLAMACTL_RANGE_CACHE_EVIDENCE") == "1":
                print(json.dumps({
                    "fixture": "two deterministic synthetic shards",
                    "baseline_origin_bytes": baseline,
                    "prefetch_origin_bytes": 2 * self.block,
                    "warm_origin_bytes_per_scan": warm,
                    "warm_origin_bytes_saved_per_scan": baseline - warm,
                    "verified_warm_scans_after_reopen": 2,
                    "arena_file_bytes": self.cap,
                    "block_payload_bytes": self.block,
                }, sort_keys=True))

    def test_head_and_range_protocol_with_tail_and_cross_block_requests(self):
        with serving(self.make_origin()) as origin, BlockArena(self.cache, self.block, self.cap) as arena:
            with serving(range_server(ArtifactReader(self.manifest, origin, arena))) as proxy:
                data = self.payloads[self.a]
                status, headers, body = exchange(proxy, self.a, method="HEAD")
                self.assertEqual((status, int(headers["Content-Length"]), body), (200, len(data), b""))
                self.assertEqual(self.origin_ranges, [])
                for spec, start, stop in (
                    (f"bytes={self.block - 3}-{self.block + 7}", self.block - 3, self.block + 8),
                    ("bytes=-18", len(data) - 18, len(data)),
                    (f"bytes={len(data) - 18}-", len(data) - 18, len(data)),
                    ("bytes=0-999999", 0, len(data)),
                ):
                    status, headers, body = exchange(proxy, self.a, byte_range=spec)
                    self.assertEqual(status, 206)
                    self.assertEqual(headers["Accept-Ranges"], "bytes")
                    self.assertEqual(headers["Content-Range"], f"bytes {start}-{stop - 1}/{len(data)}")
                    self.assertEqual(body, data[start:stop])
                for spec in ("bytes=1000000-", "bytes=3-2", "bytes=0-1,3-4", "bytes=-0"):
                    status, headers, _ = exchange(proxy, self.a, byte_range=spec)
                    self.assertEqual((status, headers["Content-Range"]), (416, f"bytes */{len(data)}"))
                self.assertEqual(exchange(proxy, "/not-a-shard")[0], 404)
                self.assertEqual(exchange(proxy, self.a + "?variant=other")[0], 404)

    def test_root_listing_discloses_only_pinned_shards_and_supports_head(self):
        with serving(self.make_origin()) as origin, BlockArena(self.cache, self.block, 0) as arena:
            with serving(range_server(ArtifactReader(self.manifest, origin, arena))) as proxy:
                status, headers, body = exchange(proxy, "/")
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
                self.assertIn(self.a[1:].encode(), body)
                self.assertIn(self.b[1:].encode(), body)
                self.assertEqual(exchange(proxy, "/", method="HEAD")[2], b"")
                self.assertEqual(self.origin_ranges, [])

    def test_sequential_misses_reuse_the_origin_connection_within_one_read(self):
        with serving(self.make_origin()) as origin, BlockArena(self.cache, self.block, 0) as arena:
            with serving(range_server(ArtifactReader(self.manifest, origin, arena))) as proxy:
                self.assertEqual(exchange(proxy, self.a)[2], self.payloads[self.a])
                self.assertEqual(len(self.origin_ranges), 3)
                self.assertEqual(len(set(self.origin_ports)), 1)

    def test_origin_contract_and_content_digest_failure_never_poison_cache(self):
        with serving(self.make_origin()) as origin, BlockArena(self.cache, self.block, self.cap) as arena:
            reader = ArtifactReader(self.manifest, origin, arena)
            with serving(range_server(reader)) as proxy:
                for mode in ("wrong-range", "bad-digest"):
                    self.origin_mode = mode
                    self.assertEqual(exchange(proxy, self.a, byte_range="bytes=0-20")[0], 502)
                self.origin_mode = "normal"
                self.assertEqual(exchange(proxy, self.a, byte_range="bytes=0-20")[2], b"a" * 21)
                self.assertEqual(exchange(proxy, self.a, byte_range="bytes=0-20")[2], b"a" * 21)
                self.assertEqual((len(self.origin_ranges), reader.stats["cache_hits"]), (3, 1))

    def test_later_invalid_block_truncates_the_response_before_sending_bad_data(self):
        with serving(self.make_origin()) as origin, BlockArena(self.cache, self.block, self.cap) as arena:
            reader = ArtifactReader(self.manifest, origin, arena)
            self.origin_mode = "later-bad-digest"
            with serving(range_server(reader)) as proxy:
                with self.assertRaises(http.client.IncompleteRead) as raised:
                    exchange(proxy, self.a)
                self.assertEqual(raised.exception.partial, self.payloads[self.a][:self.block])
                self.assertEqual(reader.stats["origin_errors"], 1)
                self.origin_mode = "normal"
                self.assertEqual(exchange(proxy, self.a)[2], self.payloads[self.a])

    def test_corrupted_disk_payload_is_replaced_under_same_bound(self):
        with serving(self.make_origin()) as origin:
            with BlockArena(self.cache, self.block, self.cap) as arena:
                ArtifactReader(self.manifest, origin, arena).prefetch(self.a, 0, 1)
            with self.cache.open("r+b") as file:
                file.seek(2 * BLOCK_ALIGNMENT)
                file.write(b"wrong")
            with BlockArena(self.cache, self.block, self.cap) as arena:
                reader = ArtifactReader(self.manifest, origin, arena)
                with serving(range_server(reader)) as proxy:
                    self.assertEqual(exchange(proxy, self.a, byte_range="bytes=0-20")[2], b"a" * 21)
                    self.assertEqual(exchange(proxy, self.a, byte_range="bytes=0-20")[2], b"a" * 21)
                self.assertEqual((len(self.origin_ranges), reader.stats["cache_hits"]), (2, 1))
                self.assertEqual(self.cache.stat().st_size, self.cap)

    def test_arena_requires_exclusive_owner_and_refuses_incompatible_geometry(self):
        with BlockArena(self.cache, self.block, self.cap):
            with self.assertRaisesRegex(OSError, "already in use"):
                with BlockArena(self.cache, self.block, self.cap):
                    self.fail("second writer admitted")
        with self.assertRaisesRegex(ValueError, "geometry"):
            with BlockArena(self.cache, self.block, self.cap + self.block + BLOCK_ALIGNMENT):
                self.fail("existing arena resized")
        self.assertEqual(self.cache.stat().st_size, self.cap)

    def test_cli_generates_manifest_prefetches_and_serves_verifiable_bytes(self):
        script = Path(__file__).with_name("model_range_cache.py")
        paths = []
        for name, data in self.payloads.items():
            path = self.directory / name[1:]
            path.write_bytes(data)
            paths.append(str(path))
        generated = subprocess.run(
            [sys.executable, str(script), "manifest", "--block-bytes", str(self.block), *paths],
            check=True,
            capture_output=True,
        )
        self.assertEqual(json.loads(generated.stdout), json.loads(self.manifest_path.read_bytes()))

        with serving(self.make_origin()) as origin:
            common = [
                "--manifest", str(self.manifest_path), "--origin", origin,
                "--arena", str(self.cache), "--max-bytes", str(self.cap),
            ]
            prefetch = subprocess.run(
                [sys.executable, str(script), "prefetch", *common, "--blocks", self.a, "0", "1"],
                check=True,
                capture_output=True,
            )
            self.assertEqual(json.loads(prefetch.stderr)["cache_stored_blocks"], 1)
            with subprocess.Popen(
                [sys.executable, str(script), "serve", *common],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            ) as server:
                try:
                    listen = json.loads(server.stdout.readline())["listen"]
                    self.assertEqual(exchange(listen, self.a, byte_range="bytes=0-63")[2], b"a" * 64)
                finally:
                    if server.poll() is None:
                        server.send_signal(signal.SIGINT)
                    _, stats = server.communicate(timeout=2)
                self.assertEqual(server.returncode, 0)
                self.assertEqual(json.loads(stats)["cache_hits"], 1)
            self.assertEqual(len(self.origin_ranges), 1)

    def test_manifest_rejects_unverified_or_duplicate_shards(self):
        cfg = json.loads(self.manifest_path.read_bytes())
        for path in ("/../other.gguf", "http://elsewhere/file.gguf", "/escaped%2fother.gguf"):
            cfg["artifacts"][0]["path"] = path
            self.manifest_path.write_text(json.dumps(cfg))
            with self.assertRaises(ValueError):
                load_manifest(self.manifest_path)
        cfg["artifacts"][0]["path"] = self.b
        self.manifest_path.write_text(json.dumps(cfg))
        with self.assertRaises(ValueError):
            load_manifest(self.manifest_path)
        cfg["artifacts"][0]["path"] = self.a
        cfg["artifacts"][0]["blocks"].pop()
        self.manifest_path.write_text(json.dumps(cfg))
        with self.assertRaises(ValueError):
            load_manifest(self.manifest_path)


if __name__ == "__main__":
    unittest.main()
