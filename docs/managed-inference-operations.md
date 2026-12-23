# Managed included inference

**Default state is disabled.** Only Sirius holds provider credentials, admits sends and maintains the grant ledger. A provider entry, a forecast and a successful status read each confer zero spending authority. Unmeasured cash exposure, unresolved holds or missing evidence must block rollout.

## Stage configuration

Upgrade every writer of the provider YAML before adding the first managed entry. Older writers can erase the sibling array. Pick an absolute path on the control host for `LLAMACTL_SIRIUS_PROVIDERS` and configure Sirius with the same `LLAMACTL_PROVIDERS_FILE`. When both are present on the controller they must agree. Protect the directory against unrelated writers. Back up the existing file before replacing it. Lost writer processes can leave a sibling `.lock` containing a PID. Confirm all writers have stopped before clearing a stale lock.

Start with the [disabled inventory](contracts/managed-inference/v1/disabled.yaml) on a disposable path, or run these commands on an empty inventory. The target selected by the dispatcher owns the file and status configuration.

```sh
llamactl --node local sirius providers add openai included-openai review-a gpt-6-luna=openai-fast
llamactl --node local sirius providers add anthropic included-anthropic review-b claude-sonnet-5-5=anthropic-review
llamactl --node local sirius providers list
```

Each add creates a disabled provider and advances the whole managed generation. Additional model bindings follow the first, separated by spaces. Use commas between aliases of one model. Pins and immutable price versions are in the template. Deployment requires independent confirmation that the exact models, prices, endpoints and grant eligibility apply to the intended account. Aliases cannot reuse upstream IDs, other aliases or provider names. Version 1 supports one pool per provider kind.

The legacy `list-providers`, virtual provider nodes and generated EmberSynth nodes see only the legacy array. Legacy saves validate and preserve the managed sibling. Never assign the same organization key to a direct cloud binding, legacy module or consumer. Keep the reserved OpenAI and Anthropic references exclusively in the Sirius runtime identity. Set absolute `SIRIUS_INCLUDED_POLICY` and `SIRIUS_INCLUDED_DB` paths there. Keep an independent private backup of the policy and use a transactionally consistent database backup including outstanding reservations.

## Verify desired and observed state

On the management target configure `SIRIUS_INCLUDED_STATUS_URL` with the full HTTPS URL ending in `/included/v1/status`, or `http://127.0.0.1:<port>/included/v1/status`. Provision `SIRIUS_INCLUDED_STATUS_TOKEN` separately on both sides. It is a dedicated read-only identity. Never use a provider key, relay token, agent bearer or consumer token here. The controller sends only a GET, rejects redirects and ignores responses over 256 KiB. Keep operator access to the controller separate from consumer access to the llamactl relay.

```sh
llamactl --node local sirius credits status
llamactl --node local sirius credits forecast
llamactl --node local sirius capacity
```

For optional local reports, point `LLAMACTL_SIRIUS_SUPERVISION` on the management target at the absolute path of the private Sirius supervision snapshot. The `sirius credits audit` command reads this file. The `sirius credits costs` command reads the sibling `costs.json` and rejects future timestamps or reports older than 30 minutes. Both files must be regular files with no group or other permissions. Keep them outside the checkout. A cost match cannot establish grant balance or paid attribution and never increases the allowance.

Status compares pool ID, generation, provider kind and public aliases with the desired file. A mismatch hides that pool's amounts. A disabled provider, expiry, stale evidence or inconsistent arithmetic makes the projection unavailable. Inspect both the match and availability flags. A successful command only means the read succeeded. All timestamps are Unix milliseconds. Monetary values are decimal strings in billionths of USD. The advisory capacity command omits pool IDs and financial values, expires within 60 seconds and grants no background permission. Consumers use only the scoped llamactl relay. Sirius rechecks every send.

For a planning preview use a scenario with representative observations from up to seven days, the exact generation, an explicit completion guard, remaining upper priority demand, operational floor, other commitments, expected demand, eligible backlog and service limit. Illustrative values follow.

```sh
llamactl --node local sirius credits forecast '{"poolId":"review-a","generation":2,"finishGuardMs":600000,"observedMs":604800000,"observedPriorityNanos":"28000000000","highNanos":"37000000000","operationalFloorNanos":"20000000000","committedNanos":"2000000000","expectedDemandNanos":"31000000000","eligibleBacklogNanos":"9000000000","serviceLimitNanos":"8000000000"}'
```

The daily target divides confirmed usable credit by remaining fractional days after the guard. Protect the largest of projected priority consumption rounded up, the supplied upper bound and the operational floor, capped at usable credit. Deduct other commitments and limit the remainder to eligible work and service capacity. Without a matching scenario the preview protects all usable credit and uses a one-minute guard. No command changes the ledger or schedules work.

## Activation and rollback

1. Keep the inventory disabled pending separate owner approval, verified zero paid overage, current grant evidence, policy validation, calibrated request bounds and a tested recovery path. A configuration edit alone cannot prove financial eligibility.
2. Only under approved change control, advance every generation together, set the intended entry to `STRICT_INCLUDED_ONLY` and follow the Sirius operator procedure to apply the reviewed snapshot. This CLI never enables providers, sends inference or reloads Sirius automatically. Verify matching status before exposing any scoped relay client. Limit an approved pilot to synthetic public data. Require two matched reconciliation windows and zero paid delta before expanding.
3. To suspend, stop affected relay traffic and revoke the affected Sirius authority first. Run `llamactl --node local sirius providers disable included-openai` to stage the desired change. Apply it at Sirius and verify unavailable status. Preserve pending and uncertain charges until independently reconciled. Verify existing local workloads separately.
4. For restoration, keep cloud access suspended, restore a consistent ledger under Sirius ownership and reconcile against current provider statements. Never infer credit from a restored file, stale backup or usage log. Publish any prior configuration as a higher disabled generation. Rotate scoped identities independently, verify old credentials are retired and repeat the evidence checks before resuming.

## Use Sirius through llamactl

```mermaid
flowchart LR
  P[Penumbra Pi ACP] -->|Scoped HTTPS| L[llamactl agent]
  C[Other authorized clients] -->|Scoped HTTPS| L
  L -->|Included native paths only| G[Private Sirius listener]
  L -->|Existing local paths| W[MacBook and Z13]
  G --> D[(Sirius SQLite)]
  G --> A[Messages]
  G --> O[Responses]
  M[llamactl operator] -->|Shared inventory| G
  M -->|Read status| G
```

The relay belongs on the existing agent. Use the same host as Sirius. This adds one local HTTP hop, avoids deploying another gateway and leaves pricing, buffering of terminal events, admission, policy and retries in one place. No provider or ledger lookup is added to ordinary inference. Use an authenticated agent with trusted TLS for remote clients. Restrict the Sirius listener to the control host and keep the normal agent operator endpoint separate from the scoped credentials. Check network exposure independently before loading credentials.

Set `LLAMACTL_INCLUDED_RELAY_FILE` only on that agent, pointing to an absolute private JSON file. Example shape with deliberately invalid placeholders and an illustrative local port follows.

```json
{
  "schemaVersion": 1,
  "port": 8080,
  "clients": [
    {
      "tokenHash": "<SHA-256 of scoped client token>",
      "tokenFile": "/private/managed/consumer-token"
    }
  ]
}
```

Each client receives one unique scoped front credential. The private file contains a different Sirius consumer token matching exactly one policy principal. Use a dedicated directory with mode 0700 and regular files with mode 0600. Keep both credentials separate from provider, agent, tunnel, status and worker credentials. The relay strips incoming identity headers, restricts JSON POSTs to 1 MiB with Content-Length, refuses redirects and never retries. Use `GET /included/v1/capacity` with scoped authentication. The operator status route stays private. Use the consumer projection for scheduling. The administrative projection is the union across principals.

| Pi transport       | Base relative to agent origin | Final path               |
| ------------------ | ----------------------------- | ------------------------ |
| openai-responses   | `/included/v1`                | `/included/v1/responses` |
| anthropic-messages | `/included`                   | `/included/v1/messages`  |

Pi's exact Messages query `?beta=true` is accepted for the standard text fixture. The relay drops that query and SDK-specific headers; the header decision is recorded under Relay conformance below. Beta features are outside the profile. Pi's volatile UUID cache hint is stripped before authorization and dispatch. Never point Pi directly at Sirius. Use Penumbra `docs/included-inference`, with tools, plugins, warm sessions and retries disabled. Treat an aborted signal as cancellation even if the adapter returns an empty result. The short test timeout needs separate live qualification. A fresh one-turn profile does not establish multi-turn attribution.

See Sirius `docs/contracts/managed-inference/v1/README.md` for the offline test, settlement checks and recovery. Suspend new sends before removing relay mappings. Keep Sirius and the ledger available until open attempts have final evidence. Confirm existing local health independently.

## Relay conformance: limits, tool frames, headers

`packages/remote/test/included-relay-tools.test.ts` pins this contract against a local fake upstream; the suite makes no provider calls.

Limits, stated as contract:

- Routes are exactly `POST /included/v1/messages`, `POST /included/v1/responses` and the `GET capacity` and `models` reads. Any other path, and any query other than empty or the exact `?beta=true` on the messages route, is 404.
- Credentials are the scoped bearer or `x-api-key`, exactly one of them; both together is 401. A discovery-only credential may read but its POST is 403. A missing or malformed relay file is 503.
- A POST must be `application/json` with no `content-encoding`; otherwise 415 with an empty body. `Content-Length` is required; a missing or unsafe value, or a body under 1 byte or over 1 MiB, is 413 with an empty body. Error bodies are untyped today; a typed error body is out of scope.
- The upstream call carries a 100-second timeout, refuses redirects and never retries. A client disconnect cancels the in-flight upstream request.
- Only `content-type`, `retry-after` and `x-request-id` cross back to the client, plus `cache-control: no-store`. Everything else on the upstream response, cookies included, is dropped.

Agentic clients and tool frames. The relay forwards request and response bodies as opaque streams, so tool-call frames, Anthropic `tool_use` content blocks and Responses `response.output_item.*` events, pass through unchanged, unbuffered and in order, exactly as text frames do, and before any settlement. The relay adds no settlement-time gating of its own: reservations gate spend on the Sirius side and settlement is bookkeeping there. An agentic client may therefore run its tool loop through the included profile. The Penumbra Pi adapter guidance above (tools, plugins, warm sessions and retries disabled) constrains that adapter's live qualification, not the relay itself.

Header policy, decided for #1664: keep the current drop. The relay forwards exactly three request headers upstream: the swapped `authorization`, `content-type` and `idempotency-key`. `anthropic-beta`, `anthropic-version` and SDK-specific headers such as `x-stainless-*` are dropped, and no allowlist ships: no flag and no code change. This stays consistent with the native-passthrough direction in #132, only semantic standard headers cross the seam and beta/version semantics remain outside the included profile. A future decision to allowlist specific beta values must land behind a default-off flag with the extra credential review that relay header changes require. Because beta headers never cross, beta-gated tool features stay unavailable through the relay even when a client sends them.

## Resident gateway integration

The resident-only deployment has a separate outer Bun handler that rejects non-`/v1/` routes before invoking the profile dispatcher. Updating `startAgentServer` alone leaves this ingress unchanged. At the loopback-only listener, after its shutdown check and before that guard, dispatch `/included/` to `relayIncluded(request, url)` with a 105-second connection timeout. Keep `/health`, the 960-second local timeout, fallback URL, bindings, parking and handoff guards unchanged. Import the relay lazily and ship its reviewed sibling bundle with the wrapper. No additional public listener. Never pass a client bearer through the generic local fallback. Keep network clients on the authenticated TLS agent.

The route, header and error-envelope contract this ingress keeps, and its known differences from the agent, are in [Loopback gateway contract](managed-profile-demand-gateway.md#loopback-gateway-contract).

See Sirius `docs/contracts/managed-inference/v1/offline/mini` for the digest-pinned rehearsal against a copy of the installed wrapper. This rehearsal has zero worker bindings and uses synthetic provider traffic only. For deployment verify the installed artifact, inspect active handoffs and parking, drain both ingress and in-flight operations, verify reversion to the previous wrapper and its listener identity on failure, then confirm all prior bindings and local outcomes. Do not stop a busy worker.

## Protect interactive capacity

A positive forecast can emit `backgroundWindow` only with a matching statement revision, no held amount and a valid completion horizon. It contains an opening ceiling and a protected floor, both in nanos. It expires within five minutes, two minutes before evidence expiry or at the effective completion cutoff, whichever comes first. Export only this object to the private Sirius operator. The forecast command has no write access to the ledger. The operator must verify current demand and backlog before applying it. A scoped background principal gets availability only while its entire worst-case request fits above the floor. A separate interactive identity retains access to protected capacity. Time windows grant no new content approvals.
