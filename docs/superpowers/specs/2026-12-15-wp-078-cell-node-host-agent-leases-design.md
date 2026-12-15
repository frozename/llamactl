# llamactl as the Cell node host and client for agent leases

Status: design, not implemented  
Date: 2026-12-15  
Tracking issue: llamactl #1672, “Platform plan C3 tracking: T2 through sandbox.* and exec-primitives adoption”  
Predecessors: Cell re-vendor and export work (#1667 and #1668 / WP-027); Cell WP-075, WP-076 and WP-077; Penumbra WP-016 session-continue.  
Related: llamactl #153 and #1673; Cell #169; Penumbra #719 and #725.

## 1. Goal and scope

llamactl already hosts the Cell node in-process. WP-078 extends that host and the orchestrator-side client so callers can use Cell’s T2 interactive workspace and agent-lease capabilities only through llamactl’s `sandbox.*` seam. This is the llamactl contribution to platform plan C3: attach streams, filesystem access, signals, agent channels, and the client-side lifecycle of long-running leases.

The requested title is broader than WP-078’s tracking text: this work does not introduce Cell hosting from scratch. It extends the existing host and client interfaces. It does not implement Cell’s interactive-workspace backend (Cell #169), decide whether Nova should adopt or retire its existing path, or deliver C4 network policy and preview routing (WP-083). Cell owns its contract and backend; any contract change must first be specified and approved in Cell, including the required ADR and conformance work. This document defines llamactl’s adoption and integration plan, not a substitute Cell contract.

The platform reaches Cell only through llamactl’s sandbox seam (ruling R3). T0 host worktrees are transitional; Cell is the isolation target (ruling R21). Until a stage is available, the UI must identify the active tier and block work requiring a higher tier. Each service closes gaps it owns (ruling R22).

Everything described here remains disabled by default and explicitly enabled per node. A node whose pinned Cell version does not offer a requested kind or class must return `KindNotOffered`; it must never silently fall back to a host worktree or a weaker isolation tier.

## 2. Current state (verified)

On main, llamactl’s sandbox control surface provides offer, acquire, renew, release, list, events, and operator drain. Client calls require sandbox claims; operator credentials are limited to operator procedures. The client bearer is bridged in-process to Cell’s sandbox claims. There are no attach, filesystem, signal, or agent procedures yet. When the service is unpublished, calls fail with `PRECONDITION_FAILED`.

The in-process node wiring dynamically loads Cell’s node and backend packages, installs a data-plane relay, and applies the decode guard and pool carve-out. The advertised data-plane verb list includes `signal`, but Cell’s current dispatcher does not implement it. Cell’s current dispatcher also lacks `git-in`, `sync-out`, `fs`, and `attach`. This mismatch must be gated, not treated as capability. The current catalogue offers only `check-standard`, on the Linux container flavour, with four slots of 6 GiB each.

Cell’s draft v1 contract reserves brokered network runtime and does not offer agent, filesystem, or attach capabilities. Cell’s data-plane protocol is request/response-oriented: one SSH exec per verb, and the current relay frames do not provide a resumable interactive stream. WP-078 therefore depends on a Cell v2 contract and implementation, exact pin movement, and conformance passing. In particular, Cell must resolve the open decisions around v2 attach and agent design before llamactl adopts them.

The deployed llamactl agents lag main substantially, and Cell is not deployed. The orchestrator host runs the control plane, worker and seat processes. The Linux inference node is the main inference host, with a resident Qwen4 profile serving six ACP seats; co-located jobs have previously caused inference OOM kills. A separate test host runs a legacy inference path. These deployment facts make the inference-node lease budget and staged rollout material safety concerns, not merely configuration details.

## 3. Verbs llamactl advertises

The existing control procedures remain the public lifecycle and policy surface. WP-078 adds client-authorized procedures for attach, filesystem operations, signals, agent-channel access, and snapshot/resume. Exact procedure names and request/response shapes must match the Cell version llamactl pins. Events remain a tracked subscription with resumable cursors. The operator-only drain and cross-client list behavior remain separate from client lease authority.

The data plane remains the execution path for workspace operations. Control procedures authorize and coordinate operations; they must not turn each keystroke into a new SSH command. Interactive bytes travel through a long-lived, backpressured relay connection to one Cell data-plane invocation. Filesystem, signal, snapshot and resume requests may use bounded request/response relay operations. Agent stdio uses the interactive stream path, not a parallel provider connection.

Procedure authorization is lease-scoped. A client may operate only on leases belonging to its authenticated client identity. The node validates the active lease and operation grant before forwarding a request. The operator bearer is not accepted as a substitute for client authorization on these procedures. Each procedure is added to the sandbox auth matrix and exit-code table, with refusal behavior fixed by the pinned Cell contract.

`signal` must not be advertised as usable solely because it appears in llamactl’s current verb list. Llamactl’s effective advertised verbs are the intersection of its configured verbs and Cell’s implemented, granted verbs. Until Cell implements and conformance-tests `signal`, the procedure must fail closed as unavailable; it must not imply that a running process was signalled.

## 4. Lease pool sizing on the inference node

The existing pool carve-out is a startup snapshot, and changing it requires an agent restart. Inference and sandbox work intentionally compete for memory, with inference winning. The decode guard samples inference performance, throttles sandbox CPU, refuses new leases when closed, and can preempt eligible preemptible leases. Cell’s agent and terminal kinds are non-preemptible under the current draft policy, so the guard cannot rely on preemption to restore headroom once such leases are active.

For an initial pilot, the recommended policy is to retain a 24 GiB total carve-out and allocate it as two check slots (6 GiB each), one agent slot (up to 8 GiB), and one terminal slot (up to 4 GiB). This is a proposed cap, not evidence that the inference node can safely sustain those workloads alongside its resident inference profile. Before enabling interactive offers, record the model’s resident footprint, inference headroom, peak lease memory and concurrent brokered inference load under representative conditions. The admission policy must leave the configured host reserve intact; if measured headroom is insufficient, reduce offers rather than enlarge the carve-out by assumption.

When the decode guard closes, new agent and terminal acquisitions are refused. Brokered inference calls must also be subject to a node-side policy that can reject or rate-limit them without granting the lease other network access. Existing non-preemptible leases are not silently killed: the node reports the condition, blocks new work as required, and relies on bounded request behavior and operator intervention. This preserves Cell’s lease semantics while keeping inference priority explicit.

Decision needed: pool carve-out and per-kind concurrency. Options: retain the existing 24 GiB check-only pool; reallocate 24 GiB as proposed above; or grow the carve-out after measurements. Recommendation: pilot with the proposed 24 GiB allocation, but enable it only after measured headroom and decode-guard soak demonstrate safe coexistence. Do not grow the carve-out without a separate inference-capacity review.

Decision needed: behavior for active non-preemptible leases during sustained guard closure. Options: reject only new work; suspend or terminate active leases under a new Cell contract; or impose broker-side request limits while leaving leases active. Recommendation: reject new work, enforce bounded broker requests, expose the degraded state, and do not introduce termination or suspension semantics outside Cell’s contract.

## 5. Exec-token handling

Cell’s exec token is lease- and node-scoped, grants only verbs selected by Cell policy, and expires no later than the lease or the contract’s 900-second token maximum. The orchestrator-side client must renew before that maximum, with enough margin for transient control-plane failures. A renewed token replaces the previous token; renewal does not revive an expired token. The client must stop issuing data-plane calls when its token is expired or renewal cannot establish a valid replacement.

Token material is held only in the llamactl client’s protected state and process memory as needed. It must never appear in command arguments, logs, workspace files, environment variables, or user-visible diagnostics. The data-plane SSH identity and live execution token remain independent factors. The lease-scoped inference bearer is a different capability: it authorizes only the brokered inference route and is individually revocable.

The orchestrator-side registry needs the lease identifier, node identity, expiry and renewal schedule, attach cursor, and git-in base OID needed for safe sync-out. Token values should not be persisted as part of a general-purpose registry unless the client’s protected credential storage design explicitly requires it. Key rotation and lease recovery must preserve Cell’s non-reuse rule for lease identifiers. WP-076’s suspended leases across restart require coordination with Cell before any token or lease state is treated as recoverable.

Decision needed: token custody and restart behavior. Options: keep renewable token state only in protected llamactl state; keep it only in process memory and require recovery through Cell; or persist it in a dedicated protected credential store. Recommendation: keep the lease registry in protected llamactl state, keep tokens out of ordinary registry records, and define recovery and key-rotation behavior with Cell before enabling restart-surviving leases.

## 6. Data-plane SSH and the relay

The existing relay uses bounded frames, a private Unix socket, connection limits, and backpressure-aware output accounting. It was designed for request/response operations. Interactive attach and ACP stdio require a deliberate extension: a long-lived bidirectional stream, explicit EOF and exit handling, bounded buffering, cancellation, and cursor-aware reconnect behavior. The relay must preserve backpressure end to end; it must not accumulate unbounded output while the orchestrator-side client is slow.

The preferred route is: a sandbox procedure authenticates and authorizes the request; llamactl opens or manages the corresponding relay stream; the relay invokes one Cell attach or agent-channel operation over the node’s data plane; the client exchanges bytes over that established stream. It is not one SSH execution per input byte. Filesystem and signal calls use their own bounded operations. Attach resume is based on the Cell v2 cursor contract and the relay must reject invalid, stale, or cross-lease cursors.

The current SSH model’s fixed PTY and disconnect behavior are not enough for the required resumable interaction. Cell must specify whether the v2 framed mux provides reattach, replay, resize, and cursor ordering, and the relay must implement only those semantics. Interactive latency must be measured end to end through the relay and recorded as a rollout acceptance result.

Decision needed: transport and attach contract. Options: retain a fixed-PTY SSH invocation with no reattach; adopt Cell’s v2 framed mux with cursor-based resume; or add a different stream protocol. Recommendation: depend on the Cell v2 framed mux and cursor semantics, and do not expose interactive offers until Cell’s implementation and relay conformance tests pass.

Decision needed: procedure versus byte-stream boundary. Options: carry all interactive bytes over tRPC subscriptions; extend the relay-backed SSH data plane and use tRPC only for control; or add a separate stream transport. Recommendation: use `sandbox.*` for authorization, lifecycle and metadata, with the relay-backed data plane carrying interactive bytes. This keeps the platform-facing seam stable without forcing keystrokes through request/response procedures.

## 7. Orchestrator-side client state

The current client state supports a single node, client identity, repository mapping, SSH identity and sandbox bearer. WP-078 adds a protected lease registry for long-running leases, including renewal timing, current attach cursor, and sync-out base. It must be provisioned with restrictive directory and file permissions and use the existing symlink-resistant path handling. State is per client; it must not include Penumbra’s worker credentials, git credentials, operator credentials or Cell node credentials.

The orchestrator host remains the worktree of record. The worker syncs the necessary content into the lease at start and receives an allowed patch or git bundle at completion. Git credentials never enter the lease, and pushing remains the worker’s responsibility. This keeps repository authority outside the isolated workspace.

The existing node configuration is single-node and does not implement placement. WP-078 should retain that model: the lease response identifies the node, and the client pins subsequent lease operations to it. Multi-node placement is a later concern for C5/WP-087, not a reason to introduce partial placement logic here.

Decision needed: registry ownership and node model. Options: keep lease state in llamactl’s protected client state; make Penumbra the system of record; or split lifecycle state between them. For placement, options are retain one configured node or introduce multi-node routing now. Recommendation: llamactl owns protocol and lease state needed to renew and attach; Penumbra stores only the worker-level lease reference and outcome. Retain the single-node model until C5/WP-087.

## 8. Auth matrix and exit table

The auth matrix must cover each new procedure for sandbox clients, operators, missing claims, expired or unrelated leases, and disabled services. A sandbox bearer may invoke new procedures only for its own leases. An operator bearer must not gain lease data-plane authority through operator-only list or drain access. The lease-scoped inference bearer must authorize only the brokered inference route, never sandbox control, data-plane execution, or another procedure. Revocation must invalidate that inference capability individually.

The exit-code table and contract fixtures must add all T2 procedures and their refusal outcomes. Exact codes and refusal reasons come from the pinned Cell contract; llamactl must not invent incompatible meanings. For older Cell pins, absent classes or capabilities return `KindNotOffered` without fallback. A contract mismatch is client-synthesized, not a Cell refusal. The complete auth matrix requires the additional review required for sandbox-auth changes.

The node’s offer should identify enough version information for clients and operators to diagnose capability mismatch. Whether that includes the vendored Cell commit is unresolved.

Decision needed: Cell version reporting in offers. Options: report only the contract version; report contract version plus the vendored Cell commit; or expose the full build identity. Recommendation: report contract version and vendored Cell commit, without exposing deployment-specific details that are not needed for compatibility decisions.

## 9. Failure cases

- **Older Cell pin or absent class:** return `KindNotOffered`; do not substitute a host execution path.
- **Sandbox disabled or node not provisioned:** return the existing disabled-service failure or a defined defer result; do not attempt a partial local execution.
- **Unauthorized client or lease mismatch:** deny before relay dispatch and record no sensitive request material.
- **Expired token or failed renewal:** stop data-plane operations for that lease; never retry with an expired token.
- **Relay loss during attach:** preserve only contract-defined cursor state and allow resume only when Cell confirms the lease and cursor are valid.
- **Decode guard closed or admission headroom low:** refuse new work; brokered inference obeys the node’s enforcement policy.

## Status

This draft ended early: section 9 was cut off mid-list, and any remaining failure cases and later sections (for example rollout stages, test plan and acceptance criteria) are missing. It needs completion before review.
