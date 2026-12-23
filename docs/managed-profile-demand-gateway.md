# Private managed-profile demand gateway

A Bun gateway can opt in to selecting an existing managed residency profile when a
client requests one exact model alias. This is a programmatic overlay, not a new agent
route or a flag. Empty bindings preserve the existing handler untouched. Do not mount
the overlay before private ingress authentication, since admitting a mapped chat can
request a real switch on its owner.

## Running from source

`packages/remote/src/proxy/managed-profile-gateway-main.ts` is the source
entrypoint for the loopback fleet-profile gateway. It reads these environment
variables:

- `FLEET_PROFILE_BINDINGS` — required path to the JSON binding list. An empty
  array is valid and leaves chat traffic to the fallback.
- `FLEET_PROFILE_CONFIG` — required path to the kubeconfig used to resolve
  owner nodes and credentials.
- `FLEET_PROFILE_SEATS` — optional path to the JSON seat map
  `{ owner: { profile: seat } }`. A missing file leaves an empty map, so every
  migrate-away is refused as busy.
- `FLEET_PROFILE_PENUMBRA_STATE` — optional daemon state directory containing
  the `port` and `token` files used for the handoff-drain query. Without it,
  the drain check fails closed.
- `FLEET_PROFILE_SHADOW_SNAPSHOT` — optional absolute path for the parked-request
  shadow snapshot. Set but empty is rejected at startup, as in the bundle.
- `LLAMACTL_INCLUDED_RELAY_FILE` — optional absolute path to the included-relay
  settings file. When unset, `/included` returns unavailable.
- `FLEET_PROFILE_PORT` — optional loopback listen port, defaulting to 7947. Set
  but empty is rejected at startup, as in the bundle.

The ready line is written to stdout; error events
(`profile_gateway_seats_invalid`, `profile_parking_snapshot_write_error`) go to
stderr.

The first source-build swap must add `FLEET_PROFILE_SEATS` and
`LLAMACTL_INCLUDED_RELAY_FILE` to the launch agent environment.

## Loopback gateway contract

A loopback gateway composed from these libraries keeps one route, header and
error-envelope contract, whether it is built from this repository or composed
separately. Synthetic fixtures in `packages/remote/test/fixtures/gateway-bundle/`
pin it, and a report-only replay checks the repo-built composition against
them. Bundle hashes, launch commands and supervisor details stay outside this
repository. Replacing a separately composed gateway with a repo-built unit is
decision WP-094 (#1670).

The contract comes from the outer handler in
`packages/remote/src/proxy/managed-profile-gateway-server.ts`, the overlay in
`packages/remote/src/proxy/managed-profile-demand-gateway.ts`, the agent behind
the fallback (`packages/remote/src/server/serve.ts` with
`packages/core/src/openaiProxy.ts`) and `relayIncluded` in
`packages/remote/src/server/included-relay.ts`. The listener matches routes in
this order:

1. `GET /health` is answered by the gateway itself.
2. While the gateway stops, every other route gets 503
   `{"error":{"code":"gateway_stopping"}}`.
3. `/included/` goes to `relayIncluded`.
4. `/v1/` goes to the overlay, which passes everything but mapped chat to the
   agent unchanged.
5. Anything else gets 404 with an empty body.

Per route:

- `GET /health`: 200 JSON with `status: "ok"` and the `bindings` count, or 503
  with `status: "stopping"` while the gateway stops.
- `GET /v1/models`: 200 with the agent's serving catalog and its
  `x-llamactl-route-readiness` header unchanged; mapped aliases are not
  listed. An unreachable agent gives 502 `gateway_upstream_unavailable`; agent
  errors such as 503 `route_discovery_unavailable` pass through.
- `POST /v1/chat/completions`: for an unmapped model, the agent's JSON or
  `text/event-stream` response unchanged, a stream ending with `data: [DONE]`;
  for a mapped alias, the owner's response after the readiness checks. With
  any binding configured the overlay refuses with 415 `json_chat_required`, 400
  `invalid_chat_request`, 413 `chat_request_too_large`, 408
  `chat_body_read_timed_out`, 400 `unsupported_managed_chat`, 503
  `managed_profile_*` and 429 `managed_profile_busy`. The agent refuses with 404
  `model_not_routed` and 502 `llamactl_upstream_error`. An unreachable agent
  gives 502 `gateway_upstream_unavailable`.
- `GET /included/v1/capacity`: 200 with the upstream projection and
  `cache-control: no-store`; only `content-type`, `retry-after` and
  `x-request-id` cross back. Without exactly one scoped credential it is 401,
  and with any query 404, both with empty bodies. Missing or invalid relay
  settings or an unreachable upstream give 503 `included_unavailable`.

Envelopes differ by layer. The overlay answers
`{"error":{"type":"managed_profile_demand","code":"..."}}` (type
`overloaded_error` for 429) with `cache-control: no-store` and no message, and
sends `Retry-After` only on retryable refusals such as `managed_profile_warming`
and `managed_profile_busy`. The gateway's own errors carry `error.code` only.
The agent proxy answers OpenAI-style `error.message`, `error.type` and
`error.code`, plus `error.param` and `error.known_models` for an unrouted
model. The included relay answers 401, 403, 404, 413 and 415 with empty bodies,
503 with `error.code` only, and passes upstream statuses and bodies through
otherwise.

`/health` is in scope because supervisors probe it. The included POST routes
and `/included/v1/models` are not: `included-relay.test.ts` and
`included-relay-tools.test.ts` already pin them, and replaying a captured POST
would mean an inference send.

### Fixtures

Each fixture is one JSON file named `<method>-<path>--<case>.json`, where
`<path>` is the request path without its query, leading slash removed and `/`
replaced by `-`, for example `post-v1-chat-completions--model-not-routed.json`.
Each file has `schemaVersion: 1` and these fields:

- `description`: what the case pins.
- `fault`: optional. `fallback-refused` points the gateway's fallback hop at a
  closed loopback port for that request; `included-unconfigured` unsets the
  relay settings for it.
- `request`: `method`, `path` (with any query), optional lower-case `headers`,
  `json` or `text` for the body, and `credential: "included-client"` to send a
  scoped included credential that the replay mints at run time.
- `response`: `status`, optional `headers` (`content-type` is compared by media
  type), optional `absentHeaders`, and a `body` of kind `empty`, `text`, `json`
  or `sse`. `json` and `sse` bodies list `fields` by dotted path, with array
  indexes as segments; `sse` checks them on every data event but the last,
  which must equal `last`.

Field and header values match exactly, or by placeholder: `<string>`,
`<number>`, `<boolean>`, `<array>`, `<object>`, `<present>` and `<absent>`.

### Sanitising captured fixtures

Fixtures derived from a running process follow the same rules as hand-written
ones:

- Record the path and query only. Drop hosts, addresses and ports, and drop
  headers that carry them, such as `host`, `origin`, `location` and
  `forwarded`.
- Never record a credential. Name the role in `request.credential`.
- Rename model ids, aliases, profiles, workloads and resource names to
  consistent `synthetic-` names.
- Replace request and response ids, timestamps, token counts, generated text
  and free-form error messages with placeholders. Keep `error.code`,
  `error.type` and `error.param`.

The fixture tests reject URLs, IP addresses, host names, host and port pairs,
local paths, email addresses, bearer and token shapes, long hex strings and
UUIDs, and any model, resource, alias or group name without the `synthetic-`
prefix.

### Replay

```sh
bun test packages/remote/test/gateway-bundle-replay.test.ts
```

The test composes `createManagedProfileGatewayServer` on a loopback port with
one resident-only binding whose stub owner reports no selected profile. Its
fallback is an `agent serve --no-auth` equivalent (`startAgentServer` with
`noAuth`) whose only route is a fake engine with canned replies, and its
included relay points at a fake upstream. State lives in a temporary
directory; nothing reaches a real service and no inference runs.

The replay is report-only. It prints a difference table and writes it to
`differences.md` and `differences.json` in a new `llamactl-gateway-replay-*`
directory under the system temporary directory, whose path it prints. A
difference never fails the test; a malformed or unsanitised fixture, a route
without both a success and an error fixture, or a composition that cannot
start does.

### Known differences

- `/health` on the gateway is JSON with a bindings count. The agent answers
  `/health` and `/healthz` with plain `ok` unless the request accepts JSON. The
  gateway has no `/healthz`.
- A route miss on the gateway is 404 with an empty body; on the agent it is
  404 `not found`, and the agent's tRPC and metrics routes need its bearer
  even in no-auth mode.
- With at least one binding, malformed or non-JSON chat is refused by the
  overlay. With no bindings it reaches the agent unchanged, whose envelope
  differs. The fixtures assume at least one binding.
- An unreachable agent gives the gateway's 502 `gateway_upstream_unavailable`
  with a code only. An unreachable engine behind a reachable agent gives the
  agent's 502 `llamactl_upstream_error` with a message.
- The agent refuses `/included/` from non-loopback callers with 403 unless TLS
  is on. The gateway listens on loopback only and has no such check.
- The gateway caps request bodies at 4 MiB and allows 960 seconds on `/v1/` and
  105 seconds on `/included/`. The agent allows its upstream timeout plus 60
  seconds on proxied `/v1/` routes. The relay caps included POST bodies at 1 MiB.

The replay showed no differences against the repo-built composition when the
fixtures were written. Differences against a separately composed gateway stay
unknown until sanitised captured fixtures land; capturing them is an operator
step outside this repository, as is checking whether the gateway in front of a
deployed agent is the repo's `agent serve --no-auth` proxy.

## Compose on the gateway

Resolve each named owner's direct HTTPS endpoint and pinned certificate from the
gateway's existing kubeconfig context. The adapter uses the managed-agent operator
bearer already accepted by the V1 status/apply procedure and the owner's HTTP chat
route. It does not use the incoming client's bearer, a worker-RPC service token, or
a cold-launch credential.

```ts
import { loadConfig, resolveNode, resolveToken } from "@llamactl/core/config/kubeconfig";
import {
  createManagedProfileDemandGateway,
  createPinnedManagedProfileDemandOwner,
} from "@llamactl/remote";

const config = loadConfig();
const { node, user } = resolveNode(config, "named-owner");
const owners = new Map([
  [node.name, createPinnedManagedProfileDemandOwner(node, resolveToken(user))],
]);

const privateChat = createManagedProfileDemandGateway({
  bindings: [
    {
      alias: "exact-owner-model-id",
      ownerNodeId: node.name,
      profile: "declared-profile-name",
      workload: "declared-workload-name",
    },
  ],
  ownerFor: (name) => owners.get(name),
  fallback: existingGatewayHandler,
});

// Call privateChat(req) after existing ingress authentication and rate limits.
```

Configure each alias to be unique, stable, and served only by the named owner-local
workload in its mapped profile. Keep mapped aliases out of the owner's default
and peer routes. The owner must already run the managed execution and residency
lease gates and publish the exact serving alias on its `/v1/models` endpoint. The
gateway does not register workloads, make alias substitutions, or change owner
routing. If the owner has another route for the same alias, repair that configuration
before enabling the binding.

The overlay does not change the gateway's `GET /v1/models` output and does not
advertise a cold model as ready. Provision mapped aliases explicitly in clients
such as Pi. Use the private gateway's `/v1` base URL and the same exact model ID
that the owner will serve after activation. Pi's `openai-completions` first-tool
and follow-up tool-result shapes are supported, including `reasoning_content`.
The gateway never truncates or caps replayed `reasoning_content` per message;
coding agents can replay thinking far past 64Ki characters in one turn.
Pi ACP may use up to 256 text parts per message. The gateway forwards the
original JSON with its text parts and rejects image, audio, and other part types.
Do not use discovery to build the Pi list of cold aliases.

## Behavior

- Non-chat traffic falls through unchanged. With any binding configured, a
  chat POST must be a bounded, well-formed JSON object before its alias can be
  identified. Unmapped JSON is passed to the existing handler with its original
  bytes and headers. Mapped requests support plain-text chat, SSE, and the
  bounded function-tool chat shape. RAG, `via`, session affinity, request
  handles, arbitrary engine extensions and query parameters are not accepted
  for mapped aliases.
- One flight per named owner selects a profile through
  `residencyApplyManagedProfile` V1. Same-profile requests can join. Competing
  profiles, excess joiners and owner drain or contention refusal get HTTP 429
  with a bounded `Retry-After`. Only the native owner can fence or stop a
  workload. The gateway does not force drain or cancel inference leases.
- Set `activationMode: "resident-only"` on a binding when an operator must
  select and load the profile. The gateway uses bounded read-only readiness
  checks and returns HTTP 503 `managed_profile_not_resident` without
  `Retry-After` when the profile is unselected or the workload is explicitly
  unloaded. Requests bypass activation flights, automatic repair, and the
  parked retry queue. A resident binding still requires the same exact
  serving alias, verified owner state, and open lease. The default mode is
  `"on-demand"`.
- A successful switch is not a serving receipt. The gateway checks the
  authenticated selected profile, its resident workload claim and open owner
  lease, requires the exact model in the owner's live serving list, then
  rechecks owner status before sending chat. The native owner takes the
  inference lease and verifies that its engine target is still current.
  There is no fallback for a mapped alias.
- Missing readiness gets HTTP 503 with `managed_profile_warming`. A known
  selected workload with no claim and an explicitly unloaded lease can be
  resubmitted through the same V1 profile procedure. If an unloaded lease
  cannot be proven, inspect the owner and use its normal managed profile
  recovery procedures. No pending or uncertain claim is treated as a known
  unload.
- A client disconnect or activation wait timeout never cancels a wet RPC
  already sent. If the wet response is lost, that process will refuse new
  activations on the owner until authenticated status proves the intended
  target is selected, resident and open. If it never proves that outcome,
  reconcile the owner's journal and selection before replacing the gateway
  instance. A caller disconnect after chat starts still propagates to the
  owner's native chat route.

Defaults are 1 MiB of JSON, 5 seconds to read the body, 8 waiters per owner
including the initiating request, and up to 90 seconds to wait for activation
and readiness. The `maxBodyBytes` body cap is the resource bound on session
length: it defaults to 1 MiB and accepts explicit values up to a hard 10 MiB.
Long agentic sessions that replay heavy reasoning may need a deployment to
raise it; requests over the cap are refused with HTTP 413. Set `activationWaitMs` on an individual alias binding when its
qualified cold load takes longer. An explicit binding is limited to 600,000 ms
and does not extend other aliases' wait budgets. The activation wait does not
include the response stream.
Configure the outer gateway and client request timeout with that distinction
in mind. The single-flight and uncertain-response state is process-local,
so another gateway instance does not share its queue. The owner V1 protocol
remains the authority across gateway processes and operator calls.

## Bounded idle switch request on the owner

A programmatic managed owner that already supplies exclusive-ingress proof
can opt in with `ownerActivity.enableReservedProfileApply: true`. Use a
direct authenticated HTTPS POST to `residencyApplyManagedProfileReserved`
on the physical owner. The strict version-1 input includes `node`,
`from`, `to`, `expectedOperationId`, `deadlineMs`, and `confirm: true`.
Use the exact selected operation ID from the owner's apply receipt or
durable ledger. The deadline is an absolute epoch timestamp and the owner
accepts a window of at most 30 seconds. The endpoint is available to the
existing operator credential on the direct link. Batch and tunnel calls
have no reservation authority.

One waiting request per serving owner can look for a quiescent window. Warm
and cold admission continue normally while it waits. The same owner proof
used for local idle maintenance checks execution permits, lease state, and
durable inference holds before granting a pause. The switch takes the
existing durable fence and compares the selected operation before dispatch.
The original deadline and client cancellation govern the window. The owner
keeps a pause through any unsettled transition actuator after interruption.

Use this operator procedure only with the existing exclusive-ingress proof.
Worker RPC remains incompatible with that proof. Continuous demand can make
the idle request expire. Protecting a cold deadline under continuous arrivals
requires trusted per-turn ordering evidence and a cutoff honored by every
ingress sharing the owner.

## Shared owner cutoff qualification

A trusted in-process adapter can pass `ownerProfileCutoff` when starting a
managed agent and invoke `tryApplyCutoffProfile` on that agent. It needs TLS,
managed cold and warm admission, owner leases, and proof that all eligible
inference reaches the owner admission gates. The adapter must select its
oldest compatible undispatched head, establish explicit independence and
supply the current selected-operation ID. This interface is disabled by
default and the private demand gateway still uses the existing V1 protocol.

One reservation protects the next safe switch. Its cutoff is the earlier of
the original parked timestamp plus the maximum switch wait and the absolute
first-response deadline minus switch, readiness and prefill allowances. An
exact retry shares the result through the original first-response deadline. The
durable owner claim checks the cutoff inside its transaction. New independently verified
warm requests receive overload at the HTTP and Worker RPC admission gates
before they acquire residency leases. Accepted work retains its permits until
settlement. Unknown, pinned and sequenced requests invalidate an undispatched
reservation and continue through ordinary admission. Once the switch takes
its pause, new arrivals wait for a retry while the durable transition settles.

This increment uses a single reservation with no backfill. Approval for a
workload class requires paired accepted-task throughput and client outcomes
through the trusted adapter, including the measured switch and first-response
timings. Shadow receipt verification alone provides no independence authority.

The paired fixture in `packages/remote/test/residency/owner-admission.test.ts`
holds an HTTP stream and an accepted Worker RPC attempt while a second
gateway submits four more attempts interleaved with four direct HTTP calls.
With admission unchanged, all eight later requests finish. Under the cutoff,
all four RPC attempts receive `overloaded` and all four HTTP calls receive 429. Both original requests finish in each run before the owner reaches the
switch callback. That callback records eligibility only. The separate
`serving-cold-owner.test.ts` fixture verifies the durable selection change.
Neither fixture loads weights or qualifies throughput on hardware.

## Parked queue shadow replay

`observeParking` is an optional synchronous callback on the programmatic
gateway. It reports an opaque per-gateway request ID, monotonic arrival and
parking timestamps, the original parking deadline, retry attempts and how
the request left parking. Keep the callback non-blocking and retain only a
bounded number of events. Attach a local gateway ID when comparing processes. The callback has no access to
chat content, request headers, credentials, or native session information.
The trace reflects calls that reached parking, so it cannot measure the
request mix, time to first token, terminal error or completion by itself.
An activation observation means the request left parking for readiness
verification.

The offline `compareParkedQueueReplay` function from
`@llamactl/core/residency/parked-queue-shadow` accepts frozen requests,
initial owner occupancy and residency evidence, and explicit replay limits.
Use one time origin across owner and gateway inputs. Each replay request
has an absolute first-response deadline and can carry the original parking
deadline. A non-streaming request can also carry an absolute completion deadline. Supply representative switch
durations including readiness, prefill estimates, execution estimates,
and independently measured durations for outcome calculations. Missing
estimates or expired residency evidence prevent the proposed overtakes.
The synthetic baseline uses priority and the earliest ready parked head.
Both passes model one occupied slot per physical owner, and compare the
same arrivals. Neither pass reproduces the exact timing of independent
gateway timers or claims the owner's deployed capacity.

Only the replay fixture may declare requests independent or attach an opaque
principal-scoped sequence key. Unknown requests and explicit pins bound the
window the proposed policy can reorder. Sequence successors wait for their
predecessor's cancellation or settlement. Sequences spanning physical owners
require authority outside this model. A cold head's cutoff is the earlier of
its parked-at time plus the maximum switch wait and its first-response deadline
minus the switch, readiness and prefill allowance. Compatible incumbent work
is bounded by projected drain time and at most two overtakes.
Separate reports cover switches, switch delay and cutoff misses, queue wait,
first token, non-streaming completion, terminal error, refusals, and evidence
gaps. The replay retains already accepted work through its recorded settlement.

Activation requires a trusted adapter to provide principal-scoped sequencing,
workload timing estimates, and a shared owner-side reservation that all ingress
paths honor. The gateway's trace and the replay grant no routing or admission
authority.

### Paired replay with continuous resident arrivals

Both passes record the same cutoff rule when a comparable cold head
switches. Only the proposed pass uses reservations to choose work. An
absent cutoff on an unverified, pinned or unknown head is unmeasured.

Run `bun test packages/core/test/residency-parked-queue-shadow.test.ts`
and see the case “resident arrivals on other gateways”. Ten resident
requests arrive one millisecond apart on two gateways while a third
gateway waits to switch. The owner is occupied until 3 ms. The cold
head is ready to retry at 10 ms, with a 17 ms first-response deadline,
5 ms to load and 2 ms to prefill. Times below are simulated milliseconds.
The p95 columns use nearest rank over dispatches only.

| Policy         | Accepted / offered | Overload | Switches | Cold switch / cutoff | First response misses | Queue p95 | First token p95 | Completion p95 |
| -------------- | -----------------: | -------: | -------: | -------------------: | --------------------: | --------: | --------------: | -------------: |
| Baseline       |              11/11 |        0 |        2 |              11 / 10 |                     1 |        43 |              45 |             47 |
| Resident first |               2/11 |        9 |        1 |              10 / 10 |                     0 |        10 |              17 |             19 |

The proposed rule meets the cold deadline by refusing nine requests
immediately. Its smaller latency sample excludes those refusals. Retain
the baseline for this workload. The fixture measures queue behavior
only and cannot establish accepted coding tasks per hour.

### Capture private gateway observations

For an opt-in bounded collector, pass
`createManagedProfileParkingCapture(capacity).observeParking` to the gateway.
Capacity is 1–4,096 events. Save the collector's `snapshot()` from an
operator-controlled path outside request handling. Each snapshot includes
a process-instance ID, a monotonic clock origin, a sample timestamp, and the
number of overwritten events. The observation order is retained. Create one collector per gateway. An overwritten
prefix can leave events whose corresponding park event was lost.

When a matching pre-apply status read and a validated apply reply exist, the
parking record carries their local receipt times and the sampled selected
profile. A later exit may contain the last observed attempt and an operation ID.
Requests that join the same activation flight can share a sample or an apply
interval that began before they arrived.
The apply interval covers the gateway's adapter call, which may include its own
handoff check. The selected profile is owner status at one observation. Readiness
still needs the existing serving checks. Use an operation ID to join to the same
owner's journal for authoritative switch timing. Keep process-relative timings
on their own clock unless cross-process clock offsets have been measured.

The Penumbra conversation lock serializes handoffs within its dispatcher and
Pi keeps its ACP session state in its process. The private OpenAI-compatible
gateway receives the resulting chat request with ordinary provider credentials.
Conversation authority and explicit independence require a trusted adapter.
The owner apply RPC separately validates the expected profile and claims a
durable fenced operation under the owner store. Owner ingress keeps execution
permits and leases through settlement. An enforceable cutoff would have to join
those owner admission and switch decisions so direct HTTP and Worker RPC share
one reservation. The collector supplies evidence for that design.
