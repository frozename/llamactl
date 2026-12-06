# Agent runtime memory

The agent is a control process: it serves tRPC, the OpenAI surface, the tunnel and the Prometheus scrape, and it loads no model weights. Its memory cost is retained buffers, not weights, so it is measured rather than scheduled. This document covers how a node declares the agent's runtime role and memory budget, what the authenticated `GET /metrics` scrape then publishes, how to read those numbers, and the byte caps that bound the state the agent keeps across requests (Part of #367).

## Declaring a role and budget

`llamactl agent serve --runtime-role=<role>` stamps every runtime memory series with a role label, so a fleet that runs several agent flavours can be charted per flavour instead of per pid. `--memory-budget-bytes=<n>` sets the byte budget that role is measured against. Both have environment fallbacks: `LLAMACTL_AGENT_RUNTIME_ROLE` and `LLAMACTL_AGENT_MEMORY_BUDGET_BYTES`. A flag wins over its environment variable (`resolveServeRuntimeIdentity` in `packages/cli/src/commands/agent.ts`).

A role matches `^[a-z][a-z0-9_-]{0,31}$`: a lowercase letter, then up to 31 more characters from `a-z`, `0-9`, `_` or `-`. A budget is a positive integer byte count up to `Number.MAX_SAFE_INTEGER`.

An invalid value — from a flag or from the environment — makes serve print one of `agent serve: invalid --runtime-role:`, `agent serve: invalid --memory-budget-bytes:`, `agent serve: invalid LLAMACTL_AGENT_RUNTIME_ROLE:` or `agent serve: invalid LLAMACTL_AGENT_MEMORY_BUDGET_BYTES:` and exits 1 before it reads `agent.yaml`: the identity is validated in `resolveServeRuntimeIdentity`, ahead of the config load in the serve path, so a typo never produces a half-started agent with an unnamed budget.

A budget without a role is reported under the role `agent`. The role and the budget are independent inputs: `--memory-budget-bytes` alone is a valid way to watch one process against a number without inventing a new role name.

Without either, the agent installs no process memory reader — `applyAgentRuntimeIdentity` in `packages/remote/src/server/serve.ts` returns while both options are undefined. `llamactl_agent_runtime_memory_bytes` then carries only the `process.memoryUsage()` kinds under role `agent`, with no footprint kind, no split kinds and no budget series. Absent series mean "not configured", never "zero": a role that was never declared is distinguishable from a role that is idle.

## Series on /metrics

All four gauges live on the agent's authenticated `GET /metrics` scrape (`packages/remote/src/server/metrics.ts`). The endpoint takes the same `Authorization: Bearer <token>` header as the rest of the agent surface, so a Prometheus job needs a node token; nothing about the memory series changes what is exposed to an unauthenticated caller.

- `llamactl_agent_runtime_memory_bytes{role,node,kind}` — one series per kind that read successfully on this scrape.
- `llamactl_agent_runtime_memory_budget_bytes{role,node}` — the configured budget for the role.
- `llamactl_agent_runtime_memory_charged_bytes{role,node,basis}` — the bytes charged against that budget, labelled with the basis that produced them.
- `llamactl_agent_runtime_memory_over_budget{role,node}` — 1 when the charge exceeds the budget, 0 when it is within it.

The budget, charged and over-budget series are present only when a budget is set, and each kind is published only when its own read succeeded. A missing series is unknown, never zero.

| kind            | source                  | meaning                                                                        |
| --------------- | ----------------------- | ------------------------------------------------------------------------------ |
| `rss`           | `process.memoryUsage()` | resident set size as the JS runtime reports it; the fallback charge basis.     |
| `heap_used`     | `process.memoryUsage()` | bytes in use on the JS heap; a subset of the process charge, never additive.   |
| `heap_total`    | `process.memoryUsage()` | bytes the JS runtime reserved for the heap; a subset of the process charge.    |
| `external`      | `process.memoryUsage()` | memory held outside the heap by JS-visible objects; a subset, not an addition. |
| `array_buffers` | `process.memoryUsage()` | bytes in `ArrayBuffer`/`SharedArrayBuffer` backing stores.                     |
| `footprint`     | process memory reader   | the single charged quantity when it reads ok; see Reading the numbers.         |
| `rss_anon`      | process memory reader   | anonymous resident pages, Linux `/proc/self/status` only.                      |
| `rss_file`      | process memory reader   | file-backed resident pages (binary, mmap'd data), Linux only.                  |
| `rss_shmem`     | process memory reader   | shared resident pages (tmpfs, shared mappings), Linux only.                    |
| `swap`          | process memory reader   | swapped-out bytes for this process (`VmSwap`), Linux only.                     |

## Reading the numbers

Footprint is read per platform, and the `source` label on the read says which path produced it: `darwin:proc_pid_rusage ri_phys_footprint` on macOS, where `bun:ffi` is loaded only on the first macOS read so Linux agents and agents that are never scraped never dlopen anything, and `linux:/proc/self/status RssAnon+VmSwap` on Linux (`packages/remote/src/server/process-memory.ts`). Any other platform reports the footprint as unsupported, which pushes the charge onto the fallback basis below.

The budget charges a single basis: `basis="footprint"` when the footprint reads ok, else `basis="rss"` from `process.memoryUsage()`. On the scrape, a footprint read that reports ok but carries negative or NaN bytes is treated as unsupported before the charge is computed (`footprintMemoryReading` in `packages/remote/src/server/metrics.ts`): no `footprint` kind is published for it and the charge falls back to `basis="rss"`. The stricter rule in `evaluateRuntimeMemoryBudget` (`packages/core/src/resources/memory.ts`), which refuses the verdict for a malformed ok footprint instead of falling back to RSS, applies only to a caller that passes it such a reading directly; the scrape never does.

The split kinds, the JS heap, external memory and the device counters are attribution only and are never summed into the charge. JS and external memory are subsets of the process charge, so adding them double-counts; `rss_shmem` and `rss_file` are shared or reclaimable, so charging them would blame this process for pages the whole machine is using.

`llamactl_agent_runtime_memory_over_budget` is 1 only when the charged bytes exceed the budget: a budget exactly equal to the charge counts as within it (`withinBudget: chargedBytes <= budget.maxBytes`).

The budget is observability only. The agent never restarts itself, never forces a GC and never refuses work because it went over budget; over-budget is an alert condition for an operator, not a control-loop input. Raising or lowering a budget changes no behaviour, only the series.

One caveat when reading macOS numbers by hand: a vmmap `IOAccelerator` region can be Bun's mimalloc arena, because mimalloc tags its anonymous mappings 100 and the SDK defines `VM_MEMORY_IOACCELERATOR` as 100. The region label alone is therefore not evidence of Metal buffers, and neither it nor a large footprint is evidence of an in-process model on a control node.

## Bounded retained state

Before the series existed, the #367 slices landed as caps: each constant below bounds a buffer the agent or the fleet supervisor keeps across requests, so one oversized peer response cannot grow the heap without limit.

| name                                 | bound        | file                                                      |
| ------------------------------------ | ------------ | --------------------------------------------------------- |
| `PEER_SNAPSHOT_MAX_BODY_BYTES`       | 2 MiB        | `packages/remote/src/server/peer-snapshot-poller.ts`      |
| `PEER_FETCH_MAX_BODY_BYTES`          | 2 MiB        | `packages/fleet-supervisor/src/peer-fetch.ts`             |
| `REGISTER_MAX_BODY_BYTES`            | 64 KiB       | `packages/remote/src/server/register.ts`                  |
| `TUNNEL_RELAY_MAX_BODY_BYTES`        | 16 MiB       | `packages/remote/src/server/tunnel-relay.ts`              |
| `SESSIONS_INGEST_MAX_QUEUED_BYTES`   | 4 MiB        | `packages/remote/src/search/ingest/sessions.ts`           |
| `SESSIONS_INGEST_MAX_QUEUED_RECORDS` | 4096 records | `packages/remote/src/search/ingest/sessions.ts`           |
| `CHAT_MAX_QUEUED_BYTES`              | 32 MiB       | `packages/remote/src/server/chat-admission.ts`            |
| `RAG_CHAT_MAX_BODY_BYTES`            | 32 MiB       | `packages/remote/src/server/rag-chat-endpoint.ts`         |
| `RAG_FILE_MAX_BYTES`                 | 8 MiB        | `packages/remote/src/rag/pipeline/fetchers/filesystem.ts` |
| `RAG_HTTP_PAGE_MAX_BODY_BYTES`       | 8 MiB        | `packages/remote/src/rag/pipeline/fetchers/http.ts`       |
| `RAG_HTTP_ROBOTS_MAX_BODY_BYTES`     | 512 KiB      | `packages/remote/src/rag/pipeline/fetchers/http.ts`       |

The peer caps bound a body that is decoded on every poll or pull tick; the register cap is an unauthenticated pre-auth body limit, since the payload is a bootstrap token plus a small blob; the tunnel relay cap matches one tunnel frame, because a body larger than a frame can never reach the node and is refused at the HTTP edge instead of being buffered; the session ingest caps drop the oldest queued records once either limit is hit, so a stalled search index degrades to lost history rather than unbounded growth. The chat admission cap refuses a chat, messages, responses or completions body that admission would refuse anyway (`QueueBytesExceeded`, 413) once its declared length or its running byte count passes 32 MiB, and stops reading instead of buffering the whole body first. Chat admission is opt-in, so without `LLAMACTL_CHAT_ADMISSION_MAX_EXECUTIONS` the agent hands `/v1/chat/completions` straight to the RAG chat endpoint, which now stops reading and answers 413 once the declared length or the running byte count passes the same 32 MiB, instead of buffering the whole body as text first. The RAG HTTP fetcher caps bound one crawled response: a page whose declared length or running byte count passes 8 MiB is skipped with a warning instead of being buffered, and robots.txt is parsed from its first 512 KiB only, dropping a truncated last line (RFC 9309 allows a parsing limit of at least 500 KiB). The RAG source file cap bounds the filesystem and git fetchers the same way: a filesystem or git source file larger than 8 MiB is skipped with a warning before it is read, instead of being buffered whole to run the 512-byte binary check. These caps landed as separate #367 slices (#977, #1067, #1100, #1077, #1005, #1161, #1185 and #1263), and the values above are the live ones.
