# Internal Proxy Setup

Slice X adds per-workload proxy opt-in (`spec.useProxy: true`) so internal callers can route through the local OpenAI-compatible proxy instead of direct workload ports. This is part of the convergence strategy to centralize KV cache, Anthropic translation, and observability in one endpoint. The internal proxy on 7944 only exposes `/v1/*` without auth; all control-plane routes require bearer even on the no-auth port.

## Install launchd agent

```sh
cp scripts/launchd/com.llamactl.internal-proxy.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.llamactl.internal-proxy.plist
```

## Uninstall launchd agent

```sh
launchctl bootout gui/$(id -u)/com.llamactl.internal-proxy || true && rm ~/Library/LaunchAgents/com.llamactl.internal-proxy.plist
```

## Verify route readiness

`GET /health` checks that the proxy process is alive. It does not check local route files, peer snapshots, or model inference.

On a loopback-only no-auth proxy, inspect the serving catalog with:

```sh
curl -sS -i http://127.0.0.1:7944/v1/models
```

An authenticated proxy requires its existing bearer for the same request. The catalog keeps the standard OpenAI model-list shape on success. The `X-Llamactl-Route-Readiness` header distinguishes `ready` (at least one listed route) from `no_routes` (the route sources were readable, but nothing eligible was listed).

If an inventory cannot be read, or if the serving catalog is empty and the agent’s peer poller has no usable snapshot for any configured peer, the route returns HTTP 503 and a JSON error with code `route_discovery_unavailable`. Its reason is `local_runtime_unreadable`, `peer_config_unreadable`, or `peer_snapshots_unavailable`. Paths and credentials are not included. A catalog request can trigger one shared, rate-limited peer refresh and wait up to one second for it. Opt-in declared inventory remains available when there are no serving peers. Expired routes are not advertised, and a previously observed exact peer alias cannot fall through to an unrelated default backend.

After confirming the exact model IDs, send one small `POST /v1/chat/completions` request to a listed chat alias and one `POST /v1/embeddings` request to a listed embedding alias when the node provides both. Check the resulting model identity and an expected response or embedding dimension. A catalog entry alone does not verify inference.

## Per-workload opt-in

Set `useProxy: true` under the workload spec in your manifest YAML, then re-apply:

```yaml
spec:
  node: local
  target:
    kind: rel
    value: llama-7b.gguf
  useProxy: true
```

```sh
llamactl apply -f <your-workload>.yaml
```
