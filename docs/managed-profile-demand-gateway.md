# Private managed-profile demand gateway

A Bun gateway can opt in to selecting an existing managed residency profile when a
client requests one exact model alias. This is a programmatic overlay, not a new agent
route or a flag. Empty bindings preserve the existing handler untouched. Do not mount
the overlay before private ingress authentication, since admitting a mapped chat can
request a real switch on its owner.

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
and readiness. Set `activationWaitMs` on an individual alias binding when its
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
