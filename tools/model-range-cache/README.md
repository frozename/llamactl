# Experimental model shard range cache

This tool keeps selected immutable weight fragments on local disk for a later read of the same checkpoint. It serves a fixed manifest on IPv4 loopback with directory listing, HEAD, and single-range GET support. Its standalone proxy and prefetch commands work independently. A llama.cpp ModelHost can also opt in to bounded prefetch immediately before launch.

The arena is one fixed-size sparse file. One process holds its lock. A block's SHA-256 digest identifies its bytes and is checked on every origin fill and cached read. The file-size budget includes the arena and record headers. Filesystem metadata and operating-system page caching are outside this budget. When the arena fills, later misses go directly through the verified source path. This preserves the chosen fragments when a loader scans a shard larger than the arena.

The sidecar serves up to four connections at a time. A connection above that
limit receives HTTP 503 with a one-second retry hint. Client sockets time out
after ten seconds of inactivity. Origin I/O uses a 30-second socket timeout
for reads and a five-second timeout for control prefetch. A large read can
overlap another range request or HEAD. A cache
fill reserves one slot before origin I/O. Requests for the same block can
reuse the verified fill, while unrelated blocks keep their own reservations.
An explicit prefetch with no unreserved slot returns `budget_full` without
fetching a block from the origin.

## Reproduce the loopback benchmark

From the repository root, with Python 3.10 or later on macOS or Linux:

```sh
LLAMACTL_RANGE_CACHE_EVIDENCE=1 PYTHONDONTWRITEBYTECODE=1 \
  python3 -m unittest discover -s tools/model-range-cache -v
```

The test uses two synthetic shards, cache-disabled reads as the baseline, and two subsequent warm scans after reopening the arena. Every reply is checked against the original bytes.

| Measurement                        |  Bytes |
| ---------------------------------- | -----: |
| Origin bytes for one uncached scan | 33,568 |
| One-time prefetch bytes            | 16,384 |
| Origin bytes per warm scan         | 17,184 |
| Origin bytes saved per warm scan   | 16,384 |
| Arena file size, including headers | 28,672 |

The cold prefetch plus the first warm scan consumed 33,568 origin bytes combined. Prefetch can move those reads ahead of activation if a switch is already planned. Reuse on a later activation saves reads. Setup time, cache hashing, model readiness, and inference speed require separate measurement.

## Try an isolated origin

Prepare exact local checkpoint copies whose whole-file digests have already been independently verified. Generate the block manifest from those copies:

```sh
python3 tools/model-range-cache/model_range_cache.py manifest \
  ./trusted-shards/model-00001-of-00002.gguf \
  ./trusted-shards/model-00002-of-00002.gguf > manifest.json
```

With a separate test origin serving those same paths, prefetch one 4 MiB block from each shard and reopen that arena in the read-only proxy:

```sh
python3 tools/model-range-cache/model_range_cache.py prefetch \
  --manifest manifest.json --origin http://127.0.0.1:9091 \
  --arena ./test-weights.arena --max-bytes 16777216 \
  --blocks /model-00001-of-00002.gguf 0 1 \
  --blocks /model-00002-of-00002.gguf 0 1

python3 tools/model-range-cache/model_range_cache.py serve \
  --manifest manifest.json --origin http://127.0.0.1:9091 \
  --arena ./test-weights.arena --max-bytes 16777216 --port 0
```

The first output line reports the proxy URL. Query it with an ordinary HTTP range client. The server reports origin and cache byte counts on a clean Ctrl-C. Use `--max-bytes 0` for a cache-disabled control. Use an independent arena for a different budget or when changing the selected fragments. Arena fills align and verify entire blocks, so tiny random requests can read more origin bytes than the client asks for.

## Owner-side ModelHost activation

Use a test node with an isolated loopback origin, local SSD arena and dedicated read-only mount. Include every split GGUF shard and any runtime companion file in the verified block manifest. Point the HTTP origin at the same artifact basenames. Set the token file's permissions to owner read/write before the test:

```sh
umask 077
openssl rand -hex 32 > ./cache-control-token
python3 tools/model-range-cache/model_range_cache.py serve \
  --manifest ./manifest.json --origin http://127.0.0.1:9091 \
  --arena ./test-weights.arena --max-bytes 16777216 --port 19131 \
  --control-token-file ./cache-control-token
```

On the test owner with rclone and FUSE available, mount the cached HTTP origin as its own directory under the agent's configured models root. Run this in a separate terminal and keep its foreground process available for cleanup:

```sh
rclone mount :http: "$LLAMACTL_MODELS_DIR/fast-load-demo" \
  --http-url http://127.0.0.1:19131/ --read-only --vfs-cache-mode off \
  --dir-cache-time 2s --buffer-size 16M \
  --vfs-read-chunk-size 16M --vfs-read-chunk-size-limit 128M
```

Copy an isolated llama.cpp ModelHost manifest and set its `hostedModels` and the optional `artifactPrefetch` fields. Replace the example digest with the SHA-256 of the exact manifest bytes, and set `tokenRef` to the owner's absolute token path:

```yaml
spec:
  hostedModels:
    - rel: fast-load-demo/model-00001-of-00002.gguf
  artifactPrefetch:
    port: 19131
    tokenRef: file:/path/to/cache-control-token
    manifestSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    timeoutMs: 5000
    maxBytes: 8388608
    blocks:
      - path: /model-00001-of-00002.gguf
        index: 0
      - path: /model-00002-of-00002.gguf
        index: 0
```

Apply the isolated manifest through the existing ModelHost path on an upgraded owner. The same mount directory must expose the sidecar's current identity marker alongside the primary shard. The owner checks the pinned manifest, current marker, primary shard type and exact size, then requests up to 64 explicit blocks sequentially. The configured byte ceiling charges the full declared block size even for short final blocks. The start distinguishes stored, already cached and budget-full results. Successful prefetch emits an `artifact-prefetch` event and writes one JSON receipt to `modelhost.boot.log` before child output. The engine's normal readiness check still determines launch success.

Only the read-only artifact endpoints are unauthenticated, and they bind to IPv4 loopback. The status and prefetch endpoints authenticate using the owner token. Curl can query status without putting the token in argv:

```sh
{ printf 'Authorization: Bearer '; tr -d '\n' < cache-control-token; printf '\n'; } |
  curl --noproxy '*' --fail --silent --show-error -H @- \
    http://127.0.0.1:19131/__llamactl_fast_load/status
```

An arena survives activation, cancellation and reopening. Failed verification and cache writes refuse prefetch. Cancellation prevents subsequent ranges and engine spawn; an in-flight immutable range may finish server-side. A separately managed test mount and cache sidecar are required. ModelHost leaves their ownership with the mount operator. The managed owner checks its admission claim before prefetch and again before engine dispatch. Managed readiness commits still publish ownership and desired state. Cold direct activation works through that owner path. Managed restart eligibility and the legacy same-workload restart fence follow their existing rules. Cross-workload eviction applies and wet profile switches targeting an opted-in host are refused before stop. Profile switches repeat this refusal at the existing owner pre-teardown check. Its synchronous interface is the extension point for future cancellable owner-side switch preflight. The omitted field retains the original launch behavior.

For rollback, restore the original model rel and remove `artifactPrefetch` in the isolated manifest. Use the original transport, wait for the test engine to release its mount, then close the test rclone mount and cache process. Remove the scratch arena and token after their owner exits.

## Qualification boundary

These tests use the actual ModelHost lifecycle with synthetic files and a mock loader. An isolated Linux FUSE test also checked the file transport with synthetic shards through separate direct and warm mounts. Both tests measured saved HTTP bytes. Real checkpoint activation latency and inference speed remain unmeasured.

Use the same pinned shards and runtime for that qualification. Compare direct, cold-prefetch and repeated cached starts. Record remotely received bytes, SSD allocation and throughput, drain time, engine-ready time, first token with a restored prefix and incumbent I/O impact. Verify the model identity and generation before accepting a readiness result.
