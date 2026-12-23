# Sandbox node on a Linux inference host

This guide covers the node side of the sandbox: enabling the agent's `sandbox` block on a Linux host that also serves inference, checking that it serves, turning it off and rolling it back. The client side, `llamactl sandbox` on a workstation, is in [sandbox-client.md](sandbox-client.md).

The `sandbox` block is optional and disabled by default. Nothing in this guide changes a default. Values in angle brackets, such as `<agent dir>` or `<agent account>`, are host-specific placeholders. Keep the real values in the operator's private record, not in issues or pull requests.

Some behaviour described here depends on fixes that are still under review. Each such place names the fix, for example "(after the guard fix lands)". Enable the node only on an agent revision that includes all of them.

## What the agent runs when the block is enabled

- The Cell node service, inside the agent process. It is published on the agent's tRPC endpoint as the `sandbox.*` procedures for `ll_sbx_` bearers. Operator bearers reach only `sandbox.list` and `sandbox.drain`.
- The data-plane relay, a unix socket at `<cellRoot>/run/dp.sock`. Client SSH sessions reach it through the forced command `agent sandbox-exec --client <client id>`.
- Rootless Podman containers, one per lease, named `cell-<lease id>`, placed under `cgroupParent` when it is set.
- The decode guard. It ticks every 5 seconds and records each tick in `guard-history.sqlite`, next to the lease database. Seven days of ticks are kept.
- The pool carve-out. At startup, `pool.memGiB` is subtracted from managed residency's memory budget.

## Host prerequisites

- Linux with cgroup v2, and an OpenSSH server. `PerSourcePenalties` needs OpenSSH 9.8 or later.
- The agent serves TLS. Sandbox clients pin the agent's SPKI and refuse plain HTTP. (after the serve fix lands) The agent also refuses sandbox bearers sent over plain HTTP from peers that are not on loopback.
- Rootless Podman works for the agent account. That needs subordinate uid and gid ranges, a running user manager (`loginctl enable-linger <agent account>`), `/run/user/<uid>`, and delegation of the cpu, memory and pids controllers to that user manager.
- A user slice unit for the agent account, so that `llsbx.slice` exists before the first lease and the throttle can set its quota. Create `~/.config/systemd/user/llsbx.slice` for the agent account, then run `systemctl --user daemon-reload` as that account:

  ```ini
  [Unit]
  Description=llamactl sandbox slice

  [Slice]
  CPUAccounting=yes
  ```

- A short `cellRoot`. The relay socket path `<cellRoot>/run/dp.sock` must fit in 100 bytes, so `cellRoot` can be at most 88 bytes long. `dependencyFetchControlRoot`, if set, can be at most 64 bytes.
- A runtime image pinned by digest (`<name>@sha256:<64 hex digits>`) that rootless Podman can pull or already holds.

## The data-plane account

Clients reach the data plane over SSH as the `dataPlane[].user` account. That account must be the agent's own account:

- The forced command connects only to a relay socket owned by its own uid.
- The relay creates its socket with mode `0600`, in a `0700` directory owned by the agent.
- Rootless Podman runs the lease containers under the same uid.

What that means: one uid holds `agent.yaml` (credential hashes and worker credentials), the TLS private key, the exec-token key and the lease database, and the same uid controls the inference engines. The container boundary is therefore the only boundary between sandbox work and the agent. Anything that runs as this uid, whether through a login, an extra key or a failure of the container boundary, can act as the agent and can connect to the relay under any client id.

Rules for the account:

1. Its authorized keys hold only lines printed by `llamactl agent sandbox-credential authorized-keys-line`, one per client key, of the form `restrict,from="<client address>",command="<agent binary> agent sandbox-exec --client <client id>" ssh-ed25519 <key>`. Remove every other key. Any other key, or a line that lacks `restrict`, `from=` or `command=`, gives more than the forced command, up to a full login as the agent.
2. Keep the authorized keys out of the account's own reach. Point `AuthorizedKeysFile` for the account at a root-owned file, for example `/etc/ssh/authorized_keys/%u` (owner root, mode `0644`), so that nothing running as the agent account can add a login key for itself.
3. Nothing else runs as this uid: no other services, scheduled jobs or user workloads. Operators do not log in as the account. They run agent commands from their own accounts with `sudo -u <agent account>`.
4. The account has no usable password. Lock it, and allow only public-key logins for it in sshd.

Planned hardening is tracked as a follow-up to #1666. It moves the sandbox runtime and the forced command to a dedicated unprivileged account, makes the relay socket group-accessible to that account only and checks the peer with `SO_PEERCRED` on accept, and leaves `agent.yaml` and the exec-token key unreadable by that account. Until it lands, the rules above are the boundary.

## sshd settings for the data-plane account

Each SSH session with a sandbox key starts a full agent process: the Bun runtime starts and loads `agent.yaml`. That happens before the relay's connection caps apply (32 connections in total, 8 per client), and the process runs outside the sandbox slice and the pool carve-out. The settings below bound that cost and keep the session from taking settings from the client.

In the global section (these options are not accepted inside `Match`):

```text
MaxStartups 10:30:60
PermitUserEnvironment no
```

`MaxStartups` bounds concurrent unauthenticated connections. With `10:30:60`, sshd starts refusing at random at 10 pending connections and refuses all of them at 60. Size it to the number of clients. `PerSourcePenalties` is on by default from OpenSSH 9.8. Keep it on, and leave sandbox client addresses out of `PerSourcePenaltyExemptList`, so that a source that keeps failing or abandoning authentication is refused for a while.

For the account:

```text
Match User <agent account>
    AuthorizedKeysFile /etc/ssh/authorized_keys/%u
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    MaxSessions 1
    MaxAuthTries 2
    PermitTTY no
    DisableForwarding yes
    PermitUserRC no
```

`MaxSessions 1` allows one session per connection. The sandbox client starts one `ssh` process per data-plane verb and shares no connections, so it needs no more. The limit stops a client from opening many forced-command processes over one authenticated connection.

### Put the sessions in the sandbox slice

Place the account's SSH sessions in `llsbx.slice`, so that their CPU counts against the sandbox and the guard's throttle applies to them. Do not limit `user-<uid>.slice` for this: the agent and its inference engines run under the same user.

One way is to start the forced command in a transient scope in the slice. Prefix the command in each authorized keys line:

```text
restrict,from="<client address>",command="/usr/bin/systemd-run --user --scope --quiet --slice=llsbx.slice <agent binary> agent sandbox-exec --client <client id>" ssh-ed25519 <key>
```

This needs `UsePAM yes` with `pam_systemd`, so that the session can reach the account's user manager. `--quiet` keeps systemd-run's own message out of the data-plane stream. Test one session before rollout: while a client run is active, `systemctl --user status llsbx.slice`, run as the agent account, lists a `run-*.scope` next to the lease container. Keep the prefix when you regenerate the lines (after the cli fix lands), because the generated line changes.

### The session environment

The forced command must not take settings from the client. An SSH client can ask sshd to set environment variables, and whether sshd accepts them depends on `AcceptEnv` and `PermitUserEnvironment`. The agent CLI and the Bun runtime both read environment variables: `LLAMACTL_AGENT_DIR` and `DEV_STORAGE` choose the agent directory, and `BUN_*` variables change runtime behaviour.

- Keep `PermitUserEnvironment no`, the default.
- No `AcceptEnv` pattern that applies to this account may match `LLAMACTL_*`, `DEV_STORAGE`, `BUN_*` or `NODE_*`, and no wildcard may cover them. A global `AcceptEnv` also applies to this account. Many distributions ship `AcceptEnv LANG LC_*`. Locale variables are harmless here, but anything broader is not. The sandbox client sends no environment.
- Check the effective settings for a client connection:

  ```sh
  sudo sshd -T -C user=<agent account>,host=<client name>,addr=<client address> \
    | grep -E '^(acceptenv|permituserenvironment|maxsessions|maxstartups|persourcepenalties|permittty|disableforwarding|authorizedkeysfile) '
  ```

Today the forced command finds `agent.yaml` in the account's default agent directory, which it resolves from the session environment: `LLAMACTL_AGENT_DIR`, then `DEV_STORAGE`, then `~/.llamactl`. Run the agent with that directory, or set it on the server side with `SetEnv LLAMACTL_AGENT_DIR=<agent dir>` in the `Match` block. (after the cli fix lands) The generated line names the agent directory explicitly, and the forced command no longer reads the directory from the environment. Regenerate the lines then.

## Configuration

Write the block with `enabled: false` first. The credential commands need a block to edit, and an enabled block needs at least one client. The values below illustrate the shape. Size them for the host.

```yaml
sandbox:
  enabled: false
  cellRoot: <cell root>
  leaseDatabasePath: <state dir>/leases.sqlite
  execTokenKeyFile: <state dir>/exec-token.key
  imageAllowlist:
    - <registry>/<image>@sha256:<64 hex digits>
  cgroupParent: llsbx.slice
  pool:
    name: default
    slots: 2
    memGiB: 12
    cpuQuotaPct: 200
  admission:
    hostMemoryReserveGiB: <GiB that must stay free for inference>
    maxLoad1: <one-minute load average ceiling>
    maxSwapPct: <swap use ceiling, percent>
    activeLeaseLimit: <active leases per client>
  guard:
    probe:
      url: http://127.0.0.1:<engine port>
  dataPlane:
    - flavour: linux-container
      host: <address clients use for SSH>
      port: <SSH port>
      user: <agent account>
      hostKeyFingerprint: SHA256:<host key fingerprint>
```

`issue` and `revoke` rewrite `agent.yaml`. They drop comments inside the sandbox block and unknown top-level keys, and they write the default `bindHost` and `port` if those are missing. Back up `agent.yaml` first and keep notes elsewhere. A block that fails validation, or a client token hash that equals another credential's hash, reads as disabled. The agent log then shows `[agent] <path>: ignoring the sandbox block (<reason>)`.

| Key                                                              | Default                                          | Applied                                 | Notes                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `enabled`                                                        | `false`                                          | `true` to `false` live; otherwise start | Setting `false` is the kill path. Enabling needs a restart.                               |
| `nodeId`                                                         | the agent's node name                            | start                                   |                                                                                           |
| `cellRoot`                                                       | required                                         | start                                   | At most 88 bytes. Owned by the agent account.                                             |
| `workspaceRoot`, `dependencyCacheRoot`, `dependencyRoot`         | under `cellRoot`                                 | start                                   | Must not overlap each other.                                                              |
| `imageAllowlist`                                                 | required                                         | start                                   | Digest-pinned. The first entry is the runtime image.                                      |
| `leaseDatabasePath`, `execTokenKeyFile`                          | required                                         | start                                   | Outside every sandbox data root. The guard history lives next to the lease database.      |
| `pool.name`, `pool.slots`, `pool.memGiB`, `pool.cpuQuotaPct`     | required                                         | start                                   | `memGiB` is the carve-out. `cpuQuotaPct` is percent of one CPU.                           |
| `admission.*`                                                    | required; `minDiskGiB` 20, `minInodesPct` 5      | start                                   | Disk and inode floors cover `/`, `cellRoot`, the data roots and the model directory.      |
| `clients[]`                                                      | required when enabled                            | live                                    | Managed with `issue` and `revoke`. `priorityCap` defaults to 0, `maintenance` to `false`. |
| `dataPlane[]`                                                    | required                                         | start                                   | `user` is the agent account.                                                              |
| `podman.*`                                                       | `/usr/bin/podman`; state under `cellRoot/podman` | start                                   |                                                                                           |
| `cgroupParent`                                                   | unset                                            | start                                   | Set it to `llsbx.slice`. See below.                                                       |
| `envAllowlist`                                                   | `[]`                                             | start                                   | Variables a client may pass to its child.                                                 |
| `guard.windowS`, `openAtOrAbove`, `closedBelow`, `preemptAfterS` | 60, 0.92, 0.85, 120                              | start                                   | See [Decode guard](#decode-guard).                                                        |
| `guard.probe.url`, `guard.probe.tokens`                          | `http://127.0.0.1:8080`, 32                      | start                                   | Loopback HTTP only. See below.                                                            |
| `workspaceRetention`                                             | `retainS` 86400, `minRetainS` 600                | start                                   |                                                                                           |
| `controlKeys`, `repoAllowlist`                                   | `[]`                                             | not applied                             | Leave unset. See below.                                                                   |

Notes on individual keys:

- **`priorityCap`.** A lease's effective priority is the lower of the client's cap and the priority it requests. `llamactl sandbox run` requests priority 3 for check classes and 2 for `build`. While the guard is `throttled`, it refuses effective priorities below 2. While it is `closed`, it refuses every lease. Keep the cap at 0 (the default) for CI-style clients, so that a throttled guard refuses them. A cap of 2 or 3 lets that client's leases through while the guard is throttled.
- **`repoAllowlist` and `controlKeys`.** Leave both unset. Today the agent validates them but applies neither: `repoAllowlist` does not limit which repository a client can run, and `controlKeys` adds no issuer. (after the config fix lands) A block that sets either key is refused instead of being accepted with no effect. The node does not restrict repositories, so treat every client as able to run any code within its lease limits.
- **`cgroupParent`.** CPU throttling needs `cgroupParent` set to the slice the throttle drives, `llsbx.slice`, and `pool.cpuQuotaPct` above 0. The agent then runs `systemctl --user set-property --runtime llsbx.slice CPUQuota=<n>%`. It sets `pool.cpuQuotaPct` while the guard is open, half of it while the guard is throttled or closed, and the full value again at shutdown. The setting does not survive a reboot, and the agent applies it again on its first tick. With no `cgroupParent`, or with any other slice name, nothing throttles running leases. A throttled guard then only refuses new low-priority leases, and running leases keep their CPU until the guard closes and preempts them. (after the guard fix lands) The agent logs a warning at startup when throttling is off.
- **`guard.probe.url`.** The probe sends `POST /v1/chat/completions` with model `default`, a fixed short prompt, `max_tokens` set to `guard.probe.tokens` and no `Authorization` header. It reads llama.cpp's `timings.predicted_per_second`. Point it at the loopback port of the engine the guard protects, and check that the engine answers that request without credentials. The default port, 8080, is llama-server's default and may not be yours. A probe that gets an error, times out after 10 seconds or finds no timings gives no sample.
- **`pool`.** Each `check-standard` lease reserves 6 GiB, 100 % of one CPU and one slot. Make `memGiB` at least `slots` × 6 and `cpuQuotaPct` at least `slots` × 100, or the extra slots never fill.
- **`admission`.** Acquisitions are refused in this order: pool, host memory headroom, load, swap, disk and inodes, guard, then the per-client lease limit. `hostMemoryReserveGiB` is the memory that must stay free after the lease's own memory. Set it to what inference needs to stay resident.

## Decode guard

Every 5 seconds the guard collects decode-rate samples, in tokens per second, from two sources:

- **Passive samples.** These are completed runs reported by ModelHost workloads. ModelRun (llama-server) workloads report no runs, so they give no passive samples.
- **The probe.** It runs when at least one lease is active and the inference workloads show no traffic (no slot processing, nothing queued), at most once every 15 seconds. Its samples are reported under the source name `decode-probe`.

A sample taken while the band is `open` also counts as a baseline sample for its source. Baseline samples are kept for 30 minutes. For each source that has at least 3 baseline samples and at least one sample in the last `windowS` seconds, the ratio is the median of the window divided by the 90th percentile of the baseline. The guard uses the lowest ratio across sources:

| Ratio                                        | Band        | Effect                                                                                                                                                                                                                                             |
| -------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| at least `openAtOrAbove` (0.92)              | `open`      | Leases are admitted. The slice quota is `pool.cpuQuotaPct`.                                                                                                                                                                                        |
| from `closedBelow` (0.85) to `openAtOrAbove` | `throttled` | Acquisitions with effective priority below 2 are refused with `InferenceGuardClosed`. The slice quota is halved when throttling is configured.                                                                                                     |
| below `closedBelow`                          | `closed`    | Every acquisition is refused with `InferenceGuardClosed`. After `preemptAfterS` (120 s) in `closed` with a current ratio, every preemptible lease is preempted. Check leases are preemptible. The client sees `llamactl sandbox: DEFER preempted`. |

To move back to a less restrictive band, the ratio must clear the threshold by a further 0.02.

### When the guard has no measurement

Without a usable measurement there is no ratio. That happens in these cases:

- The host serves only ModelRun workloads and inference is busy. The probe waits for idle, and there are no passive samples.
- Reading the inference workloads fails. A failed read counts as traffic, so the probe does not run.
- Every probe fails, for example because of a wrong port, an engine that needs an API key, or no model answering.

(after the guard fix lands) While leases are active and the guard has no usable measurement, it moves to `throttled`. It then refuses low-priority leases and throttles running ones instead of staying `open`.

### Reading the guard in the offer

`llamactl sandbox offer` prints the offer JSON. Its `guard` object has two fields:

- `state` is the band.
- `probes` holds one entry per source that currently has a ratio. `workload` is the source (a workload name, or `decode-probe`), `value` is the window median in tokens per second, and `ok` says whether that source's ratio is at least `closedBelow`.

| What the offer shows                            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probes` not empty                              | The guard is measuring. `state` follows the lowest ratio.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `probes: []`, no active leases, inference idle  | Normal on a host whose only source is the probe. The probe runs only while a lease is active.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `{"state":"open","probes":[]}` while leases run | The guard is blind. Today the band stays where it was, usually `open`, and the guard cannot preempt. (after the guard fix lands) The same condition reads `{"state":"throttled","probes":[]}`.                                                                                                                                                                                                                                                                                                                                                |
| `{"state":"closed","probes":[]}`                | Closed with no ratio. The guard closed, then its source stopped producing samples. For example, the last lease ended on a probe-only host, which stops the probe, or a ModelHost workload was renamed. A closed guard refuses every lease, so no new lease restarts the probe. Clients see `DEFER InferenceGuardClosed`, and today the guard stays closed until the agent restarts. (after the guard fix lands) Baseline samples from a source that has stopped producing expire, and the guard no longer stays closed for this reason alone. |

## Pool carve-out

At startup the agent subtracts `pool.memGiB` from managed residency's local memory budget. Inference placement therefore never plans to use memory that the sandbox pool can take. If the pool is as large as the budget, residency has no memory budget left on the node. The carve-out is fixed for the life of the process, so a `pool` change takes effect at the next restart. Do not edit `agent.yaml` while the agent is starting: today the carve-out and the sandbox service read the settings separately. (after the config fix lands) Both use one read taken at startup.

## Enable

Plan an operator window. The agent restarts once. Run the agent commands as the agent account.

1. Confirm the agent revision and the [host prerequisites](#host-prerequisites).
2. Create `cellRoot` and the directories that will hold `leaseDatabasePath` and `execTokenKeyFile`. Give them to the agent account, with mode `0700`.
3. Add the block to `<agent dir>/agent.yaml` with `enabled: false`.
4. Create the exec-token key. It is 32 random bytes with mode `0600`, and the agent loads it at startup:

   ```sh
   llamactl agent sandbox-credential init-exec-key --dir <agent dir>
   ```

5. Issue a token for each client. The token is printed once. Deliver it to the client's `token` file over a private channel (see [sandbox-client.md](sandbox-client.md)):

   ```sh
   llamactl agent sandbox-credential issue <client id> --dir <agent dir>
   ```

6. Print a forced-command line for each client key, and add it, with the slice prefix, to the account's root-owned authorized keys file. Pass `--agent-bin` when the CLI runs from source:

   ```sh
   llamactl agent sandbox-credential authorized-keys-line --dir <agent dir> \
     --client <client id> --pubkey <client public key file> --from <client address>
   ```

7. Apply the [sshd settings](#sshd-settings-for-the-data-plane-account). Run `sshd -t`, reload sshd and check the result with `sshd -T -C`.
8. Fill in `dataPlane`: the host and port clients use, `user` set to the agent account, and `hostKeyFingerprint` set to the `SHA256:` field of `ssh-keygen -lf <host ed25519 public key>`.
9. Set `enabled: true`, then restart the agent's service unit.
10. [Verify](#verify-the-node-is-serving).

## Verify the node is serving

1. The agent log has no `[sandbox] startup failed:` line and no "ignoring the sandbox block" line. Until the service has started, the `sandbox.*` procedures answer `PRECONDITION_FAILED: sandbox disabled`.
2. On the host, as the agent account, `stat -c '%A %U' <cellRoot>/run/dp.sock` shows `srw-------` owned by the agent account.
3. From an enrolled client, run `llamactl sandbox offer`. Expect `enabled: true`, `draining: false`, `os: "linux"`, `kinds: ["check"]`, one class `check-standard`, and `pool` totals that match the configuration. `host.swapPct: 100` together with `host.freeDiskGiB: 0` means the agent could not read host facts, and it refuses leases.
4. `llamactl sandbox list` prints `[]`.
5. Run one check from an enrolled worktree. It should exit 0 and print the Bun version:

   ```sh
   llamactl sandbox run --worktree <enrolled worktree> --cwd . --class test --local defer --shadow never \
     --tag enablement-smoke -- bun --version
   ```

   A `llamactl sandbox: DEFER <reason>` line names the refusal. `ClassUnknown` or `KindNotOffered` means that the client's class request does not match the node's catalogue. Stop and resolve that before going further.

6. As the agent account, `systemctl --user show llsbx.slice -p CPUQuotaPerSecUSec` shows `pool.cpuQuotaPct` divided by 100, in seconds (`2s` for 200). The log has no `[sandbox] quota failed` line.
7. The guard history gains one row every 5 seconds.
8. (after the serve fix lands) The agent's `/metrics` endpoint shows per-client sandbox authentication counters.

While the node runs, watch the offer's `guard` object, the `refuse` and `preempt` events in the lease database, and these agent log lines: `[sandbox] guard tick failed:`, `[sandbox] quota failed` and `[sandbox] sweep failed:`.

## Build-class commands

The first cutover offers one class, `check-standard` (kind `check`, flavour `linux-container`, no runtime network). There is no build class.

- `llamactl sandbox run --class build` asks for kind `build`. The node refuses it with `KindNotOffered`, and the client exits 75 with `llamactl sandbox: DEFER KindNotOffered` without running anything on the host.
- TypeScript project builds (`tsc` or `vue-tsc` with `-b` or `--build`) defer before that, with `toolchain_unsupported`.

Callers that require isolation (`t1_required` in the orchestrator, frozename/penumbra#713) must treat these deferrals as blocked. Build-class commands stay blocked until a reviewed build class is offered, and callers never fall back to running them on the host.

## Turning the sandbox off

### Kill path: `enabled: false`

Set `sandbox.enabled` to `false` in `<agent dir>/agent.yaml`. No restart is needed. The agent re-reads `agent.yaml` when the file changes, at the next request, and from then on:

- Every sandbox HTTP request is refused with 401, for every client.
- Every new SSH data-plane session is refused by the forced command, with `@@SANDBOX-ERR unavailable Sandbox disabled@@` and exit status 69.
- Acquisitions already queued on the node are refused with `SandboxDisabled`.

The edit does not take the credential lock, so it works even when a stale lock blocks the credential CLI. Keep the file valid YAML: the agent re-reads other credential blocks from the same file.

What the edit does not do:

- A data-plane command that is already running continues until it ends or reaches the class timeout (900 s for `check-standard`). (after the relay fix lands) Its relay connection also closes within a bounded time after the command ends, even when the client reads its output slowly.
- Active leases stay until they expire and are reaped, at most 900 s after they were granted. Renewals now fail. The leases hold their pool slots until then.
- An open `sandbox.events` stream continues until its credential expires, which takes up to 900 s (after the cli fix lands, a shorter bound).
- The sandbox service, the guard and the pool carve-out keep running until the agent restarts.

A restart with the block disabled stops the relay and the sandbox service, but nothing then reaps the lease containers or anything still running in them. Remove them as described under [Rollback](#rollback).

### Drain

`sandbox.drain` with input `{"draining": true}` refuses new and queued acquisitions with `Draining` and lets running leases finish. The offer then shows `draining: true`. It is an operator-bearer mutation on the agent's tRPC endpoint (`POST <agent URL>/trpc/sandbox.drain` with that JSON body); there is no CLI verb for it. Drain is held in memory, so an agent restart clears it. Use it for planned maintenance, not as the kill path.

### Revoking one client

```sh
llamactl agent sandbox-credential revoke <client id> --dir <agent dir>
```

`revoke` removes the client from `agent.yaml`. Also delete the client's authorized keys lines. Without a restart, the client's next HTTP request is refused with 401, and its next SSH session is refused by the forced command. Revocation does not end everything at once:

- The client's active leases keep their pool slots until they expire, at most 900 s after they were granted. Nothing releases them early.
- Its open event stream continues until its credential expires, which takes up to 900 s (after the cli fix lands, a shorter bound).

`revoke` refuses to remove the last client while the block is enabled. To cut off the only client, use `enabled: false`.

## Credential lock

`issue` and `revoke` take an exclusive lock file, `<agent dir>/agent.yaml.sandbox-credential.lock`, for the few milliseconds of their edit, and remove it when they finish. They replace `agent.yaml` atomically, so an interrupted edit leaves either the old file or the new one.

If one of these commands is killed, or the host loses power during the edit, the lock file stays behind. Every later `issue` and `revoke` then fails after 250 ms with `timed out waiting for agent.yaml.sandbox-credential.lock`. The agent itself never takes this lock, and hand edits, including the `enabled: false` kill path, do not need it.

To clear a stale lock:

1. Check that no credential command is running: `pgrep -af 'sandbox-credential'` prints nothing.
2. Remove the file: `rm <agent dir>/agent.yaml.sandbox-credential.lock`.
3. Run `llamactl agent sandbox-credential list --dir <agent dir>`, confirm that the client list is what you expect, then retry the command.

(after the cli fix lands) A lock left by a process that has exited no longer blocks `issue` and `revoke`, and the error names the lock's full path.

## Rollback

1. Set `enabled: false`. It takes effect at once, as described above.
2. Wait until active leases have expired (`llamactl sandbox list` on each client prints `[]`, or 900 s have passed). Then, in a window, restart the agent. With the block disabled at startup, the sandbox service, guard, relay and carve-out do not start, and residency gets its full memory budget back. Removing the `sandbox` block has the same effect. Keeping it with `enabled: false` keeps the configuration for a later re-enable.
3. Remove the clients' authorized keys lines, and revoke the clients if the block stays.
4. As the agent account, look for lease containers left from before the restart. `HOME`, `XDG_CONFIG_HOME` and `CONTAINERS_CONF` below are the defaults; use the configured `podman.*` values if they are set:

   ```sh
   XDG_RUNTIME_DIR=/run/user/$(id -u) HOME=<cellRoot>/podman/home \
     XDG_CONFIG_HOME=<cellRoot>/podman/config CONTAINERS_CONF=<cellRoot>/podman/containers.conf \
     podman --root <cellRoot>/podman/root --runroot /run/user/$(id -u)/cell-podman \
     ps -a --format '{{.Names}}'
   ```

   Names that start with `cell-` are lease containers. Remove each one with the same environment and options and `rm -f <name>`.

5. Callers return to their previous backend through their own configuration.

Keep the lease database and the guard history in the operator's private record. Code changes roll back by reverting their pull requests.
